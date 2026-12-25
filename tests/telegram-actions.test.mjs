import test from "node:test";
import assert from "node:assert/strict";
import {
  actionWorld,
  binding,
  games,
  pictures,
  png,
  small,
  news,
} from "./telegram-actions-fixture.mjs";
import { BotError } from "../lib/telegram-relay-messages.ts";

const post = { text: "# Plan\n\n- Item", group: "Newsroom" };
const body = (f, i = 0) => f.writes[i].body;
const heading = (f, i = 0) => body(f, i).rich_message.blocks[0].text;

test("a request from Telegram is published at once with a link and an Undo button", async (t) => {
  const f = await actionWorld(t);
  const result = await f.actions.publish(f.owner(), post);
  assert.match(
    result,
    /^Published in the group “Newsroom”\. Link: https:\/\/t\.me\/c\/300\/\d+ /,
  );
  assert.match(result, /an Undo button/);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].method, "sendRichMessage");
  assert.equal(body(f).chat_id, news);
  assert.deepEqual(
    body(f).rich_message.blocks.map((b) => b.type),
    ["heading", "list"],
  );
  // One notice, and nobody was asked anything.
  assert.equal(f.dms.length, 1);
  const card = f.card();
  assert.deepEqual(card.buttons, ["Undo"]);
  assert.match(card.text, /^Published in the group “Newsroom”\. Open https/);
  assert.ok(result.includes(card.link));
  assert.deepEqual(f.sent, []);
  await f.click("undo");
  assert.equal(f.writes[1].method, "deleteMessage");
  assert.deepEqual(body(f, 1), {
    chat_id: news,
    message_id: Number(card.link.split("/").at(-1)),
  });
  assert.match(
    f.card().text,
    /^Deleted the message from the group “Newsroom”\.$/,
  );
  assert.deepEqual(f.card().buttons, []);
  assert.deepEqual(f.states(), ["undone"]);
  assert.match(await f.actions.sent(f.owner(), {}), /no saved messages/);
});

test("an edit reads the stored text, changes the same message and can be undone", async (t) => {
  const f = await actionWorld(t);
  await f.actions.publish(f.owner(), post);
  const link = f.card().link;
  const list = await f.actions.sent(f.owner(), {});
  assert.match(list, /^#1 · “Newsroom” · .* UTC · https:\/\/t\.me\/c\/300\//);
  assert.equal(
    await f.actions.sent(f.owner(), { message: "#1" }),
    "Format article\n\n" + post.text,
  );
  assert.equal(
    await f.actions.sent(f.owner(), { message: link }),
    "Format article\n\n" + post.text,
  );
  for (const edit of [
    link,
    "#1",
    link + "?single",
    link.replace("/c/300/", "/c/300/9/"),
  ]) {
    f.writes.length = 0;
    const text = "# New plan " + edit.length;
    assert.match(
      await f.actions.publish(f.owner(), { text, edit }),
      /^The message in the group “Newsroom” has been edited\./,
    );
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].method, "editMessageText");
    assert.equal(body(f).chat_id, news);
    assert.equal(String(body(f).message_id), link.split("/").at(-1));
    assert.deepEqual(f.card().buttons, ["Undo"]);
    await f.click("undo");
    assert.equal(heading(f, 1), "Plan");
    assert.equal(body(f, 1).message_id, body(f).message_id);
    assert.match(f.card().text, /Restored the earlier text/);
    assert.match(await f.actions.sent(f.owner(), { message: "#1" }), /# Plan/);
  }
});

test("an old Undo never overwrites a later version", async (t) => {
  const f = await actionWorld(t);
  await f.actions.publish(f.owner(), post);
  await f.actions.publish(f.owner(), { text: "# Second", edit: "#1" });
  const first = f.press("undo");
  await f.actions.publish(f.owner(), { text: "# Third", edit: "#1" });
  f.writes.length = 0;
  await f.actions.click(first)();
  assert.deepEqual(f.writes, []);
  assert.match(
    f.dms.at(-1).body.rich_message.blocks[0].text[0],
    /changed again/,
  );
  await f.click("undo");
  assert.equal(heading(f), "Second");
});

