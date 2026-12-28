import test from "node:test";
import assert from "node:assert/strict";
import { chatKey } from "../lib/telegram-chats.ts";
import { readUpdate } from "../lib/telegram-update.ts";

// One function reads every update. It decides whether the message is
// addressed to the bot, and which part of it is the owner's own request.
const now = 1000;
const bot = {
  botId: 8,
  ownerId: 7,
  pairedAt: 100,
  username: "test_bot",
  files: true,
};
const me = { id: 7, is_bot: false };
const it = { id: 8, is_bot: true };
const other = { id: 12, is_bot: false, first_name: "Friend" };
const mention = { type: "mention", offset: 0, length: 9 };
const base = {
  message_id: 51,
  date: now,
  from: me,
  chat: { id: -1000000000042, type: "supergroup", title: "Chat" },
  text: "@Test_Bot, question",
  entities: [mention],
};
const read = (fields = {}, identity = bot, key = "message") =>
  readUpdate({ update_id: 1, [key]: { ...base, ...fields } }, identity, now);
const group = (fields, identity) => read(fields, identity)?.call;
const dm = (fields = {}, identity) =>
  read(
    {
      chat: { id: 7, type: "private", first_name: "Owner" },
      text: "question",
      entities: [],
      ...fields,
    },
    identity,
  );
const guest = (fields = {}, identity) =>
  read({ guest_query_id: "query", ...fields }, identity, "guest_message");
const theirs = {
  message_id: 12,
  from: other,
  chat: base.chat,
  text: "Text by others",
};
const document = { file_id: "file", file_size: 10, mime_type: "text/plain" };
const photo = [{ file_id: "small" }, { file_id: "large" }];
const voice = { file_id: "voice", file_unique_id: "u", duration: 4 };

test("only fresh original messages of the owner are read", () => {
  for (const make of [group, dm, guest]) {
    assert.ok(make({}));
    for (const fields of [
      { from: other },
      { from: { id: 7, is_bot: true } },
      { from: undefined },
      { sender_chat: {} },
      { via_bot: it },
      { forward_origin: {} },
      { forward_from: {} },
      { forward_date: 900 },
      { is_automatic_forward: true },
      { business_connection_id: "b" },
      { ephemeral_message_id: 5 },
      { is_from_offline: true },
      { has_protected_content: true },
      { date: now - 301 },
      { date: now + 61 },
      { date: 99 },
      { message_id: 0 },
      { chat: { id: -100, type: "channel" } },
      { chat: { ...base.chat, has_protected_content: true } },
    ])
      assert.equal(make(fields), undefined, JSON.stringify(fields));
  }
  assert.equal(dm({ chat: { id: 9, type: "private" } }), undefined);
  assert.equal(group({ guest_query_id: "g" }), undefined);
  for (const update of [
    { edited_message: base },
    { business_message: base },
    { guest_message: base },
    { message: base, edited_message: base },
    { message: base, callback_query: {} },
    { message: base, guest_message: { ...base, guest_query_id: "g" } },
  ])
    assert.equal(readUpdate(update, bot, now, []), undefined);
});

test("a group message needs a real tag or a direct reply to the bot", () => {
  const plain = { text: "question", entities: [] };
  assert.equal(group({}).text, "question");
  assert.equal(group(plain), undefined);
  for (const fields of [
    { entities: [] },
    { entities: [{ ...mention, type: "code" }] },
    { entities: [{ ...mention, length: 12 }] },
    { entities: [mention, { type: "blockquote", offset: 0, length: 17 }] },
    {
      entities: [
        mention,
        { type: "text_link", offset: 0, length: 9, url: "https://x.org" },
      ],
    },
    { text: "@test_bot2 question", entities: [{ ...mention, length: 10 }] },
    { ...plain, reply_to_message: theirs },
    { ...plain, text: "/new" },
    { ...plain, text: "/ping" },
  ])
    assert.equal(group(fields), undefined, JSON.stringify(fields));
  const mine = { message_id: 40, from: it, chat: base.chat, text: "My answer" };
  const reply = group({ ...plain, reply_to_message: mine });
  assert.equal(reply.self, true);
  assert.equal(reply.quote, "My answer");
  // A reply always continues the bot's own answer, other threads need a tag.
  assert.equal(group({ reply_to_message: mine }).self, undefined);
  for (const patch of [
    { forward_origin: {} },
    { has_protected_content: true },
    { chat: { id: -9 } },
    { ephemeral_message_id: 1 },
  ])
    assert.equal(
      group({ ...plain, reply_to_message: { ...mine, ...patch } }),
      undefined,
    );
  // The first message of a forum topic is an implicit reply.
  assert.equal(
    group({
      ...plain,
      is_topic_message: true,
      message_thread_id: 40,
      reply_to_message: mine,
    }),
    undefined,
  );
});

