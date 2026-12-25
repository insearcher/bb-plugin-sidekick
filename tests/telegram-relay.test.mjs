import test from "node:test";
import assert from "node:assert/strict";
import { geminiDecisions } from "../lib/telegram-decisions.ts";
import { articleText } from "../lib/telegram-format.ts";
import { statuses } from "../lib/telegram-relay-messages.ts";
import { telegramAgent } from "../lib/telegram-turn.ts";
import {
  answerCard,
  binding,
  call,
  card,
  design,
  direct,
  fakeStatusTransport,
  fixture,
  from,
  group,
  now,
  place,
  routed,
  secret,
  steer,
  submittedCard,
} from "./telegram-relay-fixture.mjs";

const labels = ["Design · Coordinator", "Hidden title"];

test("the menu in the owner's dialog binds the same task and its result to one thread", async (t) => {
  const f = fixture(t);
  for (const bad of [
    { actor: 99, chat: 99 },
    { topic: 9 },
    { kind: "supergroup" },
  ])
    assert.equal(await f.svc.stage({ ...direct, ...bad }), false);
  await f.svc.stage(direct);
  await f.step();
  assert.deepEqual(
    f.buttons().map((b) => b.text),
    [...labels, "Answer yourself", "Cancel"],
  );
  assert.ok(f.buttons().every((b) => Buffer.byteLength(b.callback_data) <= 64));
  const click = f.click("r2");
  for (const bad of [
    { ...click, data: click.data.replace(":r2:", ":r9:") },
    { ...click, from: { ...from, id: 99 } },
    {
      ...click,
      message: { ...click.message, chat: { id: group, type: "supergroup" } },
    },
  ])
    await f.press(bad);
  await f.step();
  assert.equal(f.submitted.length, 0);
  await f.press(click);
  await f.press({ ...click, data: click.data.replace(":r2:", ":r1:") });
  await f.step();
  assert.deepEqual(
    f.submitted.map((s) => s.threadId),
    [secret.id],
  );
  assert.match(f.submitted[0].input[0].text, /Author's assignment\nplan\n/);
  const two = f.on(secret.id);
  two.accepted();
  two.item("The plan is ready");
  two.complete();
  await f.step();
  // The result takes the place of the menu, nothing else is sent.
  assert.match(f.status().at(-1), /The plan is ready/);
  assert.equal(f.dm().length, 1);
  assert.equal(f.dm()[0].body.reply_parameters.message_id, direct.message);
  assert.equal(f.dm()[0].body.protect_content, true);
  assert.deepEqual(f.asks, []);
  assert.deepEqual(f.self, []);
  assert.deepEqual(f.warnings, []);
});

test("/bb without a task lists the threads and starts nothing", async (t) => {
  const f = fixture(t);
  await f.svc.stage({ ...direct, text: "/bb", manual: "list" });
  await f.step();
  assert.match(f.status().at(-1), /\/bb your task/);
  for (const label of labels) assert.ok(f.status().at(-1).includes(label));
  assert.equal(f.submitted.length, 0);
  assert.equal(f.store.pending().length, 0);
});

test("without pinned threads an assignment says so", async (t) => {
  const f = fixture(t, { rows: [] });
  await f.svc.stage(call);
  await f.step();
  assert.equal(f.status().at(-1), statuses.noPins);
  assert.deepEqual([f.submitted, f.self], [[], []]);
});

test("the original request and the selected quote reach only the chosen thread, once", async (t) => {
  const samples = [];
  const { agent, calls: prompts } = routed("", { first: "W3", last: "W3" });
  const f = fixture(t, { agent, observe: (sample) => samples.push(sample) });
  const task = { ...call, text: "Ask team Design to find the primary source" };
  await f.svc.stage(task);
  await f.svc.stage(task);
  await f.step();
  assert.equal(prompts.length, 1);
  assert.deepEqual(JSON.parse(prompts[0].state), { request: task.text });
  assert.doesNotMatch(
    JSON.stringify(prompts),
    /Only this quote|thr_|Hidden title|100000|env_/,
  );
  assert.equal(f.submitted.length, 1);
  const target = f.submitted[0];
  assert.equal(target.threadId, design.id);
  assert.ok(target.input[0].text.includes(task.text));
  assert.match(target.input[0].text, /> Only this quote/);
  assert.doesNotMatch(target.input[0].text, /Hidden title|W3/);
  assert.equal(f.self.length, 0);
  f.accepted();
  f.item("Private result");
  f.complete();
  await f.step();
  assert.equal(f.dm().length, 1);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].route, "PROJECT");
  assert.doesNotMatch(
    JSON.stringify(samples),
    /Private|Only this|thr_|1000000/,
  );
  assert.equal(f.status().at(-1), statuses.review);
});

