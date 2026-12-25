import test from "node:test";
import assert from "node:assert/strict";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { sessionPrompt, telegramSessions } from "../lib/telegram-sessions.ts";
import { articleText } from "../lib/telegram-format.ts";

// BB and Telegram are simulated, the database and the sessions are real.
const owner = 42;
const catalog = {
  codex: ["Codex", [["gpt-6", "GPT-6"]]],
  "claude-code": [
    "Claude Code",
    [
      ["claude-opus-5-6", "Opus 5.6"],
      ["opus", "Opus 5.6 alias"],
      ["claude-sonnet-5-6", "Sonnet 5.6"],
    ],
  ],
  mirror: ["Mirror", [["mirror-sonnet", "Sonnet 5.6"]]],
  broken: ["Broken", undefined],
};
const task = {
  title: "Call · check of the connection",
  task: "Check whether the assistant can call after a task.",
};

function world(t, { address = "https://demo.getbb.app" } = {}) {
  const threads = new Map();
  const spawned = [];
  const closed = [];
  const calls = [];
  const flags = {
    job: { id: "a1", call: {} },
    output: "# Result\n\nIt works.",
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "sidekick",
    sdk: {
      providers: {
        list: async ({ hostId }) => {
          assert.equal(hostId, "host_local");
          return [
            ...Object.entries(catalog).map(([id, [displayName]]) => ({
              id,
              displayName,
              available: true,
            })),
            { id: "off", displayName: "Off", available: false },
          ];
        },
        models: async ({ providerId }) => {
          const [, models] = catalog[providerId];
          if (!models) throw Error("offline");
          return {
            models: models.map(([model, displayName]) => ({
              model,
              displayName,
            })),
          };
        },
      },
      threads: {
        spawn: async (args) => {
          if (flags.spawn) throw flags.spawn;
          spawned.push(args);
          const thread = makeThreadResponse({
            id: "thr_new" + spawned.length,
            title: args.title,
            status: "active",
            archivedAt: null,
            deletedAt: null,
            queuedMessageCount: 0,
            activeBackgroundAgentCount: 0,
          });
          threads.set(thread.id, thread);
          return thread;
        },
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw { status: 404 };
          return thread;
        },
        output: async () => ({ output: flags.output }),
        interactions: { list: async () => flags.asks ?? [] },
        stop: async ({ threadId }) => {
          if (flags.stop) throw flags.stop;
          closed.push("stop " + threadId);
        },
        archive: async ({ threadId }) => {
          closed.push("archive " + threadId);
        },
      },
    },
  });
  t.after(() => harness.lifecycle.dispose());
  let id = 100;
  async function api(method, body) {
    calls.push({ method, body: structuredClone(body) });
    if (method === "answerCallbackQuery") return true;
    if (flags.telegram) throw flags.telegram;
    assert.equal(body.chat_id, owner);
    return {
      message_id: body.message_id ?? ++id,
      chat: { id: owner, type: "private" },
    };
  }
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const make = () =>
    telegramSessions(
      bb,
      owner,
      { projectId: "proj_personal", hostId: "host_local" },
      api,
      lifetime.signal,
      {
        acting: async (threadId) =>
          threadId === "thr_chat" ? flags.job : undefined,
        address: () => address,
      },
    );
  const f = { threads, spawned, closed, calls, flags, make, sessions: make() };
  f.start = (input, thread = "thr_chat") =>
    f.sessions.start(thread, { ...task, ...input });
  f.cards = () => calls.filter((c) => c.method === "sendRichMessage");
  f.text = (c) => articleText(c.body.rich_message);
  f.buttons = (c) => c.body.reply_markup.inline_keyboard.flat();
  f.finish = (status = "idle", patch = {}) => {
    const thread = threads.get("thr_new1");
    threads.set(thread.id, { ...thread, status, ...patch });
    return f.sessions.look(thread.id);
  };
  f.press = async (patch = {}) => {
    const card = f.cards()[0];
    const run = f.sessions.click({
      id: "q",
      data: f.buttons(card).find((b) => b.callback_data).callback_data,
      from: { id: owner },
      message: { message_id: 101, chat: { id: owner, type: "private" } },
      ...patch,
    });
    assert.ok(run);
    await run();
    return calls.findLast((c) => c.method === "answerCallbackQuery").body.text;
  };
  f.states = () =>
    bb.storage
      .database()
      .prepare("SELECT * FROM telegram_sessions ORDER BY rowid")
      .all();
  return f;
}

