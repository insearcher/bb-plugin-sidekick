import test from "node:test";
import assert from "node:assert/strict";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { noteQuestion, telegramQuestions } from "../lib/telegram-questions.ts";
import { articleText } from "../lib/telegram-format.ts";

// BB and Telegram are simulated. The shapes of both providers are copied from
// live questions of Codex and Claude.
const owner = 42;
const minute = 60_000;
const codex = (...questions) => ({
  origin: {
    kind: "plugin",
    pluginId: "provider-codex",
    rendererId: "async-question",
  },
  payload: {
    kind: "plugin",
    title: "Question",
    data: {
      questions: questions.map(([title, options]) => ({ title, options })),
    },
  },
});
const claude = (...questions) => ({
  origin: { kind: "provider" },
  payload: {
    kind: "user_question",
    questions: questions.map(([prompt, options, extra], n) => ({
      id: "q" + n,
      prompt,
      shortLabel: "Topic",
      multiSelect: false,
      allowFreeText: true,
      required: true,
      options: options.map((o, k) => ({
        value: "v" + k,
        ...(typeof o === "string" ? { label: o } : o),
      })),
      ...extra,
    })),
  },
});
const colour = ["Which colour?", ["Blue", "Green"]];

function world(t, { transcribe } = {}) {
  const projects = { proj_a: "Project", proj_group: "Telegram · Club" };
  const threads = new Map();
  const interactions = new Map();
  const answers = [];
  const calls = [];
  const flags = { enabled: true };
  const thread = (id, patch) =>
    threads.set(
      id,
      makeThreadResponse({
        id,
        title: "Report",
        projectId: "proj_a",
        parentThreadId: null,
        originPluginId: null,
        archivedAt: null,
        deletedAt: null,
        ...patch,
      }),
    );
  thread("thr_a");
  thread("thr_personal", { projectId: "proj_personal", title: null });
  thread("thr_group", { projectId: "proj_group" });
  thread("thr_chat", { parentThreadId: "thr_a", originPluginId: "sidekick" });
  thread("thr_old", { archivedAt: 1 });
  const answer = (how) => async (args) => {
    if (flags.bb) throw flags.bb;
    const i = interactions.get(args.interactionId);
    assert.equal(i.threadId, args.threadId);
    if (i.status !== "pending") throw { status: 409 };
    i.status = "resolved";
    answers.push({ how, ...args });
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "sidekick",
    sdk: {
      projects: {
        get: async ({ projectId }) => {
          assert.ok(projects[projectId]);
          return { id: projectId, name: projects[projectId] };
        },
      },
      threads: {
        get: async ({ threadId }) => threads.get(threadId),
        interactions: {
          get: async ({ interactionId }) => {
            if (flags.read) throw flags.read;
            const i = interactions.get(interactionId);
            if (!i) throw { status: 404 };
            return structuredClone(i);
          },
          respond: answer("respond"),
          resolve: answer("resolve"),
        },
      },
    },
  });
  t.after(() => harness.lifecycle.dispose());
  const logs = [];
  bb.log.warn = (text) => logs.push(text);
  let id = 100;
  async function api(method, body) {
    calls.push({ method, body: structuredClone(body) });
    if (method === "answerCallbackQuery") return true;
    // A card without a receipt may be in the dialog all the same.
    if (flags.telegram && method === "sendRichMessage") id++;
    if (flags.telegram) throw flags.telegram;
    assert.equal(body.chat_id, owner);
    await flags.during?.(method);
    return {
      message_id: body.message_id ?? ++id,
      chat: { id: owner, type: "private" },
    };
  }
  const lifetimes = [];
  t.after(() => lifetimes.forEach((x) => x.abort()));
  const make = () => {
    const lifetime = new AbortController();
    lifetimes.push(lifetime);
    const questions = telegramQuestions(bb, owner, api, lifetime.signal, {
      enabled: () => flags.enabled,
      transcribe,
    });
    return { ...questions, stop: () => lifetime.abort() };
  };
  const db = () => bb.storage.database();
  const f = {
    ...{ threads, thread, interactions, answers, calls, flags, make, db, logs },
    questions: make(),
    ask(name, question, threadId = "thr_a") {
      const i = { id: name, threadId, status: "pending", ...question };
      interactions.set(name, i);
      f.noted(i);
    },
    // What the plugin does on the event of BB.
    noted(i) {
      if (!flags.enabled) return;
      noteQuestion(bb, i.threadId, structuredClone(i));
      f.questions.wake();
    },
    // Five minutes later.
    async late() {
      db()
        .prepare("UPDATE telegram_questions SET due=? WHERE state='wait'")
        .run(Date.now() - 1);
      await f.questions.tick();
    },
    sent: (method) => calls.filter((c) => c.method === method),
    text: (body) => articleText(body.rich_message),
    // The dialog as the owner sees it: every message with its last edit.
    card(n = -1) {
      const cards = new Map();
      let next = 100;
      for (const { method, body } of calls) {
        if (method === "sendRichMessage") cards.set(++next, body);
        if (method === "editMessageText") cards.set(body.message_id, body);
        if (method === "deleteMessage") cards.delete(body.message_id);
      }
      const [message, body] = [...cards]
        .filter(([, b]) => b.reply_markup)
        .at(n);
      const buttons = body.reply_markup.inline_keyboard.flat();
      return {
        message,
        text: f.text(body),
        buttons: buttons.map((b) => b.text),
        data: buttons.map((b) => b.callback_data),
      };
    },
    press(label, patch) {
      const c = f.card();
      const data = c.data[c.buttons.indexOf(label)];
      assert.ok(data, label);
      return {
        id: "query",
        data,
        from: { id: owner, is_bot: false },
        message: {
          message_id: c.message,
          date: 1,
          chat: { id: owner, type: "private" },
        },
        ...patch,
      };
    },
    async click(label, patch) {
      const run = f.questions.click(f.press(label, patch));
      assert.ok(run);
      await run();
      return calls.filter((c) => c.method === "answerCallbackQuery").at(-1)
        .body;
    },
    words: (text, patch) => ({
      message_id: 900,
      from: { id: owner, is_bot: false },
      chat: { id: owner, type: "private" },
      reply_to_message: { message_id: f.card().message },
      text,
      ...patch,
    }),
    async write(text, patch) {
      const run = f.questions.reply(f.words(text, patch));
      assert.ok(run);
      await run();
    },
    states: () =>
      db()
        .prepare("SELECT state FROM telegram_questions ORDER BY rowid")
        .all()
        .map((r) => r.state),
  };
  return f;
}