test("an unnamed recipient and a double click have one outcome, even after a restart", async (t) => {
  for (const button of ["chat", "r2"]) {
    const { agent, calls } = routed("", { goal: "PROJECT" });
    const f = fixture(t, { agent });
    await f.svc.stage(call);
    await f.step();
    assert.equal(f.status().at(-1), statuses.pickPrivately);
    const click = f.click(button);
    for (const ack of await Promise.all([
      f.svc.click(click),
      f.svc.click(click),
    ]))
      await ack();
    await f.svc.close();
    await f.step(f.open());
    assert.equal(calls.length, 1);
    assert.equal(f.self.length + f.submitted.length, 1);
    if (button === "chat") assert.ok(f.self[0].text.includes(call.text));
    else assert.equal(f.submitted[0].threadId, secret.id);
  }
});

test("a late, failed or revoked decision never submits a task to a thread", async (t) => {
  for (const reason of ["timeout", "error", "revoked"]) {
    const late = Promise.withResolvers(),
      started = Promise.withResolvers();
    const decide = geminiDecisions(
      async () => {
        started.resolve();
        return late.promise;
      },
      reason === "timeout" ? 10 : 2000,
    );
    const agent = telegramAgent(
      place,
      async () => {},
      new AbortController().signal,
      decide,
    );
    const f = fixture(t, { agent });
    await f.svc.stage(call);
    f.svc.wake();
    await started.promise;
    if (reason === "timeout") await new Promise((done) => setTimeout(done, 30));
    if (reason === "error") late.reject(Error("PRIVATE_PROVIDER"));
    if (reason === "revoked") f.state.revoked = true;
    late.resolve();
    await f.svc.drain();
    await f.step();
    // Without a recipient the bot answers. Without its owner nobody does.
    assert.equal(f.submitted.length, 0);
    assert.equal(f.self.length, reason === "revoked" ? 0 : 1, reason);
    assert.doesNotMatch(JSON.stringify(f.events), /PRIVATE_PROVIDER/);
  }
});

test("a slow decision does not hold back another request", async (t) => {
  const f = fixture(t);
  const slow = Promise.withResolvers();
  f.state.choice = slow.promise;
  await f.svc.stage({ ...call, text: "think about the proposal" });
  f.svc.wake();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.asks.length, 1);
  f.state.choice = { action: "PROJECT", address: "Design" };
  await f.svc.stage({
    ...call,
    message: 52,
    text: "Design, update the mockup",
  });
  f.svc.wake();
  while (!f.submitted.length)
    await new Promise((resolve) => setImmediate(resolve));
  slow.resolve({ action: "SELF" });
  await f.svc.drain();
  await f.step();
  assert.equal(f.self.length, 1);
  assert.deepEqual(
    f.submitted.map((s) => s.threadId),
    [design.id],
  );
  assert.deepEqual(f.warnings, []);
});

test("the chosen thread stays the same after a restart and a change of other pins", async (t) => {
  const f = fixture(t);
  await f.svc.stage({ ...call, text: "Design, prepare the meeting" });
  await f.step();
  assert.doesNotMatch(
    JSON.stringify(f.store.get(f.store.pending()[0])),
    /prepare the meeting|this quote/,
  );
  await f.svc.close();
  f.rows.splice(1);
  const reopened = f.open();
  f.accepted();
  f.item("PRIVATE_RESULT");
  f.complete();
  await f.step(reopened);
  assert.equal(f.dm().length, 1);
  assert.match(JSON.stringify(f.dm()), /PRIVATE_RESULT/);
  assert.ok(JSON.stringify(f.dm()).includes(labels[0]));
  assert.doesNotMatch(
    JSON.stringify(f.events.filter((e) => e.body.chat_id < 0)),
    /PRIVATE_RESULT|Design|Hidden/,
  );
  assert.equal(f.status().at(-1), statuses.review);
  assert.deepEqual(f.warnings, []);
});

