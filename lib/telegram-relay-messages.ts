import { z } from "zod";
import { setTimeout as sleep } from "node:timers/promises";
import { articleText, literalArticle } from "./telegram-format.ts";
import {
  articleLimit,
  articles,
  previewArticle,
  type Article,
} from "./telegram-articles.ts";
import {
  digest,
  messageLink,
  ownDialog,
  type Call,
  type Route,
} from "./telegram-routes.ts";
import type { Address, RelayJob } from "./telegram-relay-store.ts";

export type Api = (
  method: string,
  body: Record<string, unknown>,
) => Promise<unknown>;
export type StatusIssue = (
  stage:
    | "sendRichMessage"
    | "sendMessage"
    | "answerGuestQuery"
    | "renderReply"
    | "editMessageText"
    | "editMessageText/simple"
    | "editMessageText/retry",
  code: string,
) => void;

// Keep Telegram descriptions, chat IDs and request bodies out of the error.
// Only an explicit, matching API rejection may authorize a different format.
export class BotError extends Error {
  constructor(
    public code: number,
    public delay = 0,
    public unchanged = false,
    public reason?:
      | "format"
      | "reply_missing"
      | "topic_missing"
      | "chat_missing"
      | "unconfirmed",
  ) {
    super("Telegram API " + code);
  }
}

export function rejectionReason(
  status: number,
  data: {
    ok?: boolean;
    error_code?: number;
    result?: unknown;
    description?: unknown;
  } | null,
  edit = false,
): BotError["reason"] {
  if (
    data?.ok !== false ||
    data.error_code !== status ||
    data.result !== undefined
  )
    return "unconfirmed";
  if (status !== 400 || typeof data.description !== "string") return;
  const reason = data.description.replace(/^Bad Request:\s*/i, "");
  if (
    /^(?:can't parse rich message(?: JSON object)?|rich message must be non-empty|object expected as (?:rich message|InputRichMessageBlock)|unsupported rich text type|invalid rich text specified|RICH_MESSAGE_INVALID)$/i.test(
      reason,
    ) ||
    (edit &&
      /^(?:RichBlockTableCell must be an object|table cell must be non-empty|invalid table cell (?:colspan|rowspan) specified|invalid (?:horizontal|vertical) alignment specified|can't parse rich message: .+|unsupported rich message block type|RICH_MESSAGE_TOO_LONG)$/i.test(
        reason,
      ))
  )
    return "format";
  if (
    /^(?:message to be replied not found|reply message not found|REPLY_MESSAGE_NOT_FOUND)$/i.test(
      reason,
    )
  )
    return "reply_missing";
  if (/^message thread not found$/i.test(reason)) return "topic_missing";
  if (/^chat not found$/i.test(reason)) return "chat_missing";
}

export function failureCode(error: unknown) {
  if (!(error instanceof BotError)) return "unconfirmed";
  return error.code === 0
    ? "network"
    : [error.code, error.reason].filter(Boolean).join("/");
}
const positive = z.int().positive();
const slowdown = z.object({ code: z.literal(429), delay: positive.max(30) });

// Only an explicit rejection with a short retry_after is safe to repeat.
// A network failure, including a lost sendRichMessage receipt, is ambiguous.
export async function floodWait<T>(
  signal: AbortSignal,
  send: () => Promise<T>,
) {
  signal.throwIfAborted();
  try {
    return await send();
  } catch (error) {
    const wait = slowdown.safeParse(error).data;
    if (!wait) throw error;
    await sleep(wait.delay * 1000, undefined, { signal });
    signal.throwIfAborted();
    return send();
  }
}
const receipt = z.object({
  message_id: positive,
  chat: z.object({
    id: z.int(),
    type: z.enum(["private", "group", "supergroup"]),
  }),
});

// A confirmed message in one person's own dialog with the bot.
export const directMessages =
  (api: Api, person: number, signal: AbortSignal) =>
  async (method: string, body: Record<string, unknown>) => {
    const sent = receipt.parse(
      await floodWait(signal, () => api(method, { chat_id: person, ...body })),
    );
    if (sent.chat.id !== person || sent.chat.type !== "private")
      throw Error("Unexpected private recipient");
    return sent.message_id;
  };

