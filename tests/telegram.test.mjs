import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { memory } from "../lib/telegram-connection.ts";
import { telegramCoordinator } from "../lib/telegram-coordinator.ts";
import { relayStore } from "../lib/telegram-relay-store.ts";
import { speech } from "../lib/voice.ts";
import { botApi, receive } from "../telegram.ts";

const now = Math.floor(Date.now() / 1000);
const bot = { botId: 90301, ownerId: 123, pairedAt: now - 600, offset: 50 };
const place = {
  threadId: "thr_agent",
  projectId: "proj_personal",
  environmentId: "env_agent",
  hostId: "host_local",
};
const base = {
  date: now,
  from: { id: 123, is_bot: false },
  chat: { id: -101, type: "supergroup" },
  message_id: 7,
  text: "@Bridge_Test_Bot question",
  entities: [{ type: "mention", offset: 0, length: 16 }],
  is_topic_message: true,
  message_thread_id: 2,
};
const group = (fields = {}) => ({
  update_id: 50,
  message: { ...base, ...fields },
});
const guest = (fields = {}) => ({
  update_id: 51,
  guest_message: { ...base, guest_query_id: "query", ...fields },
});
const dm = (fields = {}) =>
  group({
    chat: { id: 123, type: "private" },
    text: "hello",
    entities: [],
    ...fields,
  });
const signal = new AbortController().signal;
const fakeMe = {
  id: bot.botId,
  username: "bridge_test_bot",
  first_name: "Spark",
};
const webhook = { url: "" };

// BB itself is down: a question gets its status in the chat and no thread.
async function world(ctrl) {
  const down = async () => {
    throw Error("BB_IS_DOWN");
  };
  const { bb } = createFakePluginHost({
    pluginId: "sidekick",
    sdk: { threads: { list: async () => [], spawn: down, get: down } },
  });
  await memory(bb).pair(bot);
  return {
    bb,
    coordinator: telegramCoordinator(bb, bot, "Spark", place, ctrl.signal),
    ledger: relayStore(bb),
  };
}

// Run the real polling loop on a list of updates and collect what is sent.
async function poll(updates, { saved = [], ...options } = {}) {
  const ctrl = new AbortController();
  const sent = [];
  const stored = new Map(saved);
  const { bb, ...parts } = await world(ctrl);
  const api = async (method, body) => {
    if (method === "getMe") return fakeMe;
    if (method === "getWebhookInfo") return webhook;
    if (method === "getUpdates") {
      if (body.offset === 50) return updates;
      for (let i = 0; i < 5; i++) await tick();
      ctrl.abort();
      return [];
    }
    sent.push({ method, body });
    return {
      message_id: 500 + sent.length,
      inline_message_id: "inline",
      from: { id: bot.botId, is_bot: true },
      chat: {
        id: body.chat_id,
        type: body.chat_id > 0 ? "private" : "supergroup",
      },
    };
  };
  await receive(
    bb,
    api,
    bot,
    {
      get: async (key) => stored.get(key),
      set: async (key, value) => void stored.set(key, value),
    },
    ctrl.signal,
    () => {},
    { ...parts, ...options },
  );
  return { sent, stored };
}
const accountsKey = [
  "telegram.accounts",
  bot.botId,
  bot.ownerId,
  bot.pairedAt,
].join(".");

test("/ping answers without BB, a guest call without a tag gets a hint", async () => {
  const { sent } = await poll([
    { ...dm({ text: "/ping" }), update_id: 50 },
    { ...group({ text: "nothing", entities: [] }), update_id: 51 },
    { ...guest({ entities: [] }), update_id: 52 },
    { ...group({ text: "@Bridge_Test_Bot /new" }), update_id: 53 },
  ]);
  assert.deepEqual(
    sent.map((c) => c.method),
    ["sendRichMessage", "answerGuestQuery", "sendRichMessage"],
  );
  assert.equal(sent[0].body.chat_id, 123);
  assert.match(JSON.stringify(sent[0].body), /I am here/);
  assert.equal(sent[1].body.guest_query_id, "query");
  assert.equal(sent[1].body.result.title, "Spark");
  assert.match(JSON.stringify(sent[1].body), /Mention me/);
  assert.equal(sent[2].body.chat_id, base.chat.id);
  assert.equal(sent[2].body.message_thread_id, 2);
  assert.equal(sent[2].body.reply_parameters.message_id, 7);
});