test("a menu accepts one press of the owner on its own message", async (t) => {
  const f = fixture(t);
  f.state.choice = { action: "PROJECT" };
  const ambiguous = {
    ...call,
    text: "note this",
    quote: "pass to Design: an order by others",
  };
  await f.svc.stage(ambiguous);
  await f.step();
  assert.equal(f.asks.length, 1);
  assert.doesNotMatch(
    JSON.stringify(f.events.filter((e) => e.body.chat_id < 0)),
    /Design|Hidden|order by others|thr_|env_/,
  );
  const valid = f.click("r2");
  const { message } = valid;
  for (const bad of [
    { ...valid, from: { ...from, id: 33 } },
    { ...valid, message: { ...message, message_id: 501 } },
    { ...valid, message: { ...message, chat: { id: 42, type: "private" } } },
    { ...valid, message: { ...message, from: { id: 1, is_bot: true } } },
    { ...valid, message: { ...message, forward_origin: {} } },
    { ...valid, inline_message_id: "wrong" },
    { ...valid, data: valid.data.replace(":r2:", ":bb:") },
    { ...valid, data: valid.data.replace(":r2:", ":r3:") },
  ]) {
    await f.press(bad);
    await f.step();
  }
  assert.equal(f.submitted.length, 0);
  await f.svc.close();
  const reopened = f.open();
  const replies = await Promise.all([
    reopened.click(valid),
    reopened.click(f.click("cancel")),
  ]);
  for (const reply of replies) await reply();
  await reopened.close();
  const final = f.open();
  await final.stage(ambiguous);
  await f.step(final);
  await f.press(valid, final);
  assert.equal(f.events.at(-1).body.text, "This choice is not available.");
  await f.step(final);
  assert.deepEqual(
    f.submitted.map((s) => s.threadId),
    [secret.id],
  );
  assert.equal(f.status().at(-1), statuses.sent);
  assert.match(f.submitted[0].input[0].text, /> pass to Design/);
  assert.deepEqual(f.warnings, []);
});

test("another order of the pins makes an open menu useless", async (t) => {
  const f = fixture(t);
  await f.svc.stage({ ...call, manual: "pick" });
  await f.step();
  f.rows[1].pinnedAt = 99;
  await f.press(f.click("r2"));
  await f.step();
  assert.equal(f.submitted.length, 0);
  assert.equal(f.status().at(-1), statuses.changedPins);
});

test("the owner can answer in the chat or cancel instead of choosing", async (t) => {
  for (const guest of [undefined, "g"])
    for (const choice of ["chat", "cancel", "r1"]) {
      const f = fixture(t);
      await f.svc.stage({ ...call, guest, manual: "pick" });
      await f.step();
      if (guest) {
        assert.equal(f.events[0].method, "answerGuestQuery");
        assert.ok(f.events.every((e) => e.body.chat_id !== group));
      }
      await f.press(f.click(choice));
      await f.step();
      await f.step();
      assert.equal(f.self.length, choice === "chat" ? 1 : 0);
      assert.equal(f.submitted.length, choice === "r1" ? 1 : 0);
      if (choice === "cancel") assert.equal(f.status().at(-1), statuses.cancel);
    }
});

test("an expired menu, a changed thread or another owner starts nothing", async (t) => {
  for (const [change, patch] of Object.entries({
    expired: undefined,
    owner: undefined,
    host: { environmentHostId: "host_other" },
    environment: { environmentId: "env_other" },
    archive: { archivedAt: Date.now() },
    project: { projectId: "proj_other" },
    hidden: { visibility: "hidden" },
    extra: { workEnvironmentIds: ["env_other"] },
    title: { title: "Another name" },
    provider: { providerId: "claude-code" },
  })) {
    const f = fixture(t);
    await f.svc.stage({ ...call, manual: "pick" });
    await f.step();
    const click = f.click();
    if (change === "expired") {
      const job = f.store.get(f.store.pending()[0]);
      f.store.save({ ...job, expires: 1 });
    }
    if (change === "owner") f.state.revoked = true;
    Object.assign(f.rows[0], patch);
    await f.press(click);
    await f.step();
    assert.equal(f.submitted.length, 0, change);
  }
});

test("only the owner's account can hand a task over", async (t) => {
  const f = fixture(t);
  f.state.grant = now - 5;
  assert.equal(await f.svc.stage({ ...call, actor: 17 }), false);
  assert.equal(
    await f.svc.stage({ ...call, actor: 17, linked: now - 5 }),
    false,
  );
  // The bot itself answers an additional account, whatever it asks for.
  await f.svc.stage({
    ...call,
    actor: 17,
    linked: now - 5,
    self: true,
    text: "pass to BB plan",
  });
  await f.step();
  await f.step();
  assert.equal(f.asks.length, 0);
  assert.equal(f.submitted.length, 0);
  assert.equal(f.self.length, 1);
});

