import assert from "node:assert/strict";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import registerSidekick from "../server.ts";
import { binding, telegram } from "./telegram-actions-fixture.mjs";

// The whole plugin as BB starts it: settings, storage, polling loop, tools,
// command line and settings page. Only BB and Telegram are simulated.
export const token = binding.botId + ":" + "z".repeat(34);
export const place = {
  threadId: "thr_agent",
  projectId: "proj_personal",
  environmentId: "env_agent",
  hostId: "host_local",
};
export const thread = (fields = {}) =>
  makeThreadResponse({
    projectId: place.projectId,
    environmentId: place.environmentId,
    providerId: "codex",
    status: "idle",
    visibility: "visible",
    workEnvironmentIds: [],
    parentThreadId: null,
    originPluginId: null,
    archivedAt: null,
    deletedAt: null,
    ...fields,
  });

export async function pluginWorld(
  t,
  { settings = {}, paired = true, chats = [], sdk = {} } = {},
) {
  const tg = telegram(chats);
  const threads = new Map([
    [
      place.threadId,
      thread({ id: place.threadId, originPluginId: "sidekick" }),
    ],
  ]);
  const spawned = [];
  const flags = {
    // What the Bot API answers instead of a result, by method.
    refuse: {},
    webhook: "",
    codex: true,
    spawn: undefined,
    environment: true,
  };
  const { threads: threadsSdk, ...others } = sdk;
  const { bb, harness } = createFakePluginHost({
    pluginId: "sidekick",
    agentSkillIds: [
      "sidekick",
      "telegram-chat",
      "telegram-linked",
      "sidekick-documents",
      "sidekick-transcription",
    ],
    settings: { ...(paired && { botToken: token }), ...settings },
    sdk: {
      system: { config: async () => ({ primaryHostId: place.hostId }) },
      projects: {
        get: async ({ projectId: id }) => ({ id, name: "Example" }),
      },
      providers: {
        list: async () => [{ id: "codex", available: flags.codex }],
      },
      environments: {
        get: async ({ environmentId: id }) => ({
          id,
          projectId: place.projectId,
          hostId: place.hostId,
        }),
      },
      plugins: {
        // BB hands the call back to this plugin on behalf of its own user.
        callRpc: ({ method, input }) =>
          harness.behavior.callRpc(method, input, {
            experimental_user: { id: "usr_owner" },
          }),
      },
      threads: {
        get: async ({ threadId }) => {
          const found = threads.get(threadId);
          if (!found) throw Object.assign(Error("Missing"), { status: 404 });
          return found;
        },
        list: async () => [],
        interactions: { list: async () => [] },
        events: { list: async () => [] },
        spawn: async (args) => {
          spawned.push(args);
          await flags.spawn?.();
          const made = thread({
            id: "thr_new" + spawned.length,
            parentThreadId: args.parentThreadId ?? null,
            originPluginId: args.originPluginId,
            environmentId: flags.environment ? place.environmentId : null,
            status: "active",
          });
          threads.set(made.id, made);
          return made;
        },
        ...threadsSdk,
      },
      ...others,
    },
  });
  if (paired) {
    const { kv } = bb.storage;
    await kv.set("telegram.binding", { ...binding, offset: 8 });
    await kv.set("telegram.place", place);
  }
  // The polling loop receives whatever the test puts here.
  const feed = [];
  const methods = [];
  const tokens = new Set();
  let wake = () => {};
  const push = (...updates) => {
    feed.push(...updates);
    wake();
  };
  const fetch = t.mock.method(globalThis, "fetch", async (url, params) => {
    const [, bearer, method] = url.match(/\/bot([^/]+)\/(\w+)$/);
    tokens.add(bearer);
    methods.push(method);
    const refusal = flags.refuse[method];
    if (refusal)
      return Response.json(
        { ok: false, error_code: refusal, description: "PRIVATE " + bearer },
        { status: refusal },
      );
    const reply = (result) => Response.json({ ok: true, result });
    const id = Number(bearer.split(":")[0]);
    if (method === "getMe")
      return reply({
        id,
        is_bot: true,
        username: id === binding.botId ? "test_bot" : "other_bot",
        first_name: id === binding.botId ? "Spark" : "Other",
      });
    if (method === "getWebhookInfo") return reply({ url: flags.webhook });
    const data = JSON.parse(params.body);
    if (method !== "getUpdates") return reply(await tg.api(method, data));
    const fresh = () => feed.filter((u) => u.update_id >= (data.offset ?? 0));
    while (!fresh().length && data.timeout)
      await new Promise((resolve, reject) => {
        wake = resolve;
        const { signal } = params;
        signal.addEventListener("abort", () => reject(Error("closed")), {
          once: true,
        });
      });
    return reply(fresh());
  });
  await registerSidekick(bb);
  let service = harness.behavior.runService("telegram");
  const stop = async () => {
    service.controller.abort();
    await service.done;
  };
  t.after(async () => {
    await stop();
    await harness.lifecycle.dispose();
  });
  const cli = (args, ctx = {}) => harness.behavior.runCli(args, ctx);
  const status = async () => (await cli(["status"])).stdout;
  const until = async (check) => {
    for (let i = 0; i < 400; i++) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("Timed out. " + (await status()));
  };
  return {
    bb,
    harness,
    tg,
    flags,
    threads,
    spawned,
    methods,
    tokens,
    fetch,
    push,
    cli,
    status,
    until,
    ready: () => until(async () => /receiving messages/.test(await status())),
    rpc: (method, input = null) => harness.behavior.callRpc(method, input),
    set: (values) => harness.behavior.setSettings(values),
    async restart() {
      await stop();
      service = harness.behavior.runService("telegram");
    },
    configure: (patch = {}) =>
      harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({
          project: { id: "proj_demo", name: "Example" },
          host: null,
          provider: { id: "codex" },
          environment: null,
          origin: { kind: null, pluginId: null },
          ...patch,
        }),
      ),
  };
}
