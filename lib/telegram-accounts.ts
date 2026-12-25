import { z } from "zod";
import { Notice } from "../messages.ts";
import type { linkedAccounts } from "./linked-accounts.ts";
import type { Acting } from "./telegram-actions.ts";
import { literalArticle } from "./telegram-format.ts";
import { directMessages, type Api } from "./telegram-relay-messages.ts";
import { ownDialog } from "./telegram-routes.ts";

const positive = z.int().positive();
const profile = z.object({
  username: z.string().optional(),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
});
const press = z.object({
  id: z.string(),
  from: z.object({ id: positive }),
  message: z.object({
    message_id: positive,
    chat: z.object({ id: z.int() }),
    reply_markup: z
      .object({
        inline_keyboard: z.array(
          z.array(z.object({ text: z.string(), url: z.string().optional() })),
        ),
      })
      .optional(),
  }),
  // "keep" comes from an alarm. Its text has to stay for the owner.
  data: z.string().regex(/^ka:\d{1,16}:\d{1,16}(?::keep)?$/),
});
const same = (text: string) => text.trim().normalize().toLowerCase();

// Telegram knows the current name of whoever has talked to the bot.
export const accountName = (api: Api) => async (id: number) => {
  const found = await api("getChat", { chat_id: id }).catch(() => undefined);
  const p = profile.safeParse(found).data;
  return p?.username
    ? "@" + p.username
    : [p?.first_name, p?.last_name].filter(Boolean).join(" ") || "no name";
};

// The owner's additional accounts by the owner's own words. The agent only
// says which of the accounts named in the running request is meant.
export type AccountAccess = ReturnType<typeof accountAccess>;
export function accountAccess(
  ownerId: number,
  accounts: ReturnType<typeof linkedAccounts>,
  acting: (threadId: string) => Promise<Acting | undefined>,
  api: Api,
  signal: AbortSignal,
) {
  const dm = directMessages(api, ownerId, signal);
  const nameOf = accountName(api);

  // Every new grant is shown to the owner with a way to take it back.
  async function announce(id: number, since: number) {
    await dm("sendRichMessage", {
      protect_content: true,
      rich_message: literalArticle(
        "Linked the account " +
          (await nameOf(id)) +
          " · ID " +
          id +
          ". It can ask me questions, everything else is for you alone.",
      ),
      reply_markup: {
        inline_keyboard: [
          [{ text: "Unlink", callback_data: ["ka", id, since].join(":") }],
        ],
      },
    });
  }

  async function link(call: Acting["call"], key: string) {
    const person = call.people?.find((p) => same(p.name) === key);
    if (!person)
      throw new Notice(
        "The owner's request itself does not name this account. Ask the owner to reply to a message of the account or to name it with @. Nothing was changed.",
      );
    if (!person.id) {
      await accounts.expect(key.slice(1));
      return (
        "Waiting for " +
        person.name +
        " for a day. The account connects by itself when it writes to the bot directly or mentions it in a group. The owner will get a message then."
      );
    }
    const since = await accounts.grant(person.id);
    if (!since) return "This account is already linked.";
    const told = await announce(person.id, since).then(
      () => true,
      () => false,
    );
    return (
      "The account is linked and can ask questions now. " +
      (told
        ? "The owner has received a message with an Unlink button."
        : "The message to the owner is not confirmed, /accounts shows the list.")
    );
  }

  async function unlink(call: Acting["call"], key: string) {
    const { active } = await accounts.list();
    let id = call.people?.find((p) => same(p.name) === key)?.id ?? Number(key);
    if (!active.includes(id))
      for (const known of active)
        if (same(await nameOf(known)) === key) id = known;
    const waited = key.startsWith("@") && (await accounts.forget(key.slice(1)));
    if ((await accounts.revoke(id)) || waited)
      return "The account is unlinked.";
    throw new Notice("There is no such account among the linked ones.");
  }

  return {
    announce,
    async run(
      threadId: string | undefined,
      input: { action: "link" | "unlink" | "list"; account?: string },
    ) {
      const job = threadId && (await acting(threadId));
      if (!job)
        throw new Notice(
          "Access only changes at the owner's request from Telegram. Nothing was changed.",
        );
      const { call } = job;
      if (input.action !== "list") {
        const key = same(input.account ?? "reply");
        return input.action === "link" ? link(call, key) : unlink(call, key);
      }
      if (!ownDialog(call))
        throw new Notice(
          "The list is only shown in the owner's direct chat with the bot. Suggest asking there.",
        );
      const { active, waiting } = await accounts.list();
      const rows = await Promise.all(
        active.map(async (id) => "- " + (await nameOf(id)) + " · ID " + id),
      );
      rows.push(
        ...waiting.map((name) => "- @" + name + " · has not written yet"),
      );
      return rows.join("\n") || "There are no linked accounts.";
    },
    click(raw: unknown) {
      const q = press.safeParse(raw).data;
      if (!q) return;
      const mine = q.from.id === ownerId && q.message.chat.id === ownerId;
      const [, id, since] = q.data.split(":").map(Number);
      const keep = q.data.endsWith(":keep");
      return async () => {
        const done = mine && (await accounts.revoke(id, since));
        const text = !mine
          ? "This button is not for you."
          : keep &&
            (done
              ? "The account is unlinked."
              : "This account is already unlinked.");
        await api("answerCallbackQuery", {
          callback_query_id: q.id,
          ...(text && { text }),
        }).catch(() => {});
        if (mine && keep)
          await dm("editMessageReplyMarkup", {
            message_id: q.message.message_id,
            reply_markup: {
              inline_keyboard: [
                (q.message.reply_markup?.inline_keyboard.flat() ?? []).filter(
                  (button) => button.url,
                ),
              ].filter((row) => row.length),
            },
          });
        else if (mine)
          await dm("editMessageText", {
            message_id: q.message.message_id,
            rich_message: literalArticle(
              done
                ? "Unlinked the account " +
                    (await nameOf(id)) +
                    " · ID " +
                    id +
                    "."
                : "This account is already unlinked.",
            ),
            reply_markup: { inline_keyboard: [] },
          });
      };
    },
  };
}
