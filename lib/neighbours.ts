import { setTimeout as sleep } from "node:timers/promises";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { literalArticle } from "./telegram-format.ts";
import { personalTarget, type Update } from "./telegram-update.ts";

type Api = (method: string, body?: Record<string, unknown>) => Promise<unknown>;

// What a neighbour says about one update. When it takes the update, the bot
// does not answer it. The context goes to the agent with the owner's request.
const answer = z.object({
  taken: z.boolean(),
  context: z.string().optional(),
});
// A neighbour's own message to the owner. A press on a button comes back to it
// as an update.
export const note = z.strictObject({
  text: z.string().trim().min(1).max(16384),
  buttons: z
    .array(z.strictObject({ text: z.string().min(1), data: z.string().min(1) }))
    .max(10)
    .optional(),
  // The ID of the press this message answers, so that the button stops waiting.
  press: z.string().min(1).optional(),
});
const connection = z.object({
  id: z.string(),
  is_enabled: z.boolean(),
  user: z.object({ id: z.int() }),
});
const connected = z.object({ business_connection_id: z.string().min(1) });

// Telegram sends these only when they are asked for.
const neighbourUpdates = [
  "edited_message",
  "business_connection",
  "business_message",
  "edited_business_message",
  "deleted_business_messages",
];
export const neighbourIds = (value: string) => [
  ...new Set(value.split(/[\s,]+/).filter(Boolean)),
];
export type Neighbours = ReturnType<typeof neighbours>;

// Telegram gives the updates of a bot to one program only. Other plugins that
// share the bot get every update from here, before the bot handles it.
export function neighbours(
  bb: BbPluginApi,
  ownerId: number,
  api: Api,
  signal: AbortSignal,
  ids: () => string[],
  pause = 2000,
) {
  const silent = new Set<string>();
  let known: { id: string; until: number } | undefined;

  // Anyone can connect a bot to their own Telegram account. Only the private
  // conversations of the owner's account are passed on.
  async function foreign(update: Update) {
    if (update.business_connection !== undefined) {
      known = undefined;
      return true;
    }
    const message =
      update.business_message ??
      update.edited_business_message ??
      update.deleted_business_messages;
    if (message === undefined) return false;
    const id = connected.safeParse(message).data?.business_connection_id;
    if (!id) return true;
    if (known?.id === id && known.until > Date.now()) return false;
    const found = connection.safeParse(
      await api("getBusinessConnection", { business_connection_id: id }).catch(
        (error) => {
          // Without an answer from Telegram the update is read again later.
          if (![400, 403].includes(error?.code)) throw error;
        },
      ),
    ).data;
    if (!found?.is_enabled || found.id !== id || found.user.id !== ownerId)
      return true;
    known = { id, until: Date.now() + 60_000 };
    return false;
  }

  // A plugin is away for a few seconds while it is being updated. One that
  // stays silent must not hold up the bot, so later it gets a single try.
  async function ask(pluginId: string, update: Update) {
    for (let left = silent.has(pluginId) ? 1 : 3; left; left--) {
      try {
        const said = await bb.sdk.plugins.callRpc({
          pluginId,
          method: "receive",
          input: JSON.parse(JSON.stringify({ update })),
          outputSchema: answer,
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        });
        silent.delete(pluginId);
        return said;
      } catch {
        signal.throwIfAborted();
        if (left > 1) await sleep(pause, undefined, { signal });
      }
    }
    if (!silent.has(pluginId))
      bb.log.warn("The plugin " + pluginId + " does not take updates");
    silent.add(pluginId);
  }

  return {
    updates: () => (ids().length ? neighbourUpdates : []),
    async offer(update: Update) {
      const list = ids();
      if (!list.length || (await foreign(update))) return { taken: false };
      const context = [];
      for (const pluginId of list) {
        const said = await ask(pluginId, update);
        if (said?.taken) return { taken: true };
        if (said?.context) context.push(said.context);
      }
      return {
        taken: false,
        context: context.join("\n\n").slice(0, 32768) || undefined,
      };
    },
    async send({ text, buttons = [], press }: z.infer<typeof note>) {
      if (press)
        await api("answerCallbackQuery", { callback_query_id: press }).catch(
          () => {},
        );
      const sent = await api("sendRichMessage", {
        ...personalTarget(ownerId),
        rich_message: literalArticle(text),
        ...(buttons.length && {
          reply_markup: {
            inline_keyboard: buttons.map(({ text, data }) => [
              { text, callback_data: data },
            ]),
          },
        }),
      });
      return z.object({ message_id: z.int().positive() }).parse(sent)
        .message_id;
    },
    status: () =>
      ids()
        .map((id) => id + (silent.has(id) ? " (does not answer)" : ""))
        .join(", "),
  };
}