// Public statuses must come exclusively from this list, never a model,
// a Telegram user, an SDK exception, or a thread's metadata.
export const statuses = {
  thinking: "Thinking…",
  destination: "Which BB thread should get this?",
  threads:
    "Write “/bb your task” to choose a thread, or name one in the request. Your pinned threads:",
  noVoice: "I could not make out the voice message. Send it as text.",
  noAnswer:
    "I could not answer. Try again. If it keeps happening, start over with /new.",
  tooLong: "I did not finish in half an hour and stopped. Try asking in parts.",
  refused: "Nice try, but no.",
  selfPicked: "I will answer myself.",
  expired: "The time to choose is over. Nothing was passed on.",
  cancel: "Cancelled.",
  queued: "⏳ In the BB queue",
  sent: "📨 Passed on to BB",
  running: "⚙️ In progress",
  pending: "Waiting for a decision in BB.",
  done: "✅ Done. The result is in your private chat.",
  aside: "Answered privately.",
  review: "The answer is ready. Waiting for the author to confirm.",
  kept: "✅ Done.",
  notPosted: "Done. The answer stayed in the private chat.",
  changedResult: "The answer has changed. Check the result in BB.",
  editFailed: "Could not update the answer. Check the result in BB.",
  failed: "The assignment failed. Check BB.",
  cancelled: "The work was stopped in BB.",
  unknown: "Could not confirm the handover. Check BB before you repeat it.",
  undelivered: "Could not confirm the private delivery. Check BB.",
  mixed:
    "I cannot tell which BB answer belongs to this assignment. Check the thread before you repeat it.",
  empty: "The task ended without a text answer. Check BB.",
  blocked: "The BB thread is not available. Check it in BB.",
  pickPrivately: "Sent you the choice of threads privately.",
  noPins: "Found no available pinned root threads in BB. Check your pins.",
  changedPins:
    "The list of pins has changed. Nothing was passed on. Repeat the request.",
  pickerFailed:
    "Could not show the choice privately. Give the exact title of a pinned thread.",
  selected: "The thread is chosen. The status is under the original request.",
  missingMaterial:
    "Could not pass on the whole selected message, so the assignment did not start. Check access to the message and the file size. The bot can download up to 20 MB.",
} as const;
export type Status = keyof typeof statuses;

// An answer in the owner's own bot dialog is an ordinary message. Results of
// BB projects and anything moved there from another chat are protected.
export function replyTarget(call: Call, ordinary = false): InitialTarget {
  if (call.guest) return { guest: call.guest };
  if (ownDialog(call) && !ordinary) return privateTarget(call);
  return {
    chat_id: call.chat,
    message_thread_id: call.topic,
    reply_parameters: { message_id: call.message },
  };
}

function privateTarget(call: Call) {
  return {
    chat_id: call.actor,
    protect_content: true,
    ...(ownDialog(call) && {
      reply_parameters: {
        message_id: call.message,
        allow_sending_without_reply: true,
      },
    }),
  };
}

type InitialTarget =
  | { guest: string }
  | {
      chat_id: number;
      message_thread_id?: number;
      protect_content?: boolean;
      reply_parameters?: {
        message_id: number;
        allow_sending_without_reply?: boolean;
      };
    };