test("a message from before the update is read from the pin, otherwise the owner is asked for it", async (t) => {
  const f = await actionWorld(t);
  const blocks = [
    { type: "heading", size: 1, text: "Rules" },
    { type: "paragraph", text: [{ type: "bold", text: "One" }, " and two"] },
  ];
  f.chats.get(news).pinned_message = {
    message_id: 7,
    from: { id: binding.botId },
    rich_message: { blocks },
  };
  const pinned = "https://t.me/c/300/7";
  assert.equal(
    await f.actions.sent(f.owner(), { message: pinned }),
    "Format reply\n\nRules\n\nOne and two",
  );
  await f.actions.publish(f.owner(), { text: "# Rules 2", edit: pinned });
  assert.deepEqual(f.card().buttons, ["Undo"]);
  await f.click("undo");
  assert.deepEqual(body(f, 1).rich_message.blocks, blocks);
  // Another old message can be replaced, but there is nothing to restore.
  const old = "https://t.me/c/300/5";
  await assert.rejects(
    f.actions.sent(f.owner(), { message: old }),
    /Ask the owner to send/,
  );
  await f.actions.publish(f.owner(), { text: "# Replacement", edit: old });
  assert.deepEqual(f.card().buttons, []);
  assert.match(f.card().text, /do not have the earlier text/);
  // A pin of another author is not the bot's text.
  f.chats.get(games).pinned_message = {
    message_id: 9,
    from: { id: 77 },
    text: "Not ours",
  };
  await assert.rejects(
    f.actions.sent(f.owner(), { message: "https://t.me/c/400/9" }),
    /do not have/,
  );
});

test("another BB thread needs the owner's Yes on the exact message", async (t) => {
  const f = await actionWorld(t);
  const result = await f.actions.publish(f.work, post);
  assert.match(result, /Nothing is published yet\. End your turn/);
  assert.deepEqual(f.writes, []);
  assert.equal(f.dms.length, 2);
  // The preview is the same article that will be sent.
  const preview = f.dms[0].body.rich_message;
  assert.match(f.card().text, /Publish this in the group “Newsroom”\?/);
  assert.match(f.card().text, /BB thread “Report”/);
  assert.deepEqual(f.card().buttons, ["Yes", "No"]);
  await assert.rejects(f.actions.publish(f.work, post), /already waiting/);
  await f.click("yes");
  assert.equal(f.writes.length, 1);
  assert.deepEqual(body(f).rich_message, preview);
  // The question itself becomes the result.
  const done = f.dms.at(-1);
  assert.equal(done.method, "editMessageText");
  assert.match(f.card().text, /Published in the group “Newsroom”/);
  assert.deepEqual(f.card().buttons, ["Undo"]);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].threadId, "thr_work");
  assert.equal(f.sent[0].mode, "queue-if-active");
  assert.match(f.sent[0].input[0].text, /answered Yes\. Published .*t\.me/);
  await f.click("undo");
  assert.equal(f.writes[1].method, "deleteMessage");
  assert.equal(f.sent.length, 1);
});

test("No, silence and a foreign click change nothing in the group", async (t) => {
  const f = await actionWorld(t);
  await f.actions.publish(f.work, post);
  const yes = f.press("yes");
  for (const patch of [
    { from: { id: 7, is_bot: false } },
    { message: { message_id: 1 } },
    { message: { chat: { id: 7, type: "private" } } },
    { inline_message_id: "inline" },
    { data: "kb:undo:" + yes.data.split(":")[2] },
    { data: "kb:yes:" + "0".repeat(24) },
  ])
    await f.click("yes", patch);
  assert.equal(f.answers.length, 6);
  assert.ok(f.answers.every((a) => /no longer works/.test(a.text)));
  assert.equal(f.actions.click({ ...yes, data: "bb:post:x" }), undefined);
  assert.deepEqual(f.states(), ["ask"]);
  await f.click("no");
  assert.match(f.card().text, /^Declined\./);
  assert.deepEqual(f.card().buttons, []);
  assert.match(f.sent[0].input[0].text, /answered No\./);
  await f.actions.click(yes)();
  assert.deepEqual(f.states(), ["declined"]);

  await f.actions.publish(f.work, post);
  const late = f.press("yes");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 24 * 3600_000 + 1);
  await f.actions.click(late)();
  assert.deepEqual(f.states(), ["declined", "ask"]);
  await f.actions.sweep();
  assert.match(f.card().text, /The time to answer is over/);
  assert.deepEqual(f.states(), ["declined", "expired"]);
  assert.equal(f.actions.waiting(), 0);
  assert.deepEqual(f.writes, []);
  assert.equal(f.sent.length, 1);
});

