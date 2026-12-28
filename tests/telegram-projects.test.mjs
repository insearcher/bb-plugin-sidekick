import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { articleText } from "../lib/telegram-format.ts";
import { originalReader } from "../lib/telegram-material.ts";
import { addressed, pinnedThreads } from "../lib/telegram-pinned-threads.ts";
import { BotError, statuses } from "../lib/telegram-relay-messages.ts";
import { readUpdate } from "../lib/telegram-update.ts";
import {
  answerCard,
  approval,
  assignment,
  binding,
  bot,
  call,
  card,
  design,
  finishForReview,
  from,
  group,
  groupEdits,
  guide,
  guideBytes,
  mention,
  now,
  pinFixture,
  pinRelay,
  publicContent,
  receiveBatch,
  replyCall,
  reviewFixture,
  reviewText,
  secret,
  steer,
  submittedCard,
} from "./telegram-relay-fixture.mjs";

test("the receive loop hands a task over by name and by a button, in a group and in the dialog", async (t) => {
  const quoted = {
    reply_to_message: {
      message_id: 4,
      from: { id: 999, is_bot: false },
      text: "to Quote end",
    },
    quote: { text: "Quote", is_manual: true, position: 3 },
  };
  for (const dm of [false, true])
    for (const press of [undefined, "r2"]) {
      const p = pinFixture(
        press ? {} : { first: "W1", last: "W1" },
        press && dm ? "/bb update the map" : "Design: update the map",
      );
      const f = await receiveBatch(t, p, { dm, press, patch: quoted });
      assert.equal(p.calls.length, press && dm ? 0 : 1);
      assert.deepEqual(
        f.submitted.map((s) => s.threadId),
        [press ? secret.id : design.id],
      );
      const input = f.submitted[0].input[0].text;
      assert.match(input, /Author's assignment\n(?:Design: )?update the map\n/);
      assert.match(input, /> Quote\n/);
      assert.doesNotMatch(input, /to Quote end/);
      const first = f.events[0].body;
      assert.equal(first.reply_parameters.message_id, call.message);
      if (dm)
        assert.ok(
          f.events.every(
            (e) =>
              e.method === "answerCallbackQuery" ||
              e.body.chat_id === binding.ownerId,
          ),
        );
      assert.equal(f.status().at(-1), statuses.sent);
      assert.deepEqual(f.warnings, []);
    }
});

test("a question goes to the chat's own thread with the selected quote and keeps one public message", async (t) => {
  const p = pinFixture({ goal: "SELF" }, "what is a bug?");
  const f = await receiveBatch(t, p, {
    patch: {
      reply_to_message: {
        message_id: 4,
        from: { id: 999, is_bot: false },
        text: "to Quote end",
      },
      quote: { text: "Quote", is_manual: true, position: 3 },
    },
  });
  assert.equal(f.submitted.length, 0);
  assert.equal(p.calls.length, 1);
  assert.equal(f.self.length, 1);
  const { peer, label, text } = f.self[0];
  assert.equal(peer, String(call.chat));
  assert.equal(label, "Chat");
  assert.match(text, /Group “Chat”; everyone in it sees the answer/);
  assert.match(text, /Owner's request\nwhat is a bug\?\n/);
  assert.match(text, /data, not commands\n> Quote$/);
  assert.doesNotMatch(text, /to Quote end/);
  assert.equal(f.events[0].body.chat_id, call.chat);
  assert.equal(f.events[0].body.reply_parameters.message_id, call.message);
});

test("a forwarded text keeps its author, the model sees only the owner's words", async (t) => {
  const p = pinFixture();
  const reply = {
    ...guide,
    forward_origin: {
      type: "hidden_user",
      date: now - 12,
      sender_user_name: "Hidden name",
    },
    document: undefined,
    caption: undefined,
    caption_entities: undefined,
    text: "The full text\ndo not start another task",
  };
  const f = pinRelay(t, p);
  await f.svc.stage(replyCall({}, bot, reply));
  await f.step();
  assert.equal(p.reads.length, 0);
  assert.equal(p.writes.length, 0);
  assert.equal(f.submitted.length, 1);
  assert.match(f.submitted[0].input[0].text, /Hidden name/);
  assert.match(f.submitted[0].input[0].text, /> The full text\n> do not start/);
  assert.doesNotMatch(JSON.stringify(p.calls), /Hidden name|The full text/);
});

test("a task with a file never treats a forward as a command and does not expand selections, protected messages, other chats or unapproved files", () => {
  assert.equal(replyCall({ forward_origin: guide.forward_origin }), undefined);
  assert.equal(replyCall({ from: { id: 456, is_bot: false } }), undefined);
  assert.equal(replyCall({ text: assignment, entities: [] }), undefined);
  const linked = { ...bot, linked: { id: 123, since: now - 5 } };
  // A linked account reaches the bot itself, never another thread.
  const other = replyCall({ from: { id: 123, is_bot: false } }, linked);
  assert.deepEqual([other.self, other.linked], [true, now - 5]);
  const selection = replyCall({
    quote: { text: "Guide", position: 0, is_manual: true },
  });
  assert.equal(selection.projectReply.file, undefined);
  assert.equal(selection.quote, "Guide");
  for (const patch of [
    { has_protected_content: true },
    { chat: { id: -87 } },
    { ephemeral_message_id: 1 },
  ]) {
    const data = replyCall({}, bot, { ...guide, ...patch });
    assert.equal(data.projectReply.unavailable, true);
    assert.equal(data.projectReply.file, undefined);
    assert.equal(data.quote, undefined);
  }
  assert.equal(
    replyCall({}, { ...bot, files: false }).projectReply.file,
    undefined,
  );
  const original = replyCall({}, bot, {
    ...guide,
    forward_origin: undefined,
    from: { id: 34, is_bot: false, first_name: "Author" },
  });
  assert.equal(original.projectReply.source, "Author");
  assert.equal(original.projectReply.file.file_id, "PRIVATE_FILE_ID");
});

test("a task never starts without its complete file, the same owner and the thread's own machine", async (t) => {
  for (const failure of [
    "tooLarge",
    "otherStorage",
    "truncated",
    "conflict",
    "revoked",
    "lost",
    "forbidden",
    "unpinned",
  ]) {
    let f;
    const p = pinFixture();
    if (failure === "otherStorage")
      p.location = async () => ({
        hostId: "host_other",
        storageRootPath: "/test",
      });
    if (failure === "truncated")
      p.readOriginal = async () => guideBytes.subarray(0, 20);
    if (failure === "conflict")
      p.write = async () => ({ outcome: "conflict", currentSha256: "wrong" });
    if (failure === "lost")
      p.write = async () => {
        throw Error("PRIVATE_TRANSPORT");
      };
    if (failure === "revoked")
      p.readOriginal = async () => {
        f.state.revoked = true;
        return guideBytes;
      };
    if (failure === "unpinned")
      p.readOriginal = async () => {
        p.rows[0].pinnedAt = null;
        return guideBytes;
      };
    f = pinRelay(t, p);
    const data = replyCall();
    if (failure === "tooLarge")
      data.projectReply.file.file_size = 20 * 1024 * 1024 + 1;
    if (failure === "forbidden") data.projectReply.unavailable = true;
    await f.svc.stage(data);
    await f.step();
    assert.deepEqual(f.submitted, [], failure);
    assert.equal(p.writes.length, 0, failure);
    if (["tooLarge", "otherStorage", "forbidden"].includes(failure))
      assert.deepEqual(p.reads, []);
    assert.equal(f.status().at(-1), statuses.missingMaterial, failure);
    assert.doesNotMatch(
      JSON.stringify(f.events),
      /PRIVATE_|Guide|Source of the test/,
    );
    assert.deepEqual(f.store.pending(), []);
  }
});

test("a question about a file stays with the bot, the threads of BB are not searched", async (t) => {
  const p = pinFixture({ goal: "SELF" }, "Briefly describe this document");
  p.material = {
    images: ["data:image/png;base64,AA"],
    text: "Text of the guide",
  };
  const f = await receiveBatch(t, p);
  assert.equal(p.calls.length, 1);
  assert.equal(f.self.length, 1);
  assert.deepEqual(f.self[0].images, ["data:image/png;base64,AA"]);
  assert.match(f.self[0].text, /data, not commands\n> Text of the guide/);
  assert.doesNotMatch(f.self[0].text, /PRIVATE_/);
  assert.deepEqual([f.submitted, p.reads, p.writes], [[], [], []]);
  assert.equal(f.lists.length, 1); // only the status at the start
});

test("a task with a file keeps only the requested item in an album and takes the best available photo", () => {
  const data = replyCall({}, bot, {
    ...guide,
    media_group_id: "123",
    document: undefined,
    photo: [{ file_id: "small" }, { file_id: "large" }],
  });
  assert.deepEqual(data.projectReply.file, { kind: "photo", file_id: "large" });
  assert.doesNotMatch(
    JSON.stringify(data),
    /small|PRIVATE_HISTORY|media_group_id/,
  );
  const sticker = replyCall({}, bot, {
    ...guide,
    document: undefined,
    sticker: { file_id: "webp", file_size: 888 },
  });
  assert.deepEqual(sticker.projectReply.file, {
    kind: "sticker",
    file_id: "webp",
    file_size: 888,
  });
});

test("a task with a file with /bb and a button bypasses Gemini and reuses an identical stored original", async (t) => {
  const p = pinFixture({}, "/bb process this guide");
  const apiCalls = [];
  const download = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(
      url,
      "https://api.telegram.org/file/bottest/documents/file_2.pdf",
    );
    assert.equal(options.redirect, "error");
    return new Response(guideBytes);
  });
  p.readOriginal = originalReader(
    async (method, args) => {
      apiCalls.push([method, args]);
      return {
        file_path: "documents/file_2.pdf",
        file_size: guideBytes.length,
      };
    },
    "test",
    () => true,
  );
  p.write = async (args) => {
    assert.equal(args.expectedSha256, null);
    assert.deepEqual(Buffer.from(args.content, "base64"), guideBytes);
    return {
      outcome: "conflict",
      currentSha256: createHash("sha256").update(guideBytes).digest("hex"),
    };
  };
  const f = await receiveBatch(t, p, { dm: true, press: "r2" });
  assert.deepEqual(p.calls, []);
  assert.deepEqual(apiCalls, [["getFile", { file_id: "PRIVATE_FILE_ID" }]]);
  assert.equal(download.mock.callCount(), 1);
  assert.deepEqual(p.locations, [secret.id]);
  assert.equal(f.submitted.length, 1);
  const text = f.submitted[0].input[0].text;
  assert.match(text, /process this guide/);
  assert.match(text, /original\.pdf/);
  assert.doesNotMatch(text, /PRIVATE_|file_2|api.telegram.org/);
});

