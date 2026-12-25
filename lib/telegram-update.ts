import { z } from "zod";
import { welcome } from "./linked-accounts.ts";
import type { chatKey } from "./telegram-chats.ts";
import { articleText, linkedText, webLink } from "./telegram-format.ts";
import { attachment } from "./telegram-media.ts";
import { describeReply } from "./telegram-project-reply.ts";
import { callSchema, type Binding, type Call } from "./telegram-routes.ts";
import { voice } from "./voice.ts";

const positive = z.number().int().positive();
const user = z.object({
  id: positive,
  is_bot: z.boolean(),
  username: z.string().optional(),
});
const marks = z.array(
  z.object({
    type: z.string(),
    offset: z.number().int(),
    length: positive,
    url: z.string().optional(),
    user: user.optional(),
  }),
);
const quoted = z.object({
  message_id: z.number().int(),
  chat: z.object({ id: z.int() }).optional(),
  from: user.optional(),
  forward_origin: z.unknown().optional(),
  forward_from: z.unknown().optional(),
  forward_from_chat: z.unknown().optional(),
  forward_date: z.unknown().optional(),
  sender_chat: z.unknown().optional(),
  is_automatic_forward: z.unknown().optional(),
  business_connection_id: z.unknown().optional(),
  is_from_offline: z.boolean().optional(),
  message_thread_id: positive.optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  entities: marks.optional(),
  caption_entities: marks.optional(),
  rich_message: z.object({ blocks: z.array(z.unknown()) }).optional(),
  voice: voice.optional(),
  sticker: z
    .object({
      set_name: z.string().optional(),
      file_id: z.string().optional(),
      file_size: z.int().nonnegative().optional(),
    })
    .optional(),
  photo: z.unknown().optional(),
  document: z.unknown().optional(),
  animation: z.unknown().optional(),
  audio: z.unknown().optional(),
  video: z.unknown().optional(),
  video_note: z.unknown().optional(),
  ephemeral_message_id: z.number().optional(),
  has_protected_content: z.boolean().optional(),
  via_bot: user.optional(),
});
export const incoming = quoted.extend({
  chat: z.object({
    id: z.number().int(),
    type: z.enum(["private", "group", "supergroup"]),
    title: z.string().optional(),
    first_name: z.string().optional(),
    last_name: z.string().optional(),
    username: z.string().optional(),
    has_protected_content: z.boolean().optional(),
  }),
  date: positive,
  is_topic_message: z.boolean().optional(),
  media_group_id: z.string().optional(),
  guest_query_id: z.string().min(1).optional(),
  reply_to_message: quoted.optional(),
  // A reply to a message from another chat. Telegram adds the selected text.
  external_reply: z.object({ origin: z.unknown() }).optional(),
  quote: z
    .object({
      text: z.string(),
      entities: marks.optional(),
      is_manual: z.boolean().optional(),
    })
    .optional(),
  sender_chat: z.never().optional(),
  business_connection_id: z.never().optional(),
  forward_origin: z.never().optional(),
  forward_from: z.never().optional(),
  forward_from_chat: z.never().optional(),
  forward_date: z.never().optional(),
  via_bot: z.never().optional(),
  ephemeral_message_id: z.never().optional(),
  is_automatic_forward: z.never().optional(),
});
export const updateSchema = z.object({
  update_id: z.number().int().nonnegative(),
  my_chat_member: z.unknown().optional(),
  message: z.unknown().optional(),
  guest_message: z.unknown().optional(),
  edited_message: z.unknown().optional(),
  business_connection: z.unknown().optional(),
  business_message: z.unknown().optional(),
  edited_business_message: z.unknown().optional(),
  deleted_business_messages: z.unknown().optional(),
  callback_query: z.unknown().optional(),
});
export type Update = z.infer<typeof updateSchema>;
type Message = z.infer<typeof incoming>;
type Quoted = z.infer<typeof quoted>;

export type Identity = Binding & {
  username: string;
  // Whether the agent may take files.
  files?: boolean;
  linked?: { id: number; since: number };
};
type Target =
  | { guest: string }
  | {
      chat_id: number;
      message_thread_id?: number;
      protect_content?: true;
      reply_parameters?: { message_id: number };
    };
export type Reading =
  | { call: Call }
  | { target: Target; say: string }
  | { target: Target; fresh: Parameters<typeof chatKey>[0] };

