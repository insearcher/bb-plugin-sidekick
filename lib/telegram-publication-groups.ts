import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { Notice } from "../messages.ts";
import type { Api } from "./telegram-relay-messages.ts";
import type { Article } from "./telegram-articles.ts";
import {
  articleText,
  literalArticle,
  plainLetters,
} from "./telegram-format.ts";
import { digest, type Binding } from "./telegram-routes.ts";

const peer = z.int().negative();
const title = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]+$/u);
const group = z.object({ id: peer, type: z.enum(["group", "supergroup"]) });
const memberUpdate = z.object({
  chat: group,
  new_chat_member: z.object({
    user: z.object({ id: z.int(), is_bot: z.literal(true) }),
    status: z.string(),
  }),
});
const maxSeen = 64;
const transient = z.object({
  code: z.union([z.literal(0), z.literal(429), z.int().min(500).max(599)]),
  delay: z.int().nonnegative().max(5).default(0),
});

export const groupName = (s: string) =>
  plainLetters(s).replace(/\s+/gu, " ").trim();
export const groupNames = (g: Pick<PublicationGroup, "title" | "username">) =>
  [g.title, ...(g.username ? ["@" + g.username] : [])].map(groupName);

// The Bot API has no list of dialogs. Learn only peer IDs, using the existing
// poller. Participation is not permission: verify both accounts on each use.
export async function publicationGroups(bb: BbPluginApi, p: Binding, api: Api) {
  const key =
    "telegram.publication.groups." +
    digest([p.botId, p.ownerId, p.pairedAt].join("/"));
  const seen = new Set(
    z
      .array(peer)
      .max(maxSeen)
      .parse((await bb.storage.kv.get(key)) ?? []),
  );
  async function observe(update: {
    message?: unknown;
    my_chat_member?: unknown;
  }) {
    const membership = memberUpdate.safeParse(update.my_chat_member).data;
    if (membership && membership.new_chat_member.user.id !== p.botId) return;
    const chat =
      membership?.chat ??
      z.object({ chat: group }).safeParse(update.message).data?.chat;
    if (!chat) return;
    const leave =
      membership &&
      ["left", "kicked"].includes(membership.new_chat_member.status);
    if (leave) {
      if (!seen.delete(chat.id)) return;
    } else {
      if (seen.has(chat.id)) return;
      seen.add(chat.id);
      if (seen.size > maxSeen) seen.delete(seen.values().next().value!);
    }
    await bb.storage.kv.set(key, [...seen]);
  }
  // Only retry idempotent lookups. A missing send receipt is never retried.
  async function lookup(
    method: "getChat" | "getChatMember",
    body: { chat_id: number; user_id?: number },
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    try {
      return await api(method, body);
    } catch (e) {
      const failure = transient.safeParse(e).data;
      if (!failure) throw e;
      await sleep(
        failure.delay * 1000 || (failure.code === 429 ? 1000 : 250),
        undefined,
        { signal },
      );
      signal.throwIfAborted();
      return api(method, body);
    }
  }
  const ids = () => [...seen];
  type Chat = z.infer<typeof info>;
  async function load(chat_id: number, signal: AbortSignal) {
    if (!seen.has(chat_id)) return;
    const chat = info.parse(await lookup("getChat", { chat_id }, signal));
    if (chat.id === chat_id) return chat;
  }
  // Keep the same read limit for discovery and permission checks.
  async function batch<T, U>(
    items: T[],
    read: (row: T) => Promise<U | undefined>,
    signal: AbortSignal,
  ) {
    const results: U[] = [];
    for (let i = 0; i < items.length; i += 4) {
      signal.throwIfAborted();
      const rows = await Promise.all(items.slice(i, i + 4).map(read));
      for (const row of rows) if (row !== undefined) results.push(row);
    }
    signal.throwIfAborted();
    return results;
  }
  const known = (signal: AbortSignal) =>
    batch(ids(), (id) => load(id, signal).catch(() => undefined), signal);
  const named = (chats: Chat[], address: string) =>
    chats.filter((chat) => groupNames(chat).includes(groupName(address)));
  async function role(chat_id: number, user_id: number, signal: AbortSignal) {
    const m = member.parse(
      await lookup("getChatMember", { chat_id, user_id }, signal),
    );
    if (
      m.user.id === user_id &&
      m.user.is_bot === (user_id === p.botId) &&
      (m.status !== "restricted" || m.is_member)
    )
      return m;
  }
  async function inspect(chat_id: number, signal: AbortSignal) {
    const chat = await load(chat_id, signal);
    return chat && allowed(chat, signal);
  }
  async function allowed(
    chat: Chat,
    signal: AbortSignal,
  ): Promise<PublicationGroup | undefined> {
    const chat_id = chat.id;
    const bot = await role(chat_id, p.botId, signal);
    if (!bot || !(await role(chat_id, p.ownerId, signal))) return;
    if (
      (bot.status === "restricted" && !bot.can_send_messages) ||
      (bot.status === "member" && !chat.permissions?.can_send_messages)
    )
      return;
    return {
      chat: chat.id,
      kind: chat.type,
      title: chat.title,
      username: chat.username,
      anonymous: !!bot.is_anonymous,
    };
  }
  // Learn only from the existing directory. Old group IDs can remain after a
  // migration. A namesake only counts if both accounts can manage that group.
  async function avatarTarget(signal: AbortSignal, address: string | number) {
    const peers =
      typeof address === "number"
        ? [await load(address, signal)].filter((chat) => !!chat)
        : named(await known(signal), address);
    const denied = new Set<string>();
    let unverified = false;
    const candidates = await batch(
      peers,
      async (entry) => {
        const chat = avatarChat.parse(entry);
        const chat_id = chat.id;
        for (const user_id of [p.botId, p.ownerId]) {
          const bot = user_id === p.botId;
          const m = await role(chat_id, user_id, signal).catch(() => undefined);
          if (!m) {
            unverified = true;
            return;
          }
          if (!bot && m.status === "creator") continue;
          if (m.status === "administrator" && m.can_change_info) continue;
          if (m.status === "administrator" && m.can_change_info === undefined)
            unverified = true;
          else if (!bot)
            denied.add(
              "The owner's main account has no right to change the picture of this group.",
            );
          else if (m.status === "administrator")
            denied.add(
              "The bot is already an administrator, but its right to change the group info is off.",
            );
          else
            denied.add(
              "The bot needs administrator rights that allow changing the group info.",
            );
          return;
        }
        return chat;
      },
      signal,
    );
    if (candidates.length > 1)
      throw new Notice(
        "Several available groups match this title. Give the @name of the group.",
      );
    if (!candidates.length)
      throw new Notice(
        denied.size
          ? [...denied].join(" ")
          : unverified
            ? "Telegram did not confirm the rights in this group. Could not check access to the group picture."
            : "Found no available group with this title. Check the title and that the bot is a member.",
      );
    return candidates[0];
  }
  // The only old message the Bot API can show is the latest pin.
  async function pinned(chat_id: number, signal: AbortSignal) {
    if (!ids().includes(chat_id)) return;
    const chat = pinnedChat.safeParse(
      await lookup("getChat", { chat_id }, signal),
    ).data;
    const pin = chat?.pinned_message;
    if (
      !pin ||
      chat.id !== chat_id ||
      (pin.from?.id !== p.botId && pin.sender_chat?.id !== chat_id)
    )
      return;
    // Telegram returns the same blocks it accepts for ordinary text.
    const article = pin.rich_message
      ? ({ ...pin.rich_message, skip_entity_detection: true } as Article)
      : pin.text
        ? literalArticle(pin.text)
        : undefined;
    const text = article?.blocks.map((b) => articleText(b)).join("\n\n");
    if (article && text) return { message: pin.message_id, text, article };
  }
  return {
    observe,
    inspect,
    pinned,
    avatarTarget,
    count: () => ids().length,
    async list(signal: AbortSignal, address?: string) {
      const chats = await known(signal);
      const exact = address ? named(chats, address) : [];
      return batch(
        exact.length ? exact : chats,
        (chat) => allowed(chat, signal).catch(() => undefined),
        signal,
      );
    },
  };
}