test("a card survives a restart and two quick presses publish once", async (t) => {
  const f = await actionWorld(t);
  await f.actions.publish(f.work, post);
  const yes = f.press("yes");
  f.actions.stop();
  f.actions = await f.make();
  await f.actions.sweep(true);
  const runs = [f.actions.click(yes), f.actions.click(yes)];
  await Promise.all(runs.map((run) => run()));
  assert.equal(f.writes.length, 1);
  assert.equal(f.answers.filter((a) => a.text).length, 1);
});

test("a restart during a write leaves the outcome open and repeats nothing", async (t) => {
  const f = await actionWorld(t);
  await f.actions.publish(f.work, post);
  // The decision is saved, the process stops before the work starts.
  assert.ok(f.actions.click(f.press("yes")));
  assert.deepEqual(f.states(), ["applying"]);
  f.actions.stop();
  f.actions = await f.make();
  await f.actions.sweep(true);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.states(), ["unknown"]);
  assert.match(f.card().text, /restart interrupted the work\. Check the group/);
  assert.deepEqual(f.card().buttons, []);
  // The same for a request from Telegram, which has no card of its own yet,
  // and for a question that never reached the owner.
  const db = f.bb.storage.database();
  db.prepare("UPDATE telegram_actions SET state='applying'").run();
  const row = db.prepare("SELECT * FROM telegram_actions").get();
  const { card, ...bare } = JSON.parse(row.payload);
  db.prepare("UPDATE telegram_actions SET payload=?").run(JSON.stringify(bare));
  db.prepare(
    "INSERT INTO telegram_actions SELECT 'lost', created, 'ask', source, payload, photo FROM telegram_actions",
  ).run();
  const before = f.dms.length;
  await f.actions.sweep(true);
  assert.deepEqual(f.states(), ["unknown", "failed"]);
  assert.equal(f.dms.length, before + 1);
  assert.equal(f.dms.at(-1).method, "sendRichMessage");
  assert.deepEqual(f.writes, []);
});

test("an edit can be undone after Telegram forgets the message behind the button", async (t) => {
  const f = await actionWorld(t);
  await f.actions.publish(f.owner(), post);
  await f.actions.publish(f.owner(), { text: "# New", edit: "#1" });
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 3 * 24 * 3600_000);
  const { from, ...message } = f.press("undo").message;
  await f.actions.click({
    ...f.press("undo"),
    message: { ...message, date: 0 },
  })();
  assert.equal(heading(f, 2), "Plan");
});