export const accountCommand =
  /^\/(?:join|link|accounts|unlink)(?:@\w+)?(?:\s|$)/i;
const containsInvite = /(?:^|\s)\/join(?:@\w+)?(?:\s|$)/i;
// Pairing codes and invitations never become part of a request.
const reserved = (text: string) =>
  accountCommand.test(text.trim()) || containsInvite.test(text);

export const personalTarget = (owner: number) => ({
  chat_id: owner,
  protect_content: true as const,
});

// Only fresh, original messages of the owner or a linked account count.
function original(update: Update, bot: Identity, now: number) {
  const guest = update.guest_message !== undefined;
  if (
    (guest && update.message !== undefined) ||
    update.edited_message !== undefined ||
    update.business_message !== undefined ||
    update.callback_query !== undefined
  )
    return;
  const raw = guest ? update.guest_message : update.message;
  const m = incoming.safeParse(raw).data;
  if (
    !m?.from ||
    m.from.is_bot ||
    m.has_protected_content ||
    m.chat.has_protected_content ||
    m.is_from_offline ||
    m.message_id <= 0 ||
    m.date < bot.pairedAt ||
    now - m.date > 300 ||
    m.date > now + 60 ||
    guest !== !!m.guest_query_id
  )
    return;
  const actor = m.from.id;
  // The moment of its /join, which also identifies this grant.
  const linked =
    actor !== bot.ownerId &&
    bot.linked?.id === actor &&
    m.date >= bot.linked.since
      ? bot.linked.since
      : undefined;
  if (actor !== bot.ownerId && !linked) return;
  const dm = !guest && m.chat.type === "private";
  if (dm && m.chat.id !== actor) return;
  return { m, raw: raw as Record<string, unknown>, dm, guest, actor, linked };
}

const literal = ["code", "pre", "blockquote", "expandable_blockquote"];

// A handle inside code, a quote or a link is a mention of the name, not a call.
function mentions(m: Message) {
  const text = m.text ?? m.caption ?? "";
  const entities = m.entities ?? m.caption_entities ?? [];
  return entities
    .filter(
      (e) =>
        ["mention", "text_mention"].includes(e.type) &&
        e.offset >= 0 &&
        !entities.some(
          (o) =>
            [...literal, "text_link", "url"].includes(o.type) &&
            o.offset < e.offset + e.length &&
            o.offset + o.length > e.offset,
        ),
    )
    .map((e) => ({ ...e, name: text.slice(e.offset, e.offset + e.length) }));
}
const tag = (m: Message, username: string) =>
  mentions(m).find(
    (e) =>
      e.type === "mention" &&
      e.name.toLowerCase() === "@" + username.toLowerCase(),
  );

// Whom the owner names in this message. Never taken from a quoted text.
function people(m: Message, bot: Identity, reply?: Quoted) {
  const author =
    reply && !reply.sender_chat && !forwarded(reply) ? reply.from : undefined;
  const found = [
    ...(author ? [{ name: "reply", user: author }] : []),
    ...mentions(m).map(({ name, type, user }) => ({
      name,
      user:
        type === "mention" &&
        name.slice(1).toLowerCase() === author?.username?.toLowerCase()
          ? author
          : user,
    })),
  ].filter(
    ({ name, user }) =>
      name.length <= 150 &&
      (user
        ? !user.is_bot && user.id !== bot.ownerId
        : /^@[a-z]\w{3,31}$/i.test(name) &&
          name.slice(1).toLowerCase() !== bot.username.toLowerCase()),
  );
  if (found.length)
    return found
      .slice(0, 10)
      .map(({ name, user }) => ({ name, ...(user && { id: user.id }) }));
}

// The owner's own words. Someone else's text inside a quote block keeps its
// marks, so the agent can tell it from the request.
function ownText(m: Message, mention: ReturnType<typeof tag>) {
  let text = m.text ?? m.caption;
  if (text === undefined) return m.rich_message ? content(m) : "";
  const entities = m.entities ?? m.caption_entities ?? [];
  if (mention)
    text =
      text.slice(0, mention.offset) +
      " ".repeat(mention.length) +
      text.slice(mention.offset + mention.length);
  const edits = entities
    .flatMap((e) =>
      e.offset < 0
        ? []
        : e.type === "text_link" && e.url && webLink(e.url)
          ? [{ at: e.offset + e.length, add: " (" + e.url + ")" }]
          : e.type.endsWith("blockquote")
            ? [
                { at: e.offset, add: "> " },
                ...[
                  ...text!.slice(e.offset, e.offset + e.length).matchAll(/\n/g),
                ].map((line) => ({ at: e.offset + line.index + 1, add: "> " })),
              ]
            : [],
    )
    .sort((a, b) => b.at - a.at);
  for (const { at, add } of edits)
    text = text.slice(0, at) + add + text.slice(at);
  return text
    .trim()
    .replace(/^[,:]\s*/, "")
    .replace(/\t/g, " ");
}

