import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { ownerDrafts, prepareDraft } from "../lib/telegram-draft.ts";
import { binding } from "./telegram-actions-fixture.mjs";
import { place, pluginWorld, thread } from "./plugin-fixture.mjs";

const chat = { type: "private", id: binding.ownerId };
const ctx = { threadId: "thr_work", projectId: "proj_work" };
const response = (n = 1) => ({ chat, message_id: n });
const storageRootPath = "/test/isolated";
const firstText = (body) => body.rich_message.blocks[0].text;
const file =
  "# Vote\n\n| Item | Price |\n|---|---|\n| Tea | 20 |\n\n" +
  "é".repeat(16500) +
  " the end";

async function fixture(t) {
  const reads = [];
  const env = { projectId: ctx.projectId, hostId: "host_far" };
  const storage = { hostId: "host_far", storageRootPath };
  const f = await pluginWorld(t, {
    sdk: {
      threads: { storageLocation: async () => storage },
      environments: { get: async () => env },
      files: {
        read: async (input) => {
          reads.push(input);
          return {
            content: file,
            contentEncoding: "utf8",
            sizeBytes: Buffer.byteLength(file),
          };
        },
      },
    },
  });
  const source = thread({ id: ctx.threadId, projectId: ctx.projectId });
  f.threads.set(ctx.threadId, source);
  await f.ready();
  return {
    ...f,
    reads,
    env,
    storage,
    source,
    sent: () => f.tg.dms.map((x) => x.body),
    cli: (args, context = ctx) => f.cli(args, context),
    call: (args, context = ctx) =>
      f.harness.behavior.callAgentTool("sidekick_draft", args, context),
  };
}
const args = ["draft", "--group", "Cinema", "--file", "material.md"];

test("a file of the thread goes only to the owner's dialog, with a separate label", async (t) => {
  const f = await fixture(t);
  const { cli, reads, sent } = f;
  assert.ok(Buffer.byteLength(file) > 16384);
  const preview = await cli([...args, "--check"]);
  assert.equal(preview.exitCode, 0, preview.stderr);
  assert.match(preview.stdout, /Parts: 1.*Nothing was sent/);
  assert.match(preview.stdout, /Article · headings: 1, tables: 1/);
  const plain = ["draft", "--group", "Cinema", "--text", "**Cinema**\n\nNews"];
  for (const flags of [[], ["--check"]]) {
    const refused = await cli([...plain, ...flags]);
    assert.equal(refused.exitCode, 1);
    assert.match(refused.stderr, /article has no title/);
  }
  const quote = await cli([...plain, "--format", "quote", "--check"]);
  assert.match(quote.stdout, /Word-for-word forwarding/);
  assert.equal((await cli([...plain, "--format", "plain"])).exitCode, 1);
  assert.deepEqual(sent(), []);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].path, join(storageRootPath, "material.md"));
  assert.equal(reads[0].rootPath, storageRootPath);
  assert.equal(reads[0].hostId, "host_far");
  const ok = await cli(args);
  assert.equal(ok.exitCode, 0, ok.stderr);
  assert.doesNotMatch(JSON.stringify(ok), /Vote|Cinema|the end/);
  const [label, material] = sent();
  assert.equal(sent().length, 2);
  assert.equal(firstText(label), "This is for the “Cinema” group.");
  assert.equal(label.protect_content, true);
  assert.deepEqual(
    material.rich_message.blocks.map((b) => b.type),
    ["heading", "table", "paragraph"],
  );
  assert.equal(
    material.rich_message.blocks[2].text,
    "é".repeat(16500) + " the end",
  );
  assert.doesNotMatch(JSON.stringify(material), /Cinema/);
  assert.deepEqual(Object.keys(material).sort(), ["chat_id", "rich_message"]);
  const special = await cli([
    ...["draft", "--for", "the “A” channel", "--format", "quote", "--text"],
    JSON.stringify("text\n\n" + "🙂".repeat(32768)),
    "--json-string",
  ]);
  assert.equal(special.exitCode, 0, special.stderr);
  assert.match(special.stdout, /Parts: 2/);
  assert.deepEqual(sent().slice(2).map(firstText), [
    "This is for the “A” channel.",
    "text",
    "🙂".repeat(32768),
  ]);
  assert.ok(sent().every((b) => b.chat_id === chat.id));
});

test("a foreign thread, machine, path or option is refused before Telegram", async (t) => {
  const f = await fixture(t);
  const { cli, call, source, env, storage } = f;
  const text = { action: "check", label: "you", text: file };
  for (const [object, field, value] of [
    [source, "id", "thr_other"],
    [source, "projectId", "proj_other"],
    [source, "deletedAt", 5],
    [env, "projectId", "proj_outside"],
    [env, "hostId", ""],
  ]) {
    const original = object[field];
    object[field] = value;
    assert.equal((await cli(args)).exitCode, 1, field);
    assert.equal((await call(text)).isError, true, field);
    object[field] = original;
  }
  storage.hostId = "host_away";
  assert.equal((await cli(args)).exitCode, 1);
  storage.hostId = "host_far";
  for (const context of [
    {},
    { projectId: ctx.projectId },
    { ...ctx, projectId: place.projectId },
    { ...ctx, threadId: "thr_none" },
  ])
    assert.equal((await cli(args, context)).exitCode, 1);
  // The bot's own threads answer in their chats and prepare nothing here.
  f.threads.set(
    "thr_chat",
    thread({
      id: "thr_chat",
      parentThreadId: place.threadId,
      originPluginId: "sidekick",
    }),
  );
  const own = { threadId: "thr_chat", projectId: place.projectId };
  assert.equal((await call(text, own)).isError, true);
  for (const filename of [
    "../example.md",
    "x/y.md",
    "/tmp/x.md",
    "bot.env",
    "foo.md\nother.md",
  ])
    assert.equal((await cli([...args.slice(0, -1), filename])).exitCode, 1);
  const sample = ["draft", "--group", "Cinema", "--text", "# Cinema"];
  for (const bad of [
    [...sample, "--for", "someone"],
    [...sample, "--file", "a.md"],
    [...args, "--json-string"],
    ["draft", "--text", "ok"],
    ["draft", "--group", " ", "--text", "body"],
    ["draft", "--group", "x\nmsg", "--text", "body"],
    ["draft", "--for", "x", "--text", "\x00"],
    ["draft", "--for", "x", "--text", " "],
    ["draft", "--for", "x", "--text", "false", "--json-string"],
  ])
    assert.equal((await cli(bad)).exitCode, 1, bad.join(" "));
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.sent(), []);
});