test("an accepted task keeps one public message, and only its last answer goes to the owner", async (t) => {
  const f = fixture(t);
  await f.svc.stage(call);
  await f.step();
  assert.equal(f.submitted.length, 1);
  assert.deepEqual(f.asks, [call.text]);
  const msg = f.submitted[0];
  assert.doesNotMatch(
    JSON.stringify(f.store.get(f.store.pending()[0])),
    /take this into|Only this quote/,
  );
  assert.equal(msg.threadId, design.id);
  assert.equal(msg.mode, "queue-if-active");
  assert.equal(msg.originPluginId, "sidekick");
  assert.equal(msg.permissionMode, undefined);
  assert.match(msg.input[0].text, /> Only this quote/);
  assert.equal(f.status().at(-1), statuses.sent);
  f.accepted();
  f.item("NOT_FINAL");
  await f.step();
  assert.equal(f.status().at(-1), statuses.running);
  f.item("Done **only for you**\n\n| x | y |\n|---|---|\n| 1 | 2 |");
  f.item("CHILD_SECRET", "t0", { parentToolCallId: "nested" });
  f.item("SUPPRESSED_SECRET", "t0", { presentation: { suppress: true } });
  f.item("NEIGHBOUR_SECRET", "t1");
  f.complete();
  f.item("AFTER_SECRET", "t2");
  await f.step();
  assert.equal(f.status().at(-1), statuses.review);
  assert.equal(f.dm().length, 1);
  const { body } = f.dm()[0];
  assert.equal(body.chat_id, 7);
  assert.equal(body.protect_content, true);
  assert.match(JSON.stringify(body), /only for you/);
  assert.match(JSON.stringify(body), /https:\/\/t.me\/c\/42\/51/);
  assert.ok(body.rich_message.blocks.some((x) => x.type === "table"));
  assert.doesNotMatch(JSON.stringify(body), /NOT_FINAL|SECRET/);
  const chat = f.events.filter((e) => e.body.chat_id < 0);
  assert.equal(chat.filter((e) => e.method === "sendRichMessage").length, 1);
  assert.ok(chat.slice(1).every((e) => e.body.message_id === 201));
  assert.doesNotMatch(
    JSON.stringify(chat),
    /take this into|Design|only for you|Only this quote|SECRET/,
  );
  assert.deepEqual(f.warnings, []);
});

test("a queued task survives a restart, a duplicate update and a lost receipt", async (t) => {
  for (const queued of [true, false]) {
    const f = fixture(t);
    f.state.queued = queued;
    f.state.lost = !queued;
    await f.svc.stage(call);
    await f.step();
    await f.svc.close();
    const resumed = f.open();
    await resumed.stage({ ...call, guest: "duplicate-transport" });
    f.item("Another thread", "old");
    f.complete("old");
    await f.step(resumed);
    assert.equal(f.submitted.length, 1);
    assert.equal(f.dm().length, 0);
    if (queued) {
      assert.equal(f.status().at(-1), statuses.queued);
      f.state.queue = [];
      f.request();
    }
    f.accepted();
    f.item("The right answer");
    f.complete();
    await f.step(resumed);
    await resumed.stage(call);
    await f.step(resumed);
    assert.equal(f.submitted.length, 1);
    assert.equal(f.dm().length, 1);
    assert.match(JSON.stringify(f.dm()), /The right answer/);
  }
});

test("owner clarification survives restart and returns only the final answer after the last accepted steer", async (t) => {
  const f = fixture(t);
  await f.svc.stage(call);
  await f.step();
  f.accepted();
  f.item("EARLY_PRIVATE");
  steer(f);
  await f.step();
  assert.equal(f.status().at(-1), statuses.running);
  await f.svc.close();
  const reopened = f.open();
  f.emit("turn/input/accepted", { clientRequestId: "clarify" }, "t0");
  await f.step(reopened);
  assert.equal(f.store.pending().length, 1);
  f.item("INTERMEDIATE_PRIVATE");
  steer(f, { requestId: "clarify-2", systemMessageKind: undefined });
  f.emit("turn/input/accepted", { clientRequestId: "clarify-2" }, "t0");
  f.item("Done! [Add the set](https://t.me/addemoji/example)");
  f.complete();
  await f.step(reopened);
  await f.step(reopened);
  assert.equal(f.submitted.length, 1);
  assert.equal(f.status().at(-1), statuses.review);
  assert.equal(f.dm().length, 1);
  assert.equal(f.dm()[0].body.chat_id, binding.ownerId);
  assert.match(JSON.stringify(f.dm()), /t\.me\/addemoji\/example/);
  assert.doesNotMatch(JSON.stringify(f.events), /PRIVATE/);
  assert.doesNotMatch(
    JSON.stringify(f.events.filter((e) => e.body.chat_id < 0)),
    /addemoji/,
  );
});