function content(m: Quoted) {
  if (m.rich_message) return articleText(m.rich_message);
  return linkedText(
    m.text ?? m.caption ?? "",
    m.entities ?? m.caption_entities,
  ).trim();
}

const forwarded = (m: Quoted) =>
  !!(
    m.forward_origin ||
    m.forward_from ||
    m.forward_from_chat ||
    m.forward_date
  );

// In a forum every message implicitly answers the first one of its topic.
function topicRoot(m: Message) {
  return (
    !!m.is_topic_message &&
    !m.quote?.is_manual &&
    (!m.message_thread_id ||
      m.reply_to_message?.message_id === m.message_thread_id)
  );
}
// A direct reply to the bot in a group needs no tag.
function follows(m: Message, bot: Identity) {
  const reply = topicRoot(m) ? undefined : answered(m);
  return reply?.from?.id === bot.botId && !forwarded(reply);
}
const chatTitle = ({ chat }: Message) =>
  (
    chat.title ??
    [chat.first_name, chat.last_name, chat.username && "@" + chat.username]
      .filter(Boolean)
      .join(" ")
  )
    .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ")
    .trim()
    .slice(0, 240);
function answered(m: Message) {
  const r = m.reply_to_message;
  if (
    !r ||
    r.message_id <= 0 ||
    r.message_id === m.message_id ||
    r.has_protected_content ||
    r.ephemeral_message_id !== undefined ||
    (r.chat && r.chat.id !== m.chat.id)
  )
    return;
  return r;
}

// Everything the owner pointed at: a file in the message, the message it
// answers, or a fragment selected in another chat.
function selection(m: Message, raw: Record<string, unknown>, files: boolean) {
  const own = m.voice && !m.caption?.trim() ? undefined : attachment(m);
  const direct = files ? own : undefined;
  const reply = topicRoot(m) ? undefined : answered(m);
  const outside = m.external_reply;
  const pointed = !!outside || (!topicRoot(m) && !!m.reply_to_message);
  let quote = m.quote
    ? linkedText(m.quote.text, m.quote.entities).trim()
    : reply
      ? content(reply)
      : "";
  if (reserved(quote)) quote = "";
  const theirs = reply && !direct && !m.quote ? attachment(reply) : undefined;
  const file = direct ?? (files ? theirs : undefined);
  if (!direct && !pointed) return { own };
  const unavailable =
    !!(theirs && !file) || (!file && !quote) || quote.length > 65536;
  return {
    own,
    quote: unavailable ? undefined : quote || undefined,
    projectReply: {
      ...(direct
        ? {
            ...describeReply(raw, false, direct),
            attached: true as const,
            source: undefined,
          }
        : outside
          ? describeReply({ forward_origin: outside.origin }, true)
          : describeReply(raw.reply_to_message, forwarded(reply ?? m), file)),
      ...(unavailable && { unavailable: true }),
    },
  };
}

// A message of an additional account for the owner to read, whatever the bot
// does with it. A one-use pairing code is not repeated.
export function linkedMessage(update: Update, bot: Identity, now: number) {
  const source = original(update, bot, now);
  if (!source?.linked) return;
  const { m, dm, guest, actor, linked } = source;
  if (!dm && !guest && !tag(m, bot.username) && !follows(m, bot)) return;
  const typed = (m.text ?? m.caption ?? "")
    .replace(/\b[0-9a-f]{32}\b/giu, "[code]")
    .trim();
  // Captionless items of an album arrive as separate messages.
  if (!typed && m.media_group_id) return;
  const media = m.photo
    ? "picture"
    : m.voice
      ? "voice message"
      : m.sticker
        ? "sticker"
        : (m.document ?? m.animation ?? m.audio ?? m.video ?? m.video_note)
          ? "file"
          : undefined;
  if (!typed && !media) return;
  return {
    call: {
      actor,
      linked,
      chat: m.chat.id,
      kind: m.chat.type,
      topic: m.is_topic_message ? m.message_thread_id : undefined,
      message: m.message_id,
      guest: m.guest_query_id,
      peerLabel: dm ? undefined : chatTitle(m) || undefined,
    },
    words: [typed, media && "[" + media + "]"].filter(Boolean).join(" "),
  };
}