test("the owner's text keeps links and marks quoted lines", () => {
  assert.equal(
    group({
      text: "@test_bot compare site and others\nsecond",
      entities: [
        mention,
        { type: "text_link", offset: 18, length: 4, url: "https://x.org/a" },
        { type: "blockquote", offset: 27, length: 13 },
      ],
    }).text,
    "compare site (https://x.org/a) and > others\n> second",
  );
  assert.equal(
    group({
      text: "hello @test_bot how are you",
      entities: [{ ...mention, offset: 6 }],
    }).text,
    "hello           how are you",
  );
  assert.equal(dm({ text: "a".repeat(4096) }).call.text.length, 4096);
});

test("the message the owner answers is data next to the request", () => {
  const call = group({ reply_to_message: theirs });
  assert.equal(call.text, "question");
  assert.equal(call.quote, "Text by others");
  assert.equal(call.projectReply.source, "Friend");
  assert.equal(
    group({
      reply_to_message: theirs,
      quote: { text: "others", position: 8, is_manual: true },
    }).quote,
    "others",
  );
  assert.equal(
    group({
      reply_to_message: {
        ...theirs,
        text: "link",
        entities: [
          { type: "text_link", offset: 0, length: 4, url: "https://x.org" },
        ],
      },
    }).quote,
    "link (https://x.org)",
  );
  const rich_message = {
    blocks: [
      { type: "title", text: "News" },
      {
        type: "paragraph",
        text: ["See ", { text: "this", url: "https://x.org" }],
      },
    ],
  };
  assert.match(
    group({
      reply_to_message: { ...theirs, text: undefined, rich_message },
    }).quote,
    /News\n+See this https:\/\/x\.org/,
  );
  // A tag alone is enough when it answers something.
  const bare = { text: "@test_bot", entities: [mention] };
  assert.equal(group(bare), undefined);
  assert.equal(
    group({ ...bare, reply_to_message: theirs }).text,
    "Answer this message.",
  );
});

test("a reply to the bot's own message points at it for a correction", () => {
  const mine = { message_id: 12, from: it, chat: base.chat, text: "Post" };
  assert.equal(group({ reply_to_message: mine }).replied, 12);
  const untagged = { text: "fix it", entities: [], reply_to_message: mine };
  assert.equal(group(untagged).replied, 12);
  for (const reply_to_message of [
    theirs,
    { ...mine, forward_origin: { type: "user" } },
    { ...mine, chat: { id: -5 } },
  ])
    assert.equal(group({ reply_to_message }).replied, undefined);
  assert.equal(
    dm({ reply_to_message: { ...mine, chat: { id: 7 } } }).call.replied,
    undefined,
  );
  assert.equal(guest({ reply_to_message: mine }).call.replied, undefined);
  assert.equal(group({ reply_to_message: mine }).caption, undefined);
  // A picture has a caption instead of a text, and it is edited as one.
  const picture = {
    ...mine,
    text: undefined,
    photo: [{ file_id: "p", file_unique_id: "u", width: 9, height: 9 }],
  };
  const answered = group({
    reply_to_message: { ...picture, caption: "Before" },
  });
  assert.equal(answered.replied, 12);
  assert.equal(answered.caption, "Before");
  assert.equal(group({ reply_to_message: picture }).caption, "");
});

test("a selection from another chat keeps its text and author", () => {
  const { call } = dm({
    external_reply: {
      origin: {
        type: "user",
        date: 900,
        sender_user: { first_name: "Author" },
      },
    },
    quote: { text: "Selected", position: 0, is_manual: true },
  });
  assert.equal(call.quote, "Selected");
  assert.equal(call.projectReply.source, "Author");
  assert.equal(call.projectReply.unavailable, undefined);
  // Without a selection Telegram does not give the bot the text.
  const bare = dm({ external_reply: { origin: { type: "hidden_user" } } }).call;
  assert.equal(bare.quote, undefined);
  assert.equal(bare.projectReply.unavailable, true);
});

test("a protected, missing or foreign original is named as unavailable", () => {
  for (const patch of [
    { has_protected_content: true },
    { chat: { id: -42 } },
    { ephemeral_message_id: 1 },
    { text: undefined },
    { text: "/join " + "a".repeat(32) },
  ]) {
    const call = group({ reply_to_message: { ...theirs, ...patch } });
    assert.equal(call.quote, undefined);
    assert.equal(call.projectReply.unavailable, true);
    assert.doesNotMatch(JSON.stringify(call), /Text by|join/);
  }
  // The implicit reply to a topic is not a selection.
  const topic = group({
    is_topic_message: true,
    message_thread_id: 12,
    reply_to_message: theirs,
  });
  assert.equal(topic.topic, 12);
  assert.equal(topic.projectReply, undefined);
  assert.equal(topic.quote, undefined);
});