test("a verified owner answer on a Codex question card keeps the original turn across restart", async (t) => {
  const f = fixture(t);
  await f.svc.stage(call);
  await f.step();
  f.accepted();
  f.item("PRIVATE_DRAFT");
  card(f);
  card(f, submittedCard);
  steer(f, answerCard);
  await f.step();
  await f.svc.close();
  const reopened = f.open();
  f.emit("turn/input/accepted", { clientRequestId: "clarify" }, "t0");
  f.item("The avatars are updated");
  f.complete();
  await f.step(reopened);
  assert.equal(f.status().at(-1), statuses.review);
  assert.equal(f.submitted.length, 1);
  assert.equal(f.dm().length, 1);
  assert.match(articleText(f.dm()[0].body.rich_message), /avatars are updated/);
  assert.doesNotMatch(
    JSON.stringify(f.events),
    /PRIVATE_DRAFT|Set the avatars/,
  );
});

test("a multi-question Codex card matches the number of submitted answers", async (t) => {
  for (const complete of [true, false]) {
    const f = fixture(t);
    await f.svc.stage(call);
    await f.step();
    f.accepted();
    const payload = { kind: "plugin", title: "2 questions" };
    card(f, { payload });
    card(f, { ...submittedCard, payload });
    steer(f, {
      ...answerCard,
      input: [
        {
          type: "text",
          text: "> Size?\n\n75%" + (complete ? "\n\n> Colour?\n\nBlue" : ""),
          mentions: [],
        },
      ],
    });
    f.emit("turn/input/accepted", { clientRequestId: "clarify" }, "t0");
    f.item("Answer");
    f.complete();
    await f.step();
    assert.equal(
      f.status().at(-1),
      complete ? statuses.review : statuses.mixed,
    );
  }
});

test("unrelated inputs and unverified cards cannot continue delivery of the owner's result", async (t) => {
  for (const [opening, closing, override] of [
    [false, false, {}],
    [false, true, {}],
    [true, false, {}],
    [true, { id: "another" }, {}],
    [
      true,
      {
        origin: {
          kind: "plugin",
          pluginId: "another",
          rendererId: "async-question",
        },
      },
      {},
    ],
    [true, { resolution: null }, {}],
    [true, { status: "interrupted" }, {}],
    [true, true, { senderUserId: "other" }],
    [true, true, { originPluginId: "other" }],
    [true, true, { originPluginId: undefined }],
    [true, true, { target: { kind: "auto", expectedTurnId: "wrong" } }],
    [
      true,
      true,
      {
        input: [{ type: "text", text: "> Another task?\n\nYes", mentions: [] }],
      },
    ],
    [true, true, { target: { kind: "steer", expectedTurnId: "t0" } }],
  ]) {
    const f = fixture(t);
    await f.svc.stage(call);
    await f.step();
    f.accepted();
    if (opening) card(f);
    if (closing) card(f, { ...submittedCard, ...closing });
    steer(f, { ...answerCard, ...override });
    f.emit("turn/input/accepted", { clientRequestId: "clarify" }, "t0");
    f.item("PRIVATE_FINAL");
    f.complete();
    await f.step();
    assert.equal(f.status().at(-1), statuses.mixed);
    assert.equal(f.dm().length, 0);
    assert.doesNotMatch(JSON.stringify(f.events), /PRIVATE_FINAL/);
  }
});

test("a successful steer without a new answer cannot return a draft from before the steer", async (t) => {
  const f = fixture(t);
  await f.svc.stage(call);
  await f.step();
  f.accepted();
  f.item("OLD");
  steer(f);
  f.emit("turn/input/accepted", { clientRequestId: "clarify" }, "t0");
  f.complete();
  await f.step();
  assert.equal(f.status().at(-1), statuses.empty);
  assert.equal(f.dm().length, 0);
});

