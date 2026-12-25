import test from "node:test";
import assert from "node:assert/strict";
import { linkedAccounts } from "../lib/linked-accounts.ts";
import { accountAccess } from "../lib/telegram-accounts.ts";
import { articleText } from "../lib/telegram-format.ts";

// Telegram and the running turn are simulated, the list of accounts is real.
const binding = { botId: 8, ownerId: 7, pairedAt: 100 };
const second = 12;
const names = { 12: { username: "Second" }, 13: { first_name: "Alex" } };

function world() {
  const saved = new Map();
  const accounts = linkedAccounts(binding, {
    get: async (key) => structuredClone(saved.get(key)),
    set: async (key, value) => void saved.set(key, structuredClone(value)),
  });
  const calls = [];
  const state = { call: undefined, lost: false };
  const access = accountAccess(
    binding.ownerId,
    accounts,
    async (id) =>
      id === "thr_chat" && state.call
        ? { id: "job", call: state.call }
        : undefined,
    async (method, body) => {
      if (method === "getChat") {
        if (names[body.chat_id]) return names[body.chat_id];
        throw Error("chat not found");
      }
      calls.push({ method, body });
      if (state.lost) throw Error("LOST");
      return {
        message_id: body.message_id ?? 90,
        chat: { id: body.chat_id, type: "private" },
      };
    },
    new AbortController().signal,
  );
  return {
    accounts,
    access,
    calls,
    state,
    // The owner asks in a group, or in their own dialog with the bot.
    ask(people, dm = false) {
      state.call = {
        actor: 7,
        chat: dm ? 7 : -5,
        kind: dm ? "private" : "group",
        people,
      };
    },
    run: (action, account) => access.run("thr_chat", { action, account }),
    text: () => articleText(calls.at(-1).body.rich_message),
  };
}

test("the author of the answered message is linked at once, the owner can undo it", async () => {
  const f = world();
  f.ask([{ name: "reply", id: second }]);
  const said = await f.run("link", "reply");
  assert.match(said, /is linked.*Unlink button/s);
  // A group must not learn the ID.
  assert.doesNotMatch(said, /12/);
  assert.ok(await f.accounts.since(second));
  const [card] = f.calls;
  assert.equal(card.body.chat_id, binding.ownerId);
  assert.match(f.text(), /@Second · ID 12\. It can ask me questions/);
  assert.match(await f.run("link"), /already linked/);
  assert.equal(f.calls.length, 1);

  const [[{ callback_data: data }]] = card.body.reply_markup.inline_keyboard;
  const press = (from, chat = from) => ({
    id: "q",
    data,
    from: { id: from },
    message: { message_id: 90, chat: { id: chat } },
  });
  for (const stranger of [press(second), press(second, 7), press(7, -5)]) {
    await f.access.click(stranger)();
    assert.ok(await f.accounts.since(second));
  }
  assert.equal(f.access.click({ ...press(7), data: "kb:undo:1" }), undefined);
  await f.access.click(press(7))();
  assert.equal(await f.accounts.since(second), undefined);
  assert.match(f.text(), /Unlinked the account @Second/);
  await f.access.click(press(7))();
  assert.match(f.text(), /already unlinked/);
});

test("the button of an alarm unlinks and keeps the text of the alarm", async () => {
  const f = world();
  const since = await f.accounts.grant(second);
  const link = { text: "Open the message", url: "https://t.me/c/5/1" };
  const press = {
    id: "q",
    data: "ka:12:" + since + ":keep",
    from: { id: 7 },
    message: {
      message_id: 91,
      chat: { id: 7 },
      reply_markup: {
        inline_keyboard: [[link, { text: "Unlink", callback_data: "x" }]],
      },
    },
  };
  await f.access.click(press)();
  assert.equal(await f.accounts.since(second), undefined);
  assert.deepEqual(
    f.calls.map((c) => [c.method, c.body.text ?? c.body.reply_markup]),
    [
      ["answerCallbackQuery", "The account is unlinked."],
      ["editMessageReplyMarkup", { inline_keyboard: [[link]] }],
    ],
  );
  await f.access.click(press)();
  assert.match(f.calls.at(-2).body.text, /already unlinked/);
});

test("a bare username waits, a name from elsewhere is refused", async () => {
  const f = world();
  f.ask([{ name: "@Second" }, { name: "Alex", id: 13 }]);
  assert.match(
    await f.run("link", "@second"),
    /^Waiting for @Second for a day/,
  );
  assert.equal(await f.accounts.since(second), undefined);
  assert.deepEqual(f.calls, []);
  assert.match(await f.run("link", "Alex"), /is linked/);
  assert.ok(await f.accounts.since(13));
  // Only words of the running request count, and only while it runs.
  for (const account of ["reply", "@third", "14"])
    await assert.rejects(
      f.run("link", account),
      /request itself does not name/,
    );
  f.state.call = undefined;
  for (const action of ["link", "unlink", "list"])
    await assert.rejects(f.run(action, "Alex"), /only changes at the owner's/);
  await assert.rejects(f.access.run(undefined, { action: "list" }));
});

test("unlinking works by reply, name, ID and for an account that has not come", async () => {
  const f = world();
  for (const [people, account] of [
    [[{ name: "reply", id: second }], "reply"],
    [undefined, "@second"],
    [undefined, "12"],
  ]) {
    await f.accounts.grant(second);
    await f.accounts.grant(13);
    f.ask(people);
    assert.match(await f.run("unlink", account), /is unlinked/);
    assert.deepEqual((await f.accounts.list()).active, [13]);
    await assert.rejects(f.run("unlink", account), /no such account/);
  }
  await f.accounts.expect("late_one");
  await f.run("unlink", "@late_one");
  assert.deepEqual((await f.accounts.list()).waiting, []);
});

test("the list with IDs is shown only in the owner's dialog", async () => {
  const f = world();
  await f.accounts.grant(second);
  await f.accounts.grant(99);
  await f.accounts.expect("late_one");
  f.ask();
  await assert.rejects(f.run("list"), /only shown in the owner's direct chat/);
  f.ask(undefined, true);
  assert.equal(
    await f.run("list"),
    "- @Second · ID 12\n- no name · ID 99\n- @late_one · has not written yet",
  );
  // Unlinking also cancels every expected name.
  await f.run("unlink", "12");
  assert.equal(await f.run("list"), "- no name · ID 99");
  await f.run("unlink", "99");
  assert.match(await f.run("list"), /no linked accounts/);
});

test("a lost message to the owner is said aloud", async () => {
  const f = world();
  f.state.lost = true;
  f.ask([{ name: "reply", id: second }]);
  assert.match(await f.run("link"), /is not confirmed.*\/accounts/);
  assert.ok(await f.accounts.since(second));
});