test("the message the owner has answered needs no link", async (t) => {
  const f = await actionWorld(t);
  await f.actions.publish(f.inGroup(small), { ...post, group: undefined });
  const message_id = 101;
  const reply = () => f.inGroup(small, { replied: message_id });
  assert.match(await f.actions.sent(reply(), { message: "reply" }), /# Plan/);
  await f.actions.publish(reply(), { text: "# Another", edit: "reply" });
  assert.equal(body(f, 1).chat_id, small);
  assert.equal(body(f, 1).message_id, message_id);
  await f.click("undo");
  assert.equal(heading(f, 2), "Plan");
  for (const source of [f.inGroup(small), f.work])
    await assert.rejects(
      f.actions.publish(source, { text: "# Another", edit: "reply" }),
      /has not replied to a message of the bot/,
    );
});

test("access is checked again after Yes", async (t) => {
  for (const [change, expected] of [
    [(f) => (f.flags.owner = "left"), /confirm access/],
    [(f) => (f.flags.role = "left"), /confirm access/],
    [
      (f) => f.saved.pair({ ...binding, pairedAt: 11, offset: 1 }),
      /owner of the bot has changed/,
    ],
  ]) {
    const f = await actionWorld(t);
    await f.actions.publish(f.work, post);
    await change(f);
    await f.click("yes");
    assert.deepEqual(f.writes, []);
    assert.match(f.card().text, expected);
    assert.match(f.sent[0].input[0].text, expected);
    assert.deepEqual(f.states(), ["failed"]);
  }
});

test("an edit proposed for an older version is refused after Yes", async (t) => {
  const f = await actionWorld(t);
  await f.actions.publish(f.owner(), post);
  await f.actions.publish(f.work, { text: "# From a thread", edit: "#1" });
  assert.match(
    f.card().text,
    /Replace a message of the bot .*Current version/s,
  );
  const yes = f.press("yes");
  await f.actions.publish(f.owner(), { text: "# Fresh", edit: "#1" });
  f.writes.length = 0;
  await f.actions.click(yes)();
  assert.deepEqual(f.writes, []);
  assert.match(f.sent[0].input[0].text, /has changed since the proposal/);
});

test("a refusal and a lost receipt are told apart and never repeated", async (t) => {
  for (const [error, wrong, expected, state] of [
    [new BotError(403), false, /refused the post/, "failed"],
    [new BotError(429, 5), false, /refused the post/, "failed"],
    [new BotError(0), false, /did not confirm the result/, "unknown"],
    [new BotError(502), false, /did not confirm the result/, "unknown"],
    [
      new BotError(400, 0, false, "unconfirmed"),
      false,
      /did not confirm/,
      "unknown",
    ],
    [Error("SECRET"), false, /did not confirm the result/, "unknown"],
    [undefined, true, /did not confirm the result/, "unknown"],
  ]) {
    const f = await actionWorld(t);
    f.flags.error = error;
    f.flags.wrong = wrong;
    await assert.rejects(f.actions.publish(f.owner(), post), expected);
    await assert.rejects(
      f.actions.publish(f.chat, post),
      /already been carried out/,
    );
    assert.equal(f.writes.length, 1);
    // The agent answers in the chat, a second notice would repeat it.
    assert.deepEqual(f.dms, []);
    assert.deepEqual(f.states(), [state]);
    f.flags.error = undefined;
    f.flags.wrong = false;
    await f.actions.publish(f.owner(), post);
    assert.equal(f.writes.length, 2);
  }
});

test("an unchanged text and a refused undo are explained", async (t) => {
  const f = await actionWorld(t);
  await f.actions.publish(f.owner(), post);
  f.flags.error = new BotError(400, 0, true);
  await assert.rejects(
    f.actions.publish(f.owner(), { text: post.text, edit: "#1" }),
    /already looks exactly/,
  );
  f.flags.error = new BotError(400);
  await f.click("undo");
  assert.match(f.card().text, /Telegram did not allow the undo/);
  assert.deepEqual(f.card().buttons, []);
});

test("Undo of a post ends before Telegram stops deleting it", async (t) => {
  const f = await actionWorld(t);
  await f.actions.publish(f.owner(), post);
  const undo = f.press("undo");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 47 * 3600_000 + 1);
  await f.actions.click(undo)();
  assert.equal(f.writes.length, 1);
  assert.match(f.answers.at(-1).text, /no longer works/);
});

test("the current group is the default, its topic is kept, a small group has no link", async (t) => {
  const f = await actionWorld(t);
  await f.actions.publish(f.inGroup(news, { topic: 9 }), {
    text: "Reminder",
    format: "reply",
  });
  assert.equal(body(f).chat_id, news);
  assert.equal(body(f).message_thread_id, 9);
  assert.match(f.card().link, /^https:\/\/t\.me\/c\/300\/9\/\d+$/);
  await f.actions.publish(f.inGroup(news, { topic: 9 }), {
    ...post,
    group: "game room",
  });
  assert.equal(body(f, 1).chat_id, games);
  assert.equal(body(f, 1).message_thread_id, undefined);
  const result = await f.actions.publish(f.owner(), {
    ...post,
    group: "Test",
  });
  assert.doesNotMatch(result, /Link/);
  assert.equal(f.card().link, undefined);
  // It is still editable by its number.
  const [, id] = /(#\d+) · “Test”/.exec(await f.actions.sent(f.owner(), {}));
  await f.actions.publish(f.owner(), { text: "# Edit", edit: id });
  assert.equal(body(f, 3).chat_id, small);
  await assert.rejects(
    f.actions.publish(f.owner(), { text: post.text }),
    /Give the title of the group/,
  );
});

test("the thread of an additional account cannot even propose a post", async (t) => {
  const f = await actionWorld(t);
  f.bb.storage
    .database()
    .prepare("INSERT INTO telegram_chats VALUES(?,?,?,?)")
    .run(news + "@12", "thr_chat", Date.now(), "[]");
  // Neither with the native tool nor from the command line.
  for (const tool of [true, false])
    await assert.rejects(
      f.actions.publish(
        { ...f.owner(), tool },
        { text: "Hello", format: "reply", group: "Newsroom" },
      ),
      /from a linked account/,
    );
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.dms, []);
});