test("only a direct, ungrouped steer from the verified BB owner into the matched turn is allowed", async (t) => {
  for (const override of [
    { senderUserId: "someone-else" },
    { senderUserId: null },
    { initiator: "agent" },
    { senderThreadId: "thr_elsewhere" },
    { originPluginId: "another" },
    { originPluginId: "sidekick" },
    { target: { kind: "new-turn" } },
    { target: { kind: "steer", expectedTurnId: "another" } },
    { requestId: "wrong" },
    { retryOfRequestId: "retry" },
    { systemMessageKind: "alert" },
    { inputGroups: [[], []] },
    { inputGroups: [[{ type: "text", text: "MIXED" }]] },
    {
      input: [
        {
          type: "text",
          text: "hidden",
          visibility: "agent-only",
          mentions: [],
        },
      ],
    },
    {
      input: [
        { type: "text", text: "one", mentions: [] },
        { type: "text", text: "two", mentions: [] },
      ],
    },
    "disabled",
    "rejected",
    "missing",
    "extra",
    "unknown-after",
  ]) {
    const f = fixture(t, { stranger: override === "disabled" });
    await f.svc.stage(call);
    await f.step();
    f.accepted();
    if (override !== "missing")
      steer(f, typeof override === "object" ? override : {});
    if (override === "extra") steer(f, { requestId: "other" });
    if (override === "rejected")
      f.emit("client/turn/rejected", { requestId: "clarify" });
    f.emit("turn/input/accepted", { clientRequestId: "clarify" }, "t0");
    if (override === "unknown-after")
      f.emit("turn/input/accepted", { clientRequestId: "mystery" }, "t0");
    f.item("PRIVATE_SECRET");
    f.complete();
    await f.step();
    assert.equal(f.status().at(-1), statuses.mixed, JSON.stringify(override));
    assert.equal(f.dm().length, 0);
    assert.doesNotMatch(JSON.stringify(f.events), /PRIVATE_SECRET/);
  }
});

test("mixed turns, rejections, interruptions, absent answers and DM failures never leak text into the group", async (t) => {
  for (const scenario of [
    "mixed",
    "failed",
    "cancelled",
    "empty",
    "undelivered",
    "rejected",
  ]) {
    const f = fixture(t);
    await f.svc.stage(call);
    await f.step();
    if (scenario === "rejected")
      f.emit("client/turn/rejected", {
        requestId: "req0",
        message: "PRIVATE_SECRET",
      });
    else {
      f.accepted();
      if (scenario === "mixed") f.accepted(3, "t0");
      if (scenario !== "empty") f.item("PRIVATE_SECRET");
      if (scenario === "undelivered") f.state.failDM = true;
      f.complete(
        "t0",
        scenario === "failed"
          ? "failed"
          : scenario === "cancelled"
            ? "interrupted"
            : "completed",
      );
    }
    await f.step();
    assert.equal(
      f.status().at(-1),
      statuses[scenario === "rejected" ? "failed" : scenario],
      scenario,
    );
    assert.doesNotMatch(
      JSON.stringify(f.events.filter((e) => e.body.chat_id < 0)),
      /SECRET/,
    );
    assert.equal(f.dm().length, scenario === "undelivered" ? 1 : 0, scenario);
    await f.step();
    assert.equal(f.submitted.length, 1);
  }
});

test("one alert in DM while BB needs interaction, no approval or question text in the group", async (t) => {
  const f = fixture(t);
  await f.svc.stage(call);
  await f.step();
  f.accepted();
  f.state.interactions = [{ threadId: design.id, turnId: "previous" }];
  await f.step();
  assert.equal(f.dm().length, 0);
  f.state.interactions = [{ threadId: design.id, turnId: "t0" }];
  await f.step();
  await f.step();
  assert.equal(f.status().at(-1), statuses.pending);
  assert.equal(f.dm().length, 1);
  assert.match(JSON.stringify(f.dm()), /waiting for your decision/);
  f.state.interactions = [];
  await f.step();
  assert.equal(f.status().at(-1), statuses.running);
});

test("two assignments to one busy thread are separately enqueued without starving one another", async (t) => {
  const f = fixture(t);
  f.state.queued = true;
  await f.svc.stage(call);
  await f.svc.stage({
    ...call,
    message: 52,
    text: "pass to BB a manual choice",
  });
  await f.step();
  await f.step();
  assert.equal(f.submitted.length, 2);
  assert.notEqual(f.submitted[0].input[0].text, f.submitted[1].input[0].text);
  f.request(1);
  f.accepted(1);
  f.item("Result of the second", "t1");
  f.complete("t1");
  await f.step();
  assert.equal(f.dm().length, 1);
  assert.equal(
    f.events.find((e) => articleText(e.body.rich_message) === statuses.review)
      .body.message_id,
    202,
  );
  assert.equal(f.store.pending().length, 2);
});