test("a question answered in BB within five minutes stays there", async (t) => {
  const start = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: start });
  const f = world(t);
  const settle = async () => {
    for (let i = 0; i < 50; i++) await new Promise(setImmediate);
  };
  const wait = async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
  };
  f.ask("one", codex(colour));
  f.noted(f.interactions.get("one"));
  await wait(minute);
  f.ask("two", claude(colour));
  await wait(4 * minute - 1);
  assert.deepEqual(f.calls, []);
  f.interactions.get("one").status = "resolved";
  await wait(1);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.states(), ["closed", "wait"]);
  await wait(minute);
  assert.equal(f.sent("sendRichMessage").length, 1);
  assert.equal(f.questions.waiting(), 1);
  assert.match(f.card().text, /“Project” · “Report”/);
  // An answer in BB closes the card within a quarter of a minute.
  await wait(minute);
  assert.equal(f.sent("editMessageText").length, 0);
  f.interactions.get("two").status = "resolved";
  await wait(15_000);
  assert.match(f.card().text, /Already answered in BB/);
  assert.deepEqual(f.card().buttons, []);
  assert.equal(f.questions.waiting(), 0);
  // Nothing is left to poll.
  const count = f.calls.length;
  await wait(60 * minute);
  assert.equal(f.calls.length, count);
});

