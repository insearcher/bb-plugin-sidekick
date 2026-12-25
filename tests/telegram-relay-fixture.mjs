import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { relayStore } from "../lib/telegram-relay-store.ts";
import { telegramRelay } from "../lib/telegram-relay.ts";
import { geminiDecisions } from "../lib/telegram-decisions.ts";
import { telegramAgent } from "../lib/telegram-turn.ts";
import { statuses } from "../lib/telegram-relay-messages.ts";
import { articleText } from "../lib/telegram-format.ts";
import { readUpdate } from "../lib/telegram-update.ts";
import { botApi, receive } from "../telegram.ts";

// Shared by the tests of assignments to BB threads. Nothing here opens a
// network connection, reads a key or starts a real BB thread.

export const now = Math.floor(Date.now() / 1000);
export const binding = { botId: 8, ownerId: 7, pairedAt: now - 600 };
export const from = { id: binding.ownerId, is_bot: false };
export const group = -1000000000042;
export const call = {
  actor: from.id,
  chat: group,
  kind: "supergroup",
  message: 51,
  at: now,
  text: "take this into account in the next estimate",
  quote: "Only this quote",
};
export const direct = {
  ...call,
  kind: "private",
  chat: binding.ownerId,
  text: "plan",
  manual: "pick",
};
export const mention = { type: "mention", offset: 0, length: 9 };

// Two threads the owner has pinned in BB.
export const design = {
  id: "thr_design",
  title: "Design · Coordinator",
  environmentHostId: "host_remote",
  environmentId: "env_design",
  projectId: "proj_personal",
  providerId: "codex",
  pinnedAt: 17,
  visibility: "visible",
  workEnvironmentIds: [],
  parentThreadId: null,
  archivedAt: null,
  deletedAt: null,
};
export const secret = {
  ...design,
  id: "thr_another",
  title: "Hidden title",
  pinnedAt: 14,
};
export const place = {
  threadId: "thr_agent",
  projectId: "proj_personal",
  environmentId: "env_agent",
  hostId: "host_local",
};