test(
  "a slow own answer does not hold back an assignment",
  { timeout: 5000 },
  async (t) => {
    const busy = Promise.withResolvers(),
      release = Promise.withResolvers();
    const f = fixture(t, {
      answering: async () => {
        busy.resolve();
        await release.promise;
      },
    });
    f.state.choice = { action: "SELF" };
    await f.svc.stage({ ...call, text: "Find the primary source" });
    f.svc.wake();
    try {
      await busy.promise;
      await f.svc.stage({
        ...call,
        message: 52,
        text: "Design, update the project",
      });
      f.state.choice = { action: "PROJECT", address: "Design" };
      f.svc.wake();
      while (!f.submitted.length)
        await new Promise((resolve) => setImmediate(resolve));
      assert.equal(f.submitted.length, 1);
      assert.equal(f.submitted[0].threadId, design.id);
      assert.equal(f.submitted[0].serviceTier, undefined);
      assert.equal(f.submitted[0].model, undefined);
      assert.equal(f.asks.length, 2);
    } finally {
      release.resolve();
      await f.svc.drain();
    }
  },
);

test("pending requests beyond the concurrency window are not starved", async (t) => {
  const f = fixture(t);
  f.state.queued = true;
  for (let i = 0; i < 10; i++)
    await f.svc.stage({
      ...call,
      message: 51 + i,
      text: "pass to BB task " + i,
    });
  for (let i = 0; i < 16; i++) await f.step();
  assert.equal(f.submitted.length, 10);
  assert.deepEqual(
    f.submitted.map((s) => s.input[0].text.match(/task (\d+)/)[1]).sort(),
    Array.from({ length: 10 }, (_, i) => String(i)),
  );
});

test("an edited queue row is never used for private delivery", async (t) => {
  const f = fixture(t);
  f.state.queued = true;
  await f.svc.stage(call);
  await f.step();
  f.state.queue[0].content = [{ type: "text", text: "OTHER_PRIVATE_TASK" }];
  await f.step();
  assert.equal(f.status().at(-1), statuses.mixed);
  assert.equal(f.dm().length, 0);
});

test("denied delivery of later parts never sends those parts or falls back to the public group", async () => {
  const { personalReplies } = await import("../lib/telegram-relay-messages.ts");
  const delivered = [];
  let checks = 0;
  const send = personalReplies(async (_method, body) => {
    delivered.push(body);
    return { chat: { id: body.chat_id, type: "private" }, message_id: 1 };
  }, new AbortController().signal);
  await assert.rejects(
    send(
      call,
      { label: "Design" },
      "é".repeat(34000),
      async () => ++checks === 1,
    ),
    /expired/,
  );
  assert.equal(checks, 2);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].chat_id, call.actor);
});

test("only a definite throttling response can repeat a Telegram send", async () => {
  const { floodWait } = await import("../lib/telegram-relay-messages.ts");
  for (const error of [
    { code: 0 },
    { code: 500 },
    { code: 429, delay: 999 },
    new Error("uncertain"),
  ]) {
    let count = 0;
    await assert.rejects(
      floodWait(new AbortController().signal, async () => {
        count++;
        throw error;
      }),
    );
    assert.equal(count, 1);
  }
  let count = 0;
  assert.equal(
    await floodWait(new AbortController().signal, async () => {
      count++;
      if (count === 1) throw { code: 429, delay: 1 };
      return "ok";
    }),
    "ok",
  );
  assert.equal(count, 2);
});

test("lost, cancelled and grouped queue rows never deliver an unrelated answer", async (t) => {
  for (const scenario of ["lost", "cancelled", "mixed"]) {
    const f = fixture(t);
    f.state.queued = true;
    await f.svc.stage(call);
    await f.step();
    f.state.queue = [];
    const job = f.store.get(f.store.pending()[0]);
    if (scenario === "mixed") {
      f.request(0, {
        inputGroups: [
          f.submitted[0].input,
          [{ type: "text", text: "OTHER_PRIVATE" }],
        ],
      });
      f.accepted();
      f.item("OTHER_PRIVATE");
      f.complete();
    } else {
      job.watch.missingSince = Date.now() - 40000;
      if (scenario === "lost") delete job.watch.queueId;
      f.store.save(job);
    }
    await f.step();
    assert.equal(f.dm().length, 0);
    assert.equal(
      f.status().at(-1),
      statuses[scenario === "lost" ? "unknown" : scenario],
    );
    assert.equal(f.submitted.length, 1);
    assert.deepEqual(f.store.pending(), []);
  }
});

const lookup = {
  ...call,
  text: "Go through the repositories and post it here https://github.com/example",
  topic: 333,
};

