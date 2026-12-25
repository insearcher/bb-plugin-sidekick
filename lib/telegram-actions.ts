import { randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { Notice, Unsure } from "../messages.ts";
import {
  materialArticles,
  materialFormats,
  type Article,
  type MaterialFormat,
} from "./telegram-articles.ts";
import { avatarImage, changePhoto } from "./telegram-avatar.ts";
import { hideInternal, pagesIn, chatKey } from "./telegram-chats.ts";
import type { Coordinator } from "./telegram-coordinator.ts";
import { telegramDatabase } from "./telegram-db.ts";
import { clip, literalArticle } from "./telegram-format.ts";
import {
  groupName,
  groupNames,
  publicationGroups,
  type PublicationGroup,
} from "./telegram-publication-groups.ts";
import {
  BotError,
  directMessages,
  type Api,
} from "./telegram-relay-messages.ts";
import { captionLimit, plainText } from "./telegram-reply.ts";
import {
  digest,
  messageLink,
  ownDialog,
  type Call,
  type Binding,
} from "./telegram-routes.ts";
import { turnInput } from "./telegram-turn.ts";

const hour = 3600_000;
const cardLife = 24 * hour;
// Telegram deletes only messages younger than 48 hours.
const undoLife = { post: 47 * hour, edit: 7 * 24 * hour, avatar: 0 };
const recordLife = 8 * 24 * hour;
const maxSent = 5000;
const maxPerMessage = 5;
const maxCards = { thread: 5, all: 20 };

const positive = z.int().positive();
// The text under the bot's own picture or file is plain and is edited by a
// separate method.
const storedFormat = z.enum([...materialFormats, "caption"]);
type Format = z.infer<typeof storedFormat>;
const actionSchema = z.object({
  kind: z.enum(["post", "edit", "avatar"]),
  chat: z.int().negative(),
  type: z.enum(["group", "supergroup"]),
  title: z.string(),
  topic: positive.optional(),
  text: z.string().optional(),
  format: storedFormat.optional(),
  message: positive.optional(),
  // What the agent had read. A different current text needs a new proposal.
  base: z.string().optional(),
  // The exact previous content, kept only for the Undo button.
  before: z
    .object({
      text: z.string(),
      format: storedFormat,
      article: z.unknown().optional(),
    })
    .optional(),
  // The BB thread that waits for the owner's answer.
  thread: z.string().optional(),
  // The message with buttons in the owner's dialog.
  card: positive.optional(),
});
type Action = z.infer<typeof actionSchema>;
type State =
  | "ask"
  | "applying"
  | "done"
  | "undoing"
  | "undone"
  | "declined"
  | "expired"
  | "failed"
  | "unknown";
type Row = { id: string; created: number; state: State; action: Action };
type Sent = {
  id: number;
  chat: number;
  message: number;
  created: number;
  title: string;
  link: string | null;
  text: string;
  format: Format;
};

// The owner's own Telegram message that the running turn answers.
export type Acting = { id: string; call: Call };
export type Source = {
  threadId?: string;
  signal?: AbortSignal;
  // A thread id from the command line proves nothing. It always needs a card.
  tool: boolean;
  access: () => Promise<{ label: string; open: boolean }>;
};
type Who = {
  threadId: string;
  job?: Acting;
  label: string;
  // Names and texts of other chats stay out of shared conversations.
  open: boolean;
  chat?: number;
};

const unsafe =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const receipt = z.object({
  chat: z.object({ id: z.int(), type: z.string() }),
  message_id: positive,
  from: z.object({ id: z.int(), is_bot: z.boolean() }).optional(),
  sender_chat: z.object({ id: z.int() }).optional(),
});
// Two days later Telegram no longer describes the message behind a button.
// Its number in the owner's own dialog is still enough to recognize it.
const press = z.object({
  id: z.string().min(1),
  data: z.string().regex(/^kb:(?:yes|no|undo):[a-f0-9]{24}$/),
  from: z.object({ id: positive }),
  inline_message_id: z.string().optional(),
  message: z
    .object({
      message_id: z.int(),
      chat: z.object({ id: z.int(), type: z.string() }),
    })
    .optional(),
});

export const actionError = (e: unknown) =>
  e instanceof Notice
    ? e.message
    : "The Telegram action did not work. Check bb sidekick status.";

function onePage(text: string, format: MaterialFormat): Article {
  if (!text.trim() || unsafe.test(text))
    throw new Notice(
      "The text must not be empty or contain control characters.",
    );
  const pages = materialArticles(text, format);
  if (pages.length !== 1)
    throw new Notice(
      "The text does not fit into one Telegram message. Shorten it. Nothing was sent.",
    );
  return pages[0];
}

function captionOf(text: string) {
  if (!text.trim() || unsafe.test(text))
    throw new Notice(
      "The text must not be empty or contain control characters.",
    );
  const caption = plainText(materialArticles(text, "reply")).trim();
  if (!caption) throw new Notice("The caption must not be empty.");
  if (Array.from(caption).length > captionLimit)
    throw new Notice(
      "The caption of a picture or file holds up to " +
        captionLimit +
        " characters. Shorten it. Nothing was changed.",
    );
  return caption;
}

// Group titles come from Telegram. Keep them literal.
function line(text: string, link?: { text: string; url: string }): Article {
  return {
    blocks: [
      {
        type: "paragraph",
        text: link ? [text + " ", { type: "url", ...link }] : text,
      },
    ],
    skip_entity_detection: true,
  };
}
const rejected = (e: unknown) =>
  e instanceof BotError &&
  e.reason !== "unconfirmed" &&
  e.code >= 400 &&
  e.code < 500;

function store(bb: BbPluginApi) {
  const db = telegramDatabase(bb);
  const actions = {
    add: db.prepare(
      "INSERT INTO telegram_actions(id,created,state,source,payload,photo) VALUES(?,?,?,?,?,?)",
    ),
    get: db.prepare(
      "SELECT id,created,state,payload FROM telegram_actions WHERE id=?",
    ),
    photo: db.prepare("SELECT photo FROM telegram_actions WHERE id=?"),
    move: db.prepare(
      "UPDATE telegram_actions SET state=? WHERE id=? AND state=?",
    ),
    save: db.prepare(
      "UPDATE telegram_actions SET state=?, payload=?, photo=CASE WHEN ?='ask' THEN photo END WHERE id=?",
    ),
    same: db.prepare(
      "SELECT state FROM telegram_actions WHERE source=? ORDER BY rowid DESC LIMIT 1",
    ),
    count: db.prepare(
      "SELECT count(*) AS n FROM telegram_actions WHERE source LIKE ? AND state LIKE ?",
    ),
    in: db.prepare(
      "SELECT id,created,state,payload FROM telegram_actions WHERE state=?",
    ),
    purge: db.prepare("DELETE FROM telegram_actions WHERE created<?"),
  };
  const sent = {
    save: db.prepare(
      "INSERT INTO telegram_sent(chat,message,created,title,link,text,format) VALUES(?,?,?,?,?,?,?) ON CONFLICT(chat,message) DO UPDATE SET title=excluded.title, text=excluded.text, format=excluded.format",
    ),
    trim: db.prepare(
      "DELETE FROM telegram_sent WHERE id <= (SELECT max(id) FROM telegram_sent) - ?",
    ),
    at: db.prepare("SELECT * FROM telegram_sent WHERE chat=? AND message=?"),
    id: db.prepare("SELECT * FROM telegram_sent WHERE id=?"),
    last: db.prepare(
      "SELECT * FROM telegram_sent WHERE ? IS NULL OR chat=? ORDER BY id DESC LIMIT 10",
    ),
    forget: db.prepare("DELETE FROM telegram_sent WHERE chat=? AND message=?"),
  };
  const row = (value: unknown): Row | undefined => {
    if (!value) return;
    const { payload, ...rest } = value as Omit<Row, "action"> & {
      payload: string;
    };
    return { ...rest, action: actionSchema.parse(JSON.parse(payload)) };
  };
  return {
    add(source: string, state: State, action: Action, photo?: Buffer) {
      const id = randomBytes(12).toString("hex");
      actions.add.run(
        id,
        Date.now(),
        state,
        source,
        JSON.stringify(action),
        photo ?? null,
      );
      return id;
    },
    get: (id: string) => row(actions.get.get(id)),
    photo: (id: string) =>
      (actions.photo.get(id) as { photo: Buffer | null } | undefined)?.photo ??
      undefined,
    move: (id: string, from: State, to: State) =>
      actions.move.run(to, id, from).changes === 1,
    save: (id: string, state: State, action: Action) =>
      void actions.save.run(state, JSON.stringify(action), state, id),
    same: (source: string) =>
      (actions.same.get(source) as { state: State } | undefined)?.state,
    count: (scope: string, state: State | "%") =>
      (actions.count.get(scope + "%", state) as { n: number }).n,
    in: (state: State) => actions.in.all(state).flatMap((x) => row(x) ?? []),
    purge: () => void actions.purge.run(Date.now() - recordLife),
    sent: {
      save(m: Omit<Sent, "id" | "created">) {
        sent.save.run(
          m.chat,
          m.message,
          Date.now(),
          m.title,
          m.link,
          m.text,
          m.format,
        );
        sent.trim.run(maxSent);
      },
      at: (chat: number, message: number) =>
        sent.at.get(chat, message) as Sent | undefined,
      id: (id: number) => sent.id.get(id) as Sent | undefined,
      last: (chat?: number) =>
        sent.last.all(chat ?? null, chat ?? null) as Sent[],
      forget: (chat: number, message: number) =>
        void sent.forget.run(chat, message),
    },
  };
}

// Posts, edits and group photos. A request the owner made in Telegram is
// carried out at once and can be undone from the owner's dialog. A request
// of any other BB thread waits there for the owner's Yes or No.
export type Actions = Awaited<ReturnType<typeof telegramActions>>;
export async function telegramActions(
  bb: BbPluginApi,
  p: Binding,
  api: Api,
  lifetime: AbortSignal,
  coordinator: Coordinator,
) {
  const { current, chats } = coordinator;
  const groups = await publicationGroups(bb, p, api);
  const db = store(bb);
  const { sent } = db;
  const writing = new Set<string>();
  let tail: Promise<unknown> = Promise.resolve();

  async function identify(source: Source, signal: AbortSignal): Promise<Who> {
    const { threadId } = source;
    if (!threadId) throw new Notice("This needs a BB thread to come from.");
    await current(signal);
    if (chats?.linked(threadId))
      throw new Notice(
        "Posts, edits and group pictures are not available from a linked account.",
      );
    const job = source.tool
      ? await coordinator.relay?.acting(threadId)
      : undefined;
    if (job) {
      const { call } = job;
      const dm = ownDialog(call);
      return {
        threadId,
        job,
        label: "",
        open: dm,
        chat: dm ? undefined : call.chat,
      };
    }
    // The owner can also write in the thread of a Telegram chat from BB.
    if (await chats?.live(threadId))
      return { threadId, label: "Telegram chat", open: false };
    return { threadId, ...(await source.access()) };
  }
  // Neither a lost right nor an outage gives access.
  const reach = (chat: number, signal: AbortSignal) =>
    groups.inspect(chat, signal).catch(() => {
      signal.throwIfAborted();
      return undefined;
    });
  const active = (signal?: AbortSignal) =>
    signal ? AbortSignal.any([signal, lifetime]) : lifetime;

  async function destination(
    who: Who,
    name: string | undefined,
    signal: AbortSignal,
  ): Promise<PublicationGroup> {
    if (!name) {
      const here = who.chat && who.chat < 0 && (await reach(who.chat, signal));
      if (here) return here;
      throw new Notice("Give the title of the group.");
    }
    const available = await groups.list(signal, name);
    const exact = available.filter((g) =>
      groupNames(g).includes(groupName(name)),
    );
    if (exact.length === 1) return exact[0];
    if (exact.length)
      throw new Notice(
        "Several groups have this title. Give the @name of the group.",
      );
    throw new Notice(
      "Found no group with this title where the owner is a member and the bot may write. " +
        (who.open && available.length
          ? "Available: " + available.map((g) => "“" + g.title + "”").join(", ")
          : "Give the exact title") +
        ". Nothing was sent.",
    );
  }

  // A link the bot has issued, a public link or a number from the list of
  // sent messages. Never fetch the address itself.
  async function locate(who: Who, value: string, signal: AbortSignal) {
    if (value.trim() === "reply") {
      const call = who.job?.call;
      if (call?.replied) {
        const { chat, replied, caption } = call;
        // A picture from before this version. The update itself has the text.
        if (caption !== undefined && !sent.at(chat, replied))
          answered(call, replied, caption, true);
        return { chat, message: replied };
      }
      throw new Notice(
        "The owner has not replied to a message of the bot. A link or a number is needed.",
      );
    }
    const number = /^#([1-9]\d{0,14})$/.exec(value.trim());
    if (number) {
      const row = sent.id(Number(number[1]));
      if (row && (who.open || row.chat === who.chat))
        return { chat: row.chat, message: row.message };
      throw new Notice(
        "There is no message with this number. Look at the list again.",
      );
    }
    const link =
      /^https:\/\/t\.me\/(?:c\/([1-9]\d{0,15})|([A-Za-z]\w{3,31}))\/(?:[1-9]\d{0,9}\/)?([1-9]\d{0,9})(?:\?\S*)?$/.exec(
        value.trim(),
      );
    const message = Number(link?.[3]);
    if (!link || message > 0x7fffffff)
      throw new Notice(
        "A link to a message of the bot or a number from the list of sent messages is needed.",
      );
    if (link[1]) return { chat: -1e12 - Number(link[1]), message };
    const name = groupName("@" + link[2]);
    const [group] = (await groups.list(signal, name)).filter((g) =>
      groupNames(g).includes(name),
    );
    if (!group)
      throw new Notice("The group behind this link is not available.");
    return { chat: group.chat, message };
  }

  // The text the bot has stored, or its message at the top of the pins.
  async function previous(chat: number, message: number, signal: AbortSignal) {
    const row = sent.at(chat, message);
    if (row)
      return {
        text: row.text,
        format: row.format,
        ...(row.format !== "caption" && {
          article: materialArticles(row.text, row.format)[0],
        }),
      };
    const pin = await groups.pinned(chat, signal).catch(() => undefined);
    if (pin?.message === message)
      return { text: pin.text, format: "reply" as const, article: pin.article };
  }

  const change = (
    chat: number,
    message: number,
    {
      text,
      format,
      article,
    }: { text: string; format: Format; article?: unknown },
  ) =>
    format === "caption"
      ? api("editMessageCaption", {
          chat_id: chat,
          message_id: message,
          caption: text,
        })
      : api("editMessageText", {
          chat_id: chat,
          message_id: message,
          rich_message: article,
        });

  // One write per call. Without a receipt the outcome stays open: nothing is
  // repeated, and the owner is told to look at the group.
  async function write(
    action: Action,
    photo: Buffer | undefined,
    signal: AbortSignal,
  ): Promise<Action> {
    await current(signal);
    const { kind, chat, message } = action;
    if (kind === "avatar") {
      if (!photo) throw new Notice("The picture was not kept. Start over.");
      const target = await groups.avatarTarget(signal, chat);
      signal.throwIfAborted();
      await changePhoto(api, target, photo);
      return action;
    }
    const text = action.text!;
    const format = action.format!;
    const group = await reach(chat, signal);
    if (!group)
      throw new Notice(
        "Could not confirm access to the group “" +
          action.title +
          "”. Nothing was sent.",
      );
    const before =
      kind === "edit" ? await previous(chat, message!, signal) : undefined;
    if (action.base !== undefined && before && before.text !== action.base)
      throw new Notice(
        "The message has changed since the proposal. Read the new text and propose the edit again.",
      );
    const article = format === "caption" ? undefined : onePage(text, format);
    signal.throwIfAborted();
    let id = message;
    try {
      const m = receipt.parse(
        await (kind === "edit"
          ? change(chat, message!, { text, format, article })
          : api("sendRichMessage", {
              chat_id: chat,
              ...(action.topic && { message_thread_id: action.topic }),
              rich_message: article,
            })),
      );
      if (
        m.chat.id !== chat ||
        m.chat.type !== group.kind ||
        (kind === "edit" && m.message_id !== message) ||
        (m.sender_chat
          ? !group.anonymous || m.sender_chat.id !== chat
          : m.from?.id !== p.botId)
      )
        throw Error("Unexpected receipt");
      id = m.message_id;
    } catch (e) {
      if (e instanceof BotError && e.unchanged)
        throw new Notice("The message already looks exactly like this.");
      if (rejected(e))
        throw new Notice(
          kind === "edit"
            ? "Telegram refused the edit. Check that this is a message of the bot." +
                (format === "caption"
                  ? ""
                  : " If it is a picture or a file, the owner has to reply to that very message and repeat the request.")
            : "Telegram refused the post. Nothing was sent.",
        );
      throw new Unsure(
        "Telegram did not confirm the result. Check the group “" +
          action.title +
          "”. It will not be repeated.",
      );
    }
    keep(group, id!, text, format, action.topic);
    return { ...action, message: id, ...(before && { before }) };
  }
  function keep(
    group: { chat: number; kind: Call["kind"]; title: string },
    message: number,
    text: string,
    format: Format,
    topic?: number,
  ) {
    const { chat, title, kind } = group;
    const link = messageLink({ kind, chat, topic, message }) ?? null;
    sent.save({ chat, message, title, link, text, format });
  }
  // The bot's own answers in groups can be corrected later as well.
  function answered(
    call: Call,
    message: number,
    text: string,
    caption = false,
  ) {
    if (
      call.chat >= 0 ||
      call.guest ||
      (!caption && materialArticles(text, "reply").length !== 1)
    )
      return;
    keep(
      {
        chat: call.chat,
        kind: call.kind,
        title: call.peerLabel ?? "Group",
      },
      message,
      text,
      caption ? "caption" : "reply",
      call.topic,
    );
  }
  const linkOf = (a: Action) =>
    a.message &&
    messageLink({
      kind: a.type,
      chat: a.chat,
      topic: a.topic,
      message: a.message,
    });

  async function revert(action: Action, signal: AbortSignal) {
    await current(signal);
    const { chat, message, kind, before } = action;
    signal.throwIfAborted();
    try {
      if (kind === "post") {
        const done = await api("deleteMessage", {
          chat_id: chat,
          message_id: message,
        });
        if (done !== true) throw Error("Unexpected receipt");
        sent.forget(chat, message!);
        return "Deleted the message from the group “" + action.title + "”.";
      }
      if (!before || sent.at(chat, message!)?.text !== action.text)
        throw new Notice(
          "The message in the group “" +
            action.title +
            "” has been changed again since then. The earlier text cannot be restored.",
        );
      const m = receipt.parse(await change(chat, message!, before));
      if (m.chat.id !== chat || m.message_id !== message)
        throw Error("Unexpected receipt");
      keep(
        { chat, kind: action.type, title: action.title },
        message!,
        before.text,
        before.format,
        action.topic,
      );
      return "Restored the earlier text in the group “" + action.title + "”.";
    } catch (e) {
      if (e instanceof Notice) throw e;
      if (rejected(e))
        throw new Notice(
          "Telegram did not allow the undo. Check the group “" +
            action.title +
            "”.",
        );
      throw new Unsure(
        "Telegram did not confirm the undo. Check the group “" +
          action.title +
          "”. It will not be repeated.",
      );
    }
  }

  const dm = directMessages(api, p.ownerId, lifetime);
  const keyboard = (id: string, ...buttons: [string, string][]) => ({
    inline_keyboard: buttons.length
      ? [
          buttons.map(([text, choice]) => ({
            text,
            callback_data: "kb:" + choice + ":" + id,
          })),
        ]
      : [],
  });
  const undoable = ({ kind, before }: Action) =>
    kind === "post" || (kind === "edit" && !!before);
  function summary(action: Action) {
    const place = "“" + action.title + "”";
    return action.kind === "post"
      ? "Published in the group " + place + "."
      : action.kind === "edit"
        ? "The message in the group " +
          place +
          " has been edited." +
          (action.before
            ? ""
            : " I do not have the earlier text, so it cannot be restored.")
        : "The picture of the group " + place + " has been changed.";
  }
  // The final state of a card, or a new notice after a direct action.
  async function show(id: string, action: Action, text: string, undo = false) {
    const url = linkOf(action);
    const body = {
      rich_message: line(text, url ? { text: "Open", url } : undefined),
      reply_markup: keyboard(
        id,
        ...(undo ? [["Undo", "undo"] as [string, string]] : []),
      ),
    };
    if (action.card) {
      await dm("editMessageText", { message_id: action.card, ...body });
      return action.card;
    }
    return dm("sendRichMessage", body);
  }

  // Write an accepted action and report it in the owner's dialog.
  async function carry(
    id: string,
    action: Action,
    photo: Buffer | undefined,
    signal: AbortSignal,
  ) {
    const object =
      action.kind === "post"
        ? id
        : [action.chat, action.message ?? "photo"].join("/");
    let result = action;
    let text: string;
    let state: State = "done";
    let error: unknown;
    try {
      if (writing.has(object))
        throw new Notice(
          "This is being changed right now. Try again a little later.",
        );
      writing.add(object);
      try {
        result = await write(action, photo, signal);
      } finally {
        writing.delete(object);
      }
      text = summary(result);
    } catch (e) {
      // The next start reports an action interrupted by a restart.
      lifetime.throwIfAborted();
      error = e;
      text = actionError(e);
      state = e instanceof Unsure ? "unknown" : "failed";
    }
    db.save(id, state, result);
    if (!error || result.card) {
      const card = await show(
        id,
        result,
        text,
        state === "done" && undoable(result),
      ).catch(() => undefined);
      if (card && !result.card) {
        result.card = card;
        db.save(id, state, result);
      }
    }
    if (error) throw error;
    return { text, action: result };
  }

  async function act(
    who: Who,
    action: Action,
    signal: AbortSignal,
    photo?: Buffer,
  ) {
    const content = digest(
      JSON.stringify([
        action.kind,
        action.chat,
        action.message,
        action.format,
        action.text ?? digest(photo!.toString("base64")),
      ]),
    );
    if (who.job) {
      if (action.text && hideInternal(action.text) !== action.text)
        throw new Notice(
          "The text contains a key, an identifier or an internal path of BB. Remove it. Nothing was sent.",
        );
      const scope = "tg:" + who.job.id + ":";
      if (db.same(scope + content))
        throw new Notice(
          "This action has already been carried out for this request.",
        );
      if (db.count(scope, "%") >= maxPerMessage)
        throw new Notice(
          "One message allows up to " + maxPerMessage + " actions.",
        );
      signal.throwIfAborted();
      const id = db.add(scope + content, "applying", action);
      const done = await carry(id, action, photo, lifetime);
      const url = linkOf(done.action);
      if (url)
        chats?.remember(chatKey(who.job.call), who.threadId, pagesIn(url));
      return [
        done.text,
        url && "Link: " + url,
        !done.action.card
          ? "The notice to the owner was not delivered."
          : undoable(done.action)
            ? "The owner has received an Undo button."
            : "",
      ]
        .filter(Boolean)
        .join(" ");
    }
    const scope = "bb:" + who.threadId + ":";
    if (["ask", "applying"].includes(db.same(scope + content) ?? ""))
      throw new Notice(
        "The same card is already waiting for the owner. End your turn.",
      );
    if (
      db.count(scope, "ask") >= maxCards.thread ||
      db.count("bb:", "ask") >= maxCards.all
    )
      throw new Notice(
        "Too many cards are waiting for the owner. Wait for the decisions.",
      );
    signal.throwIfAborted();
    action.thread = who.threadId;
    const id = db.add(scope + content, "ask", action, photo);
    // Keep the preview next to its own question.
    const asked = tail.then(() => ask(id, action, who.label, photo));
    tail = asked.catch(() => {});
    try {
      await asked;
    } catch {
      db.save(id, "failed", action);
      throw new Notice(
        "Could not show the card to the owner. Nothing was published.",
      );
    }
    return "The owner sees the exact result with Yes and No buttons in the dialog with the bot. Nothing is published yet. End your turn, the decision will come to this thread as a separate message.";
  }

  async function ask(
    id: string,
    action: Action,
    label: string,
    photo?: Buffer,
  ) {
    const preview = photo
      ? await dm("sendPhoto", {
          result: new File([new Uint8Array(photo)], "avatar.jpg", {
            type: "image/jpeg",
          }),
        })
      : await dm("sendRichMessage", {
          rich_message:
            action.format === "caption"
              ? literalArticle(action.text!)
              : onePage(action.text!, action.format!),
        });
    const url = action.kind === "edit" ? linkOf(action) : undefined;
    const question =
      action.kind === "post"
        ? "Publish this in the group “" + action.title + "”?"
        : action.kind === "edit"
          ? "Replace " +
            (action.format === "caption"
              ? "the caption of a picture or file"
              : "a message") +
            " of the bot with this in the group “" +
            action.title +
            "”?"
          : "Set this picture for the group “" + action.title + "”?";
    action.card = await dm("sendRichMessage", {
      reply_parameters: {
        message_id: preview,
        allow_sending_without_reply: true,
      },
      rich_message: line(
        question + "\nProposed by the BB thread “" + clip(label, 120) + "”.",
        url ? { text: "Current version", url } : undefined,
      ),
      reply_markup: keyboard(id, ["Yes", "yes"], ["No", "no"]),
    });
    db.save(id, "ask", action);
  }

  // The answer belongs to the thread that asked. It is a result, not a new
  // request, and a closed thread simply does not receive it.
  const tell = (action: Action, text: string) =>
    action.thread
      ? bb.sdk.threads
          .send({
            threadId: action.thread,
            mode: "queue-if-active",
            originPluginId: bb.pluginId,
            input: turnInput("Telegram · answer to a card\n" + text),
          })
          .then(
            () => {},
            () => {},
          )
      : undefined;

  async function settle(row: Row, choice: string) {
    const { id, action } = row;
    if (choice === "undo") {
      let text: string;
      let state: State = "undone";
      try {
        text = await revert(action, lifetime);
      } catch (e) {
        lifetime.throwIfAborted();
        text = actionError(e);
        state = e instanceof Unsure ? "unknown" : "failed";
      }
      const gone = state === "undone" && action.kind === "post";
      const { message, ...rest } = action;
      const after = gone ? rest : action;
      db.save(id, state, after);
      await show(id, after, text);
      return;
    }
    if (choice === "no") {
      const text =
        "Declined. Nothing changed in the group “" + action.title + "”.";
      db.save(id, "declined", action);
      await show(id, action, text).catch(() => {});
      return tell(
        action,
        "The owner answered No. Nothing was published, do not propose the same again.",
      );
    }
    const outcome = await carry(id, action, db.photo(id), lifetime).then(
      (done) => {
        const url = linkOf(done.action);
        return done.text + (url ? " Link: " + url : "");
      },
      (e) => {
        lifetime.throwIfAborted();
        return actionError(e);
      },
    );
    return tell(action, "The owner answered Yes. " + outcome);
  }

  return {
    observe: groups.observe,
    count: groups.count,
    waiting: () => db.count("bb:", "ask"),
    answered,
    async publish(
      source: Source,
      input: {
        text: string;
        format?: MaterialFormat;
        group?: string;
        edit?: string;
      },
    ) {
      const signal = active(source.signal);
      const who = await identify(source, signal);
      const { text, format = "article" } = input;
      if (input.edit === undefined) {
        onePage(text, format);
        const group = await destination(who, input.group?.trim(), signal);
        const { call } = who.job ?? {};
        return act(
          who,
          {
            kind: "post",
            chat: group.chat,
            type: group.kind,
            title: group.title,
            topic: call?.chat === group.chat ? call.topic : undefined,
            text,
            format,
          },
          signal,
        );
      }
      const { chat, message } = await locate(who, input.edit, signal);
      const group = await reach(chat, signal);
      if (!group)
        throw new Notice(
          "Could not confirm access to the group behind this link. Nothing was changed.",
        );
      const known = await previous(chat, message, signal);
      const caption = known?.format === "caption";
      if (!caption) onePage(text, format);
      return act(
        who,
        {
          kind: "edit",
          chat,
          message,
          type: group.kind,
          title: group.title,
          text: caption ? captionOf(text) : text,
          format: caption ? "caption" : format,
          base: known?.text,
        },
        signal,
      );
    },
    async avatar(source: Source, input: { group?: string; file?: string }) {
      const signal = active(source.signal);
      const who = await identify(source, signal);
      const name = input.group?.trim();
      const target = await groups.avatarTarget(
        signal,
        name || (await destination(who, name, signal)).chat,
      );
      const photo = await avatarImage(bb, who.threadId, input.file, signal);
      return act(
        who,
        {
          kind: "avatar",
          chat: target.id,
          type: target.type,
          title: target.title,
        },
        signal,
        photo,
      );
    },
    // What the bot has written in groups, to correct it later.
    async sent(source: Source, input: { group?: string; message?: string }) {
      const signal = active(source.signal);
      const who = await identify(source, signal);
      if (input.message) {
        const { chat, message } = await locate(who, input.message, signal);
        if (!(await reach(chat, signal)))
          throw new Notice("Could not confirm access to this group.");
        const known = await previous(chat, message, signal);
        if (!known)
          throw new Notice(
            "I do not have the text of this message. Ask the owner to send all of it.",
          );
        return (
          (known.format === "caption"
            ? "A picture or a file. Only the caption can change, plain text up to " +
              captionLimit +
              " characters"
            : "Format " + known.format) +
          "\n\n" +
          (known.text || "There is no caption.")
        );
      }
      if (!who.open && !who.chat)
        throw new Notice(
          "The list is not available here. A link to the message is needed.",
        );
      const chat =
        who.open && !input.group
          ? undefined
          : who.open
            ? (await destination(who, input.group, signal)).chat
            : who.chat;
      const rows = sent.last(chat);
      return rows.length
        ? rows
            .map(
              (m) =>
                "#" +
                m.id +
                " · “" +
                m.title +
                "” · " +
                new Date(m.created).toISOString().slice(0, 16) +
                " UTC" +
                (m.link ? " · " + m.link : "") +
                "\n" +
                (clip(m.text.replace(/\s+/gu, " "), 160) ||
                  "A picture or file without a caption"),
            )
            .join("\n\n")
        : "There are no saved messages. The bot only remembers what it has sent itself.";
    },
    // Save the decision before the Telegram cursor moves, act afterwards.
    click(raw: unknown) {
      const c = press.safeParse(raw).data;
      if (!c) return;
      const [, choice, id] = c.data.split(":");
      const row = db.get(id);
      const undo = choice === "undo";
      const accepted =
        !!row &&
        c.from.id === p.ownerId &&
        !c.inline_message_id &&
        c.message?.chat.type === "private" &&
        c.message.chat.id === p.ownerId &&
        c.message.message_id === row.action.card &&
        row.created + (undo ? undoLife[row.action.kind] : cardLife) >
          Date.now() &&
        db.move(
          id,
          undo ? "done" : "ask",
          undo ? "undoing" : choice === "yes" ? "applying" : "declined",
        );
      return async () => {
        await api("answerCallbackQuery", {
          callback_query_id: c.id,
          ...(!accepted && { text: "This button no longer works." }),
        }).catch(() => {});
        if (accepted) await settle(row, choice);
      };
    },
    // Close what a restart has interrupted and what the owner left open.
    async sweep(started = false) {
      const close = async ({ id, action }: Row, state: State, text: string) => {
        db.save(id, state, action);
        await show(id, action, text).catch(() => {});
      };
      if (started) {
        // Without a card there is nothing to answer.
        for (const { id, action } of db.in("ask"))
          if (!action.card) db.save(id, "failed", action);
        for (const row of [...db.in("applying"), ...db.in("undoing")])
          await close(
            row,
            "unknown",
            "A restart interrupted the work. Check the group “" +
              row.action.title +
              "”. It will not be repeated.",
          );
      }
      for (const row of db.in("ask"))
        if (row.created + cardLife <= Date.now())
          await close(
            row,
            "expired",
            "The time to answer is over. Nothing changed in the group “" +
              row.action.title +
              "”.",
          );
      db.purge();
    },
  };
}