test("a linked account is heard by tag, in a caption and in a reply", async () => {
  const second = { id: 12, is_bot: false };
  const answer = {
    message_id: 5,
    chat: base.chat,
    from: { id: bot.botId, is_bot: true },
    text: "Answer",
  };
  const { text: caption, entities: caption_entities } = base;
  const updates = [
    {},
    { text: undefined, entities: undefined, caption, caption_entities },
    { text: "what else?", entities: [], reply_to_message: answer },
    { text: "plain text", entities: [] },
  ].map((fields, i) => ({
    ...group({ ...fields, from: second, message_id: 20 + i }),
    update_id: 50 + i,
  }));
  const accounts = [{ id: second.id, since: now - 60 }];
  const heard = async (saved) =>
    (await poll(updates, { saved })).sent
      .flatMap((c) => c.body.reply_parameters?.message_id ?? [])
      .sort();
  assert.deepEqual(await heard([[accountsKey, { accounts }]]), [20, 21, 22]);
  assert.deepEqual(await heard([]), []);
});

test("the owner sees what another account has sent without reaching an agent", async () => {
  const second = { id: 12, is_bot: false };
  const accounts = [{ id: second.id, since: now - 60 }];
  const own = {
    chat: { id: 12, type: "private" },
    entities: [],
    is_topic_message: undefined,
    message_thread_id: undefined,
  };
  const photo = [{ file_id: "p", width: 1, height: 1 }];
  const updates = [
    group({ ...own, text: "/ping" }),
    group({ ...own, text: "/unlink 12" }),
    group({ ...own, text: "/join " + "a".repeat(32) }),
    group({ ...own, text: undefined, photo, media_group_id: "album" }),
    group({ text: "@Bridge_Test_Bot /new" }),
    guest({ chat: { id: 55, type: "private", first_name: "Friend" } }),
    group({ text: "no tag", entities: [] }),
    group({ from: { id: 13, is_bot: false } }),
    group({ from: base.from, text: "@Bridge_Test_Bot /new" }),
  ].map((u, i) => {
    const kind = u.message ? "message" : "guest_message";
    const from = i < 7 ? second : u[kind].from;
    return { [kind]: { ...u[kind], from }, update_id: 50 + i };
  });
  const cards = async (enabled) =>
    (
      await poll(updates, {
        reportsEnabled: () => enabled,
        saved: [[accountsKey, { accounts }]],
      })
    ).sent
      .filter((c) => c.body.disable_notification)
      .map((c) => {
        assert.equal(c.body.chat_id, bot.ownerId);
        return c.body.rich_message.blocks.map((b) => b.text).join("\n");
      });
  const seen = await cards(true);
  for (const [i, pattern] of [
    /Direct chat with the bot\nRequest: “\/ping”\nIn the chat: “I am here/,
    /“\/unlink 12”\nThe bot did not answer/,
    /“\/join \[code\]”\nThe bot did not answer/,
    /Telegram chat, topic 2\nRequest: “@Bridge_Test_Bot \/new”\nIn the chat: “Started a new/,
    /Friend, topic 2\n.*\nIn the chat: “I answer this account/,
  ].entries())
    assert.ok(
      seen.some((card) => pattern.test(card)),
      i + "\n" + seen.join("\n---\n"),
    );
  assert.equal(seen.length, 5);
  assert.deepEqual(await cards(false), []);
});

test("an account the owner has named gets access with its first message", async () => {
  const second = { id: 12, is_bot: false, username: "Second" };
  const waiting = [{ username: "second", asked: Date.now() - 60_000 }];
  const start = {
    chat: { id: 12, type: "private" },
    text: "/start",
    entities: [],
  };
  const run = async (...messages) => {
    const { sent, stored } = await poll(
      messages.map((fields, i) => ({
        ...group({ from: second, message_id: 20 + i, ...fields }),
        update_id: 50 + i,
      })),
      { saved: [[accountsKey, { accounts: [], waiting }]] },
    );
    return { sent, saved: stored.get(accountsKey) };
  };
  for (const [first, answers] of [
    [start, 2],
    [{}, 0],
  ]) {
    const { sent, saved } = await run(first, first);
    assert.deepEqual(saved, { accounts: [{ id: 12, since: now }] });
    const card = sent.filter((c) =>
      /Unlink/.test(JSON.stringify(c.body.reply_markup)),
    );
    assert.equal(card.length, 1);
    assert.equal(card[0].body.chat_id, bot.ownerId);
    assert.match(JSON.stringify(card[0].body), /ID 12.*Unlink.*ka:12:/);
    const joined = sent.filter((c) =>
      /The account is connected/.test(JSON.stringify(c.body)),
    );
    assert.equal(joined.length, answers);
  }
  // Another person, a bot of that name and words that do not call the bot.
  for (const fields of [
    { from: { id: 13, is_bot: false, username: "third" } },
    { from: { id: 13, is_bot: false } },
    { from: { ...second, is_bot: true } },
    { text: "hello, @other", entities: [] },
  ]) {
    const { sent, saved } = await run(fields);
    assert.deepEqual(sent, []);
    assert.deepEqual(saved.accounts, []);
  }
});

