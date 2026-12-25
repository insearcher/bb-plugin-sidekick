import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { Notice, Unsure } from "../messages.ts";
import { telegramDatabase } from "./telegram-db.ts";
import type { Api } from "./telegram-relay-messages.ts";
import type { Binding } from "./telegram-routes.ts";
import { turnInput } from "./telegram-turn.ts";

// Who owns the bot and where its threads live. Both are learned during the
// setup and kept in BB's storage. The keys are secret settings of the plugin.
const positive = z.int().positive();
const bindingSchema = z.strictObject({
  botId: positive,
  ownerId: positive,
  offset: positive,
  pairedAt: positive,
});
const placeSchema = z.strictObject({
  threadId: z.string().startsWith("thr_"),
  projectId: z.string().startsWith("proj_"),
  environmentId: z.string().startsWith("env_"),
  hostId: z.string().startsWith("host_"),
});
const profile = z.object({
  id: positive,
  first_name: z.string().default(""),
  username: z.string().regex(/^[A-Za-z0-9_]+$/),
});
export type SavedBinding = z.infer<typeof bindingSchema>;
export type Place = z.infer<typeof placeSchema>;
export type Bot = { id: number; username: string; name: string };

const keys = {
  binding: "telegram.binding",
  place: "telegram.place",
  bot: "telegram.bot",
};

// The number before the colon is the bot's own ID.
export const botOf = (token: string | undefined) =>
  Number(/^(\d{5,16}):[\w-]{25,}$/.exec(token ?? "")?.[1]) || undefined;

// The bot goes by the name its owner has chosen in BotFather.
export async function whoami(api: Api): Promise<Bot> {
  const me = profile.parse(await api("getMe", {}));
  const name = me.first_name
    .replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim()
    .slice(0, 64);
  return { id: me.id, username: me.username, name: name || me.username };
}

export function memory(bb: BbPluginApi) {
  const { kv } = bb.storage;
  return {
    async binding(botId: number | undefined) {
      const saved = bindingSchema.safeParse(await kv.get(keys.binding)).data;
      return saved && saved.botId === botId ? saved : undefined;
    },
    pair: (binding: SavedBinding) => kv.set(keys.binding, binding),
    // A new owner must not see anything the previous one has left.
    async forget() {
      await kv.delete(keys.binding);
      const db = telegramDatabase(bb);
      for (const table of [
        "telegram_relay",
        "telegram_chats",
        "telegram_actions",
        "telegram_sent",
        "telegram_questions",
        "telegram_sessions",
      ])
        db.prepare("DELETE FROM " + table).run();
    },
    async bot() {
      return (await kv.get<Bot>(keys.bot)) ?? undefined;
    },
    remember: (bot: Bot) => kv.set(keys.bot, bot),
  };
}
export type Memory = ReturnType<typeof memory>;

// Every action checks that the bot still belongs to the same owner.
export async function stillPaired(
  store: Memory,
  { botId, ownerId, pairedAt }: Binding,
) {
  const now = await store.binding(botId);
  return now?.ownerId === ownerId && now.pairedAt === pairedAt;
}

const inviteLife = 15 * 60_000;
const start = z.object({
  update_id: z.int().nonnegative(),
  message: z
    .object({
      from: z.object({ id: positive, is_bot: z.literal(false) }),
      chat: z.object({ id: positive, type: z.literal("private") }),
      text: z.string(),
      sender_chat: z.never().optional(),
      forward_origin: z.never().optional(),
      via_bot: z.never().optional(),
      business_connection_id: z.never().optional(),
    })
    .optional()
    .catch(undefined),
});