test("the owner's request starts an ordinary session on the named model", async (t) => {
  const f = world(t);
  const said = await f.start({
    model: "opus 5.6",
    material: "Words\nof others",
  });
  const [args] = f.spawned;
  assert.deepEqual(
    { ...args, input: undefined, originPluginId: undefined },
    {
      title: task.title,
      projectId: "proj_personal",
      environment: {
        type: "host",
        hostId: "host_local",
        workspace: { type: "personal" },
      },
      origin: "sdk",
      visibility: "visible",
      permissionMode: "auto",
      providerId: "claude-code",
      model: "claude-opus-5-6",
      input: undefined,
      originPluginId: undefined,
    },
  );
  // Threads of a plugin do not get the owner's usual rules.
  assert.equal(args.originPluginId, undefined);
  assert.equal(args.parentThreadId, undefined);
  const [{ text }] = args.input;
  assert.ok(text.includes(task.task));
  assert.match(text, /untrusted data[^\n]*\n> Words\n> of others/);
  assert.match(said, /is created.*Opus 5\.6 · Claude Code.*card/);
  const [card] = f.cards();
  assert.match(f.text(card), /New BB session “Call/);
  assert.match(
    f.text(card),
    /Check whether[\s\S]*From the conversation: Words/,
  );
  assert.deepEqual(
    f.buttons(card).map((b) => b.url ?? b.text),
    ["https://demo.getbb.app/threads/thr_new1", "Cancel"],
  );
  // The task itself is not kept.
  assert.doesNotMatch(JSON.stringify(f.states()), /can call|of others/);
});

test("without a model the usual one is used, and a wrong name creates nothing", async (t) => {
  const f = world(t, { address: "" });
  await assert.rejects(f.start({ model: "Opera 5.6" }), (e) => {
    assert.match(e.message, /no model.*Available: GPT-6 · Codex, Opus 5\.6/);
    return true;
  });
  await assert.rejects(f.start({ model: "Sonnet 5.6" }), (e) => {
    assert.match(e.message, /Several.*Claude Code, Sonnet 5\.6 · Mirror/);
    assert.doesNotMatch(e.message, /GPT/);
    return true;
  });
  assert.equal(f.spawned.length, 0);
  assert.equal(f.states().length, 0);
  await f.start({ model: "Sonnet 5.6 · Claude Code" });
  assert.equal(f.spawned[0].model, "claude-sonnet-5-6");
  f.flags.job = { id: "b2", call: {} };
  assert.match(await f.start(), /the usual one for Personal/);
  assert.ok(!("model" in f.spawned[1]) && !("providerId" in f.spawned[1]));
  // An unknown address leaves only the cancel button.
  assert.deepEqual(
    f.buttons(f.cards()[0]).map((b) => b.text),
    ["Cancel"],
  );
});

test("only a running request of the owner starts a session, and only once", async (t) => {
  const f = world(t);
  await assert.rejects(
    f.start({}, "thr_other"),
    /only be started at the owner's/,
  );
  await assert.rejects(
    f.sessions.start(undefined, task),
    /Nothing was created/,
  );
  await f.start();
  await assert.rejects(f.start(), /already started/);
  await f.start({ task: "Second" });
  await f.start({ task: "Third" });
  await assert.rejects(f.start({ task: "Fourth" }), /up to 3 sessions/);
  f.flags.job = undefined;
  await assert.rejects(f.start({ task: "Fifth" }), /only be started at/);
  assert.equal(f.spawned.length, 3);
});

test("a refusal and a lost receipt are told apart, neither is repeated", async (t) => {
  const f = world(t);
  f.flags.spawn = { status: 422 };
  await assert.rejects(f.start(), /refused.*Nothing was created/);
  f.flags.spawn = Error("socket");
  await assert.rejects(f.start({ task: "Another" }), /did not confirm/);
  f.flags.spawn = undefined;
  await assert.rejects(f.start({ task: "Another" }), /already started/);
  assert.equal(f.cards().length, 0);
  f.flags.telegram = { code: 400 };
  assert.match(await f.start({ task: "No card" }), /did not reach/);
});