const hello =
  "I am here. Write a question or mention me in a group. /new starts the conversation over.";

// One reading of one update. Either a request for the queue, or a fixed
// answer that needs no agent. Everything else is not addressed to the bot.
export function readUpdate(
  update: Update,
  bot: Identity,
  now: number,
): Reading | undefined {
  const source = original(update, bot, now);
  if (!source) return;
  const { m, raw, dm, guest, actor, linked } = source;
  const typed = m.text ?? m.caption ?? "";
  if (reserved(typed)) return;
  const topic = m.is_topic_message ? m.message_thread_id : undefined;
  const target: Target = guest
    ? { guest: m.guest_query_id! }
    : {
        chat_id: m.chat.id,
        message_thread_id: topic,
        reply_parameters: { message_id: m.message_id },
      };
  const say = (text: string) => ({ target, say: text });
  const mention = tag(m, bot.username);
  const reply = topicRoot(m) ? undefined : answered(m);
  const follow = !dm && !guest && !mention && follows(m, bot);
  if (!dm && !mention && !follow)
    return guest
      ? say("Mention me as @" + bot.username + " in the message.")
      : undefined;
  if (linked && guest)
    return say(
      "I answer this account in a direct chat and in groups I am a member of.",
    );
  let text = ownText(m, mention);
  if (reserved(text)) return;
  const base = {
    actor,
    chat: m.chat.id,
    kind: m.chat.type,
    topic,
    message: m.message_id,
    at: m.date,
    guest: guest ? m.guest_query_id : undefined,
  };
  const call = (rest: Partial<Call>): Reading | undefined => {
    const parsed = callSchema.safeParse({ ...base, ...rest }).data;
    return parsed && { call: parsed };
  };

  const command = /^\/(\w+)(?:@(\w+))?(?=\s|$)/u.exec(text);
  const name =
    command &&
    (!command[2] || command[2].toLowerCase() === bot.username.toLowerCase())
      ? command[1].toLowerCase()
      : undefined;
  if (name === "new")
    return { target, fresh: { actor, chat: m.chat.id, topic, linked } };
  if (command && !dm) return;
  if (command && (linked || name !== "bb")) {
    if (!name) return;
    if (name === "start") return say(linked ? welcome : hello);
    if (name === "ping")
      return say("I am here. In chats I answer only when you call me.");
    if (linked) return say("This account only has /new and /ping.");
    return say(
      "I do not know this command. There are /new, /bb, /link and /ping.",
    );
  }

  const picked = selection(m, raw, !!bot.files);
  const spoken = m.voice && !m.caption?.trim() && !guest ? m.voice : undefined;
  // Captionless items of an album arrive as separate messages.
  if (picked.own && !text && m.media_group_id) return;
  if (picked.own && !bot.files) return say("Attachments are turned off.");
  const file = picked.own ?? picked.projectReply?.file;
  if (linked && (spoken || (file && file.kind !== "photo")))
    return say("From this account I only read text and pictures.");
  if (command) {
    text = text.slice(command[0].length).trim();
  } else if (spoken) text = "Voice message";
  else if (!text && picked.own)
    text = "Briefly describe what is in the attachment.";
  else if (!text && picked.projectReply) text = "Answer this message.";
  if (!text && !command) return;
  const peerLabel = dm ? undefined : chatTitle(m);
  return call({
    ...(peerLabel && { peerLabel }),
    ...(command && { manual: text ? "pick" : "list" }),
    ...(linked && { linked }),
    ...((linked || follow) && { self: true }),
    ...(spoken && { voice: spoken }),
    text: text || "/bb",
    quote: picked.quote,
    projectReply: picked.projectReply,
    people: linked ? undefined : people(m, bot, reply),
    ...(!dm &&
      !guest &&
      !linked &&
      reply?.from?.id === bot.botId &&
      !forwarded(reply) && {
        replied: reply.message_id,
        ...(attachment(reply) && { caption: reply.caption ?? "" }),
      }),
  });
}
