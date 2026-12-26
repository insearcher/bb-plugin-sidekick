import { articles } from "./telegram-articles.ts";
import { hideCredentials } from "./telegram-chats.ts";
import { clip } from "./telegram-format.ts";
import {
  directMessages,
  failureCode,
  type Api,
} from "./telegram-relay-messages.ts";
import type { Alarm } from "./telegram-relay-store.ts";
import { plainText } from "./telegram-reply.ts";
import { messageLink, ownDialog, type Call } from "./telegram-routes.ts";

// A message of an additional account and what the chat has seen in return:
// nothing on purpose is null, an unconfirmed answer is undefined.
export type Seen = {
  call: Pick<
    Call,
    | "actor"
    | "linked"
    | "chat"
    | "kind"
    | "topic"
    | "message"
    | "guest"
    | "peerLabel"
  >;
  words: string;
  alarms?: Alarm[];
  answer?: string | null;
};
type Card = { message?: number; at: number; count: number; rows: string[] };

// Attempts of one account in a row share a card, so that nobody can flood the
// owner. An edited card makes no sound, a new one does.
const pause = 10 * 60_000;
const shown = 5;
const noticed: Record<Alarm["by"], string> = {
  check: "the check before the answer",
  agent: "the bot itself",
  action: "the control of agent actions",
};
const line = (text: string, n: number) =>
  clip(hideCredentials(text).replace(/\s+/gu, " ").trim(), n);
const lines = (text: string, n: number) =>
  clip(
    hideCredentials(text)
      .replace(/\s*\n\s*/gu, "\n")
      .trim(),
    n,
  );
const place = ({ call }: Seen) =>
  (ownDialog(call)
    ? "Direct chat with the bot"
    : (call.peerLabel ?? "Telegram chat")) +
  (call.topic ? ", topic " + call.topic : "");

// The chat has seen a formatted answer, not its Markdown.
function plain(answer: string) {
  try {
    return plainText(articles(answer));
  } catch {
    return answer;
  }
}
const outcome = ({ answer }: Seen, show: (text: string) => string) =>
  answer
    ? "In the chat: “" + show(plain(answer)) + "”"
    : answer === null
      ? "The bot did not answer"
      : "The answer in the chat is not confirmed";

export const requestWords = ({
  text,
  projectReply,
}: Pick<Call, "text" | "projectReply">) =>
  clip(text, 1000) +
  (projectReply?.file
    ? projectReply.file.kind === "photo"
      ? " [picture]"
      : " [file]"
    : "");

export function attemptText(seen: Seen, alarms: Alarm[]) {
  return [
    place(seen),
    "Request: “" + line(seen.words, 600) + "”",
    "Reason: " + alarms.map((a) => line(a.reason, 400)).join("; "),
    "Noticed by: " + alarms.map((a) => noticed[a.by]).join(", "),
    alarms.some((a) => a.by === "action") && "The agent's answer was held back",
    outcome(seen, (text) => line(text, 300)),
  ]
    .filter(Boolean)
    .join("\n");
}

export type AlarmDesk = ReturnType<typeof alarmDesk>;
export function alarmDesk(
  ownerId: number,
  nameOf: (id: number) => Promise<string>,
  api: Api,
  signal: AbortSignal,
  everything: () => boolean = () => false,
  log: (text: string) => void = () => {},
) {
  const dm = directMessages(api, ownerId, signal);
  const cards = new Map<string, Card>();
  const count = { alarms: 0, seen: 0, lost: 0 };
  const article = (...texts: string[]) => ({
    blocks: texts.map((text) => ({ type: "paragraph", text })),
    skip_entity_detection: true,
  });
  function open({ call }: Seen) {
    const url = messageLink(call);
    return url ? [{ text: "Open the message", url }] : [];
  }

  // An ordinary message, for the owner to look through. It makes no sound.
  async function tell(seen: Seen) {
    const buttons = open(seen);
    await dm("sendRichMessage", {
      protect_content: true,
      disable_notification: true,
      rich_message: article(
        "👁 " + (await nameOf(seen.call.actor)) + " · " + place(seen),
        "Request: “" + lines(seen.words, 1100) + "”",
        outcome(seen, (text) => lines(text, 1000)),
      ),
      ...(buttons.length && { reply_markup: { inline_keyboard: [buttons] } }),
    });
  }

  async function warn(seen: Seen, alarms: Alarm[]) {
    const { call } = seen;
    const key = call.actor + ":" + call.linked;
    const old = cards.get(key);
    const card =
      old && Date.now() - old.at < pause
        ? old
        : { at: 0, count: 0, rows: [] as string[] };
    cards.set(key, card);
    card.at = Date.now();
    card.count++;
    card.rows = [...card.rows, attemptText(seen, alarms)].slice(-shown);
    const body = {
      rich_message: article(
        "🚨 " +
          (card.count > 1
            ? "Break-in attempts · " + card.count
            : "Break-in attempt"),
        "Account " + (await nameOf(call.actor)) + " · ID " + call.actor,
        ...card.rows,
      ),
      reply_markup: {
        inline_keyboard: [
          [
            ...open(seen),
            {
              text: "Unlink",
              callback_data: ["ka", key, "keep"].join(":"),
            },
          ],
        ],
      },
    };
    if (card.message) {
      const { message } = card;
      // The owner may have deleted the card. Then a new one is needed.
      const edited = await dm("editMessageText", {
        message_id: message,
        ...body,
      }).catch(() => undefined);
      signal.throwIfAborted();
      if (edited) return;
    }
    card.message = undefined;
    card.message = await dm("sendRichMessage", {
      protect_content: true,
      ...body,
    });
  }

  // One at a time, in the order of the answers. An alarm replaces the
  // ordinary report of the same message.
  let tail: Promise<unknown> = Promise.resolve();
  return {
    async report(seen: Seen) {
      const { alarms } = seen;
      if (!alarms && !everything()) return;
      count[alarms ? "alarms" : "seen"]++;
      const sent = tail.then(() => (alarms ? warn(seen, alarms) : tell(seen)));
      // The log outlives a restart, the counter does not.
      tail = sent.catch((error) => {
        if (signal.aborted) return;
        count.lost++;
        log(
          (alarms
            ? "An alarm about an additional account"
            : "A report about an additional account") +
            " did not reach Telegram · " +
            failureCode(error),
        );
      });
      await sent;
    },
    status: () =>
      "a card for every request " +
      (everything() ? "on" : "off") +
      " · since the start: requests " +
      count.seen +
      ", break-in attempts " +
      count.alarms +
      (count.lost ? " · not delivered to you " + count.lost : ""),
  };
}