test("one file is taken from the message or from the one it answers", () => {
  const own = dm({ text: undefined, caption: "Describe it", document }).call;
  assert.equal(own.text, "Describe it");
  assert.equal(own.projectReply.file.file_id, "file");
  assert.equal(own.projectReply.attached, true);
  assert.equal(
    dm({ text: undefined, photo }).call.text,
    "Briefly describe what is in the attachment.",
  );
  const reply = group({
    reply_to_message: { ...theirs, text: undefined, caption: "Caption", photo },
  });
  assert.equal(reply.projectReply.file.file_id, "large");
  assert.equal(reply.quote, "Caption");
  // A selected fragment means the text, not the file next to it.
  assert.equal(
    group({
      reply_to_message: {
        ...theirs,
        text: undefined,
        caption: "Caption",
        photo,
      },
      quote: { text: "Caption", position: 0, is_manual: true },
    }).projectReply.file,
    undefined,
  );
  // Only the captioned item of an album is a request.
  assert.equal(dm({ text: undefined, photo, media_group_id: "1" }), undefined);
  assert.ok(
    dm({ text: undefined, caption: "Describe it", photo, media_group_id: "1" })
      .call,
  );
  const off = { ...bot, files: false };
  assert.match(
    dm({ text: undefined, photo }, off).say,
    /Attachments are turned off/,
  );
  const hidden = group(
    { reply_to_message: { ...theirs, text: undefined, photo } },
    off,
  );
  assert.equal(hidden.projectReply.file, undefined);
  assert.equal(hidden.projectReply.unavailable, true);
});

test("a voice message works in the dialog and as a reply to the bot", () => {
  const spoken = { text: undefined, entities: undefined, voice };
  const mine = { message_id: 40, from: it, chat: base.chat, text: "Answer" };
  assert.deepEqual(dm(spoken).call.voice, voice);
  assert.deepEqual(group({ ...spoken, reply_to_message: mine }).voice, voice);
  assert.equal(group(spoken), undefined);
  assert.equal(dm({ ...spoken, from: other }), undefined);
  // Someone else's recording is a file to read, never a request.
  const call = dm({
    text: "look into it",
    reply_to_message: { message_id: 4, from: other, voice },
  }).call;
  assert.equal(call.text, "look into it");
  assert.equal(call.voice, undefined);
  assert.equal(call.projectReply.file.kind, "voice");
});

test("the agent alone decides what the owner's words mean for the audience", () => {
  for (const text of [
    "answer me privately",
    "what do you personally think",
    "not here, send it to me",
  ]) {
    const call = group({ text: "@test_bot " + text });
    assert.equal(call.text, text);
    assert.equal(call.chat, base.chat.id);
  }
});

test("a guest call works in groups and personal dialogs", () => {
  const { call } = guest({
    chat: { id: 33, type: "private", first_name: "Friend", username: "friend" },
  });
  assert.equal(call.guest, "query");
  assert.equal(call.chat, 33);
  assert.equal(call.peerLabel, "Friend @friend");
  const silent = guest({ entities: [] });
  assert.deepEqual(silent.target, { guest: "query" });
  assert.match(silent.say, /Mention me as @test_bot/);
  assert.equal(guest({ text: "@test_bot /ping" }), undefined);
});

test("commands work in the owner's dialog, /new also by tag", () => {
  assert.equal(chatKey(dm({ text: "/new" }).fresh), "7");
  const topic = read({
    text: "@test_bot /new",
    is_topic_message: true,
    message_thread_id: 3,
  });
  assert.equal(chatKey(topic.fresh), base.chat.id + "/3");
  assert.equal(topic.target.chat_id, base.chat.id);
  assert.match(dm({ text: "/ping" }).say, /I am here/);
  assert.match(dm({ text: "/unknown hello" }).say, /do not know this command/);
  assert.match(dm({ text: "/start" }).say, /I am here\. Write a question/);
  assert.equal(dm({ text: "/bb" }).call.manual, "list");
  const pick = dm({ text: "/bb@test_bot task" }).call;
  assert.deepEqual([pick.manual, pick.text], ["pick", "task"]);
  // A command for another bot is not ours.
  assert.equal(dm({ text: "/bb@someone_else x" }), undefined);
});

test("pairing codes never become a request", () => {
  for (const text of [
    "/join " + "a".repeat(32),
    "/link",
    "/accounts",
    "/unlink 12",
    "to BB /join abc",
  ]) {
    assert.equal(dm({ text }), undefined, text);
    assert.equal(read({ text: "@test_bot " + text }), undefined, text);
  }
});