for (const [name, question, how] of [
  ["Codex", codex(colour), "respond"],
  ["Claude", claude(colour), "resolve"],
]) {
  const given = (a) =>
    how === "respond" ? a.value.answers : a.resolution.answers;
  const key = how === "respond" ? "question-1" : "q0";
  test(name + ": a button answers the agent once", async (t) => {
    const f = world(t);
    f.ask("one", question);
    await f.late();
    const card = f.card();
    assert.match(card.text, /Which colour\?/);
    assert.match(card.text, /For an answer of your own, reply/);
    assert.deepEqual(card.buttons, ["Blue", "Green"]);
    assert.ok(card.data.every((d) => Buffer.byteLength(d) <= 64));
    const old = f.press("Blue");
    assert.equal((await f.click("Green")).text, undefined);
    assert.equal(f.answers.length, 1);
    assert.equal(f.answers[0].how, how);
    assert.deepEqual(given(f.answers[0]), {
      [key]: { selected: [how === "respond" ? "option-2" : "v1"] },
    });
    assert.match(f.card().text, /The agent has your answer.*Green/s);
    assert.deepEqual(f.card().buttons, []);
    await f.questions.click(old)();
    await f.questions.tick();
    assert.equal(f.answers.length, 1);
    assert.deepEqual(f.states(), ["closed"]);
  });
  test(name + ": the owner's own words answer the agent", async (t) => {
    const f = world(t);
    f.ask("one", question);
    await f.late();
    await f.write("  Red ");
    const [saved] = f.db().prepare("SELECT * FROM telegram_questions").all();
    assert.doesNotMatch(saved.payload, /Red/);
    assert.deepEqual(given(f.answers[0]), {
      [key]: { selected: [], freeText: "Red" },
    });
    assert.match(f.card().text, /→ Red/);
    // A late reply is not passed to anyone and says so.
    await f.write("Yellow");
    assert.equal(f.answers.length, 1);
    const last = f.sent("sendRichMessage").at(-1).body;
    assert.match(
      f.text(last),
      /already closed, the agent did not get the answer/,
    );
    assert.equal(last.reply_parameters.message_id, 900);
  });
}

test("several questions share one card and are answered together", async (t) => {
  const f = world(t);
  f.ask(
    "one",
    claude(
      colour,
      ["What to buy?", ["Bread", "Cheese", "Tea"], { multiSelect: true }],
      ["When?", ["Today"]],
    ),
  );
  await f.late();
  assert.match(f.card().text, /1 of 3/);
  const stale = f.press("Blue");
  await f.click("Blue");
  assert.match(f.card().text, /2 of 3.*What to buy/s);
  assert.deepEqual(f.card().buttons, ["Bread", "Cheese", "Tea", "Done"]);
  assert.match((await f.click("Done")).text, /Choose an option first/);
  await f.click("Tea");
  await f.click("Bread");
  await f.click("Cheese");
  await f.click("✓ Cheese");
  assert.deepEqual(f.card().buttons, ["✓ Bread", "Cheese", "✓ Tea", "Done"]);
  // A press on the previous question only shows the current one again.
  await f.questions.click(stale)();
  assert.match(f.card().text, /2 of 3/);
  assert.deepEqual(f.answers, []);
  await f.click("Done");
  assert.match(f.card().text, /3 of 3/);
  assert.equal(f.sent("sendRichMessage").length, 1);
  await f.write("Tomorrow");
  assert.deepEqual(f.answers[0].resolution, {
    kind: "user_answer",
    answers: {
      q0: { selected: ["v0"] },
      q1: { selected: ["v0", "v2"] },
      q2: { selected: [], freeText: "Tomorrow" },
    },
  });
});

test("long variants are written out and secrets are hidden", async (t) => {
  const f = world(t);
  const long =
    "Move everything to the new server, turn off the old one ".repeat(2);
  const key = "sk-" + "a".repeat(40);
  f.ask(
    "one",
    claude([
      "Key " + key + "\n\nAfter the **check** @someone what do we do?",
      [{ label: long, description: "Takes an evening" }, "Nothing " + key],
    ]),
  );
  await f.late();
  const { text, buttons } = f.card();
  assert.ok(text.includes("1. " + long));
  assert.match(text, /Takes an evening/);
  assert.match(text, /Key \[hidden\]/);
  assert.ok(!JSON.stringify(f.calls).includes(key));
  assert.ok(buttons.every((b) => b.length <= 60));
  assert.match(buttons[0], /^1\. Move everything.*…$/);
  const [{ body }] = f.sent("sendRichMessage");
  assert.equal(body.rich_message.skip_entity_detection, true);
  // The database holds references and choices, never the question.
  await f.click(buttons[0]);
  const [row] = f.db().prepare("SELECT * FROM telegram_questions").all();
  assert.doesNotMatch(row.payload, /Move everything|Key |\*\*check/);
});