// The bot learns its owner from a one-time link. BB shows it only to its own
// user, and whoever presses Start on it within 15 minutes owns the bot.
export type Pairing = ReturnType<typeof pairing>;
export function pairing(now: () => number = Date.now) {
  let bot: Bot | undefined;
  let invite: { secret: string; until: number } | undefined;
  let changed = Promise.withResolvers<void>();
  const open = () => (invite && invite.until > now() ? invite : undefined);
  return {
    // The current link, if there is one.
    get link() {
      const current = bot && open();
      return (
        current && {
          url: "https://t.me/" + bot!.username + "?start=" + current.secret,
          until: current.until,
        }
      );
    },
    get waiting() {
      return bot;
    },
    invite() {
      if (!bot)
        throw new Notice(
          "The bot is not waiting for an owner right now. Check its key and state.",
        );
      invite = {
        secret: randomBytes(18).toString("base64url"),
        until: now() + inviteLife,
      };
      changed.resolve();
      return this.link!;
    },
    async run(api: Api, me: Bot, signal: AbortSignal): Promise<SavedBinding> {
      bot = me;
      try {
        let offset: number | undefined;
        for (;;) {
          signal.throwIfAborted();
          const current = open();
          if (!current) {
            changed = Promise.withResolvers();
            const stopped = Promise.withResolvers<void>();
            const stop = () => stopped.resolve();
            signal.addEventListener("abort", stop, { once: true });
            await Promise.race([changed.promise, stopped.promise]);
            signal.removeEventListener("abort", stop);
            continue;
          }
          const batch = z.array(start).parse(
            await api("getUpdates", {
              offset,
              limit: 100,
              timeout: 10,
              allowed_updates: ["message"],
            }),
          );
          for (const { update_id, message: m } of batch) {
            offset = update_id + 1;
            if (
              m?.chat.id !== m?.from.id ||
              m?.text !== "/start " + current.secret ||
              open() !== current
            )
              continue;
            invite = undefined;
            return {
              botId: me.id,
              ownerId: m.from.id,
              offset,
              pairedAt: Math.floor(now() / 1000),
            };
          }
        }
      } finally {
        bot = undefined;
      }
    },
  };
}

// The agent of the bot is Codex on the machine that runs BB. One permanent
// thread in Personal holds the threads of all chats.
export async function ensurePlace(
  bb: BbPluginApi,
  name: string,
  signal: AbortSignal,
): Promise<Place> {
  const { kv } = bb.storage;
  const { threads, environments, providers, system } = bb.sdk;
  const live = async (threadId: string) => {
    const t = await threads.get({ threadId, signal }).catch((error) => {
      if (error?.status === 404) return;
      throw error;
    });
    if (t && t.archivedAt == null && t.deletedAt == null) return t;
  };
  const saved = placeSchema
    .partial({ environmentId: true, hostId: true })
    .safeParse(await kv.get(keys.place)).data;
  let thread = saved && (await live(saved.threadId));
  if (
    thread &&
    saved?.hostId &&
    saved.environmentId &&
    thread.environmentId === saved.environmentId
  )
    return placeSchema.parse(saved);
  if (!thread) {
    const { primaryHostId: hostId } = await system.config({ signal });
    if (!hostId) throw new Notice("BB does not see its own machine yet.");
    const codex = (await providers.list({ hostId, signal })).find(
      (p) => p.id === "codex",
    );
    if (!codex?.available)
      throw new Notice(
        "The bot answers through Codex, which is not connected in this BB. Connect Codex in the BB settings.",
      );
    signal.throwIfAborted();
    thread = await threads
      .spawn({
        title: name + " · Telegram",
        projectId: "proj_personal",
        environment: { type: "host", hostId, workspace: { type: "personal" } },
        originPluginId: bb.pluginId,
        providerId: "codex",
        visibility: "visible",
        permissionMode: "auto",
        reasoningLevel: "low",
        input: turnInput(
          "This is the home thread of the Telegram bot, the threads of its chats will appear under it. No tools are needed. Answer with one sentence: “Ready to work.”",
        ),
      })
      .catch(() => {
        // It may exist after all. A repeated attempt would add another one.
        throw new Unsure(
          "BB did not confirm the thread for the bot. Check the list of threads in Personal and restart the plugin.",
        );
      });
    await kv.set(keys.place, {
      threadId: thread.id,
      projectId: thread.projectId,
    });
  }
  // BB prepares the folder of a new thread in the background.
  for (let i = 0; !thread?.environmentId; i++) {
    if (!thread || i === 60)
      throw new Notice("BB is still preparing the folder of the bot.");
    await sleep(1000, undefined, { signal });
    thread = await live(thread.id);
  }
  const { environmentId, projectId, id: threadId } = thread;
  const { hostId } = await environments.get({ environmentId, signal });
  const place = placeSchema.parse({
    threadId,
    projectId,
    environmentId,
    hostId,
  });
  await kv.set(keys.place, place);
  return place;
}