// Never repeat an initial send after a lost response or a missing original.
export async function initialStatus(
  api: Api,
  target: InitialTarget,
  id: string,
  name: string,
  issue?: StatusIssue,
  expected?: Call["kind"],
): Promise<Address> {
  const text = statuses.thinking;
  const rich_message = literalArticle(text);
  const send = async (
    method: Parameters<StatusIssue>[0],
    body: Record<string, unknown>,
  ) => {
    try {
      return await api(method, body);
    } catch (error) {
      issue?.(method, failureCode(error));
      throw error;
    }
  };
  if ("guest" in target) {
    const result = await send("answerGuestQuery", {
      guest_query_id: target.guest,
      result: {
        type: "article",
        id,
        title: name,
        input_message_content: { rich_message },
      },
    });
    const guest = z
      .object({ inline_message_id: z.string().min(1) })
      .safeParse(result);
    if (!guest.success) {
      issue?.("answerGuestQuery", "invalid_receipt");
      throw Error("Invalid guest status receipt");
    }
    return guest.data;
  }
  let method: "sendRichMessage" | "sendMessage" = "sendRichMessage";
  let result;
  try {
    result = await send(method, { ...target, rich_message });
  } catch (error) {
    if (
      !(error instanceof BotError) ||
      error.code !== 400 ||
      error.reason !== "format" ||
      !target.reply_parameters
    )
      throw error;
    method = "sendMessage";
    result = await send(method, {
      ...target,
      reply_parameters: { message_id: target.reply_parameters.message_id },
      text,
    });
  }
  const sent = receipt.safeParse(result);
  if (!sent.success) {
    // Older direct transports return just the message ID for rich replies.
    const minimal = z.strictObject({ message_id: positive }).safeParse(result);
    if (!expected && method === "sendRichMessage" && minimal.success)
      return { chat_id: target.chat_id, message_id: minimal.data.message_id };
    issue?.(method, "invalid_receipt");
    throw Error("Invalid status receipt");
  }
  const privateChat = target.chat_id > 0;
  if (
    sent.data.chat.id !== target.chat_id ||
    (sent.data.chat.type === "private") !== privateChat ||
    (expected && sent.data.chat.type !== expected)
  ) {
    issue?.(method, "wrong_recipient");
    throw Error("Unexpected Telegram recipient");
  }
  return { chat_id: target.chat_id, message_id: sent.data.message_id };
}

// Simplify the already verified page, never the model's original Markdown.
// No extra messages, unverified links or automatic link previews.
function simpleReply(article: Article) {
  const text = article.blocks.map(articleText).filter(Boolean).join("\n\n");
  if (!text.trim()) return;
  const size = Array.from(text).length;
  if (size <= 4096)
    return { text, link_preview_options: { is_disabled: true } };
  if (size <= articleLimit) return { rich_message: literalArticle(text) };
}

// Only automatic text answers edit a confirmed placeholder here. Retrying
// a send, a publication or a user-approved edit would have different effects.
export async function editReply(
  api: Api,
  address: Address,
  article: Article,
  signal: AbortSignal,
  issue?: StatusIssue,
  exact = false,
) {
  let body: Record<string, unknown> = { ...address, rich_message: article };
  let stage: Parameters<StatusIssue>[0] = "editMessageText";
  for (;;) {
    signal.throwIfAborted();
    try {
      const result = await api("editMessageText", body);
      if ("inline_message_id" in address) {
        if (result !== true) {
          issue?.(stage, "invalid_receipt");
          return false;
        }
      } else {
        const message = receipt.safeParse(result).data;
        if (
          !message ||
          message.chat.id !== address.chat_id ||
          message.message_id !== address.message_id
        ) {
          issue?.(stage, message ? "wrong_recipient" : "invalid_receipt");
          return false;
        }
      }
      if (stage !== "editMessageText") issue?.(stage, "ok");
      return true;
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof BotError &&
        error.code === 400 &&
        error.unchanged &&
        error.reason !== "unconfirmed"
      ) {
        issue?.(stage, "unchanged");
        return true;
      }
      issue?.(stage, failureCode(error));
      if (!(error instanceof BotError) || stage === "editMessageText/retry")
        return false;
      if (error.code === 0 || [502, 503, 504].includes(error.code)) {
        // A lost receipt may mean the edit succeeded. Keep the exact body
        // and never replace it with a different version after this attempt.
        stage = "editMessageText/retry";
        await sleep(500, undefined, { signal });
        continue;
      }
      if (
        exact ||
        stage !== "editMessageText" ||
        error.code !== 400 ||
        error.reason !== "format"
      )
        return false;
      const simple = simpleReply(article);
      if (!simple) return false;
      body = { ...address, ...simple };
      stage = "editMessageText/simple";
    }
  }
}

export async function post(
  api: Api,
  job: RelayJob,
  name: string,
  issue?: StatusIssue,
  ordinary = false,
): Promise<Address> {
  const { call } = job;
  return initialStatus(
    api,
    replyTarget(call, ordinary),
    job.id,
    name,
    issue,
    call.kind,
  );
}

export async function edit(
  api: Api,
  job: RelayJob,
  status: Status,
  routes: Route[] = [],
) {
  if (!job.address || job.lastStatus === status) return;
  const text = [statuses[status], ...routes.map((r) => "• " + r.name)];
  await api("editMessageText", {
    ...job.address,
    rich_message: literalArticle(text.join("\n")),
    reply_markup: { inline_keyboard: [] },
  });
  job.lastStatus = status;
}