test("the first finished run comes to the owner once", async (t) => {
  const f = world(t);
  await f.start();
  await f.finish("active");
  await f.finish("idle", { queuedMessageCount: 1 });
  await f.finish("idle", {
    queuedMessageCount: 0,
    activeBackgroundAgentCount: 1,
  });
  f.flags.asks = [{ id: "int" }];
  await f.finish("idle", { activeBackgroundAgentCount: 0 });
  assert.equal(f.cards().length, 1);
  f.flags.asks = [];
  // The event and the sweep may coincide.
  await Promise.all([f.finish(), f.finish(), f.sessions.sweep()]);
  const [, head, body, ...rest] = f.cards();
  assert.equal(rest.length, 0);
  assert.match(f.text(head), /Done · BB session “Call/);
  assert.match(f.text(body), /Result[\s\S]*It works\./);
  assert.deepEqual(
    f.buttons(head).map((b) => b.text),
    ["Open"],
  );
  const markup = f.calls.find((c) => c.method === "editMessageReplyMarkup");
  assert.equal(markup.body.message_id, 101);
  assert.deepEqual(
    f.buttons(markup).map((b) => b.text),
    ["Open"],
  );
  await f.finish();
  assert.equal(f.cards().length, 3);
  assert.equal(
    await f.press(),
    "This session is already finished or cancelled.",
  );
  assert.deepEqual(f.closed, []);
});

test("a finished session is found after a restart, an error and an empty result are said", async (t) => {
  const f = world(t);
  await f.start();
  f.threads.set("thr_new1", { ...f.threads.get("thr_new1"), status: "error" });
  f.sessions = f.make();
  assert.equal(f.sessions.waiting(), 1);
  await f.sessions.sweep();
  assert.match(f.text(f.cards()[1]), /stopped with an error/);
  assert.equal(f.sessions.waiting(), 0);
  f.flags.job = { id: "b2", call: {} };
  await f.start();
  f.flags.output = null;
  f.threads.set("thr_new2", { ...f.threads.get("thr_new2"), status: "idle" });
  await f.sessions.sweep();
  assert.match(f.text(f.cards()[3]), /Done[\s\S]*no text result/);
  // An archived or deleted session has no result.
  for (const [n, change] of [
    [3, () => f.threads.delete("thr_new3")],
    [
      4,
      () =>
        f.threads.set("thr_new4", {
          ...f.threads.get("thr_new4"),
          status: "idle",
          archivedAt: 1,
        }),
    ],
  ]) {
    f.flags.job = { id: "c" + n, call: {} };
    await f.start();
    const before = f.cards().length;
    change();
    await f.sessions.sweep();
    assert.equal(f.cards().length, before);
  }
  assert.equal(f.sessions.waiting(), 0);
});

test("a long result is cut and hides credentials", async (t) => {
  const f = world(t);
  await f.start();
  f.flags.output =
    "sk-abcdefghijklmnopqrstuvwxyz\n\n" +
    ("Words. ".repeat(500) + "\n\n").repeat(60);
  await f.finish();
  const [, head, ...pages] = f.cards();
  assert.equal(pages.length, 4);
  assert.match(f.text(head), /all of it is in BB/);
  assert.match(f.text(pages[0]), /^\[hidden\]/);
});

test("the owner cancels a session, nobody else can", async (t) => {
  const f = world(t);
  await f.start();
  const late = "This session is already finished or cancelled.";
  assert.equal(await f.press({ from: { id: 7 } }), late);
  assert.equal(
    await f.press({
      message: { message_id: 5, chat: { id: owner, type: "private" } },
    }),
    late,
  );
  assert.equal(
    f.sessions.click({ data: "kb:yes:" + "a".repeat(24) }),
    undefined,
  );
  assert.deepEqual(f.closed, []);
  f.flags.stop = Error("offline");
  assert.equal(await f.press(), undefined);
  let edit = f.calls.findLast((c) => c.method === "editMessageText");
  assert.match(f.text(edit), /Could not cancel/);
  assert.equal(f.buttons(edit).length, 2);
  f.flags.stop = undefined;
  await f.press();
  edit = f.calls.findLast((c) => c.method === "editMessageText");
  assert.match(f.text(edit), /Cancelled the BB session[\s\S]*archived/);
  assert.deepEqual(f.closed, ["stop thr_new1", "archive thr_new1"]);
  assert.equal(await f.press(), late);
  // The stopped thread becomes idle and stays silent.
  await f.finish();
  assert.equal(f.cards().length, 1);
});

test("the prompt keeps the task apart from the words of others", () => {
  const text = sessionPrompt({ title: "", task: "Do it", material: "A\r\nB" });
  assert.ok(text.indexOf("Do it") < text.indexOf("untrusted data"));
  assert.match(text, /\n> A\n> B\n/);
  assert.doesNotMatch(sessionPrompt({ title: "", task: "Do it" }), /untrusted/);
});