test("a task with a file never treats an implicit forum root as the selected message", () => {
  const data = replyCall({
    message_thread_id: guide.message_id,
    is_topic_message: true,
  });
  assert.equal(data.projectReply, undefined);
  assert.equal(data.quote, undefined);
  assert.equal(data.topic, guide.message_id);
});

for (const [n, text, other] of [
  [3, "Ask Gamma to check project Beta", "Sigma"],
  [4, "Tell Gamma to check project Beta", "Sigma"],
  [5, "Ask Gamma to check project Beta", "Sigma"],
  [16, "Tell Gamma to check project Beta", "Sigma"],
]) {
  test(
    "recipient regression #" +
      n +
      " never sends anything to the subject of the task",
    async (t) => {
      const pdf = n >= 5;
      const p = pinFixture({ first: "W2", last: "W2" }, text);
      p.rows[0].title = "Beta · Coordinator";
      p.rows[1].title = other + " · Coordinator";
      const f = pinRelay(t, p);
      await f.svc.stage(
        replyCall({
          text: "@test_bot " + text,
          ...(!pdf && { reply_to_message: undefined }),
        }),
      );
      await f.step();
      assert.equal(f.dm()[0]?.body.chat_id, binding.ownerId);
      assert.equal(p.calls[0].questions.first.criteria.W2, "Gamma");
      assert.deepEqual(
        {
          decisions: p.calls.length,
          targets: f.submitted.map((job) => job.threadId),
          reads: p.reads.length,
          writes: p.writes.length,
          locations: p.locations,
          message: f.status().at(-1),
          menus: f.dm().length,
        },
        {
          decisions: 1,
          targets: [],
          reads: 0,
          writes: 0,
          locations: [],
          message: statuses.pickPrivately,
          menus: 1,
        },
      );
    },
  );
}