test("a confirmed status format rejection switches once to plain text, preserves the reply and executes once", async (t) => {
  const tr = fakeStatusTransport(t);
  const f = fixture(t, { api: tr.api, statusIssue: tr.statusIssue });
  f.state.choice = { action: "SELF" };
  tr.responses.push(tr.format, tr.result);
  await f.svc.stage(lookup);
  await f.step();
  await f.svc.stage(lookup);
  await f.step();
  assert.deepEqual(tr.methods(), ["sendRichMessage", "sendMessage"]);
  assert.deepEqual(tr.calls[1].body, {
    chat_id: call.chat,
    message_thread_id: lookup.topic,
    reply_parameters: { message_id: call.message },
    text: statuses.thinking,
  });
  assert.equal(f.asks.length, 1);
  assert.equal(f.self.length, 1);
  assert.equal(f.self[0].peer, call.chat + "/" + lookup.topic);
  assert.deepEqual(f.store.get(f.store.pending()[0]).address, {
    chat_id: call.chat,
    message_id: 89,
  });
  assert.deepEqual(f.submitted, []);
  assert.deepEqual(tr.issues, [["sendRichMessage", "400/format"]]);
});

test("no fallback or dispatch after a lost, invalid, ambiguous, unrelated or misaddressed status", async (t) => {
  const tr = fakeStatusTransport(t);
  const f = fixture(t, { api: tr.api, statusIssue: tr.statusIssue });
  f.state.choice = { action: "SELF" };
  const cases = [
    [
      () => {
        throw Error("PRIVATE_NETWORK");
      },
      "network",
    ],
    [() => new Response("PRIVATE_HTML", { status: 502 }), "502/unconfirmed"],
    [tr.reject("message to be replied not found"), "400/reply_missing"],
    [tr.reject("message thread not found"), "400/topic_missing"],
    [tr.reject("PRIVATE_CHAT permissions", 403), "403"],
    [tr.reject("PRIVATE_DETAIL rich message"), "400"],
    [
      tr.reject("rich message must be non-empty", 400, { error_code: 500 }),
      "400/unconfirmed",
    ],
    [
      tr.reject("rich message must be non-empty", 400, {
        result: { message_id: 90 },
      }),
      "400/unconfirmed",
    ],
    [tr.reject("rich message must be non-empty", 500), "500"],
    [
      () => Response.json({ ok: true, result: { message_id: 1 } }),
      "invalid_receipt",
    ],
    [
      () =>
        Response.json({
          ok: true,
          result: { message_id: 19, chat: { id: -90, type: call.kind } },
        }),
      "wrong_recipient",
    ],
  ];
  for (const [i, [response, code]] of cases.entries()) {
    tr.calls.length = 0;
    tr.issues.length = 0;
    tr.responses.push(response);
    const input = { ...lookup, message: 100 + i };
    await f.svc.stage(input);
    await f.step();
    await f.svc.stage(input);
    await f.step();
    assert.deepEqual(tr.methods(), ["sendRichMessage"]);
    assert.deepEqual(tr.issues, [["sendRichMessage", code]]);
    assert.deepEqual(f.store.pending(), []);
  }
  assert.equal(f.asks.length, cases.length);
  assert.deepEqual(f.self, []);
  assert.deepEqual(f.submitted, []);
});

test("a fallback cannot outlive the owner, restart the original send or send a guest message to a chat", async (t) => {
  const tr = fakeStatusTransport(t);
  const f = fixture(t, { api: tr.api, statusIssue: tr.statusIssue });
  f.state.choice = { action: "SELF" };
  tr.responses.push(
    tr.format,
    tr.reject("later", 429, { parameters: { retry_after: 1 } }),
  );
  await f.svc.stage(lookup);
  await f.step();
  assert.deepEqual(tr.methods(), ["sendRichMessage", "sendMessage"]);
  assert.deepEqual(tr.issues.at(-1), ["sendMessage", "429"]);
  tr.calls.length = 0;
  tr.responses.push(tr.format);
  await f.svc.stage({ ...lookup, message: 52, guest: "PRIVATE_QUERY" });
  await f.step();
  assert.deepEqual(tr.methods(), ["answerGuestQuery"]);
  tr.calls.length = 0;
  tr.responses.push(() => {
    f.state.revoked = true;
    return tr.format();
  });
  await f.svc.stage({ ...lookup, message: 53 });
  await f.step();
  assert.deepEqual(tr.methods(), ["sendRichMessage"]);
  assert.deepEqual(f.submitted, []);
  assert.deepEqual(f.self, []);
});

test("a thread named in the body never replaces an unknown recipient", async (t) => {
  const text = "Tell Dawn about the project Design";
  const plan = routed(text, { first: "W2", last: "W2" });
  const f = fixture(t, { agent: plan.agent });
  await f.svc.stage({ ...call, text });
  await f.step();
  assert.equal(plan.calls.length, 1);
  assert.equal(f.status().at(-1), statuses.pickPrivately);
  assert.deepEqual(f.submitted, []);
});
