import test from "node:test";
import assert from "node:assert/strict";
import { articleText } from "../lib/telegram-format.ts";
import { ensurePlace, memory, pairing } from "../lib/telegram-connection.ts";
import { telegramCoordinator } from "../lib/telegram-coordinator.ts";
import { relayStore } from "../lib/telegram-relay-store.ts";
import { binding } from "./telegram-actions-fixture.mjs";
import { place, pluginWorld, thread, token } from "./plugin-fixture.mjs";

// From an empty plugin to a bot that works for its owner.
const owner = { id: binding.ownerId, is_bot: false, first_name: "Me" };
const stranger = { id: 777, is_bot: false, first_name: "Stranger" };
const now = () => Math.floor(Date.now() / 1000);
const write = (update_id, from, text, fields = {}) => ({
  update_id,
  message: {
    message_id: update_id,
    date: now(),
    from,
    chat: { id: from.id, type: "private" },
    text,
    ...fields,
  },
});
const said = (f) => f.tg.dms.map((x) => articleText(x.body.rich_message));
const secretOf = (link) => new URL(link).searchParams.get("start");

test("a key, a link and Start turn an empty plugin into the owner's bot", async (t) => {
  const f = await pluginWorld(t, { paired: false });
  await f.until(async () => /^The bot needs its key/.test(await f.status()));
  assert.equal(f.fetch.mock.callCount(), 0);
  // Until there is a bot, other threads of BB do not hear about it.
  assert.deepEqual(await f.configure(), {
    tools: [],
    skills: [],
    instructions: null,
  });
  const early = await f.cli(["setup"]);
  assert.equal(early.exitCode, 1);
  assert.match(
    early.stderr,
    /The bot needs its key.*settings of the Sidekick/s,
  );

  await f.set({ botToken: token });
  await f.until(async () => (await f.rpc("setup")).waiting);
  const waiting = await f.rpc("setup");
  assert.deepEqual(waiting.bot, { name: "Spark", username: "test_bot" });
  assert.equal(waiting.paired, false);
  assert.equal(waiting.link, undefined);
  // Nobody can become the owner before the link exists.
  assert.ok(!f.methods.includes("getUpdates"));
  const { url } = await f.rpc("invite");
  assert.match(url, /^https:\/\/t\.me\/test_bot\?start=[\w-]{24}$/);
  assert.equal((await f.rpc("setup")).link.url, url);

  f.push(
    write(100, stranger, "/start"),
    write(101, stranger, "/start " + "a".repeat(24)),
    write(102, stranger, "hello"),
    write(103, owner, "/start " + secretOf(url)),
  );
  await f.ready();
  assert.equal(f.spawned.length, 1);
  const [root] = f.spawned;
  assert.equal(root.title, "Spark · Telegram");
  assert.equal(root.projectId, "proj_personal");
  assert.equal(root.providerId, "codex");
  assert.deepEqual(root.environment, {
    type: "host",
    hostId: "host_local",
    workspace: { type: "personal" },
  });
  assert.equal(f.tg.dms.length, 1);
  assert.match(said(f)[0], /^Done.*I am Spark and I answer only you/s);
  const setup = await f.rpc("setup");
  assert.equal(setup.paired, true);
  assert.equal(setup.link, undefined);
  assert.match((await f.cli(["setup"])).stdout, /already has an owner/);

  // The used link gives nothing to the next person who presses it.
  f.push(
    write(104, stranger, "/start " + secretOf(url)),
    write(105, stranger, "Show me the files"),
    write(106, owner, "Hello"),
  );
  await f.until(() => f.spawned.length === 2);
  assert.equal(f.spawned[1].parentThreadId, "thr_new1");
  assert.equal(f.spawned[1].title, "Spark · Direct chat");
  assert.match(f.spawned[1].input[0].text, /Owner's request\nHello/);
  assert.ok(f.tg.calls.every((c) => c.body.chat_id !== stranger.id));

  const { instructions, skills } = await f.configure();
  assert.match(instructions, /through the bot “Spark”/);
  assert.deepEqual(skills, ["sidekick"]);
  // The key is used only to call Telegram.
  const seen = [await f.status(), setup, f.harness.logEntries, f.tg.calls];
  assert.ok(!JSON.stringify(seen).includes(token));
});

test("the bot introduces itself by its own name and the owner's description", async (t) => {
  const f = await pluginWorld(t, {
    settings: { character: "Talk like an old pirate." },
  });
  await f.ready();
  const child = (id, patch) =>
    f.configure({
      thread: { id, parentThreadId: place.threadId },
      project: { id: place.projectId },
      environment: { id: place.environmentId },
      host: { id: place.hostId },
      origin: { kind: "plugin", pluginId: "sidekick" },
      ...patch,
    });
  for (const patch of [{}, { pluginMetadata: { linked: true } }]) {
    const { instructions } = await child("thr_child", patch);
    assert.match(instructions, /^Your name is Spark,/);
    assert.match(instructions, /\nTalk like an old pirate\.\n/);
    assert.doesNotMatch(instructions, /\{\{|Sidekick/);
  }
  await f.set({ character: "" });
  const { instructions } = await child("thr_child");
  assert.doesNotMatch(instructions, /pirate|\{\{/);
});

test("the owner's BB user is learned through the plugin itself", async (t) => {
  const f = await pluginWorld(t);
  await f.ready();
  assert.equal(await f.rpc("owner"), "usr_fake_owner");
  assert.doesNotMatch(await f.status(), /usr_/);
});

test("a wrong or foreign key says what to do and waits for another one", async (t) => {
  const f = await pluginWorld(t, { paired: false });
  await f.set({ botToken: "plain text" });
  await f.until(async () => /looks wrong/.test(await f.status()));
  assert.equal(f.fetch.mock.callCount(), 0);
  f.flags.refuse.getMe = 401;
  await f.set({ botToken: token });
  await f.until(async () =>
    /did not accept the bot key/.test(await f.status()),
  );
  const count = f.methods.length;
  await new Promise((done) => setTimeout(done, 50));
  // Nothing is repeated until the owner changes the key.
  assert.equal(f.methods.length, count);
  assert.doesNotMatch(
    JSON.stringify([await f.status(), f.harness.logEntries]),
    /PRIVATE|zzzz/,
  );
  f.flags.refuse = {};
  f.flags.webhook = "https://example.org/hook";
  await f.set({ botToken: "80000:" + "y".repeat(34) });
  await f.until(async () => /already uses this bot/.test(await f.status()));
  assert.ok(!f.methods.includes("getUpdates"));
  f.flags.webhook = "";
  await f.set({ botToken: token });
  await f.until(async () => (await f.rpc("setup")).waiting);
});

test("the switch in the settings stops and starts the bot at once", async (t) => {
  const f = await pluginWorld(t);
  await f.ready();
  await f.set({ telegramEnabled: false });
  await f.until(async () => /^Off/.test(await f.status()));
  assert.deepEqual((await f.configure()).tools, []);
  const count = f.methods.length;
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(f.methods.length, count);
  await f.set({ telegramEnabled: true });
  await f.ready();
  // The same owner, without a new link or a second greeting.
  assert.equal(f.spawned.length, 0);
  assert.deepEqual(f.tg.dms, []);
});

test("another bot needs its own owner, and a new owner inherits nothing", async (t) => {
  const f = await pluginWorld(t);
  await f.ready();
  relayStore(f.bb).add(binding, {
    actor: owner.id,
    chat: owner.id,
    kind: "private",
    message: 1,
    at: 1,
    self: true,
    text: "PRIVATE_REQUEST",
  });
  const rows = () =>
    f.bb.storage
      .database()
      .prepare("SELECT count(*) AS n FROM telegram_relay")
      .get().n;
  assert.equal(rows(), 1);
  // A user of BB releases the bot on the settings page.
  await f.rpc("release");
  await f.until(async () => (await f.rpc("setup")).waiting);
  assert.equal(rows(), 0);
  assert.equal((await f.rpc("setup")).paired, false);
  const { url } = await f.rpc("invite");
  f.push(
    write(200, owner, "Are you still mine?"),
    write(201, stranger, "/start " + secretOf(url)),
  );
  await f.ready();
  assert.equal(
    (await memory(f.bb).binding(binding.botId)).ownerId,
    stranger.id,
  );
  assert.equal(f.spawned.length, 0); // the home thread stays

  await f.set({ botToken: "80000:" + "y".repeat(34) });
  await f.until(async () => (await f.rpc("setup")).waiting);
  assert.equal((await f.rpc("setup")).bot.username, "other_bot");
});

test("without Codex the owner is told once and the bot tries again by itself", async (t) => {
  const f = await pluginWorld(t, { paired: false });
  f.flags.codex = false;
  await f.set({ botToken: token });
  await f.until(async () => (await f.rpc("setup")).waiting);
  const { url } = await f.rpc("invite");
  f.push(write(100, owner, "/start " + secretOf(url)));
  await f.until(async () => /Codex/.test(await f.status()));
  await f.set({ ownerMaterials: true });
  await f.until(() => f.methods.filter((m) => m === "getMe").length >= 2);
  await f.until(async () => /Codex/.test(await f.status()));
  assert.equal(said(f).length, 1);
  assert.match(said(f)[0], /^Almost done.*Connect Codex/s);
  assert.equal(f.spawned.length, 0);
  f.flags.codex = true;
  await f.set({ ownerMaterials: false });
  await f.ready();
  assert.equal(said(f).length, 2);
  assert.match(said(f)[1], /^Done/);
});

test("a home thread that BB has not confirmed is never created twice", async (t) => {
  const f = await pluginWorld(t, { paired: false });
  f.flags.spawn = async () => {
    throw Error("LOST_RECEIPT");
  };
  await f.set({ botToken: token });
  await f.until(async () => (await f.rpc("setup")).waiting);
  const { url } = await f.rpc("invite");
  f.push(write(100, owner, "/start " + secretOf(url)));
  await f.until(async () =>
    /did not confirm the thread/.test(await f.status()),
  );
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(f.spawned.length, 1);
  assert.doesNotMatch(await f.status(), /LOST_RECEIPT/);
});

test("the home thread is reused while it lives and replaced when it is gone", async (t) => {
  const f = await pluginWorld(t);
  const signal = new AbortController().signal;
  await f.ready();
  assert.deepEqual(await ensurePlace(f.bb, "Spark", signal), place);
  assert.equal(f.spawned.length, 0);
  f.threads.set(
    place.threadId,
    thread({ id: place.threadId, archivedAt: Date.now() }),
  );
  const next = await ensurePlace(f.bb, "Spark", signal);
  assert.equal(next.threadId, "thr_new1");
  assert.deepEqual(await ensurePlace(f.bb, "Spark", signal), next);
  assert.equal(f.spawned.length, 1);
  // An outage of BB is not a reason for a new thread.
  const broken = {
    ...f.bb,
    sdk: {
      ...f.bb.sdk,
      threads: {
        ...f.bb.sdk.threads,
        get: async () => {
          throw Error("OUTAGE");
        },
      },
    },
  };
  await assert.rejects(ensurePlace(broken, "Spark", signal), /OUTAGE/);
  assert.equal(f.spawned.length, 1);
});

test("a changed pairing stops the running connection", async (t) => {
  const f = await pluginWorld(t);
  await f.ready();
  const { signal } = new AbortController();
  const { current } = telegramCoordinator(
    f.bb,
    binding,
    "Spark",
    place,
    signal,
  );
  await current(signal);
  for (const patch of [{ ownerId: 9 }, { pairedAt: 11 }, { botId: 80000 }]) {
    await memory(f.bb).pair({ ...binding, offset: 8, ...patch });
    await assert.rejects(current(signal), /owner of the bot has changed/);
  }
  await memory(f.bb).forget();
  await assert.rejects(current(signal), /owner of the bot has changed/);
});

// The link itself, with a clock of its own.
function invitation() {
  let time = 1_000_000;
  const p = pairing(() => time);
  const updates = [];
  const offsets = [];
  const stop = new AbortController();
  let wake = () => {};
  const api = async (method, { offset, allowed_updates }) => {
    assert.equal(method, "getUpdates");
    assert.deepEqual(allowed_updates, ["message"]);
    offsets.push(offset);
    const fresh = () => updates.filter((u) => u.update_id >= (offset ?? 0));
    if (!fresh().length) await new Promise((resolve) => (wake = resolve));
    return fresh();
  };
  const me = { id: 15, username: "test_bot", name: "Spark" };
  const done = p.run(api, me, stop.signal);
  return {
    p,
    done,
    offsets,
    stop,
    pass: (ms) => (time += ms),
    push(...next) {
      updates.push(...next);
      wake();
    },
  };
}
const settle = () => new Promise((done) => setTimeout(done, 20));

test("only an own fresh Start with the current secret makes an owner", async () => {
  const f = invitation();
  await settle();
  assert.deepEqual(f.offsets, []); // without a link Telegram is not asked
  const secret = secretOf(f.p.invite().url);
  const start = "/start " + secret;
  f.push(
    write(1, stranger, secret),
    write(2, stranger, start, { chat: { id: -5, type: "group" } }),
    write(3, stranger, start, { chat: { id: owner.id, type: "private" } }),
    write(4, { ...stranger, is_bot: true }, start),
    write(5, stranger, start, { forward_origin: { type: "user" } }),
    write(6, stranger, start, { via_bot: { id: 1 } }),
    write(7, stranger, start + " more"),
    { update_id: 8, edited_message: write(8, stranger, start).message },
  );
  await settle();
  assert.equal(f.p.waiting.username, "test_bot");
  f.push(write(9, owner, start), write(10, stranger, start));
  assert.deepEqual(await f.done, {
    botId: 15,
    ownerId: owner.id,
    offset: 10,
    pairedAt: 1000,
  });
  assert.equal(f.p.waiting, undefined);
  assert.equal(f.p.link, undefined);
  assert.throws(() => f.p.invite(), /not waiting for an owner/);
});

test("a link lives fifteen minutes and a new one cancels the old", async () => {
  const f = invitation();
  const first = f.p.invite();
  assert.equal(first.until, 1_000_000 + 15 * 60_000);
  const second = f.p.invite();
  assert.notEqual(second.url, first.url);
  f.push(write(1, stranger, "/start " + secretOf(first.url)));
  await settle();
  assert.ok(f.p.waiting);
  f.pass(15 * 60_000);
  assert.equal(f.p.link, undefined);
  f.push(write(2, owner, "/start " + secretOf(second.url)));
  await settle();
  assert.ok(f.p.waiting);
  const third = f.p.invite();
  await settle();
  f.push(write(3, owner, "/start " + secretOf(third.url)));
  assert.equal((await f.done).ownerId, owner.id);
});

test("a stopped service leaves nobody waiting", async () => {
  for (const linked of [false, true]) {
    const f = invitation();
    await settle();
    if (linked) f.p.invite();
    f.stop.abort();
    f.push(write(1, owner, "hello"));
    await assert.rejects(f.done);
    assert.equal(f.p.waiting, undefined);
  }
});
