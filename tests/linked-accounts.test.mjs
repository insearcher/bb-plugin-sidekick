import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { linkedAccounts } from "../lib/linked-accounts.ts";

const binding = { botId: 301, ownerId: 123, pairedAt: 1_800_000_000 };
const { ownerId, botId } = binding;
const second = 4_400_000_001;
const third = 4_400_000_002;
function fixture() {
  const saved = new Map();
  let time = (binding.pairedAt + 5) * 1000 + 25;
  const store = {
    async get(key) {
      return structuredClone(saved.get(key));
    },
    async set(key, data) {
      saved.set(key, structuredClone(data));
    },
  };
  const open = (changes = {}) =>
    linkedAccounts({ ...binding, ...changes }, store, () => time);
  return {
    ...open(),
    saved,
    store,
    open,
    advance(ms) {
      time += ms;
    },
  };
}
async function invite(app) {
  const reply = await app.command(ownerId, "/link");
  assert.match(reply, /10 minutes/);
  return reply.match(/^\/join [0-9a-f]{32}$/m)[0];
}

test("one invite stores only a digest, binds the sender and survives a reload", async () => {
  const app = fixture();
  assert.equal(await app.since(ownerId), undefined);
  assert.equal(await app.since(second), undefined);
  const cmd = await invite(app);
  const code = cmd.split(" ")[1];
  const snapshot = JSON.stringify([...app.saved]);
  assert.ok(!snapshot.includes(code));
  assert.ok(snapshot.includes(createHash("sha256").update(code).digest("hex")));
  app.advance(1999);
  assert.match(await app.open().command(second, cmd), /is connected/);
  assert.equal(await app.open().since(second), binding.pairedAt + 7);
  assert.equal(await app.open().command(third, cmd), undefined);
  assert.equal(await app.since(third), undefined);
  assert.equal([...app.saved.values()][0].invite, undefined);
  const list = await app.command(ownerId, "/accounts");
  assert.ok(list.includes(String(second)));
  assert.ok(list.includes("linked " + (await app.since(second))));
  assert.ok(!list.includes(String(ownerId)));
  assert.ok(!list.includes(String(botId)));
  assert.ok(!list.includes(code));
});

test("only primary controls linking, list and revocation, with numeric identifiers only", async () => {
  const app = fixture();
  const cmd = await invite(app);
  for (const id of [ownerId, botId, -2, 0, 3.2, 2 ** 53, "123", "@owner"])
    assert.equal(await app.command(id, cmd), undefined);
  for (const text of [
    cmd + " extra",
    cmd + "\n/other",
    cmd.replace("join", "join@bot"),
    "/join " + "0".repeat(32),
    cmd.slice(0, -1),
    "hello " + cmd,
  ])
    assert.equal(await app.command(second, text), undefined);
  assert.equal(await app.since(second), undefined);
  await app.command(second, cmd);
  for (const id of [second, third, String(ownerId)]) {
    for (const text of ["/link", "/accounts", "/unlink " + second])
      assert.equal(await app.command(id, text), undefined);
  }
  for (const text of [
    "@someone",
    second + "x",
    "0" + second,
    "-3",
    "1e10",
    ownerId,
    botId,
  ]) {
    await app.command(ownerId, "/unlink " + text);
    assert.ok(await app.since(second));
  }
  assert.match(await app.command(ownerId, "/unlink " + second), /disconnected/);
  assert.equal(await app.open().since(second), undefined);
  assert.equal(await app.command(second, cmd), undefined);
  assert.match(await app.command(ownerId, "/accounts"), /no linked accounts/);
});

test("new codes supersede old ones and expire exactly at ten minutes", async () => {
  const app = fixture();
  const obsolete = await invite(app);
  const current = await invite(app);
  assert.notEqual(current, obsolete);
  assert.equal(await app.command(second, obsolete), undefined);
  app.advance(600_000);
  assert.equal(await app.command(second, current), undefined);
  assert.equal(await app.since(second), undefined);
  const fresh = await invite(app);
  app.advance(599_999);
  assert.ok(await app.command(second, fresh));
});

