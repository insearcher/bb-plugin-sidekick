import test from "node:test";
import assert from "node:assert/strict";
import { botApi } from "../telegram.ts";
import { materialReader } from "../lib/telegram-material.ts";
import { request } from "../lib/network.ts";

const signal = new AbortController().signal;
const token = "123456:" + "A".repeat(35);
// What Node reports when no address has answered in time.
const unreachable = () =>
  new TypeError("fetch failed", {
    cause: Object.assign(new AggregateError([]), {
      code: "ETIMEDOUT",
      errors: ["ETIMEDOUT", "ENETUNREACH"].map((code) =>
        Object.assign(Error(code), { code, syscall: "connect" }),
      ),
    }),
  });
const network = (t, ...steps) =>
  t.mock.method(globalThis, "fetch", async () => {
    const step = steps.length > 1 ? steps.shift() : steps[0];
    if (step instanceof Error) throw step;
    return step();
  });

test("a request that never left the machine is repeated and sent once", async (t) => {
  const sent = () => Response.json({ ok: true, result: { message_id: 5 } });
  const fetch = network(t, unreachable(), unreachable(), sent);
  const result = await botApi(token, signal)("sendRichMessage", { chat_id: 1 });
  assert.deepEqual(result, { message_id: 5 });
  assert.equal(fetch.mock.callCount(), 3);
});

test("a request that may have arrived is never repeated", async (t) => {
  const reset = { code: "ECONNRESET", syscall: "read" };
  for (const error of [
    new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } }),
    new TypeError("fetch failed", { cause: reset }),
    new TypeError("fetch failed", {
      cause: { errors: [{ syscall: "connect" }, reset] },
    }),
    new TypeError("fetch failed"),
  ]) {
    const fetch = network(t, error);
    await assert.rejects(
      botApi(token, signal)("sendRichMessage", { chat_id: 1 }),
      (e) => e.code === 0,
    );
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  }
});

test("questions to Telegram are repeated, waiting for messages is not", async (t) => {
  const reset = new TypeError("fetch failed", { cause: { syscall: "read" } });
  for (const [method, calls] of [
    ["getFile", 2],
    ["getUpdates", 1],
    ["editMessageText", 1],
  ]) {
    const fetch = network(t, reset, () =>
      Response.json({ ok: true, result: 1 }),
    );
    await botApi(token, signal)(method, {}).catch(() => {});
    assert.equal(fetch.mock.callCount(), calls, method);
    fetch.mock.restore();
  }
});

test("repeating ends after four attempts or together with the bot", async (t) => {
  const fetch = network(t, unreachable());
  await assert.rejects(request("https://example.org/", {}), /fetch failed/);
  assert.equal(fetch.mock.callCount(), 4);
  const stop = new AbortController();
  const waiting = request("https://example.org/", { signal: stop.signal });
  setTimeout(() => stop.abort(), 20);
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 5);
});

test("a file that Telegram did not give is not called a broken file", async (t) => {
  const file = { kind: "document", file_id: "a", mime_type: "text/plain" };
  const read = materialReader(
    async () => ({ file_path: "documents/file_1.txt" }),
    "test",
    undefined,
    () => true,
  );
  // Reading changes nothing, so it is repeated after any broken connection.
  const reset = new TypeError("fetch failed", { cause: { syscall: "read" } });
  const fetch = network(t, unreachable(), reset, () => new Response("Hello"));
  assert.equal((await read(file, 42, signal)).text, "Hello");
  fetch.mock.restore();
  network(t, () => new Response("", { status: 502 }));
  await assert.rejects(read(file, 42, signal), /Could not download the file/);
});