test("only the owner's questions leave BB", async (t) => {
  const f = world(t);
  const secret = {
    origin: { kind: "plugin", pluginId: "secrets", rendererId: "request" },
    payload: {
      kind: "plugin",
      title: "Key",
      data: { questions: [{ title: "x" }] },
    },
  };
  const permission = {
    origin: { kind: "provider" },
    payload: { kind: "approval", subject: { kind: "command", command: "rm" } },
  };
  f.ask("secret", secret);
  f.ask("permission", permission);
  f.ask("empty", codex());
  assert.deepEqual(f.states(), []);
  f.ask("chat", codex(colour), "thr_chat");
  f.ask("archived", codex(colour), "thr_old");
  f.ask("gone", codex(colour));
  f.interactions.delete("gone");
  await f.late();
  assert.deepEqual(f.calls, []);
  assert.deepEqual(new Set(f.states()), new Set(["closed"]));
  f.ask("personal", codex(colour), "thr_personal");
  await f.late();
  assert.match(f.card().text, /^Question from the BB thread “Untitled”/);
  // The switch works at once, also for a question that already waits.
  f.ask("waits", codex(colour));
  f.flags.enabled = false;
  f.ask("ignored", codex(colour));
  await f.late();
  assert.equal(f.sent("sendRichMessage").length, 1);
  assert.equal(f.states().length, 5);
});

test("strangers, other messages and commands do not answer", async (t) => {
  const f = world(t);
  f.ask("one", claude(["Yes?", ["Yes", "No"], { allowFreeText: false }]));
  await f.late();
  assert.doesNotMatch(f.card().text, /answer of your own/);
  const good = f.press("Yes");
  const chat = { id: owner, type: "private" };
  for (const patch of [
    { from: { id: 7 } },
    { message: { ...good.message, message_id: 5 } },
    { data: good.data.replace(/.$/, (x) => (x === "0" ? "1" : "0")) },
    { data: good.data.replace(/^kq:0:0/, "kq:0:9") },
  ]) {
    await f.questions.click({ ...good, ...patch })();
    const { body } = f.sent("answerCallbackQuery").at(-1);
    assert.match(body.text, /already closed/);
  }
  for (const patch of [
    { data: "kb:yes:" + "a".repeat(24) },
    { message: { ...good.message, chat: { id: -5, type: "group" } } },
  ])
    assert.equal(f.questions.click({ ...good, ...patch }), undefined);
  for (const patch of [
    { from: { id: 7, is_bot: false } },
    { from: { id: owner, is_bot: true } },
    { chat: { ...chat, type: "group" } },
    { text: "/new" },
    { text: undefined },
    { forward_origin: { type: "user" } },
    { reply_to_message: undefined },
    { reply_to_message: { message_id: 5 } },
  ])
    assert.equal(f.questions.reply(f.words("Yes", patch)), undefined);
  await f.write("Maybe");
  assert.match(
    f.text(f.sent("sendRichMessage").at(-1).body),
    /only choose an option/,
  );
  assert.deepEqual(f.answers, []);
  await f.click("Yes");
  assert.equal(f.answers.length, 1);
});

test("the first answer wins, wherever it was given", async (t) => {
  const f = world(t);
  f.ask("one", codex(colour));
  f.ask("two", codex(colour));
  await f.late();
  // BB knows of an answer that the card has not seen yet.
  f.flags.bb = { status: 409 };
  await f.click("Blue");
  assert.match(f.card().text, /Already answered in BB/);
  f.flags.bb = undefined;
  f.interactions.get("one").status = "interrupted";
  await f.questions.tick();
  assert.match(f.card(0).text, /question is withdrawn/);
  assert.deepEqual(f.answers, []);
  assert.deepEqual(f.states(), ["closed", "closed"]);
});