test("group names and texts of other chats stay out of shared conversations", async (t) => {
  const f = await actionWorld(t);
  const missing = { ...post, group: "Pines" };
  await assert.rejects(
    f.actions.publish(f.owner(), missing),
    /Available: “Newsroom”, “Game Room”, “Test”/,
  );
  await f.actions.publish(f.owner(), { ...post, group: "Game Room" });
  await f.actions.publish(f.owner(), post);
  const guest = { chat: 77, kind: "private", guest: "g" };
  f.state.open = false;
  for (const source of [f.inGroup(), f.work, f.owner(guest)]) {
    await assert.rejects(f.actions.publish(source, missing), (e) => {
      assert.match(e.message, /Give the exact title/);
      assert.doesNotMatch(e.message, /Game Room|Test/);
      return true;
    });
    await assert.rejects(
      f.actions.sent(source, { message: "#1" }),
      /no message with this number/,
    );
  }
  const own = await f.actions.sent(f.inGroup(), {});
  assert.match(own, /Newsroom/);
  assert.doesNotMatch(own, /Game Room/);
  assert.equal(await f.actions.sent(f.inGroup(), { group: "Game Room" }), own);
  await assert.rejects(f.actions.sent(f.work, {}), /list is not available/);
});

test("only a tool call inside the owner's running turn skips the card", async (t) => {
  const f = await actionWorld(t);
  // The same thread, but no message of the owner is being answered.
  await f.actions.publish(f.chat, post);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.card().buttons, ["Yes", "No"]);
  // A thread id given on the command line proves nothing.
  await f.actions.publish(
    { ...f.owner(), tool: false },
    { ...post, group: "Game Room" },
  );
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.states(), ["ask", "ask"]);
  await assert.rejects(
    f.actions.publish({ ...f.work, threadId: undefined }, post),
    /needs a BB thread/,
  );
  await assert.rejects(
    f.actions.publish(
      { ...f.work, access: () => Promise.reject(Error("denied")) },
      post,
    ),
  );
  assert.equal(f.dms.length, 4);
});

test("one message and one thread cannot flood Telegram", async (t) => {
  const f = await actionWorld(t);
  const source = f.owner();
  for (let i = 0; i < 5; i++)
    await f.actions.publish(source, { ...post, text: "# Post " + i });
  await assert.rejects(
    f.actions.publish(source, { ...post, text: "# Extra" }),
    /up to 5 actions/,
  );
  assert.equal(f.writes.length, 5);
  for (let i = 0; i < 5; i++)
    await f.actions.publish(f.work, { ...post, text: "# Card " + i });
  await assert.rejects(
    f.actions.publish(f.work, { ...post, text: "# Extra" }),
    /Too many cards/,
  );
  assert.equal(f.writes.length, 5);
});

test("a text that is unfit or closed is refused before anything is sent", async (t) => {
  const f = await actionWorld(t);
  for (const [text, expected] of [
    ["**Totals**\n\nNo title", /article has no title/],
    [" ", /must not be empty/],
    ["# A\u202eB", /control characters/],
    ["# Long\n\n" + "words ".repeat(7000), /does not fit/],
    ["# Key sk-" + "a".repeat(30), /a key, an identifier/],
    ["# Thread thr_abcdefgh12", /a key, an identifier/],
  ])
    await assert.rejects(
      f.actions.publish(f.owner(), { ...post, text }),
      expected,
    );
  for (const edit of [
    "",
    "https://t.me/c/300/0",
    "https://t.me/c/300/2147483648",
    "https://t.me.invalid/c/300/7",
    "https://t.me/durov_channel/7",
    "https://t.me/c/999/7",
    "#99",
  ])
    await assert.rejects(f.actions.publish(f.owner(), { ...post, edit }));
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.dms, []);
});

test("a public link works for a known group", async (t) => {
  const f = await actionWorld(t);
  f.chats.get(games).username = "ai_games";
  await f.actions.publish(f.owner(), {
    text: "# Edit",
    edit: "https://t.me/AI_games/12",
  });
  assert.equal(body(f).chat_id, games);
  assert.equal(body(f).message_id, 12);
});