// Even a guest conversation with a positive peer ID is not the owner's DM.
// A public status and a private picker have separate Telegram receipts.
export async function showPinnedPicker(
  api: Api,
  job: RelayJob,
  options: Route[],
  page = 0,
) {
  const size = 10;
  const start = page * size;
  if (
    job.call.self ||
    !job.address ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    start >= options.length
  )
    return false;
  const button = (text: string, code: string) => ({
    text,
    callback_data: "bb:" + code + ":" + job.id,
  });
  const rows = options.slice(start, start + size).map((route, i) => {
    const { name } = route;
    const duplicate = options.some(
      (o) => o.threadId !== route.threadId && o.name === name,
    );
    return [
      button(
        duplicate ? name + " · " + route.threadId.slice(-6) : name,
        "r" + (start + i + 1),
      ),
    ];
  });
  const nav = [];
  if (page > 0) nav.push(button("← Back", "p" + (page - 1)));
  if (start + size < options.length)
    nav.push(button("Next →", "p" + (page + 1)));
  if (nav.length) rows.push(nav);
  rows.push([button("Answer yourself", "chat"), button("Cancel", "cancel")]);
  const prompt =
    statuses.destination +
    "\n\n" +
    Array.from(job.call.text).slice(0, 280).join("");
  const content = {
    rich_message: literalArticle(prompt),
    reply_markup: { inline_keyboard: rows },
  };
  const prior = job.picker ?? (ownDialog(job.call) ? job.address : undefined);
  if (prior) {
    if (!("chat_id" in prior) || prior.chat_id !== job.call.actor) return false;
    await api("editMessageText", { ...prior, ...content });
  } else {
    if (page !== 0) return false;
    const sent = receipt.parse(
      await api("sendRichMessage", { ...privateTarget(job.call), ...content }),
    );
    if (sent.chat.type !== "private" || sent.chat.id !== job.call.actor)
      return false;
    job.picker = { chat_id: sent.chat.id, message_id: sent.message_id };
  }
  return true;
}

export async function closePinnedPicker(
  api: Api,
  job: RelayJob,
  status: Status,
) {
  if (job.picker?.chat_id === job.call.actor)
    await api("editMessageText", {
      ...job.picker,
      rich_message: literalArticle(statuses[status]),
      reply_markup: { inline_keyboard: [] },
    });
}

const click = z.object({
  id: z.string().min(1),
  data: z
    .string()
    .regex(/^bb:(chat|cancel|r[1-9]\d{0,5}|p\d{1,5}):[a-f0-9]{24}$/),
  from: z.object({ id: positive, is_bot: z.literal(false) }),
  inline_message_id: z.string().min(1).optional(),
  message: receipt
    .extend({
      from: z.object({ id: positive, is_bot: z.literal(true) }),
      date: positive,
      forward_origin: z.never().optional(),
      business_connection_id: z.never().optional(),
    })
    .optional(),
});
export function readClick(raw: unknown) {
  const data = click.safeParse(raw).data;
  if (!data) return;
  const [, choice, key] = data.data.split(":");
  const index = choice.startsWith("r")
    ? Number(choice.slice(1)) - 1
    : undefined;
  return {
    ...data,
    key,
    index,
    page: choice.startsWith("p") ? Number(choice.slice(1)) : undefined,
    choice: (index === undefined ? choice : "bb") as "bb" | "chat" | "cancel",
  };
}

export function matchesClick(
  c: NonNullable<ReturnType<typeof readClick>>,
  job: RelayJob,
  botId: number,
) {
  const { call } = job;
  const menu = ownDialog(call) ? job.address : job.picker;
  return (
    job.phase === "choice" &&
    job.expires > Date.now() &&
    job.id === c.key &&
    c.from.id === call.actor &&
    !!menu &&
    "chat_id" in menu &&
    menu.chat_id === call.actor &&
    !c.inline_message_id &&
    c.message?.from.id === botId &&
    c.message.message_id === menu.message_id &&
    c.message.chat.id === menu.chat_id &&
    c.message.chat.type === "private"
  );
}