test("a thread of any project and provider sends Markdown through the tool", async (t) => {
  const f = await fixture(t);
  const { cli, call, source, env, storage, sent } = f;
  const params = { action: "check", label: "the “Work” group", text: file };
  for (const host of ["host_one", "host_two"]) {
    env.hostId = storage.hostId = host;
    assert.match(await call(params), /Nothing was sent/);
    const result = await cli([...args, "--check"]);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(f.reads.at(-1).hostId, host);
  }
  const noTitle = { ...params, text: "**Launch**\n\nRegistration is open." };
  for (const action of ["check", "send"]) {
    const denied = await call({ ...noTitle, action });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /article has no title/);
  }
  assert.match(
    await call({ ...noTitle, format: "reply" }),
    /An ordinary remark/,
  );
  assert.match(
    await call({ ...noTitle, format: "quote" }),
    /Word-for-word forwarding/,
  );
  for (const extra of [
    { chat_id: -1 },
    { threadId: "elsewhere" },
    { action: "post" },
    { format: "plain" },
    { file: "a.md" },
  ])
    await assert.rejects(call({ ...params, ...extra }));
  assert.deepEqual(sent(), []);
  const result = await call({ ...params, action: "send" });
  assert.match(result, /The owner has received/);
  assert.doesNotMatch(result, /Vote|Work|42/);
  assert.equal(firstText(sent()[0]), "This is for the “Work” group.");
  assert.equal(sent()[1].rich_message.blocks[1].type, "table");
  // A provider without a machine has no files, only the text it gives.
  Object.assign(source, { environmentId: null, originPluginId: "side-chat" });
  const long = { ...params, format: "quote", text: "é".repeat(33000) };
  assert.match(await call(long), /Parts: 2/);
  assert.equal((await cli([...args, "--check"])).exitCode, 1);
  assert.equal(f.reads.length, 2);
  // Each of the two switches closes it.
  for (const name of ["fromThreads", "telegramEnabled"]) {
    await f.set({ [name]: false });
    assert.equal((await call({ ...params, action: "send" })).isError, true);
    await f.set({ [name]: true });
  }
  assert.equal(sent().length, 2);
});

test("a prepared post needs a real title and keeps sections, lists, quotes and links", () => {
  for (const body of [
    "**Plans**\n\nOne paragraph.\n\nAnother paragraph.",
    "First paragraph\n\n## Middle",
    "> # A title in a quote",
    "```md\n# A title inside code\n```",
    "#   \n\nNo title",
  ]) {
    assert.throws(() => prepareDraft("Club", body), /article has no title/);
  }
  const raw =
    "# Meeting\n\n## Programme\n\n- Talk\n- Discussion\n\n> Free entry\n\n[Address](https://example.test/)";
  const [article] = prepareDraft("Club", raw).parts;
  assert.deepEqual(
    article.blocks.map((b) => b.type),
    ["heading", "heading", "list", "blockquote", "paragraph"],
  );
  assert.equal(article.blocks[0].size, 1);
  assert.equal(article.blocks[1].size, 2);
  assert.equal(article.blocks[4].text.url, "https://example.test/");
});

test("concurrent drafts stay contiguous and a failure never retries or switches recipients", async () => {
  const calls = [];
  const send = ownerDrafts(
    chat.id,
    async (method, body) => {
      await tick();
      assert.equal(method, "sendRichMessage");
      assert.equal(body.chat_id, chat.id);
      calls.push(firstText(body));
      if (calls.length === 3) throw Error("private diagnostic");
      return response(calls.length);
    },
    new AbortController().signal,
  );
  const long = "é".repeat(32768);
  const one = send(prepareDraft("A", long + "b", "quote"));
  const two = send(prepareDraft("B", "answer", "reply"));
  await assert.rejects(
    one,
    (e) => /1 of 2/.test(e.message) && !e.message.includes("diagnostic"),
  );
  assert.equal(await two, 1);
  assert.deepEqual(calls, [
    "This is for A.",
    long,
    "b",
    "This is for B.",
    "answer",
  ]);
});

test("unconfirmed header, protected content and cancellation stop the batch", async () => {
  const draft = prepareDraft("the group", "x".repeat(40000), "quote");
  for (const status of ["wrong", "abort", "private", "timeout"]) {
    const stop = new AbortController();
    let hits = 0;
    const send = ownerDrafts(
      chat.id,
      async () => {
        hits++;
        if (status === "wrong")
          return { ...response(), chat: { type: "private", id: 234 } };
        if (status === "abort") stop.abort();
        if (status === "timeout") throw Error("unknown");
        return { ...response(), has_protected_content: true };
      },
      stop.signal,
    );
    await assert.rejects(
      send(draft),
      status === "private" ? /does not allow forwarding/ : /0 of 2/,
    );
    assert.equal(hits, status === "private" ? 2 : 1);
  }
  assert.throws(() =>
    ownerDrafts(-123, assert.fail, new AbortController().signal),
  );
});
