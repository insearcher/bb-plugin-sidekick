import test from "node:test";
import assert from "node:assert/strict";
import { articleText } from "../lib/telegram-format.ts";
import { deliverReply } from "../lib/telegram-reply.ts";
import { call, fakeStatusTransport, group } from "./telegram-relay-fixture.mjs";

// The placeholder is already in the chat. Its text is replaced once, and a
// lost receipt never leads to a second message or a different answer.
const tableReply = [
  "# How to check the project",
  "",
  "| Task | Command |",
  "| --- | --- |",
  "| Tests | `node --test` |",
  "",
  "**Then** check the build.",
].join("\n");

const address = { chat_id: group, message_id: 89 };
function reply(t, target = address, source = call) {
  const tr = fakeStatusTransport(t);
  const run = (text = tableReply, signal = tr.signal) =>
    deliverReply(
      tr.api,
      source,
      target,
      { text, opened: [] },
      new Set(),
      signal,
      tr.statusIssue,
    );
  return { ...tr, run };
}

const lostReceipt = () => {
  throw Error("PRIVATE_NETWORK");
};

test("a confirmed table rejection simplifies only the same automatic reply, with no second message", async (t) => {
  const f = reply(t);
  f.responses.push(f.reject("Invalid table cell rowspan specified"), f.result);
  assert.equal(await f.run(), true);
  assert.deepEqual(f.methods(), ["editMessageText", "editMessageText"]);
  const [first, simple] = f.calls;
  assert.equal(first.body.rich_message.blocks[1].type, "table");
  assert.equal(first.body.chat_id, call.chat);
  assert.equal(first.body.message_id, 89);
  assert.deepEqual(simple.body, {
    chat_id: call.chat,
    message_id: 89,
    text: "How to check the project\n\nTask | Command\nTests | node --test\n\nThen check the build.",
    link_preview_options: { is_disabled: true },
  });
  assert.deepEqual(f.issues, [
    ["editMessageText", "400/format"],
    ["editMessageText/simple", "ok"],
  ]);
});

test("a lost edit receipt permits one identical edit only, and Telegram not-modified confirms the result", async (t) => {
  const f = reply(t);
  f.responses.push(
    lostReceipt,
    f.reject("message is not modified: PRIVATE_DETAIL"),
  );
  assert.equal(await f.run(), true);
  assert.deepEqual(f.methods(), ["editMessageText", "editMessageText"]);
  assert.deepEqual(f.calls[0], f.calls[1]);
  assert.deepEqual(f.issues, [
    ["editMessageText", "network"],
    ["editMessageText/retry", "unchanged"],
  ]);
});

test("an ambiguous retry cannot change the edit, post the remaining pages, or replace the answer with an error", async (t) => {
  const f = reply(t);
  for (const rejection of [
    f.format,
    lostReceipt,
    f.reject("message is not modified", 400, { error_code: 500 }),
  ]) {
    f.calls.length = 0;
    f.responses.push(lostReceipt, rejection);
    assert.equal(await f.run("é".repeat(35000)), false);
    assert.deepEqual(f.methods(), ["editMessageText", "editMessageText"]);
    assert.deepEqual(f.calls[0], f.calls[1]);
    assert.equal(f.issues.at(-1)[0], "editMessageText/retry");
  }
  assert.doesNotMatch(JSON.stringify(f.issues), /PRIVATE_|ééé/);
});

test("unrelated refusals, malformed receipts and wrong destinations never authorize an alternative edit", async (t) => {
  const f = reply(t);
  for (const [result, code] of [
    [f.reject("PRIVATE_DETAIL", 403), "403"],
    [f.reject("message to edit not found"), "400"],
    [f.reject("PRIVATE_DETAIL rich message"), "400"],
    [
      f.reject("RICH_MESSAGE_INVALID", 400, { result: true }),
      "400/unconfirmed",
    ],
    [() => Response.json({ ok: true }), "invalid_receipt"],
    [() => Response.json({ ok: true, result: true }), "invalid_receipt"],
    [
      () =>
        Response.json({
          ok: true,
          result: { message_id: 90, chat: { id: call.chat, type: call.kind } },
        }),
      "wrong_recipient",
    ],
  ]) {
    f.calls.length = 0;
    f.issues.length = 0;
    f.responses.push(result);
    assert.equal(await f.run(), false);
    assert.deepEqual(f.methods(), ["editMessageText"]);
    assert.deepEqual(f.issues, [["editMessageText", code]]);
  }
});