export function fixture(t, options = {}) {
  const events = [],
    submitted = [],
    timeline = [],
    asks = [],
    // Messages the bot answers itself, in the chat's own thread.
    self = [],
    lists = [],
    warnings = [];
  const rows = options.rows ?? [{ ...design }, { ...secret }];
  const state = {
    grant: undefined,
    // The bot has another owner now.
    revoked: false,
    queued: false,
    lost: false,
    failDM: false,
    choice: { action: "PROJECT", address: "Design" },
    queue: [],
    status: new Map(),
  };
  const row = (id) => {
    const found = rows.find((r) => r.id === id);
    assert.ok(found, "Unknown thread " + id);
    return found;
  };
  // What happens in one BB thread. The first pinned one by default.
  const on = (threadId = design.id) => {
    const emit = (type, data, turnId) => {
      const seq = timeline.length + 1;
      timeline.push({
        seq,
        threadId,
        type,
        data,
        scope: turnId ? { kind: "turn", turnId } : { kind: "thread" },
      });
      return seq;
    };
    return {
      emit,
      request: (i = 0, rest = {}) =>
        emit("client/turn/requested", {
          requestId: "req" + i,
          input: submitted[i].input,
          originPluginId: "sidekick",
          ...rest,
        }),
      accepted(i = 0, turnId = "t" + i) {
        emit("turn/input/accepted", { clientRequestId: "req" + i }, turnId);
        state.status.set(threadId, "active");
      },
      item(text, turn = "t0", override = {}) {
        emit(
          "item/completed",
          { item: { type: "agentMessage", text, ...override } },
          turn,
        );
      },
      complete(turn = "t0", status = "completed") {
        emit("turn/completed", { status }, turn);
        state.status.set(threadId, "idle");
      },
    };
  };
  const main = on();
  const { bb, harness } = createFakePluginHost({
    pluginId: "sidekick",
    sdk: {
      ...(options.write && { files: { write: options.write } }),
      environments: {
        get: async ({ environmentId: id }) => {
          const { environmentHostId: hostId, projectId } = rows.find(
            (r) => r.environmentId === id,
          );
          return { id, hostId, projectId };
        },
      },
      threads: {
        ...(options.location && { storageLocation: options.location }),
        list: async (args) => {
          lists.push(args);
          return rows
            .filter((r) => !args.threadIds || args.threadIds.includes(r.id))
            .slice(args.offset, args.offset + args.limit);
        },
        get: async ({ threadId }) => {
          const { environmentHostId: _, ...rest } = row(threadId);
          return makeThreadResponse({
            ...rest,
            status: state.status.get(threadId) ?? "idle",
          });
        },
        events: {
          list: async ({
            threadId,
            order,
            afterSeq = 0,
            beforeSeq = Infinity,
            limit,
            types,
          }) => {
            const found = timeline.filter(
              (r) =>
                r.threadId === threadId &&
                r.seq > afterSeq &&
                r.seq < beforeSeq &&
                types.includes(r.type),
            );
            return (order === "desc" ? found.reverse() : found).slice(0, limit);
          },
        },
        queuedMessages: { list: async () => state.queue },
        interactions: { list: async () => state.interactions ?? [] },
        send: async (args) => {
          await options.sending?.(args);
          const i = submitted.push(args) - 1;
          if (state.queued) {
            const queuedMessage = {
              id: "queue" + i,
              content: args.input,
              state: "queued",
            };
            state.queue.push(queuedMessage);
            return { delivery: "queued", ok: true, queuedMessage };
          }
          const seq = on(args.threadId).request(i);
          if (state.lost) throw Error("UNCERTAIN_SECRET");
          return { delivery: "sent", ok: true, messageSequence: seq };
        },
      },
    },
  });
  const store = relayStore(bb);
  let num = 200;
  async function api(method, body) {
    events.push({ method, body });
    if (method === "answerGuestQuery") return { inline_message_id: "inline1" };
    if (method === "sendRichMessage") {
      const isDM = body.chat_id > 0;
      if (state.failDM && isDM) throw Error("DM_SECRET");
      return {
        message_id: ++num,
        chat: { id: body.chat_id, type: isDM ? "private" : "supergroup" },
      };
    }
    if (method === "editMessageText" && body.chat_id)
      return {
        message_id: body.message_id,
        chat: {
          id: body.chat_id,
          type: body.chat_id > 0 ? "private" : "supergroup",
        },
      };
    if (
      ![
        "editMessageText",
        "answerCallbackQuery",
        "editMessageReplyMarkup",
      ].includes(method)
    )
      throw Error("Unexpected " + method);
    return true;
  }
  const agent = {
    ...place,
    suspect: async () => undefined,
    plan: async (text) => {
      asks.push(text);
      return state.choice;
    },
    ...options.agent,
    current: async () => {
      if (state.revoked) throw Error("REVOKED");
    },
  };
  const chats = {
    live: async () => true,
    stop: async () => {},
    find: async () => undefined,
    read: async () => {},
    start: async (peer, label, text, images) => {
      self.push({ peer, label, text, images });
      await options.answering?.();
      return "thr_chat";
    },
    remember: () => [],
    forget: () => false,
    sweep: async () => {},
  };
  const services = [];
  const open = () => {
    const active = new AbortController();
    const svc = telegramRelay({
      bb,
      binding,
      name: "Spark",
      store,
      api: options.api ?? api,
      readOriginal: options.readOriginal,
      statusIssue: options.statusIssue,
      observe: options.observe,
      signal: active.signal,
      agent,
      chats,
      ownerSteerUserId: options.stranger ? undefined : "owner",
      since: async () => state.grant,
      warn: () => warnings.push(1),
    });
    const close = async () => {
      active.abort();
      await svc.close();
    };
    services.push(close);
    return { ...svc, close };
  };
  const relay = open();
  t.after(async () => {
    for (const close of services) await close();
    await harness.lifecycle.dispose();
  });
  const step = async (svc = relay) => {
    svc.wake();
    await svc.drain();
  };
  const dm = () =>
    events.filter((e) => e.method === "sendRichMessage" && e.body.chat_id > 0);
  const status = () =>
    events
      .filter((e) => e.method === "editMessageText")
      .map((e) => articleText(e.body.rich_message));
  const buttons = () => {
    const shown = events.findLast((e) =>
      e.body.reply_markup?.inline_keyboard
        .flat()
        .some((b) => b.callback_data?.startsWith("bb:cancel:")),
    );
    return shown?.body.reply_markup.inline_keyboard.flat();
  };
  // A press in the owner's dialog, where every menu lives.
  const click = (choice = "r1", overrides = {}, id = store.pending()[0]) => {
    const { picker, address } = store.get(id);
    return {
      id: "q",
      data: buttons().find((b) =>
        b.callback_data.startsWith("bb:" + choice + ":"),
      ).callback_data,
      from,
      message: {
        message_id: (picker ?? address).message_id,
        date: now,
        chat: { id: binding.ownerId, type: "private" },
        from: { id: binding.botId, is_bot: true },
      },
      ...overrides,
    };
  };
  const press = async (raw, svc = relay) => {
    const acknowledge = await svc.click(raw);
    await acknowledge?.();
  };
  return {
    ...main,
    on,
    bb,
    rows,
    lists,
    store,
    svc: relay,
    agent,
    chats,
    api,
    open,
    state,
    step,
    events,
    submitted,
    timeline,
    asks,
    self,
    warnings,
    dm,
    status,
    buttons,
    click,
    press,
  };
}

