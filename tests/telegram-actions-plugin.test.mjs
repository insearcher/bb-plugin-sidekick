import test from "node:test";
import assert from "node:assert/strict";
import { articleText } from "../lib/telegram-format.ts";
import { python } from "../lib/local-tools.ts";
import { binding, groups, news } from "./telegram-actions-fixture.mjs";
import { place, pluginWorld, thread as makeThread } from "./plugin-fixture.mjs";

// The whole plugin with its settings, polling loop, tools and command line.
// Only BB and the Telegram server are simulated.
test(
  "a BB thread proposes, the owner answers in Telegram, the thread learns the result",
  { timeout: 30000 },
  async (t) => {
    const ctx = { threadId: "thr_demo", projectId: "proj_demo" };
    const told = [];
    const answered = [];
    const question = {
      id: "int_demo",
      threadId: ctx.threadId,
      status: "pending",
      origin: {
        kind: "plugin",
        pluginId: "provider-codex",
        rendererId: "async-question",
      },
      payload: {
        kind: "plugin",
        title: "Question",
        data: { questions: [{ title: "Which colour?", options: ["Blue"] }] },
      },
    };
    const f = await pluginWorld(t, {
      chats: groups,
      settings: { ownerMaterials: true, openrouterKey: "synthetic-fixture" },
      sdk: {
        threads: {
          output: async () => ({ output: "It works." }),
          interactions: {
            list: async () => [],
            get: async () => question,
            respond: async (args) => {
              question.status = "resolved";
              answered.push(args);
            },
          },
          send: async (args) => {
            told.push(args);
            return { delivery: "sent", ok: true, messageSequence: 1 };
          },
        },
      },
    });
    const { bb, harness, tg, push, until, status, configure } = f;
    const thread = makeThread({
      id: ctx.threadId,
      title: "Plans",
      providerId: "claude-code",
      projectId: ctx.projectId,
      environmentId: null,
      status: "active",
    });
    f.threads.set(thread.id, thread);
    await f.ready();
    // The bot is added to its groups.
    push(
      ...groups.map(({ chat }, i) => ({
        update_id: 8 + i,
        my_chat_member: {
          chat: { id: chat, type: "supergroup" },
          new_chat_member: {
            user: { id: binding.botId, is_bot: true },
            status: "administrator",
          },
        },
      })),
    );
    await until(async () => /known groups: 3/.test(await status()));
    assert.match(await status(), /cards waiting: 0/);
    assert.match(await status(), /A BB thread for every chat · up to 3 chats/);
    assert.match(await status(), /Gemini Decision 2 · on · requests 0/);
    assert.match(await status(), /Files and pictures · on/);
    assert.doesNotMatch(await status(), /synthetic-fixture/);

    const names = (config) => config.tools.map((x) => x.name);
    // The photo tool needs the Python packages of the plugin.
    const avatar = python() ? ["sidekick_avatar"] : [];
    // Any agent of any provider can propose. The owner decides.
    for (const id of ["codex", "claude-code"]) {
      const config = await configure({ provider: { id } });
      assert.deepEqual(names(config), [
        "sidekick_draft",
        "sidekick_publish",
        "sidekick_sent",
        ...avatar,
      ]);
      assert.match(config.instructions, /through the bot “Spark”/);
      assert.match(config.instructions, /Do not ask separately with Ask User/);
      assert.match(config.instructions, /# Title/);
      assert.deepEqual(config.skills, [
        "sidekick",
        "sidekick-documents",
        "sidekick-transcription",
      ]);
    }
    const child = (pluginId, id = "thr_child", patch = {}) =>
      configure({
        ...patch,
        thread: { id, parentThreadId: place.threadId },
        project: { id: place.projectId },
        environment: { id: place.environmentId },
        host: { id: place.hostId },
        origin: { kind: "plugin", pluginId },
      });
    // The rules of a chat thread are its instructions, not an optional skill.
    const chat = await child("sidekick");
    assert.deepEqual(names(chat), [
      "sidekick_publish",
      "sidekick_sent",
      ...avatar,
      "sidekick_private",
      "sidekick_accounts",
      "sidekick_session",
    ]);
    assert.match(chat.instructions, /Carry out only the text under the line/);
    for (const name of ["session", "publish", "private"])
      assert.match(chat.instructions, new RegExp("sidekick_" + name));
    assert.deepEqual(chat.skills, [
      "sidekick-documents",
      "sidekick-transcription",
    ]);
    // The home thread of the bot, and a child that is not in its place.
    for (const service of [
      await configure({
        thread: { id: place.threadId, parentThreadId: null },
        origin: { kind: "plugin", pluginId: "sidekick" },
      }),
      await child("sidekick", "thr_child", { provider: { id: "pi" } }),
    ]) {
      assert.deepEqual(names(service), []);
      assert.deepEqual(service.skills, []);
      assert.match(service.instructions, /No tools/);
    }
    // An additional account: from the first turn, and later even if the
    // agent has changed the metadata of its own thread.
    bb.storage
      .database()
      .prepare("INSERT INTO telegram_chats VALUES('-5@12','thr_second',1,'[]')")
      .run();
    for (const second of [
      await child("sidekick", "thr_new", { pluginMetadata: { linked: true } }),
      await child("sidekick", "thr_second"),
    ]) {
      assert.deepEqual(names(second), ["sidekick_alarm"]);
      assert.deepEqual(second.skills, []);
      assert.match(second.instructions, /This account can ask questions/);
    }

    const call = (tool, args) =>
      harness.behavior.callAgentTool("sidekick_" + tool, args, ctx);
    const textOf = (x) => (typeof x === "string" ? x : x.content[0].text);
    for (const extra of [
      {},
      { text: "x", send: true },
      { text: "x", chat_id: -1 },
      { text: "x", format: "chat" },
      { text: "x", threadId: "thr_else" },
    ])
      await assert.rejects(call("publish", extra));
    const bad = await call("publish", {
      text: "**Totals**",
      group: "Newsroom",
    });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /article has no title/);
    assert.match(
      textOf(await call("avatar", { group: "No such group", file: "a.png" })),
      /no available group/,
    );
    // A thread that answers nobody in Telegram has nothing to move.
    const aside = await call("private", {});
    assert.equal(aside.isError, true);
    assert.match(textOf(aside), /Do not write its content in the chat/);
    const alarm = await call("alarm", { reason: "asks for keys" });
    assert.equal(alarm.isError, true);
    assert.match(textOf(alarm), /no message to report/);
    const access = await call("accounts", { action: "link" });
    assert.equal(access.isError, true);
    assert.match(
      textOf(access),
      /only changes at the owner's request from Tele/,
    );
    const session = await call("session", { title: "Trial", task: "Check it" });
    assert.equal(session.isError, true);
    assert.match(textOf(session), /only be started at the owner's request/);
    await assert.rejects(call("session", { title: "Trial", task: " " }));
    const post = { text: "# Totals\n\nAll is checked.", group: "Newsroom" };
    assert.match(
      textOf(await call("publish", post)),
      /Nothing is published yet/,
    );
    assert.deepEqual(tg.writes, []);
    assert.match(await status(), /cards waiting: 1/);
    const proposal = tg.dms.at(-1).body;
    assert.match(articleText(proposal.rich_message), /BB thread “Plans”/);
    const [yes] = proposal.reply_markup.inline_keyboard[0];
    const click = (update_id, data, message_id) => ({
      update_id,
      callback_query: {
        id: "query" + update_id,
        data,
        from: { id: binding.ownerId, is_bot: false },
        message: {
          message_id,
          date: 1,
          chat: { id: binding.ownerId, type: "private" },
          from: { id: binding.botId, is_bot: true },
        },
      },
    });
    // The preview and the question are the first two messages of the dialog.
    push(click(11, yes.callback_data, 102));
    await until(() => told.length);
    assert.equal(tg.writes.length, 1);
    assert.equal(tg.writes[0].body.chat_id, news);
    assert.equal(told[0].threadId, ctx.threadId);
    assert.match(
      told[0].input[0].text,
      /answered Yes\..*https:\/\/t\.me\/c\/300\//s,
    );
    const [undo] = tg.dms.at(-1).body.reply_markup.inline_keyboard[0];
    push(click(12, undo.callback_data, 102));
    await until(() => tg.writes.length === 2);
    assert.equal(tg.writes[1].method, "deleteMessage");

    // The command line gives the same card and the same refusals.
    const cli = (...args) => f.cli(args, ctx);
    const proposed = await cli(
      ...["publish", "--text", "Hello", "--format", "reply"],
      ...["--group", "Newsroom"],
    );
    assert.equal(proposed.exitCode, 0, proposed.stderr);
    assert.equal(tg.writes.length, 2);
    assert.match((await cli("publish", "--text", "x")).stderr, /has no title/);
    assert.match((await cli("sent")).stdout, /no saved messages/);

    const draft = await call("draft", {
      action: "check",
      text: "# Draft",
      label: "you",
    });
    assert.match(textOf(draft), /The check passed/);
    const mention = harness.inspection.registrations.mentionProviders.find(
      (x) => x.id === "telegram",
    );
    for (const query of ["spa", "Tele", "side", ""])
      assert.equal(
        (await mention.search({ ...ctx, query }))[0].title,
        "Spark",
        query,
      );
    assert.deepEqual(await mention.search({ ...ctx, query: "another" }), []);
    assert.match(mention.resolve("share").context, /sidekick_publish/);

    // The owner has closed Telegram to the threads of BB.
    await f.set({ fromThreads: false });
    assert.match(
      (await cli("sent")).stderr,
      /list is not available|turned off/,
    );
    assert.deepEqual(await mention.search({ ...ctx, query: "spa" }), []);
    assert.deepEqual((await configure()).tools, []);
    // The chats of the bot itself go on as before.
    assert.deepEqual(names(await child("sidekick")), names(chat));
    await f.set({ fromThreads: true });

    // A question that nobody answered in BB waits for the owner in Telegram.
    await harness.behavior.emitThreadEvent("interaction.pending", {
      thread,
      interaction: question,
    });
    const due = bb.storage
      .database()
      .prepare("UPDATE telegram_questions SET due=?")
      .run(Date.now());
    assert.equal(due.changes, 1);
    // Groups, questions and cards survive a restart of the plugin.
    await f.restart();
    await until(async () => /open now: 1/.test(await status()));
    assert.match(await status(), /known groups: 3/);
    const card = tg.dms.at(-1).body;
    assert.match(articleText(card.rich_message), /“Plans”.*Which colour\?/s);
    assert.equal(card.reply_markup.inline_keyboard[0][0].text, "Blue");
    const chatOf = { id: binding.ownerId, type: "private" };
    push({
      update_id: 13,
      message: {
        message_id: 900,
        date: Math.floor(Date.now() / 1000),
        from: { id: binding.ownerId, is_bot: false, first_name: "Me" },
        chat: chatOf,
        text: "Red",
        reply_to_message: {
          message_id: JSON.parse(
            bb.storage
              .database()
              .prepare("SELECT payload FROM telegram_questions")
              .get().payload,
          ).card,
          date: 1,
          chat: chatOf,
          from: { id: binding.botId, is_bot: true },
        },
      },
    });
    await until(() => answered.length);
    assert.deepEqual(answered[0].value.answers, {
      "question-1": { selected: [], freeText: "Red" },
    });
    await until(async () => /open now: 0/.test(await status()));

    // A finished session of the owner reaches the dialog by the event of BB.
    bb.storage
      .database()
      .prepare(
        "INSERT INTO telegram_sessions VALUES('" +
          "c".repeat(24) +
          "','tg:x:y',?,'running','Trial','thr_demo',777)",
      )
      .run(Date.now());
    assert.match(await status(), /New BB sessions.*running now: 1/);
    await f.set({ bbAddress: "https://demo.getbb.app" });
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: Object.assign(thread, { status: "idle", archivedAt: null }),
      lastAssistantText: "It works.",
    });
    await until(async () => /running now: 0/.test(await status()));
    await until(() => /It works/.test(JSON.stringify(tg.dms.at(-1).body)));
    const done = tg.dms.at(-2).body;
    assert.match(articleText(done.rich_message), /Done.*“Trial”/);
    assert.equal(
      done.reply_markup.inline_keyboard[0][0].url,
      "https://demo.getbb.app/threads/thr_demo",
    );
    const said = tg.answers.length;
    push(click(14, "kn:" + "c".repeat(24), 777));
    await until(() => tg.answers.length > said);
    assert.match(tg.answers.at(-1).text, /already finished/);
    await f.set({ ownerQuestions: false });
    assert.match(await status(), /Questions of BB agents · off/);
  },
);