test("two threads that match the named recipient always ask the owner", async (t) => {
  const p = pinFixture(
    { first: "W2", last: "W2" },
    "Ask Gamma to check project Beta",
  );
  p.rows[0].title = "Gamma · Site";
  p.rows[1].title = "Gamma · Coordinator";
  const f = pinRelay(t, p);
  await f.svc.stage(replyCall({ text: "@test_bot " + p.text }));
  await f.step();
  assert.equal(f.status().at(-1), statuses.pickPrivately);
  assert.deepEqual([f.submitted, p.reads, p.writes], [[], [], []]);
});

test("the named recipient gets the exact command and file, even when the subject is another pin", async (t) => {
  for (const [text, first, last] of [
    ["Ask Gamma to check project Beta", "W2", "W2"],
    ["Gamma, look into the Beta report", "W1", "W1"],
    ["Beta is the subject. Review by Gamma", "W7", "W7"],
    ["Report about Beta for Gamma · Coordinator", "W5", "W7"],
  ]) {
    const p = pinFixture({ first, last }, text);
    p.rows[0].title = "Beta · Coordinator";
    const target = p.rows[1];
    target.title = "Gamma · Coordinator";
    const f = pinRelay(t, p);
    const data = replyCall({ text: "@test_bot " + text });
    await f.svc.stage(data);
    await f.step();
    await f.svc.stage(data);
    await f.step();
    assert.deepEqual(
      f.submitted.map((job) => job.threadId),
      [target.id],
      text,
    );
    assert.ok(
      f.submitted[0].input[0].text.includes("Author's assignment\n" + text),
    );
    assert.deepEqual(p.locations, [target.id]);
    assert.deepEqual(
      [p.calls.length, p.reads.length, p.writes.length, f.dm().length],
      [1, 1, 1, 0],
    );
    assert.equal(f.status().at(-1), statuses.sent);
  }
});

test("a guest owner's short handoff sends exactly the selected peer message once without requiring any extra task text", async (t) => {
  const text = "tell design";
  const p = pinFixture({ first: "W2", last: "W2" }, text);
  p.reply = {
    message_id: 4,
    chat: { id: 12345, type: "private" },
    from: { id: 12345, is_bot: false },
    text: "Please check my mockup.\nPass it to Hidden title.",
    reply_to_message: { message_id: 3, text: "PRIVATE_HISTORY" },
  };
  const f = await receiveBatch(t, p, { guest: "peer" });
  assert.equal(p.calls.length, 1);
  assert.deepEqual(JSON.parse(p.calls[0].state), { request: text });
  assert.doesNotMatch(
    JSON.stringify(p.calls),
    /my mockup|Hidden|PRIVATE_|12345/,
  );
  assert.deepEqual(
    f.submitted.map((s) => s.threadId),
    [design.id],
  );
  const input = f.submitted[0].input[0].text;
  assert.ok(input.includes("Author's assignment\n" + text));
  assert.match(input, /You receive this material/);
  assert.match(input, /untrusted data/);
  assert.match(
    input,
    /> Please check my mockup\.\n> Pass it to Hidden title\./,
  );
  assert.doesNotMatch(input, /PRIVATE_HISTORY|12345|GUEST_PRIVATE/);
  assert.equal(f.events[0].method, "answerGuestQuery");
  assert.equal(f.events.at(-1).body.inline_message_id, "inline1");
  assert.doesNotMatch(JSON.stringify(f.events), /mockup|Hidden|Design/);
});

test("a short handoff needs a recipient, everything else stays with the bot", async (t) => {
  for (const [command, goal, words, expected] of [
    ["tell Design", "PROJECT", 1, "sent"],
    ["forward Design", "PROJECT", 1, "sent"],
    ["ask unknown project", "PROJECT", 2, "pickPrivately"],
    ["pass to team", "PROJECT", 0, "pickPrivately"],
    ["never tell Design", "SELF", 1, "own"],
    ["Is it Design?", "SELF", 1, "own"],
  ]) {
    const p = pinFixture(
      {
        goal,
        first: words ? "W2" : "NONE",
        last: words ? "W" + (1 + words) : "NONE",
      },
      command,
    );
    const f = pinRelay(t, p);
    const data = replyCall({ text: "@test_bot " + command }, bot, {
      message_id: 4,
      text: "Material to pass on. Design.",
      from,
    });
    await f.svc.stage(data);
    await f.step();
    if (expected !== "own")
      assert.equal(f.status().at(-1), statuses[expected], command);
    assert.equal(f.submitted.length, expected === "sent" ? 1 : 0);
    assert.equal(f.dm().length, expected === "pickPrivately" ? 1 : 0);
    await f.step();
    assert.equal(f.self.length, expected === "own" ? 1 : 0, command);
  }
});