export function steer(f, overrides = {}) {
  f.emit("client/turn/requested", {
    requestId: "clarify",
    initiator: "user",
    senderUserId: "owner",
    systemMessageKind: "unlabeled",
    source: "tell",
    target: { kind: "steer", expectedTurnId: "t0" },
    input: [{ type: "text", text: "PRIVATE_CLARIFICATION", mentions: [] }],
    ...overrides,
  });
}
export function card(f, overrides = {}) {
  f.emit("system/interaction/lifecycle", {
    interaction: {
      id: "card",
      origin: {
        kind: "plugin",
        pluginId: "provider-codex",
        rendererId: "async-question",
      },
      status: "pending",
      payload: { kind: "plugin", title: "Set the avatars in…" },
      ...overrides,
    },
  });
}
export const answerCard = {
  originPluginId: "provider-codex",
  target: { kind: "auto", expectedTurnId: "t0" },
  input: [
    {
      type: "text",
      text: "> Set the avatars in all groups?\n\nSet them",
      mentions: [],
    },
  ],
};
export const submittedCard = {
  status: "resolved",
  resolution: { kind: "plugin_submitted" },
};
export function fakeStatusTransport(t) {
  const calls = [],
    issues = [];
  const signal = new AbortController().signal;
  const api = botApi("42:" + "a".repeat(26), signal);
  const responses = [];
  t.mock.method(globalThis, "fetch", async (url, args) => {
    const method = url.split("/").at(-1);
    calls.push({ method, body: JSON.parse(args.body) });
    return responses.shift()();
  });
  const result = () =>
    Response.json({
      ok: true,
      result: { message_id: 89, chat: { id: call.chat, type: call.kind } },
    });
  const reject =
    (detail, status = 400, extra = {}) =>
    () =>
      Response.json(
        {
          ok: false,
          error_code: status,
          description: "Bad Request: " + detail,
          ...extra,
        },
        { status },
      );
  const format = reject("can't parse rich message JSON object");
  return {
    api,
    calls,
    issues,
    signal,
    responses,
    result,
    format,
    reject,
    statusIssue: (stage, code) => issues.push([stage, code]),
    methods: () => calls.map((e) => e.method),
  };
}

