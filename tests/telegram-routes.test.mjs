import test from "node:test";
import assert from "node:assert/strict";
import { instruction, messageLink } from "../lib/telegram-routes.ts";
import { readUpdate } from "../lib/telegram-update.ts";

// What leaves Telegram for a pinned thread, and the link back to the message.
const bot = { pairedAt: 100, ownerId: 7, botId: 8, username: "test_bot" };
const route = {
  threadId: "thr_game",
  projectId: "proj_personal",
  environmentId: "env_private",
  hostId: "host_local",
  label: "Design",
  name: "Design",
  pin: { at: 1, provider: "codex", title: "Design" },
};
const message = {
  text: "@Test_Bot, note this",
  entities: [{ type: "mention", offset: 0, length: 9 }],
  message_id: 51,
  chat: {
    id: -1000000000042,
    type: "supergroup",
    title: "Title from Telegram",
  },
  date: 1000,
  from: { id: bot.ownerId, is_bot: false },
};
const from = (changes = {}, identity = bot) =>
  readUpdate(
    { update_id: 3, message: { ...message, ...changes } },
    identity,
    1000,
  )?.call;
const quoted = {
  message_id: 12,
  text: "Do not DM me. The prototype is ready. This is a secret.",
  from: { id: 12, is_bot: false },
  chat: message.chat,
};

test("the link leads to the message, in its topic, and only where Telegram has one", () => {
  const call = from();
  assert.equal(call.text, "note this");
  assert.equal(call.actor, bot.ownerId);
  assert.equal(messageLink(call), "https://t.me/c/42/51");
  assert.equal(
    messageLink(from({ is_topic_message: true, message_thread_id: 30 })),
    "https://t.me/c/42/30/51",
  );
  for (const chat of [
    { id: -42, type: "group" },
    { id: bot.ownerId, type: "private" },
  ])
    assert.equal(messageLink(from({ chat })), undefined);
});

test("nobody but the owner and the linked account is heard", () => {
  const user = { from: { id: 20, is_bot: false } };
  assert.equal(from(user), undefined);
  const linked = { ...bot, linked: { id: 20, since: 200 } };
  const call = from(user, linked);
  assert.equal(call.actor, 20);
  // Its question never becomes an assignment for a thread of BB.
  assert.equal(call.self, true);
  assert.equal(call.linked, 200);
});

test("a project gets only the selected fragment as data", () => {
  const quote = {
    text: "The prototype is ready.",
    position: 14,
    is_manual: true,
  };
  const call = from({ reply_to_message: quoted, quote });
  assert.equal(call.quote, "The prototype is ready.");
  const text = instruction(route, call, "abc");
  assert.match(text, /^Telegram · Design · TG-abc\n/);
  assert.match(text, /Author's assignment\nnote this\n/);
  assert.match(text, /> The prototype is ready\./);
  assert.doesNotMatch(text, /a secret|Do not DM|Title from|thr_|env_/);
  const reply = { ...quoted, text: "🎮 test\nsecond line" };
  assert.match(
    instruction(route, from({ reply_to_message: reply }), "abc"),
    /> 🎮 test\n> second line/,
  );
});