test("a single invite cannot be claimed twice and a rejoin never duplicates a grant", async () => {
  const app = fixture();
  const cmd = await invite(app);
  const responses = await Promise.all([
    app.command(second, cmd),
    app.command(third, cmd),
  ]);
  assert.equal(responses.filter(Boolean).length, 1);
  assert.ok(await app.since(second));
  assert.equal(await app.since(third), undefined);
  await app.command(second, await invite(app));
  await app.command(third, await invite(app));
  const ids = await app.command(ownerId, "/accounts");
  assert.equal(ids.split(String(second)).length, 2);
  assert.ok(ids.includes(String(third)));
  await app.command(ownerId, "/unlink " + second);
  assert.ok(await app.since(third));
  app.advance(3000);
  await app.command(second, await invite(app));
  assert.equal(await app.since(second), binding.pairedAt + 8);
});

test("the owner grants access by ID at once and by username until tomorrow", async () => {
  const app = fixture();
  const at = binding.pairedAt + 5;
  assert.equal(await app.grant(second), at);
  assert.equal(await app.since(second), at);
  assert.equal(await app.grant(second), undefined);
  for (const id of [ownerId, botId])
    assert.equal(await app.grant(id), undefined);
  // A pairing code and an expected name survive each other.
  const cmd = await invite(app);
  await app.expect("Third_One");
  assert.deepEqual(await app.list(), {
    active: [second],
    waiting: ["third_one"],
  });
  assert.ok(await app.command(4_400_000_003, cmd));
  assert.equal(await app.claim(third, "stranger", at + 1), undefined);
  // A message from before the request proves nothing.
  assert.equal(await app.claim(third, "third_one", at - 1), undefined);
  app.advance(3000);
  assert.equal(await app.open().claim(third, "third_ONE", at + 2), at + 2);
  assert.equal(await app.since(third), at + 2);
  assert.deepEqual((await app.list()).waiting, []);
  // The name is used once.
  assert.equal(await app.claim(9, "third_one", at + 3), undefined);
  await app.expect("late_one");
  app.advance(24 * 3600_000);
  assert.equal(await app.claim(9, "late_one", at + 86_405), undefined);
  assert.deepEqual((await app.list()).waiting, []);
  // A button of an older grant does not touch the present one.
  assert.equal(await app.revoke(third, at), undefined);
  assert.equal(await app.revoke(third, at + 2), true);
  assert.equal(await app.since(third), undefined);
  await app.expect("late_one");
  assert.equal(await app.forget("LATE_one"), true);
  assert.equal(await app.forget("late_one"), undefined);
});

test("an unlinked account does not return under a name that was still expected", async () => {
  for (const unlink of [
    (app) => app.revoke(second),
    (app) => app.command(ownerId, "/unlink " + second),
  ]) {
    const app = fixture();
    await app.expect("second");
    await app.grant(second);
    await unlink(app);
    app.advance(3000);
    const at = binding.pairedAt + 8;
    assert.equal(await app.claim(second, "second", at), undefined);
    assert.equal(await app.since(second), undefined);
  }
});

test("rotating any part of the primary binding isolates invitations and active accounts", async () => {
  const app = fixture();
  await app.command(second, await invite(app));
  const cmd = await invite(app);
  for (const change of [
    { ownerId: 124 },
    { botId: 302 },
    { pairedAt: binding.pairedAt + 1 },
  ]) {
    const reset = app.open(change);
    assert.equal(await reset.since(second), undefined);
    assert.equal(await reset.command(third, cmd), undefined);
  }
  assert.ok(await app.command(third, cmd));
});

test("corrupt state fails closed and a failed commit cannot grant access", async () => {
  const app = fixture();
  const cmd = await invite(app);
  const original = app.store.set;
  app.store.set = async () => {
    throw new Error("storage");
  };
  await assert.rejects(app.command(second, cmd), /storage/);
  assert.equal(await app.since(second), undefined);
  app.store.set = original;
  assert.ok(await app.command(second, cmd));
  const key = [...app.saved.keys()][0];
  for (const accounts of [
    [{ id: second, since: binding.pairedAt - 1 }],
    [{ id: String(second), since: binding.pairedAt }],
    [{ id: second, since: binding.pairedAt + 600 }],
    null,
  ]) {
    app.saved.set(key, { accounts });
    assert.equal(await app.since(second), undefined);
  }
});