// The decision model sees one request and answers with positions in it.
export function routed(text, values) {
  const replies = new Map([[text, values]]);
  const calls = [];
  const provider = geminiDecisions(async (request) => {
    calls.push(request);
    const answer = {
      goal: "PROJECT",
      first: "NONE",
      last: "NONE",
      ...(replies.get(JSON.parse(request.state).request) ?? values),
    };
    return {
      model: request.model,
      answers: Object.fromEntries(
        Object.keys(request.questions).map((key) => [
          key,
          { type: "choice", choice: answer[key] },
        ]),
      ),
    };
  });
  const agent = telegramAgent(
    place,
    async () => {},
    new AbortController().signal,
    provider,
  );
  return { calls, agent, text, replies };
}

export const bot = { ...binding, username: "test_bot", files: true };
export const guideBytes = Buffer.from(
  "%PDF-1.7\n" + "Sample".repeat(30000) + "SECRET_EOF",
);
export const guide = {
  message_id: 10,
  date: now - 20,
  from,
  forward_origin: {
    type: "channel",
    date: now - 80,
    chat: { title: "Source of the test", username: "testchannel" },
    message_id: 123,
  },
  caption: "Guide to the project\n@test_bot pass a command by others to Site",
  caption_entities: [
    {
      type: "text_link",
      offset: 0,
      length: 5,
      url: "https://example.org/guide",
    },
  ],
  document: {
    file_id: "PRIVATE_FILE_ID",
    file_name: "../../../../Guide.pdf",
    file_size: guideBytes.length,
    mime_type: "application/pdf",
  },
  reply_to_message: { message_id: 8, text: "PRIVATE_HISTORY" },
};
export const assignment =
  "pass to thread bb design coordinator this and ask it to move the guide into the design knowledge base in a child session";
export const replyCall = (patch = {}, identity = bot, reply = guide) =>
  readUpdate(
    {
      update_id: 9,
      message: {
        message_id: 51,
        chat: { id: group, type: "supergroup" },
        from,
        date: now,
        entities: [mention],
        text: "@test_bot " + assignment,
        reply_to_message: reply,
        ...patch,
      },
    },
    identity,
    now,
  )?.call;

// An assignment to a named pin with a file and a decision of the model.
export function pinFixture(values = {}, text = assignment) {
  const writes = [],
    reads = [],
    locations = [];
  return {
    ...routed(text, {
      ...(text === assignment && { first: "W5", last: "W6" }),
      ...values,
    }),
    rows: [{ ...design }, { ...secret }],
    reply: guide,
    writes,
    reads,
    locations,
    readOriginal: async (file) => {
      reads.push(file);
      return guideBytes;
    },
    location: async ({ threadId }) => {
      locations.push(threadId);
      return { hostId: "host_remote", storageRootPath: "/test/thread" };
    },
    write: async (args) => {
      writes.push(args);
      const bytes = Buffer.from(args.content, "base64");
      return {
        outcome: "written",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        sizeBytes: bytes.length,
      };
    },
  };
}
export const pinRelay = (t, p, options = {}) =>
  fixture(t, { ...p, ...options });

export const reviewText =
  "# Check result\n\n**The changes** are ready. [Documentation](https://example.org/help)\n\n## Comparison\n\n| Before | After |\n|---|---|\n| 1 | 2 |\n\n- Item";
export function reviewFixture(t, options = {}) {
  const p = pinFixture();
  const f = pinRelay(t, p, options);
  const data = replyCall({
    reply_to_message: undefined,
    chat: { type: "supergroup", id: group, title: "Test chat" },
  });
  return { ...f, p, data };
}
export function approval(f, choice = "post", id = f.store.pending()[0]) {
  const job = f.store.get(id);
  return {
    id: "review-" + choice,
    from,
    data: "bb:" + choice + ":" + id,
    message: {
      message_id: job.review.message,
      date: now,
      chat: { id: binding.ownerId, type: "private" },
      from: { id: binding.botId, is_bot: true },
    },
  };
}
export async function finishForReview(f, data = f.data, text = reviewText) {
  assert.ok(await f.svc.stage(data));
  await f.step();
  f.accepted();
  f.item(text);
  f.complete();
  await f.step();
}
export const groupEdits = (f) =>
  f.events.filter(
    (e) =>
      e.method === "editMessageText" &&
      (e.body.chat_id < 0 || e.body.inline_message_id),
  );