export function projectArticle(text: string) {
  // A thread can ignore the formatting instruction. Keep its words intact.
  let parts = articles(text);
  if (parts[0]?.blocks[0]?.type !== "heading")
    parts = articles("# Result\n\n" + text);
  return parts.length === 1 ? parts[0] : undefined;
}

export function projectPreview(job: RelayJob, route: Route, article: Article) {
  const { call, address, watch } = job;
  if (
    call.self ||
    ownDialog(call) ||
    !watch?.turnId ||
    !watch.accepted ||
    !address ||
    (call.guest
      ? !("inline_message_id" in address)
      : !("chat_id" in address) ||
        call.chat >= 0 ||
        address.chat_id !== call.chat)
  )
    return;
  const place = call.kind === "private" ? "Guest dialog" : "Group";
  const name = call.peerLabel ? "“" + call.peerLabel + "”" : "no. " + call.chat;
  const destination =
    place +
    " " +
    name +
    " · message no. " +
    call.message +
    (call.topic ? " · topic no. " + call.topic : "") +
    "\nFrom BB · " +
    route.label;
  const preview = previewArticle(
    article,
    destination,
    call.guest ? undefined : messageLink(call),
  );
  if (!preview) return;
  const hash = digest(
    JSON.stringify([
      job.id,
      job.route,
      call.actor,
      call.chat,
      call.topic,
      call.message,
      address,
      watch.turnId,
      watch.accepted,
      preview,
      article,
    ]),
  );
  return {
    hash,
    rich_message: preview,
    reply_markup: {
      inline_keyboard: [
        [
          { text: "Answer in the chat", callback_data: "bb:post:" + job.id },
          { text: "Keep it private", callback_data: "bb:keep:" + job.id },
        ],
      ],
    },
  };
}

const reviewClick = click.extend({
  data: z.string().regex(/^bb:(post|keep):[a-f0-9]{24}$/),
});
export function readReview(raw: unknown) {
  const c = reviewClick.safeParse(raw).data;
  if (!c) return;
  const [, choice, key] = c.data.split(":");
  return { ...c, key, post: choice === "post" };
}

export function matchesReview(
  c: NonNullable<ReturnType<typeof readReview>>,
  job: RelayJob,
  botId: number,
) {
  return (
    job.phase === "review" &&
    !!job.review &&
    job.expires > Date.now() &&
    c.key === job.id &&
    !c.inline_message_id &&
    c.from.id === job.call.actor &&
    c.message?.chat.type === "private" &&
    c.message.chat.id === job.call.actor &&
    c.message.from.id === botId &&
    c.message.message_id === job.review.message
  );
}

// Pacing and serialization are per receiving account. Recheck permissions
// before every part, including after a long turn.
export function personalReplies(api: Api, signal: AbortSignal) {
  const tails = new Map<number, Promise<unknown>>();
  const next = new Map<number, number>();
  return async (
    call: Call,
    route: Route,
    text: string | NonNullable<ReturnType<typeof projectPreview>>,
    permitted: () => Promise<boolean>,
  ) => {
    const { actor } = call;
    const run = (tails.get(actor) ?? Promise.resolve()).then(async () => {
      const source = messageLink(call);
      const header =
        "From BB · " +
        route.label.replace(/([\\[\]*_~'<>])/g, "\\$1") +
        (source ? " · [Original message](" + source + ")" : "");
      const pages =
        typeof text === "string"
          ? articles(header + "\n\n" + text)
          : [text.rich_message];
      for (const rich_message of pages) {
        const ms = (next.get(actor) ?? 0) - Date.now();
        if (ms > 0) await sleep(ms, undefined, { signal });
        const sent = receipt.parse(
          await floodWait(signal, async () => {
            if (!(await permitted())) throw Error("Telegram grant expired");
            signal.throwIfAborted();
            next.set(actor, Date.now() + 1000);
            return api("sendRichMessage", {
              ...privateTarget(call),
              rich_message,
              ...(typeof text !== "string" && {
                reply_markup: text.reply_markup,
              }),
            });
          }),
        );
        if (sent.chat.id !== actor || sent.chat.type !== "private")
          throw Error("Unexpected private recipient");
        if (typeof text !== "string") return sent.message_id;
      }
    });
    const tail = run.catch(() => {});
    tails.set(actor, tail);
    try {
      return await run;
    } finally {
      if (tails.get(actor) === tail) tails.delete(actor);
    }
  };
}
