import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { telegramActions } from "../lib/telegram-actions.ts";
import { memory } from "../lib/telegram-connection.ts";
import { telegramCoordinator } from "../lib/telegram-coordinator.ts";
import { articleText } from "../lib/telegram-format.ts";

// Telegram, BB and the owner are simulated. The database, the group checks
// and the actions are real.
export const binding = { ownerId: 42, botId: 90015, pairedAt: 10 };
export const news = -1000000000300;
export const games = -1000000000400;
export const small = -500;
// The groups the bot is in, with their titles.
export const groups = [
  { chat: news, title: "Newsroom" },
  { chat: games, title: "Game Room" },
  { chat: small, title: "Test" },
];
const agent = {
  threadId: "thr_agent",
  projectId: "proj_personal",
  environmentId: "env_agent",
  hostId: "host_local",
};
export const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
export const pictures = {
  skip:
    !existsSync(new URL("../.venv/bin/python", import.meta.url)) &&
    "Install skills/sidekick-documents/scripts/requirements.txt in the plugin venv",
};
const bot = { id: binding.botId, is_bot: true };

export function telegram(known = groups) {
  const chats = new Map(
    known.map((g) => [
      g.chat,
      {
        id: g.chat,
        title: g.title,
        type: g.chat < -1e12 ? "supergroup" : "group",
        permissions: { can_send_messages: true },
        photo: { big_file_unique_id: "old" },
      },
    ]),
  );
  const flags = {
    role: "administrator",
    owner: "member",
    anonymous: false,
    botRight: true,
    ownerRight: true,
  };
  const calls = [];
  const writes = [];
  const dms = [];
  const answers = [];
  let id = 100;
  async function api(method, body) {
    calls.push({ method, body });
    const chat = chats.get(body.chat_id);
    if (method === "getChat") {
      if (!chat) throw { code: 403 };
      return structuredClone(chat);
    }
    if (method === "getChatMember") {
      const own = body.user_id === binding.botId;
      return {
        user: { id: body.user_id, is_bot: own },
        status: own ? flags.role : flags.owner,
        is_anonymous: own ? flags.anonymous : undefined,
        can_change_info: own ? flags.botRight : flags.ownerRight,
      };
    }
    if (method === "answerCallbackQuery") {
      answers.push(body);
      return true;
    }
    const personal = body.chat_id === binding.ownerId;
    (personal ? dms : writes).push({ method, body });
    const failure = personal ? flags.dm : flags.error;
    if (failure) throw failure;
    if (method === "deleteMessage") return true;
    if (method === "answerGuestQuery") return { inline_message_id: "inline" };
    if (method === "setChatPhoto") {
      if (!flags.keep) chat.photo = { big_file_unique_id: "new" + ++id };
      return true;
    }
    return {
      message_id: body.message_id ?? ++id,
      chat: personal
        ? { id: binding.ownerId, type: "private" }
        : flags.wrong
          ? { ...chat, id: -13 }
          : { id: chat.id, type: chat.type },
      from: bot,
      ...(flags.anonymous &&
        !personal && { sender_chat: { id: chat.id, type: chat.type } }),
    };
  }
  return { chats, flags, calls, writes, dms, answers, api };
}