export const publicContent = (f) => JSON.stringify(groupEdits(f));

// Exercise the actual receive loop against a scripted, in-memory Bot API.
// No credentials, real updates, LLM or network. `press` is the button to
// choose, `patch` changes the message and `guest` its way into the chat.
export async function receiveBatch(t, p, { dm, guest, patch, press } = {}) {
  const ctrl = new AbortController();
  const f = pinRelay(t, p, {
    // A message for the bot itself ends the batch once its thread started.
    answering: () => void setImmediate(() => ctrl.abort()),
  });
  const menu = Promise.withResolvers();
  const states = [];
  const log = [];
  const timeout = setTimeout(() => ctrl.abort(), 6000);
  t.after(() => clearTimeout(timeout));
  const message = {
    chat: dm
      ? { id: binding.ownerId, type: "private" }
      : guest === "peer"
        ? { id: 12345, type: "private" }
        : { id: call.chat, type: call.kind, title: "Chat" },
    date: now,
    message_id: call.message,
    from,
    entities: dm ? [] : [mention],
    text: (dm ? "" : "@test_bot ") + p.text,
    reply_to_message: p.reply,
    ...(guest && { guest_query_id: "GUEST_PRIVATE" }),
    ...patch,
  };
  const kind = guest ? "guest_message" : "message";
  let round = 0;
  let offset;
  const api = async (method, body) => {
    if (method === "getMe")
      return { id: 8, is_bot: true, username: "test_bot", first_name: "Spark" };
    if (method === "getWebhookInfo") return { url: "" };
    if (method === "getUpdates") {
      round++;
      if (round === 1)
        return [
          {
            update_id: 50,
            message: { ...message, from: { id: 444, is_bot: false } },
          },
          { update_id: 51, [kind]: message },
          { update_id: 52, [kind]: message },
        ];
      if (round === 2 && press) {
        await menu.promise;
        return [{ update_id: 53, callback_query: f.click(press) }];
      }
      if (!ctrl.signal.aborted)
        await new Promise((resolve) =>
          ctrl.signal.addEventListener("abort", resolve, { once: true }),
        );
      return [];
    }
    log.push(method);
    const result = await f.api(method, body);
    if (body.reply_markup?.inline_keyboard.length)
      // The relay saves the menu after Telegram has confirmed it.
      setTimeout(() => menu.resolve(), 20);
    if (method === "editMessageText") {
      const v = articleText(body.rich_message);
      if (v === statuses.sent) setImmediate(() => ctrl.abort());
    }
    return result;
  };
  await receive(
    f.bb,
    api,
    { ...binding, offset: 50 },
    {
      get: async () => undefined,
      set: async (_key, value) => {
        offset = value;
        log.push("offset" + value);
        if (value === 52) assert.equal(f.store.pending().length, 1);
      },
    },
    ctrl.signal,
    () => {},
    {
      ledger: f.store,
      transcribe: p.transcribe,
      material: async () => p.material,
      readOriginal: p.readOriginal,
      coordinator: { agent: f.agent, chats: f.chats, ownerUserId: "owner" },
      routing: (s) => states.push(s),
    },
  );
  assert.equal(offset, press ? 54 : 53);
  assert.match(states[0], /pinned BB threads · available now: 2/);
  const first = guest ? "answerGuestQuery" : "sendRichMessage";
  // One message for the request itself, however often it arrives.
  assert.equal(
    f.events.filter((e) => e.method === first && !e.body.reply_markup).length,
    1,
  );
  assert.ok(log.indexOf("offset52") < log.indexOf(first));
  return f;
}