test("an anonymous administrator is recognized by its group", async (t) => {
  const f = await actionWorld(t);
  f.flags.anonymous = true;
  assert.match(await f.actions.publish(f.owner(), post), /Published/);
});

test("a card that cannot be shown leaves nothing to approve", async (t) => {
  const f = await actionWorld(t);
  f.flags.dm = new BotError(403);
  await assert.rejects(f.actions.publish(f.work, post), /show the card/);
  assert.equal(f.actions.waiting(), 0);
  // The post is out, only its notice is missing.
  assert.match(
    await f.actions.publish(f.owner(), post),
    /Published .* The notice to the owner was not delivered/,
  );
  assert.equal(f.writes.length, 1);
});

test("the bot's own answers in groups can be corrected later", async (t) => {
  const f = await actionWorld(t);
  const { call } = f.inGroup() && f.state.job;
  f.actions.answered(
    { ...call, peerLabel: "Newsroom" },
    31,
    "An answer with a tpyo",
  );
  // Nothing personal, no answers of guest chats and no long series.
  f.actions.answered({ ...call, guest: "answered" }, 33, "From a guest dialog");
  f.actions.answered({ ...call, chat: 42, kind: "private" }, 34, "Direct");
  f.actions.answered(call, 35, "words ".repeat(7000));
  const list = await f.actions.sent(f.inGroup(), {});
  assert.match(list, /^#1 · “Newsroom” .*\/300\/31\nAn answer with a tpyo$/);
  assert.match(
    await f.actions.publish(f.inGroup(), {
      text: "An answer with a typo",
      format: "reply",
      edit: "#1",
    }),
    /has been edited/,
  );
  assert.equal(body(f).message_id, 31);
});

test("the caption of the bot's picture is edited as a caption and can be undone", async (t) => {
  const f = await actionWorld(t);
  // The picture was sent before the bot began to remember captions.
  const reply = () => f.inGroup(news, { replied: 31, caption: "Logo" });
  assert.match(
    await f.actions.sent(reply(), { message: "reply" }),
    /Only the caption.*1024 characters\n\nLogo$/s,
  );
  assert.match(
    await f.actions.publish(reply(), {
      text: "# The check passed\n\nAll is **well**",
      edit: "reply",
    }),
    /has been edited/,
  );
  assert.equal(f.writes[0].method, "editMessageCaption");
  assert.deepEqual(body(f), {
    chat_id: news,
    message_id: 31,
    caption: "The check passed\n\nAll is well",
  });
  // The stored text is newer than the one Telegram quotes.
  assert.match(
    await f.actions.sent(reply(), { message: "reply" }),
    /All is well$/,
  );
  await f.click("undo");
  assert.equal(f.writes[1].method, "editMessageCaption");
  assert.equal(body(f, 1).caption, "Logo");

  // A delivered picture is known without a reply. An empty caption returns.
  const { call } = f.inGroup() && f.state.job;
  f.actions.answered({ ...call, peerLabel: "Newsroom" }, 32, "", true);
  assert.match(await f.actions.sent(f.inGroup(), {}), /file without a caption/);
  const edit = "https://t.me/c/300/32";
  assert.match(
    await f.actions.publish(f.work, { text: "Caption", edit }),
    /Nothing is published yet/,
  );
  assert.match(f.card().text, /Replace the caption of a picture or file/);
  assert.equal(f.writes.length, 2);
  await f.click("yes");
  assert.equal(body(f, 2).caption, "Caption");
  await f.click("undo");
  assert.equal(body(f, 3).caption, "");

  for (const [text, reason] of [
    ["é".repeat(1025), /up to 1024 characters/],
    ["  ", /must not be empty/],
  ])
    await assert.rejects(f.actions.publish(reply(), { text, edit }), reason);
  assert.equal(f.writes.length, 4);
  // An unknown picture behind a link cannot be told from a text.
  f.flags.error = new BotError(400);
  await assert.rejects(
    f.actions.publish(f.inGroup(), {
      text: "# Another",
      edit: "https://t.me/c/300/33",
    }),
    /reply to that very message/,
  );
});

const image = (bytes = png) => ({
  type: "imageGeneration",
  status: "completed",
  result: bytes.toString("base64"),
});
function turn(f, threadId, items = [], input = []) {
  const scope = { kind: "turn", turnId: "turn" };
  const row = (type, data, rest = {}) =>
    f.rows.push({
      threadId,
      seq: f.rows.length + 1,
      type,
      data,
      scope,
      ...rest,
    });
  row(
    "client/turn/requested",
    { requestId: "req", input: [{ type: "text", text: "Set it" }, ...input] },
    { scope: { kind: "thread" } },
  );
  row("turn/input/accepted", { clientRequestId: "req" });
  for (const item of items) row("item/completed", { item });
}

test(
  "a picture from this turn becomes the group photo at once",
  pictures,
  async (t) => {
    const f = await actionWorld(t);
    f.flags.owner = "creator";
    // The previous turn's picture is not used.
    f.rows.push({
      threadId: "thr_chat",
      type: "item/completed",
      scope: { kind: "turn", turnId: "earlier" },
      data: { item: image() },
    });
    turn(f, "thr_chat");
    const change = () => f.actions.avatar(f.owner(), { group: "newsroom" });
    await assert.rejects(change(), /finished PNG or JPEG/);
    turn(f, "thr_chat", [image(), { ...image(), parentToolCallId: "x" }]);
    assert.match(
      await change(),
      /^The picture of the group “Newsroom” has been changed\.$/,
    );
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].method, "setChatPhoto");
    assert.equal(body(f).chat_id, news);
    const bytes = Buffer.from(await body(f).photo.arrayBuffer());
    assert.equal(bytes.toString("hex", 0, 3), "ffd8ff");
    // There is no way back, so there is no button.
    assert.deepEqual(f.card().buttons, []);
    turn(f, "thr_chat", [{ ...image(), status: "failed", result: null }]);
    await assert.rejects(change(), /finished PNG or JPEG/);
  },
);