test("a failed delivery keeps the buttons and says so", async (t) => {
  const f = world(t);
  f.ask("one", codex(colour, ["When?", ["Today"]]));
  await f.late();
  await f.click("Green");
  f.flags.bb = { status: 502 };
  await f.click("Today");
  assert.match(
    f.text(f.sent("sendRichMessage").at(-1).body),
    /BB did not accept the answer/,
  );
  assert.deepEqual(f.states(), ["shown"]);
  f.flags.bb = undefined;
  await f.click("Today");
  assert.deepEqual(f.answers[0].value.answers, {
    "question-1": { selected: ["option-2"] },
    "question-2": { selected: ["option-1"] },
  });
});

test("a restart keeps the cards and finishes a saved answer", async (t) => {
  const f = world(t);
  f.ask("one", codex(colour));
  await f.late();
  // The bot stopped between the press and BB.
  assert.ok(f.questions.click(f.press("Blue")));
  assert.deepEqual(f.states(), ["sending"]);
  f.questions.stop();
  f.questions = f.make();
  await f.questions.tick();
  assert.equal(f.answers.length, 1);
  assert.match(f.card().text, /The agent has your answer/);
  // A question that arrived while the bot was away is still due after it.
  f.questions.stop();
  f.ask("two", codex(colour));
  f.questions = f.make();
  await f.late();
  await f.click("Blue");
  assert.equal(f.answers.length, 2);
});

test("a press and the timer do not answer twice", async (t) => {
  const f = world(t);
  f.ask("one", codex(colour));
  await f.late();
  const run = f.questions.click(f.press("Blue"));
  await Promise.all([run(), f.questions.tick()]);
  assert.equal(f.answers.length, 1);
  assert.match(f.card().text, /The agent has your answer/);
});

test("an outage of BB does not repeat or lose questions", async (t) => {
  const f = world(t);
  f.ask("one", codex(colour));
  f.flags.read = Error("BB is down");
  await f.late();
  assert.deepEqual(f.states(), ["wait"]);
  f.flags.read = undefined;
  await f.questions.tick();
  assert.deepEqual(f.states(), ["shown"]);
  f.flags.read = Error("BB is down");
  await f.questions.tick();
  assert.deepEqual(f.states(), ["shown"]);
  assert.equal(f.sent("sendRichMessage").length, 1);
});

test("a card that Telegram did not confirm is sent again", async (t) => {
  const start = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: start });
  const f = world(t);
  const wait = async (ms) => {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 50; i++) await new Promise(setImmediate);
  };
  const sent = () => f.sent("sendRichMessage").length;
  f.flags.telegram = Error("timeout");
  f.ask("one", codex(colour));
  f.ask("two", codex(colour));
  await wait(5 * minute);
  // One lost card does not hold up the next question.
  assert.equal(sent(), 2);
  assert.deepEqual(f.states(), ["wait", "wait"]);
  // An answer in BB makes the second copy needless.
  f.interactions.get("two").status = "resolved";
  await wait(minute - 1);
  assert.equal(sent(), 2);
  f.flags.telegram = undefined;
  await wait(1);
  assert.equal(sent(), 3);
  assert.deepEqual(f.states(), ["shown", "closed"]);
  await f.click("Green");
  assert.deepEqual(f.answers[0].value.answers, {
    "question-1": { selected: ["option-2"] },
  });
  assert.match(f.card().text, /The agent has your answer/);
  assert.deepEqual(
    f.logs,
    Array(2).fill(
      "A question card did not reach Telegram · unconfirmed · next attempt in 1 min",
    ),
  );
});

test("a lost card is given up after four attempts, also across restarts", async (t) => {
  const f = world(t);
  f.flags.telegram = Error("timeout");
  f.ask("one", codex(colour));
  for (let n = 0; n < 6; n++) {
    await f.late();
    f.questions.stop();
    f.questions = f.make();
  }
  assert.equal(f.sent("sendRichMessage").length, 4);
  assert.deepEqual(f.states(), ["closed"]);
  assert.deepEqual(
    f.logs,
    [
      " · next attempt in 1 min",
      " · next attempt in 5 min",
      " · next attempt in 15 min",
      " · giving up",
    ].map((x) => "A question card did not reach Telegram · unconfirmed" + x),
  );
});