export async function actionWorld(t, { known = groups, title } = {}) {
  const tg = telegram(known);
  const rows = [];
  const sent = [];
  const storage = new Map();
  const threads = new Map(
    [
      { id: "thr_work", title: title ?? "Report" },
      {
        id: "thr_chat",
        originPluginId: "sidekick",
        parentThreadId: agent.threadId,
      },
    ].map((x) => [
      x.id,
      makeThreadResponse({
        projectId: agent.projectId,
        environmentId: agent.environmentId,
        providerId: "codex",
        status: "active",
        visibility: "visible",
        workEnvironmentIds: [],
        parentThreadId: null,
        originPluginId: null,
        archivedAt: null,
        deletedAt: null,
        ...x,
      }),
    ]),
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: "sidekick",
    sdk: {
      files: {
        read: async ({ hostId, rootPath, path }) => {
          assert.equal(hostId, "host_local");
          assert.equal(rootPath, "/test/thr_work");
          const bytes = storage.get(path);
          if (!bytes) throw Error("ENOENT");
          return {
            path,
            contentEncoding: "base64",
            content: bytes.toString("base64"),
            sizeBytes: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          };
        },
      },
      threads: {
        get: async ({ threadId }) => threads.get(threadId),
        send: async (args) => {
          sent.push(args);
          return { delivery: "sent", ok: true, messageSequence: 1 };
        },
        storageLocation: async ({ threadId }) => ({
          hostId: "host_local",
          storageRootPath: "/test/" + threadId,
        }),
        events: {
          list: async ({ threadId, types, order, limit }) => {
            const found = rows.filter(
              (r) => r.threadId === threadId && types.includes(r.type),
            );
            return (order === "desc" ? found.reverse() : found).slice(0, limit);
          },
        },
      },
    },
  });
  t.after(() => harness.lifecycle.dispose());
  const saved = memory(bb);
  await saved.pair({ ...binding, offset: 1 });
  const lifetimes = [];
  t.after(() => lifetimes.forEach((x) => x.abort()));
  const state = { job: undefined, open: true };
  const coordinator = (signal) =>
    telegramCoordinator(bb, binding, "Spark", agent, signal);
  async function make() {
    const lifetime = new AbortController();
    lifetimes.push(lifetime);
    const owner = coordinator(lifetime.signal);
    owner.relay = {
      acting: async (id) => (id === "thr_chat" ? state.job : undefined),
    };
    const actions = await telegramActions(
      bb,
      binding,
      tg.api,
      lifetime.signal,
      owner,
    );
    // The bot knows a group from the first event in it.
    for (const { id, type } of tg.chats.values())
      await actions.observe({ message: { chat: { id, type } } });
    return { ...actions, stop: () => lifetime.abort() };
  }
  const f = {
    ...tg,
    bb,
    harness,
    rows,
    sent,
    storage,
    threads,
    saved,
    state,
    make,
    coordinator,
    actions: await make(),
  };
  // A project thread of BB, and a chat thread that answers the owner.
  f.work = {
    threadId: "thr_work",
    tool: true,
    access: async () => ({
      label: threads.get("thr_work").title,
      open: state.open,
    }),
  };
  f.chat = {
    threadId: "thr_chat",
    tool: true,
    access: async () => assert.fail("A chat thread needs no grant"),
  };
  let number = 0;
  // The owner writes to the bot. Everything the turn does refers to it.
  f.owner = (call = {}) => {
    state.job = {
      id: "job" + ++number,
      call: {
        actor: binding.ownerId,
        chat: binding.ownerId,
        kind: "private",
        message: number,
        at: 0,
        text: "",
        ...call,
      },
    };
    return f.chat;
  };
  f.inGroup = (chat = news, extra) =>
    f.owner({ chat, kind: "supergroup", ...extra });
  const buttons = (m) =>
    (m.body.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.text);
  f.text = (m) => articleText(m.body.rich_message);
  // The last message of the owner's dialog that has or had buttons.
  f.card = () => {
    const m = tg.dms.filter((x) => x.body.reply_markup).at(-1);
    return {
      text: f.text(m),
      buttons: buttons(m),
      link: JSON.stringify(m.body.rich_message).match(/https:[^"]+/)?.[0],
      raw: m,
    };
  };
  const ids = new Map();
  f.press = (choice, patch = {}) => {
    const shown = tg.dms.filter((x) => buttons(x).length).at(-1);
    const data = shown.body.reply_markup.inline_keyboard
      .flat()
      .find((b) => b.callback_data.startsWith("kb:" + choice)).callback_data;
    const key = data.split(":")[2];
    const db = bb.storage.database();
    const { payload } = db
      .prepare("SELECT payload FROM telegram_actions WHERE id=?")
      .get(key);
    ids.set(key, JSON.parse(payload).card);
    const { message = {}, ...rest } = patch;
    return {
      id: "query",
      data,
      from: { id: binding.ownerId, is_bot: false },
      message: {
        message_id: ids.get(key),
        date: 1,
        chat: { id: binding.ownerId, type: "private" },
        from: bot,
        ...message,
      },
      ...rest,
    };
  };
  f.click = async (choice, patch) => {
    const run = f.actions.click(f.press(choice, patch));
    assert.ok(run);
    await run();
  };
  f.states = () =>
    bb.storage
      .database()
      .prepare("SELECT state FROM telegram_actions ORDER BY rowid")
      .all()
      .map((r) => r.state);
  return f;
}