test("ordinary words close to commands stay ordinary", () => {
  for (const text of [
    "Site audit — make a checklist",
    "Go through the expenses in this table",
    "What is an archive?",
    "Pass on my greetings",
  ]) {
    assert.equal(group({ text: "@test_bot " + text }).text, text);
    assert.equal(dm({ text }).call.text, text);
  }
});

test("only accounts named in the owner's own words can be given access", () => {
  const named = (fields) => group(fields)?.people;
  const at = (text, ...marks) => ({
    text: "@Test_Bot " + text,
    entities: [
      mention,
      ...marks.map((m) => ({
        type: "mention",
        offset: 10 + text.indexOf(m.on),
        length: m.on.length,
        ...m,
      })),
    ],
  });
  const reply = { reply_to_message: theirs };
  assert.deepEqual(named(reply), [{ name: "reply", id: 12 }]);
  assert.equal(named(), undefined);
  // Telegram has no ID for a plain name, unless the reply shows its author.
  const text = at("link @second", { on: "@second" });
  assert.deepEqual(named(text), [{ name: "@second" }]);
  const author = { ...theirs, from: { ...other, username: "Second" } };
  assert.deepEqual(named({ ...text, reply_to_message: author }), [
    { name: "reply", id: 12 },
    { name: "@second", id: 12 },
  ]);
  assert.deepEqual(
    named(at("link Alex", { on: "Alex", type: "text_mention", user: other })),
    [{ name: "Alex", id: 12 }],
  );
  for (const fields of [
    // The bot itself, the owner, a channel and a forwarded message.
    { reply_to_message: { ...theirs, from: it } },
    { reply_to_message: { ...theirs, from: me } },
    { reply_to_message: { ...theirs, sender_chat: { id: -5 } } },
    { reply_to_message: { ...theirs, forward_date: 5 } },
    // A name inside a quoted block or somebody else's selected words.
    at("> @second", { on: "@second" }, { on: "> @second", type: "blockquote" }),
    { quote: { text: "link @second", entities: [] } },
  ])
    assert.equal(named(fields), undefined);
  const { call } = read(
    { from: other, ...reply, ...text },
    { ...bot, linked: { id: 12, since: 200 } },
  );
  assert.equal(call.people, undefined);
});

test("a linked account asks the bot about texts, voice, pictures and files", () => {
  const linked = { ...bot, linked: { id: 12, since: 200 } };
  const from = (fields = {}, key) =>
    read({ from: other, ...fields }, linked, key);
  const personal = (fields) =>
    from({
      chat: { id: 12, type: "private" },
      text: "question",
      entities: [],
      ...fields,
    });
  // Never another thread, even though the owner's own tag could reach it.
  const { call } = from({ reply_to_message: { ...theirs, from: it } });
  assert.deepEqual(
    [call.actor, call.linked, call.self, call.quote],
    [12, 200, true, "Text by others"],
  );
  // The hint about corrections belongs to the owner alone.
  assert.equal(call.replied, undefined);
  assert.equal(personal().call.linked, 200);
  assert.equal(group({}, linked).linked, undefined);
  const follow = from({
    text: "and more",
    entities: [],
    reply_to_message: { ...theirs, from: it },
  });
  assert.equal(follow.call.linked, 200);
  assert.equal(from({ text: "plain text", entities: [] }), undefined);
  assert.equal(personal({ date: 199 }), undefined);
  for (const [kind, fields] of [
    ["photo", { text: undefined, photo }],
    ["document", { text: undefined, document }],
    [
      "document",
      { reply_to_message: { ...theirs, chat: { id: 12 }, document } },
    ],
  ])
    assert.equal(personal(fields).call.projectReply.file.kind, kind);
  // In a group a voice message can only answer the bot, it carries no tag.
  for (const heard of [
    personal({ text: undefined, voice }),
    from({
      text: undefined,
      entities: undefined,
      voice,
      reply_to_message: { ...theirs, from: it },
    }),
  ])
    assert.deepEqual(
      [heard.call.voice.file_id, heard.call.linked, heard.call.self],
      [voice.file_id, 200, true],
    );
  // A new talk of this account keeps the owner's one in the same group.
  const again = from({ text: "@test_bot /new" }).fresh;
  assert.equal(chatKey(again), base.chat.id + "@12");
  assert.match(personal({ text: "/ping" }).say, /I am here/);
  for (const text of ["/bb Plan", "/pack", "/something"])
    assert.match(personal({ text })?.say ?? "/new", /\/new/);
  assert.match(personal({ text: "/start" }).say, /The account is connected/);
  assert.match(
    from({ guest_query_id: "query" }, "guest_message").say,
    /in a direct chat and in groups/,
  );
});