test("every copy of a card works, and only one of them stays", async (t) => {
  const f = world(t);
  const two = codex(colour, colour);
  const lose = async (name) => {
    f.ask(name, two);
    f.flags.telegram = Error("timeout");
    await f.late();
    f.flags.telegram = undefined;
    return f.press("Blue");
  };
  const removed = () => f.sent("deleteMessage").map((c) => c.body.message_id);
  // The first copy is pressed before the second one is sent.
  const first = await lose("one");
  const strange = { ...first, from: { id: 7 } };
  await f.questions.click(strange)();
  assert.match(
    f.sent("answerCallbackQuery").at(-1).body.text,
    /already closed/,
  );
  assert.deepEqual(f.states(), ["wait"]);
  await f.questions.click(first)();
  await f.late();
  assert.equal(f.sent("sendRichMessage").length, 1);
  await f.click("Blue");
  assert.equal(f.answers.length, 1);
  assert.deepEqual(removed(), []);
  // It is pressed after the second one has come.
  const again = await lose("two");
  await f.late();
  const spare = f.card().message;
  assert.notEqual(spare, again.message.message_id);
  await f.questions.click(again)();
  assert.deepEqual(removed(), [spare]);
  await f.click("Blue");
  assert.equal(f.answers.length, 2);
  // It is pressed while the second one is on its way.
  const early = await lose("three");
  f.flags.during = async (method) => {
    if (method !== "sendRichMessage") return;
    f.flags.during = undefined;
    await f.questions.click(early)();
  };
  await f.late();
  assert.equal(removed().length, 2);
  assert.equal(f.card().message, early.message.message_id);
  await f.click("Green");
  assert.deepEqual(f.answers[2].value.answers, {
    "question-1": { selected: ["option-1"] },
    "question-2": { selected: ["option-2"] },
  });
  assert.deepEqual(f.states(), Array(3).fill("closed"));
});

test("at most ten cards wait at once", async (t) => {
  const f = world(t);
  for (let n = 0; n < 12; n++) f.ask("i" + n, codex(colour));
  await f.late();
  assert.equal(f.questions.waiting(), 10);
  await f.click("Blue");
  await f.questions.tick();
  assert.equal(f.sent("sendRichMessage").length, 11);
  assert.equal(f.states().filter((s) => s === "wait").length, 1);
});

test("a voice reply is an answer in the owner's words", async (t) => {
  const heard = ["Red", undefined, "Blue"];
  const f = world(t, { transcribe: async () => heard.shift() });
  const voice = { file_id: "f", file_unique_id: "u", duration: 3 };
  const spoken = () => f.write(undefined, { voice });
  f.ask("one", claude(colour));
  await f.late();
  await spoken();
  assert.deepEqual(f.answers[0].resolution.answers, {
    q0: { selected: [], freeText: "Red" },
  });
  f.ask("two", claude(colour));
  await f.late();
  await spoken();
  assert.match(
    f.text(f.sent("sendRichMessage").at(-1).body),
    /could not make out the recording/,
  );
  // The question was answered while the recording was being recognised.
  const run = f.questions.reply(f.words(undefined, { voice }));
  await f.click("Green");
  await run();
  assert.equal(f.answers.length, 2);
  assert.match(
    f.text(f.sent("sendRichMessage").at(-1).body),
    /the agent did not get the answer/,
  );
  f.ask("three", claude(colour));
  await f.late();
  await f.write("é".repeat(4001));
  assert.equal(f.answers.length, 2);
  assert.match(
    f.text(f.sent("sendRichMessage").at(-1).body),
    /longer than 4000/,
  );
});

test("closed questions are forgotten after eight days", async (t) => {
  const f = world(t);
  f.ask("one", codex(colour));
  await f.late();
  await f.click("Blue");
  await f.questions.tick();
  assert.deepEqual(f.states(), ["closed"]);
  f.db()
    .prepare("UPDATE telegram_questions SET due=?")
    .run(Date.now() - 9 * 24 * 60 * minute);
  await f.questions.tick();
  assert.deepEqual(f.states(), []);
});