test(
  "a group photo from BB is shown first and sent unchanged after Yes",
  pictures,
  async (t) => {
    const f = await actionWorld(t);
    f.flags.owner = "creator";
    f.storage.set("/test/thr_work/logos/blue one.png", png);
    for (const file of ["../x.png", "/etc/x.png", "missing.png", "a.txt"])
      await assert.rejects(
        f.actions.avatar(f.work, { group: "Test", file }),
        /finished PNG or JPEG/,
      );
    await f.actions.avatar(f.work, {
      group: "Test",
      file: "logos/blue one.png",
    });
    assert.deepEqual(f.writes, []);
    assert.equal(f.dms[0].method, "sendPhoto");
    const shown = Buffer.from(await f.dms[0].body.result.arrayBuffer());
    assert.match(f.card().text, /Set this picture for the group “Test”\?/);
    f.actions.stop();
    f.actions = await f.make();
    await f.click("yes");
    assert.deepEqual(Buffer.from(await body(f).photo.arrayBuffer()), shown);
    assert.equal(body(f).chat_id, small);
    assert.match(f.sent[0].input[0].text, /has been changed/);
    // The picture itself is not kept after the decision.
    const { photo } = f.bb.storage
      .database()
      .prepare("SELECT photo FROM telegram_actions")
      .get();
    assert.equal(photo, null);
  },
);

test(
  "a photo needs the rights of both accounts and a confirmed change",
  pictures,
  async (t) => {
    const f = await actionWorld(t);
    const inline = {
      type: "image",
      url: "data:image/png;base64," + png.toString("base64"),
    };
    turn(f, "thr_chat", [], [inline]);
    const change = () => f.actions.avatar(f.owner(), { group: "Newsroom" });
    f.flags.botRight = false;
    await assert.rejects(change(), /right to change the group info is off/);
    f.flags.botRight = true;
    f.flags.owner = "administrator";
    f.flags.ownerRight = false;
    await assert.rejects(change(), /main account has no right/);
    f.flags.owner = "creator";
    assert.deepEqual(f.writes, []);
    f.flags.keep = true;
    await assert.rejects(change(), /change could not be checked/);
    f.flags.keep = false;
    f.flags.error = new BotError(403);
    await assert.rejects(change(), /refused to change the group picture/);
    f.flags.error = new BotError(0);
    await assert.rejects(change(), /did not confirm the change/);
    assert.equal(f.writes.length, 3);
    f.flags.error = undefined;
    assert.match(await change(), /has been changed/);
    turn(f, "thr_chat", [], [inline, inline]);
    await assert.rejects(change(), /finished PNG or JPEG/);
  },
);