const info = group.extend({
  title,
  photo: z.object({ big_file_unique_id: z.string().min(1) }).optional(),
  username: z
    .string()
    .regex(/^[A-Za-z0-9_]+$/)
    .optional(),
  permissions: z
    .object({ can_send_messages: z.boolean().optional() })
    .optional(),
});
const member = z.object({
  user: z.object({ id: z.int(), is_bot: z.boolean() }),
  status: z.enum(["creator", "administrator", "member", "restricted"]),
  is_member: z.boolean().optional(),
  can_send_messages: z.boolean().optional(),
  can_change_info: z.boolean().optional(),
  is_anonymous: z.boolean().optional(),
});
const pinnedChat = z.object({
  id: peer,
  pinned_message: z
    .object({
      message_id: z.int().positive(),
      from: z.object({ id: z.int() }).optional(),
      sender_chat: z.object({ id: z.int() }).optional(),
      text: z.string().optional(),
      rich_message: z
        .object({ blocks: z.array(z.object({ type: z.string() }).loose()) })
        .optional(),
    })
    .optional(),
});
export const avatarChat = info.pick({
  id: true,
  type: true,
  title: true,
  username: true,
  photo: true,
});
export type PublicationGroup = {
  chat: number;
  kind: "group" | "supergroup";
  title: string;
  username?: string;
  anonymous: boolean;
};