test("a confirmed fallback preserves long text and retries the simplified body once", async (t) => {
  const f = reply(t);
  const text = "🙂".repeat(5000);
  f.responses.push(f.format, lostReceipt, f.result);
  assert.equal(await f.run("**" + text + "**"), true);
  assert.deepEqual(f.methods(), Array(3).fill("editMessageText"));
  assert.deepEqual(f.calls[1], f.calls[2]);
  assert.deepEqual(f.calls[1].body.rich_message.blocks, [
    { type: "paragraph", text },
  ]);
});

test("cancellation prevents even an identical edit retry", async (t) => {
  const f = reply(t);
  const ctrl = new AbortController();
  f.responses.push(() => {
    ctrl.abort();
    return lostReceipt();
  });
  await assert.rejects(f.run(tableReply, ctrl.signal), { name: "AbortError" });
  assert.deepEqual(f.methods(), ["editMessageText"]);
});

test("a guest edit retry keeps the original inline address only", async (t) => {
  const f = reply(
    t,
    { inline_message_id: "only-inline" },
    { ...call, guest: "PRIVATE_GUEST" },
  );
  f.responses.push(
    () => new Response("PRIVATE_GATEWAY", { status: 504 }),
    () => Response.json({ ok: true, result: true }),
  );
  assert.equal(await f.run(), true);
  assert.deepEqual(f.methods(), ["editMessageText", "editMessageText"]);
  assert.deepEqual(f.calls[0], f.calls[1]);
  assert.equal(f.calls[1].body.inline_message_id, "only-inline");
  assert.equal(f.calls[1].body.chat_id, undefined);
  assert.deepEqual(f.issues, [
    ["editMessageText", "504/unconfirmed"],
    ["editMessageText/retry", "ok"],
  ]);
});

test("a long group answer continues in its topic under the question", async (t) => {
  const f = reply(t, address, { ...call, topic: 12 });
  f.responses.push(...Array(5).fill(f.result));
  assert.equal(await f.run("# Overview\n\n" + "é".repeat(40000)), true);
  const [first, ...rest] = f.methods();
  assert.equal(first, "editMessageText");
  assert.ok(rest.length && rest.every((x) => x === "sendRichMessage"));
  const { body } = f.calls[1];
  assert.equal(body.chat_id, group);
  assert.equal(body.message_thread_id, 12);
  assert.equal(body.reply_parameters.message_id, call.message);
  const text = f.calls
    .map((c) => c.body.rich_message.blocks.map(articleText).join(""))
    .join("");
  assert.equal(text.match(/é/g).length, 40000);
});

test("a long guest answer stays inline, keeps its start and names the limit", async (t) => {
  for (const text of [
    "# Beginning\n\n**" + "🙂".repeat(33000) + "**",
    "# Beginning\n\n" + "text\n\n".repeat(501),
  ]) {
    const calls = [];
    await deliverReply(
      async (method, body) => {
        calls.push({ method, body });
        return true;
      },
      { ...call, guest: "q", kind: "private", chat: 33 },
      { inline_message_id: "guest-id" },
      { text, opened: [] },
      new Set(),
      new AbortController().signal,
    );
    assert.deepEqual(
      calls.map((c) => c.method),
      ["editMessageText"],
    );
    assert.equal(calls[0].body.chat_id, undefined);
    const { blocks } = calls[0].body.rich_message;
    assert.equal(blocks[0].text, "Beginning");
    if (text.includes("🙂")) assert.equal(blocks[1].text.type, "bold");
    assert.match(blocks.at(-1).text, /This is the beginning/);
    assert.ok(blocks.length <= 500);
    const content = blocks.map((b) => b.text.text ?? b.text).join("");
    assert.ok(content.isWellFormed() && Array.from(content).length <= 32768);
  }
});