test("checkpoint before delivery, no retries, no private text in stored state", async () => {
  const ctrl = new AbortController();
  const saved = [];
  const seen = [];
  const reports = [];
  const { bb, ...options } = await world(ctrl);
  const quiet = { entities: [] };
  const api = async (method, body) => {
    if (method === "getMe") return fakeMe;
    if (method === "getWebhookInfo") return webhook;
    if (method === "getUpdates") {
      assert.deepEqual(body.allowed_updates, [
        "message",
        "guest_message",
        "callback_query",
        "my_chat_member",
      ]);
      // The bot reports itself ready without waiting for the first message.
      assert.equal(body.timeout, reports.length ? 20 : 0);
      if (body.offset === 50)
        return [
          group({ from: { id: 765, is_bot: false } }),
          guest(quiet),
          guest(quiet),
        ];
      assert.equal(body.offset, 52);
      await tick();
      ctrl.abort();
      return [];
    }
    assert.equal(saved.at(-1), 52);
    seen.push(method);
    return { inline_message_id: "response" };
  };
  await receive(
    bb,
    api,
    bot,
    { get: async () => undefined, set: async (_, v) => saved.push(v) },
    ctrl.signal,
    (text) => reports.push(text),
    options,
  );
  assert.deepEqual(saved, [51, 52]);
  assert.deepEqual(seen, ["answerGuestQuery"]);
  assert.deepEqual(reports, ["@bridge_test_bot · receiving messages"]);
});

test("wrong bot or webhook precludes polling", async () => {
  for (const [me, url, code] of [
    [fakeMe, "https://example.test", 409],
    [{ ...fakeMe, id: 90302 }, "", 403],
  ]) {
    const calls = [];
    const ctrl = new AbortController();
    const { bb, ...options } = await world(ctrl);
    await assert.rejects(
      receive(
        bb,
        async (method) => {
          calls.push(method);
          return method === "getMe" ? me : { url };
        },
        bot,
        {},
        ctrl.signal,
        () => {},
        options,
      ),
      (e) => e.code === code,
    );
    assert.ok(!calls.includes("getUpdates"));
  }
});

test("Telegram errors do not echo tokens or API response text", async (t) => {
  const token = "12345:" + "a".repeat(36);
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        JSON.stringify({ ok: false, description: "private " + token }),
        { status: 409 },
      ),
  );
  await assert.rejects(
    botApi(token, signal)("getUpdates"),
    (e) => e.message === "Telegram API 409",
  );
});

const voice = { file_id: "file", file_unique_id: "stable", duration: 4 };
test("Deepgram receives only Ogg bytes, opt-out and no Telegram URL, deduplicated by chat", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    seen.push(url);
    if (url.includes("telegram.org")) return new Response("OggSdata");
    assert.ok(url.includes("mip_opt_out=true"));
    assert.ok(!url.includes("private-token"));
    assert.equal(options.body.toString(), "OggSdata");
    assert.equal(options.headers.authorization, "Token test");
    return Response.json({
      results: { channels: [{ alternatives: [{ transcript: "Test" }] }] },
    });
  });
  const asr = speech(
    "private-token",
    async () => ({ file_path: "voice/file_42.oga" }),
    async () => "test",
    signal,
  );
  assert.deepEqual(await Promise.all([asr(1, voice), asr(1, voice)]), [
    "Test",
    "Test",
  ]);
  await asr(2, voice);
  await assert.rejects(asr(1, { ...voice, duration: 601 }));
  assert.equal(seen.length, 4);
});