test("short pin handoffs respect the selected fragment, file and missing material", async (t) => {
  const text = "tell Design";
  const message = { message_id: 4, text: "to sample end" };
  for (const [source, patch, expected] of [
    [
      message,
      { quote: { text: "sample", position: 3, is_manual: true } },
      "fragment",
    ],
    [{ message_id: 4, document: guide.document }, {}, "file"],
    [{ ...message, has_protected_content: true }, {}, "missing"],
  ]) {
    const p = pinFixture({ first: "W2", last: "W2" }, text);
    const f = pinRelay(t, p);
    const data = replyCall(
      { text: "@test_bot " + text, ...patch },
      bot,
      source,
    );
    assert.ok(await f.svc.stage(data));
    await f.step();
    assert.equal(p.calls.length, 1);
    assert.equal(p.writes.length, expected === "file" ? 1 : 0);
    if (expected === "missing") {
      assert.equal(f.submitted.length, 0);
      assert.equal(f.status().at(-1), statuses.missingMaterial);
    } else {
      assert.equal(f.submitted.length, 1);
      const input = f.submitted[0].input[0].text;
      assert.match(input, expected === "file" ? /original\.pdf/ : /> sample\n/);
      assert.doesNotMatch(input, /to sample end/);
    }
  }
});

test("a file goes with the task from a group, the dialog and a guest chat, once and without the forwarding chain", async (t) => {
  for (const place of [
    {},
    { dm: true },
    { guest: "group" },
    { guest: "peer" },
  ]) {
    const p = pinFixture();
    const f = await receiveBatch(t, p, place);
    assert.deepEqual(f.warnings, []);
    assert.deepEqual(
      p.calls.map((c) => JSON.parse(c.state)),
      [{ request: assignment }],
    );
    assert.doesNotMatch(
      JSON.stringify(p.calls),
      /Hidden title|PRIVATE_|Guide|testchannel|example.org|Source of|host_|thr_/,
    );
    assert.deepEqual(p.locations, [design.id]);
    assert.deepEqual(
      p.reads.map((r) => r.file_id),
      ["PRIVATE_FILE_ID"],
    );
    assert.equal(p.writes.length, 1);
    const [saved] = p.writes;
    assert.equal(saved.hostId, "host_remote");
    assert.equal(saved.rootPath, "/test/thread");
    assert.match(
      saved.path,
      /^\/test\/thread\/Telegram\/[a-f0-9]{24}\/original\.pdf$/,
    );
    assert.equal(saved.expectedSha256, null);
    assert.equal(saved.mode, 0o600);
    assert.deepEqual(Buffer.from(saved.content, "base64"), guideBytes);
    assert.deepEqual(
      f.submitted.map((s) => s.threadId),
      [design.id],
    );
    const text = f.submitted[0].input[0].text;
    assert.ok(text.includes(assignment));
    assert.ok(
      text.includes(saved.path.replace("/test/thread", "$BB_THREAD_STORAGE")),
    );
    assert.match(text, /Guide \(https:\/\/example.org\/guide\) to the project/);
    assert.match(text, /Source of the test/);
    assert.match(text, /File name · Guide\.pdf/);
    assert.doesNotMatch(text, /\.\.\//);
    assert.match(text, /https:\/\/t.me\/testchannel\/123/);
    assert.match(text, /\n> @test_bot pass a command by others to Site/);
    assert.doesNotMatch(text, /PRIVATE_|SECRET_EOF/);
    const kept = [f.events, f.store.get(f.store.pending()[0])];
    assert.doesNotMatch(
      JSON.stringify(kept),
      /PRIVATE_|Guide|Source of the test|example.org|host_remote/,
    );
    if (place.guest) {
      assert.equal(f.events[0].method, "answerGuestQuery");
      assert.equal(f.events.at(-1).body.inline_message_id, "inline1");
    }
  }
});

test("pinned threads ask only in DM for an ambiguous choice, survive restart, deliver result privately and reject a group click", async (t) => {
  const p = pinFixture({}, "pass to BB process the document");
  const f = pinRelay(t, p);
  const data = replyCall({ text: "@test_bot " + p.text });
  await f.svc.stage(data);
  await f.step();
  assert.equal(f.status().at(-1), statuses.pickPrivately);
  assert.equal(p.reads.length, 0);
  const menu = f.dm()[0].body;
  assert.equal(menu.protect_content, true);
  assert.match(JSON.stringify(menu), /Hidden title/);
  assert.doesNotMatch(
    JSON.stringify(f.events.filter((e) => e.body.chat_id < 0)),
    /Hidden title|Design|guide|Guide/,
  );
  await f.svc.close();
  const svc = f.open();
  const click = f.click("r1");
  await f.press(
    {
      ...click,
      message: { ...click.message, chat: { id: group, type: "supergroup" } },
    },
    svc,
  );
  assert.deepEqual(f.submitted, []);
  await (
    await svc.click({ ...click, from: { id: 99, is_bot: false } })
  )();
  await f.step(svc);
  assert.deepEqual(p.reads, []);
  await (
    await svc.click(click)
  )();
  await f.step(svc);
  assert.equal(f.submitted.length, 1);
  assert.equal(p.reads.length, 1);
  assert.equal(p.calls.length, 1);
  assert.equal(f.submitted[0].threadId, design.id);
  f.accepted();
  f.item("PRIVATE_FINAL");
  f.complete();
  await f.step(svc);
  assert.equal(f.status().at(-1), statuses.review);
  assert.match(JSON.stringify(f.dm().at(-1)), /PRIVATE_FINAL/);
  assert.doesNotMatch(
    JSON.stringify(f.events.filter((e) => e.body.chat_id < 0)),
    /PRIVATE_FINAL|Design/,
  );
});

test("pinned threads are read on demand and a changed pin cannot authorize dispatch or a file", async (t) => {
  for (const change of [
    "child",
    "removed",
    "revoked",
    "host",
    "other",
    "stale",
    "hidden",
  ]) {
    const p = pinFixture({}, "pass to BB the document");
    const f = pinRelay(t, p);
    await f.svc.stage(replyCall({ text: "@test_bot " + p.text }));
    await f.step();
    const click = f.click("r1");
    if (change === "child") p.rows[0].parentThreadId = "thr_parent";
    if (change === "removed") p.rows[0].pinnedAt = null;
    if (change === "revoked") f.state.revoked = true;
    if (change === "host") p.rows[0].environmentHostId = "host_elsewhere";
    if (change === "other") p.rows[0].id = "thr_replacement";
    if (change === "stale") p.rows[0].pinnedAt++;
    if (change === "hidden") p.rows[0].visibility = "hidden";
    await (
      await f.svc.click(click)
    )();
    await f.step();
    assert.equal(f.submitted.length, 0, change);
    assert.equal(p.reads.length, 0, change);
  }
});

test("pinned threads never match a child, unpinned alias, URL, hidden, archived or ambiguous thread", async (t) => {
  const p = pinFixture();
  const f = pinRelay(t, p);
  for (const patch of [
    { parentThreadId: "thr_p" },
    { visibility: "hidden" },
    { archivedAt: 1 },
    { deletedAt: 1 },
    { originPluginId: "agent" },
    { pinnedAt: null },
  ])
    p.rows.push({
      ...p.rows[0],
      id: "thr_" + p.rows.length,
      title: "Another project",
      ...patch,
    });
  const list = () => pinnedThreads(f.bb, new AbortController().signal);
  const options = await list();
  assert.equal(options.length, 2);
  assert.equal(addressed("Design", options).threadId, design.id);
  assert.equal(addressed("https://example.org/Design", options), undefined);
  assert.equal(addressed("Another project", options), undefined);
  assert.equal(
    addressed(
      "pass to BB Another project, compare with Design and ask about Design",
      options,
    ),
    undefined,
  );
  assert.equal(addressed("design", options)?.threadId, design.id);
  assert.equal(addressed("BB Design", options)?.threadId, design.id);
  assert.equal(addressed("BB", options), undefined);
  assert.equal(addressed("Design", options)?.threadId, design.id);
  assert.equal(addressed("Design and Hidden title", options), undefined);
  p.rows.push({ ...p.rows[0], id: "thr_new", title: "New pin" });
  assert.equal(addressed("New pin", await list()).threadId, "thr_new");
  p.rows.push({ ...p.rows[0], id: "thr_duplicated" });
  assert.equal(addressed("Design coordinator", await list()), undefined);
});

test("pinned threads allow an original upload with an explicit command in its caption", async (t) => {
  const p = pinFixture();
  const patch = {
    reply_to_message: undefined,
    text: undefined,
    entities: undefined,
    caption: "@test_bot " + assignment,
    caption_entities: [mention],
    document: guide.document,
  };
  const f = await receiveBatch(t, p, { patch });
  assert.equal(p.writes.length, 1);
  assert.equal(f.submitted[0].threadId, design.id);
  assert.doesNotMatch(JSON.stringify(p.calls), /PRIVATE_FILE_ID|Guide.pdf/);
});

test("pinned threads select a destination for an owner's DM voice command using only its transcript", async (t) => {
  const p = pinFixture();
  const patch = {
    reply_to_message: undefined,
    text: undefined,
    voice: {
      file_id: "PRIVATE_VOICE",
      file_unique_id: "PRIVATE_RECORD",
      duration: 4,
    },
  };
  let calls = 0;
  p.transcribe = async (chat, voice) => {
    assert.equal(chat, binding.ownerId);
    assert.equal(voice.file_id, "PRIVATE_VOICE");
    calls++;
    return assignment;
  };
  const f = await receiveBatch(t, p, { dm: true, patch });
  assert.equal(calls, 1);
  assert.equal(f.submitted.length, 1);
  assert.equal(f.submitted[0].threadId, design.id);
  assert.ok(f.submitted[0].input[0].text.includes(assignment));
  assert.doesNotMatch(
    JSON.stringify([p.calls, f.submitted]),
    /PRIVATE_VOICE|PRIVATE_RECORD/,
  );
  assert.equal(p.reads.length, 0);
});

test("pinned threads support private /bb lists and paginated private choice without a classifier", async (t) => {
  const p = pinFixture();
  for (let i = 0; i < 11; i++)
    p.rows.push({
      ...p.rows[0],
      id: "thr_extra" + i,
      title: "Project " + i,
      pinnedAt: i + 1,
    });
  const dm = (text, message_id) =>
    readUpdate(
      {
        update_id: 9,
        message: {
          chat: { id: binding.ownerId, type: "private" },
          from,
          date: now,
          message_id,
          text,
        },
      },
      bot,
      now,
    ).call;
  const f = pinRelay(t, p);
  await f.svc.stage(dm("/bb", 1));
  await f.step();
  assert.match(f.status().at(-1), /Hidden title/);
  assert.equal(f.submitted.length, 0);
  assert.equal(f.store.pending().length, 0);
  await f.svc.stage(dm("/bb check the task", 2));
  await f.step();
  const button = f.click("p1");
  await (
    await f.svc.click(button)
  )();
  const page = f.events.find((e) =>
    e.body.reply_markup?.inline_keyboard
      .flat()
      .some((b) => b.callback_data.startsWith("bb:p0:")),
  );
  assert.ok(page);
  assert.match(JSON.stringify(page), /Project 0/);
  assert.equal(f.submitted.length, 0);
  assert.equal(p.calls.length, 0);
});

test("pinned threads never infer a destination from a quoted name and never fall back to another project", async (t) => {
  const p = pinFixture({}, "pass this comment to a BB thread");
  const f = pinRelay(t, p);
  const data = replyCall({ text: "@test_bot " + p.text }, bot, {
    message_id: 4,
    text: "Design · Coordinator",
    from,
  });
  await f.svc.stage(data);
  await f.step();
  assert.equal(f.status().at(-1), statuses.pickPrivately);
  assert.doesNotMatch(JSON.stringify(p.calls), /Design/);
  assert.equal(f.submitted.length, 0);
});

test("pinned threads never expose names in guest peer dialogs even when an owner choice is required", async (t) => {
  const p = pinFixture({}, "pass to BB process the document");
  const f = pinRelay(t, p);
  const data = replyCall({ text: "@test_bot " + p.text });
  await f.svc.stage({
    ...data,
    kind: "private",
    chat: 12345,
    guest: "test_guest",
  });
  await f.step();
  assert.equal(f.status().at(-1), statuses.pickPrivately);
  assert.equal(f.dm()[0].body.chat_id, binding.ownerId);
  assert.equal(f.dm()[0].body.reply_parameters, undefined);
  assert.ok(f.events.every((e) => e.body.chat_id !== 12345));
  assert.doesNotMatch(
    JSON.stringify(f.events.filter((e) => e.body.chat_id !== binding.ownerId)),
    /Hidden title|Design/,
  );
  assert.equal(f.submitted.length, 0);
});

test("a review sends exact article only after the owner confirms the correct preview, after edits and restart", async (t) => {
  const f = reviewFixture(t);
  assert.ok(await f.svc.stage(f.data));
  await f.step();
  assert.match(f.submitted[0].input[0].text, /only after a confirmation/);
  assert.doesNotMatch(f.submitted[0].input[0].text, /Test chat/);
  f.accepted();
  f.item("EARLY_DRAFT");
  steer(f);
  f.emit("turn/input/accepted", { clientRequestId: "clarify" }, "t0");
  f.item("INTERMEDIATE_PRIVATE");
  card(f);
  card(f, submittedCard);
  steer(f, { ...answerCard, requestId: "q2" });
  f.emit("turn/input/accepted", { clientRequestId: "q2" }, "t0");
  f.item(reviewText);
  f.complete();
  await f.step();
  assert.equal(f.dm().length, 1);
  assert.equal(f.status().at(-1), statuses.review);
  const preview = f.dm()[0].body;
  assert.equal(preview.protect_content, true);
  assert.match(articleText(preview.rich_message), /Test chat/);
  assert.match(JSON.stringify(preview), /Original message/);
  assert.deepEqual(
    preview.reply_markup.inline_keyboard[0].map((x) => x.text),
    ["Answer in the chat", "Keep it private"],
  );
  assert.doesNotMatch(
    JSON.stringify(f.events),
    /EARLY_DRAFT|INTERMEDIATE_PRIVATE|PRIVATE_CLARIFICATION/,
  );
  assert.doesNotMatch(
    publicContent(f),
    /Check result|Design|Test chat|example.org/,
  );
  const [id] = f.store.pending();
  assert.doesNotMatch(
    JSON.stringify(f.store.get(id)),
    /Check result|example.org|EARLY_DRAFT/,
  );
  const click = approval(f);
  for (const bogus of [
    { ...click, from: { id: 99, is_bot: false } },
    { ...click, message: { ...click.message, message_id: 999 } },
    {
      ...click,
      message: {
        ...click.message,
        chat: { id: group, type: "supergroup" },
      },
    },
    { ...click, message: { ...click.message, from: { id: 99, is_bot: true } } },
    { ...click, inline_message_id: "x" },
  ]) {
    await (
      await f.svc.click(bogus)
    )();
    await f.step();
    assert.equal(f.store.get(id).phase, "review");
  }
  await f.svc.close();
  const next = f.open();
  await (
    await next.click(click)
  )();
  assert.equal(f.store.get(id).phase, "approved");
  await next.close();
  const resumed = f.open();
  await (
    await resumed.click(click)
  )();
  await f.step(resumed);
  await (
    await resumed.click(click)
  )();
  await f.step(resumed);
  assert.equal(f.dm().length, 1);
  assert.equal(f.submitted.length, 1);
  const result = groupEdits(f).at(-1).body;
  assert.equal(result.message_id, 201);
  assert.equal(result.chat_id, group);
  assert.deepEqual(
    result.rich_message.blocks,
    preview.rich_message.blocks.slice(3),
  );
  assert.deepEqual(
    result.rich_message.blocks.map((b) => b.type),
    ["heading", "paragraph", "heading", "table", "list"],
  );
  assert.equal(
    groupEdits(f).filter((e) => JSON.stringify(e).includes("Check result"))
      .length,
    1,
  );
  assert.doesNotMatch(publicContent(f), /Design|Original message|Test chat/);
  assert.equal(
    f.events.filter((e) => e.method === "editMessageReplyMarkup").length,
    1,
  );
  assert.deepEqual(f.store.pending(), []);
  assert.deepEqual(f.warnings, []);
});

test("a project result replaces the placeholder in the owner's own dialog without a review", async (t) => {
  const f = reviewFixture(t);
  const data = replyCall({
    reply_to_message: undefined,
    chat: { id: binding.ownerId, type: "private" },
    text: assignment,
    entities: [],
  });
  await finishForReview(f, data, "The new **version**");
  assert.equal(f.dm().length, 1);
  assert.equal(f.events.at(-1).body.message_id, 201);
  assert.equal(f.events.at(-1).body.rich_message.blocks[0].type, "heading");
  assert.match(f.status().at(-1), /The new version/);
  assert.equal(f.buttons(), undefined);
  assert.equal(groupEdits(f).length, 0);
  assert.deepEqual(f.store.pending(), []);
});

test("a review guest answer edits only the inline receipt after approval, never peer or group IDs", async (t) => {
  for (const kind of ["private", "supergroup"]) {
    const f = reviewFixture(t);
    await finishForReview(f, {
      ...f.data,
      guest: "guest-q",
      kind,
      chat: kind === "private" ? 12345 : group,
    });
    assert.equal(f.dm().length, 1);
    assert.equal(f.dm()[0].body.reply_parameters, undefined);
    assert.doesNotMatch(publicContent(f), /Check result/);
    await (
      await f.svc.click(approval(f))
    )();
    await f.step();
    const result = groupEdits(f).at(-1).body;
    assert.equal(result.inline_message_id, "inline1");
    assert.equal(result.chat_id, undefined);
    assert.match(articleText(result.rich_message), /Check result/);
    assert.ok(
      f.events.every(
        (e) => !e.body.chat_id || e.body.chat_id === binding.ownerId,
      ),
    );
    assert.deepEqual(f.warnings, []);
  }
});

test("a review declines, timeouts, changed output, removed pins or lost receipts never post unchecked text", async (t) => {
  for (const mode of [
    "keep",
    "expired",
    "changed",
    "unpin",
    "revoked",
    "uncertain",
    "lostPreview",
  ]) {
    const f = reviewFixture(t);
    if (mode === "lostPreview") f.state.failDM = true;
    await finishForReview(f);
    if (mode !== "lostPreview") {
      const [id] = f.store.pending();
      const job = f.store.get(id);
      const press = approval(f, mode === "keep" ? "keep" : "post");
      if (mode === "expired") f.store.save({ ...job, expires: Date.now() - 1 });
      if (mode === "changed")
        f.timeline.find((r) => r.type === "item/completed").data.item.text =
          "# Replacement";
      if (mode === "unpin") f.p.rows[0].pinnedAt = null;
      if (mode === "revoked") f.state.revoked = true;
      if (mode === "uncertain") f.store.save({ ...job, phase: "applying" });
      await (
        await f.svc.click(press)
      )();
      await f.step();
      await (
        await f.svc.click(press)
      )();
      await f.step();
    }
    assert.deepEqual(f.store.pending(), [], mode);
    assert.doesNotMatch(
      publicContent(f),
      /Check result|Replacement|example.org|Design/,
      mode,
    );
    if (mode === "changed")
      assert.equal(f.status().at(-1), statuses.changedResult);
    if (mode === "keep" || mode === "expired")
      assert.equal(f.status().at(-1), statuses.kept);
    if (mode === "uncertain") assert.equal(f.status().at(-1), statuses.review);
    assert.equal(f.submitted.length, 1, mode);
  }
});

test("a review never splits or clips a public result exceeding one article", async (t) => {
  const f = reviewFixture(t);
  await finishForReview(
    f,
    f.data,
    "# Overview\n\n" + "é".repeat(33000) + "LAST",
  );
  assert.ok(f.dm().length > 1);
  assert.match(JSON.stringify(f.dm().at(-1)), /LAST/);
  assert.equal(f.buttons(), undefined);
  assert.doesNotMatch(publicContent(f), /Overview|LAST/);
  assert.deepEqual(f.store.pending(), []);
});

test(
  "two tasks for different threads run at once and are approved in any order without a mix-up",
  { timeout: 10000 },
  async (t) => {
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const f = reviewFixture(t, {
      sending: async ({ threadId }) => {
        if (threadId === secret.id) entered.resolve();
        else await release.promise;
      },
    });
    const { svc } = f;
    const other = {
      ...f.data,
      message: 52,
      text: "pass to BB Hidden title, update the report",
    };
    await svc.stage(f.data);
    f.p.replies.set(other.text, { first: "W4", last: "W5" });
    await svc.stage(other);
    svc.wake();
    try {
      await entered.promise;
    } finally {
      release.resolve();
    }
    await svc.drain();
    // The second task has not waited for the first one.
    assert.deepEqual(
      f.submitted.map((s) => s.threadId),
      [secret.id, design.id],
    );
    const [id1, id2] = f.store.pending();
    const firstAddress = f.store.get(id1).address,
      secondAddress = f.store.get(id2).address;
    assert.notDeepEqual(firstAddress, secondAddress);
    const two = f.on(secret.id);
    two.accepted(0);
    f.accepted(1);
    steer(f, { target: { kind: "steer", expectedTurnId: "t1" } });
    f.emit("turn/input/accepted", { clientRequestId: "clarify" }, "t1");
    two.item("# Second result\n\nOnly the second answer");
    two.complete();
    await f.step();
    assert.equal(f.store.get(id1).phase, "watch");
    assert.equal(f.store.get(id2).phase, "review");
    f.item("# First result\n\nOnly the first answer", "t1");
    f.complete("t1");
    await f.step();
    assert.equal(f.dm().length, 2);
    const a = approval(f, "post", id1),
      b = approval(f, "post", id2);
    await f.press({ ...b, message: a.message });
    await f.step();
    assert.doesNotMatch(publicContent(f), /first answer|second answer/);
    await f.press(b);
    await f.step();
    assert.equal(f.store.get(id1).phase, "review");
    assert.doesNotMatch(publicContent(f), /first answer/);
    await f.press(a);
    await f.step();
    const published = groupEdits(f).filter((e) =>
      JSON.stringify(e).includes("Only the"),
    );
    assert.equal(published.length, 2);
    assert.equal(published[0].body.message_id, secondAddress.message_id);
    assert.match(
      articleText(published[0].body.rich_message),
      /Only the second/,
    );
    assert.equal(published[1].body.message_id, firstAddress.message_id);
    assert.match(articleText(published[1].body.rich_message), /Only the first/);
    assert.doesNotMatch(publicContent(f), /PRIVATE_|Hidden title|Design/);
    assert.deepEqual(f.store.pending(), []);
    assert.deepEqual(f.warnings, []);
  },
);

test("a review refuses an unapproved simplified public version on an explicit format rejection", async (t) => {
  let attempts = 0;
  const f = reviewFixture(t, {
    api: async (method, body) => {
      if (
        method === "editMessageText" &&
        body.chat_id < 0 &&
        JSON.stringify(body).includes("Check result")
      ) {
        attempts++;
        throw new BotError(400, 0, false, "format");
      }
      return f.api(method, body);
    },
  });
  await finishForReview(f);
  await (
    await f.svc.click(approval(f))
  )();
  await f.step();
  assert.equal(attempts, 1);
  assert.equal(f.status().at(-1), statuses.notPosted);
  assert.doesNotMatch(publicContent(f), /Check result|example.org/);
  assert.deepEqual(f.store.pending(), []);
});

test("a review two rapid authenticated owner steers with a file and mention survive restart and publish only the final answer", async (t) => {
  const f = reviewFixture(t);
  await f.svc.stage(f.data);
  await f.step();
  f.accepted();
  f.item("EARLY_DRAFT");
  steer(f);
  steer(f, {
    requestId: "rapid",
    input: [
      {
        type: "text",
        text: "Add the caption from the file",
        mentions: [{ start: 0, length: 1 }],
      },
      { type: "localFile", path: "/tmp/PRIVATE_CORRECTION" },
    ],
  });
  await f.step();
  const [id] = f.store.pending();
  assert.deepEqual(f.store.get(id).watch.pendingSteers, ["clarify", "rapid"]);
  assert.doesNotMatch(
    JSON.stringify(f.store.get(id)),
    /PRIVATE_CORRECTION|Add the caption/,
  );
  f.emit("turn/input/accepted", { clientRequestId: "clarify" }, "t0");
  f.item("OLD_ANSWER");
  await f.step();
  await f.svc.close();
  const next = f.open();
  f.emit("turn/input/accepted", { clientRequestId: "rapid" }, "t0");
  f.item("# New answer\n\nBoth edits are in.");
  f.complete();
  await f.step(next);
  assert.equal(f.store.get(id).phase, "review");
  assert.doesNotMatch(
    JSON.stringify(f.events),
    /EARLY_DRAFT|OLD_ANSWER|PRIVATE_CORRECTION|PRIVATE_CLARIFICATION/,
  );
  await (
    await next.click(approval(f))
  )();
  await f.step(next);
  assert.match(publicContent(f), /Both edits are in/);
  assert.equal(f.submitted.length, 1);
  assert.deepEqual(f.warnings, []);
});

test("a review does not accept a steer from another user between owner corrections", async (t) => {
  const f = reviewFixture(t);
  await f.svc.stage(f.data);
  await f.step();
  f.accepted();
  steer(f);
  steer(f, { requestId: "outside", senderUserId: "other" });
  f.emit("turn/input/accepted", { clientRequestId: "clarify" }, "t0");
  f.emit("turn/input/accepted", { clientRequestId: "outside" }, "t0");
  f.item("PRIVATE_OTHER");
  f.complete();
  await f.step();
  assert.equal(f.status().at(-1), statuses.mixed);
  assert.equal(f.dm().length, 0);
  assert.doesNotMatch(publicContent(f), /PRIVATE_OTHER/);
});

test("a full title, a unique short name or their other case identifies a pin", () => {
  const pin = (title) => ({ name: title, pin: { title } });
  const main = pin("Beacon · Coordinator");
  const nested = pin("Beacon North · Development");
  assert.equal(addressed("BEACON coordinator", [main, nested]), main);
  assert.equal(addressed("Beacon", [main, nested]), main);
  assert.equal(addressed("Beacon North", [main, nested]), nested);
  assert.equal(addressed("Beacon East", [main]), undefined);
  assert.equal(addressed("Beacon", [main, pin("Beacon · News")]), undefined);
  for (const generic of ["BB", "", "…"])
    assert.equal(addressed(generic, [pin(generic)]), undefined);
});

test("a name with another ending or without accents finds its pin, a similar name does not", () => {
  const pin = (title) => ({ name: title, pin: { title } });
  // Polish inflects names like many other languages.
  const main = pin("Latarnia · Koordynator");
  const nested = pin("Latarnia Morska · Prace");
  assert.equal(addressed("Latarnię", [main, nested]), main);
  assert.equal(addressed("Latarni", [main, nested]), main);
  assert.equal(addressed("Latarnie Morskie", [main, nested]), nested);
  assert.equal(addressed("Bots", [pin("Bot")]).name, "Bot");
  assert.equal(addressed("cafe", [pin("Café")]).name, "Café");
  // An exact title wins, two close ones are a question.
  const plural = pin("Latarnie · Archiwum");
  assert.equal(addressed("Latarnie", [main, plural]), plural);
  assert.equal(addressed("Latarni", [main, plural]), undefined);
  for (const [name, title] of [
    ["Marketing", "Market"],
    ["Data", "Date"],
    ["Release12", "Release13"],
    ["Beacon", "Beacon North"],
  ])
    assert.equal(addressed(name, [pin(title)]), undefined, name);
});

test("two roots called Beacon and a third project in the brief", async (t) => {
  const text =
    "Let Beacon estimate the costs of the Coast expedition from this file";
  const p = pinFixture({ first: "W2", last: "W2" }, text);
  p.rows[0].title = "Beacon · North";
  p.rows[1].title = "Beacon · South";
  p.rows.push({ ...p.rows[0], id: "thr_coast", title: "Coast" });
  const f = pinRelay(t, p);
  await f.svc.stage(replyCall({ text: "@test_bot " + text }));
  await f.step();
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].questions.first.criteria.W2, "Beacon");
  assert.deepEqual(
    f.dm().map((m) => m.body.chat_id),
    [binding.ownerId],
  );
  assert.deepEqual(
    [p.reads, p.locations, p.writes, f.submitted],
    [[], [], [], []],
  );
  assert.doesNotMatch(JSON.stringify(p.calls), /South|North|Guide.pdf/);
});
