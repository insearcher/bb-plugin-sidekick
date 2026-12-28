import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { linkedAccounts } from "./lib/linked-accounts.ts";
import { request } from "./lib/network.ts";
import { ownerDrafts, type prepareDraft } from "./lib/telegram-draft.ts";
import {
  accountAccess,
  accountName,
  type AccountAccess,
} from "./lib/telegram-accounts.ts";
import { alarmDesk, type AlarmDesk, type Seen } from "./lib/telegram-alarms.ts";
import {
  botOf,
  ensurePlace,
  memory,
  pairing,
  whoami,
  type Bot,
} from "./lib/telegram-connection.ts";
import { missingTools } from "./lib/local-tools.ts";
import { Notice, Unsure } from "./messages.ts";
import { telegramActions, type Actions } from "./lib/telegram-actions.ts";
import {
  telegramCoordinator,
  type Coordinator,
} from "./lib/telegram-coordinator.ts";
import {
  decisionPilot,
  type DecisionPilot,
} from "./lib/telegram-private-decisions.ts";
import type { Binding, Call } from "./lib/telegram-routes.ts";
import {
  materialReader,
  originalReader,
  type ReadOriginal,
  type MaterialReader,
} from "./lib/telegram-material.ts";
import {
  noteQuestion,
  telegramQuestions,
  type Questions,
} from "./lib/telegram-questions.ts";
import { telegramSessions, type Sessions } from "./lib/telegram-sessions.ts";
import { pinnedThreads } from "./lib/telegram-pinned-threads.ts";
import { chatKey } from "./lib/telegram-chats.ts";
import { telegramRelay } from "./lib/telegram-relay.ts";
import {
  BotError,
  rejectionReason,
  type StatusIssue,
} from "./lib/telegram-relay-messages.ts";
import { relayStore, type RelayStore } from "./lib/telegram-relay-store.ts";
import { timingStatus, type ReplyTime } from "./lib/telegram-timing.ts";
import { literalArticle } from "./lib/telegram-format.ts";
import { speech, type Speech } from "./lib/voice.ts";
import {
  avatarUpload,
  uploadForm,
  privateUpload,
} from "./lib/telegram-file.ts";
import { neighbours, type Neighbours, type note } from "./lib/neighbours.ts";
import {
  accountCommand,
  incoming,
  linkedMessage,
  personalTarget,
  readUpdate,
  updateSchema,
  type Identity,
  type Update,
} from "./lib/telegram-update.ts";

const positive = z.number().int().positive();
// What the bot itself needs from Telegram.
const subscription = [
  "message",
  "guest_message",
  "callback_query",
  "my_chat_member",
];
type Api = (method: string, body?: Record<string, unknown>) => Promise<unknown>;

export function botApi(token: string, signal: AbortSignal): Api {
  if (!/^\d+:[\w-]{25,}$/.test(token))
    throw new Error("Invalid bot configuration");
  return async (method, body = {}) => {
    const form =
      method === "setChatPhoto"
        ? avatarUpload(body)
        : body.result instanceof File
          ? method === "editMessageMedia"
            ? uploadForm(body)
            : method === "sendPhoto"
              ? privateUpload(body, "photo")
              : method === "sendDocument"
                ? privateUpload(body, "document")
                : undefined
          : undefined;
    const timeout = AbortSignal.timeout(
      form ? 60000 : method === "getUpdates" ? 35000 : 12000,
    );
    // Never propagate fetch errors, URLs, Telegram descriptions or raw responses.
    const response = await request(
      "https://api.telegram.org/bot" + token + "/" + method,
      {
        method: "POST",
        headers: form ? undefined : { "content-type": "application/json" },
        body: form ?? JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.any([signal, timeout]),
      },
      /^get(?!Updates$)/.test(method),
    ).catch(() => null);
    if (!response) throw new BotError(0);
    const data = (await response.json().catch((error) => {
      // The response can also be interrupted after headers have arrived.
      if (
        method === "editMessageText" &&
        response.ok &&
        (timeout.aborted || error instanceof TypeError)
      )
        throw new BotError(0);
      return null;
    })) as {
      ok?: boolean;
      error_code?: number;
      result?: unknown;
      description?: unknown;
      parameters?: { retry_after?: number };
    } | null;
    if (!response.ok || data?.ok !== true) {
      const reason = rejectionReason(
        response.status,
        data,
        method === "editMessageText",
      );
      throw new BotError(
        response.status,
        reason === "unconfirmed" ? 0 : data?.parameters?.retry_after,
        ["editMessageText", "editMessageCaption"].includes(method) &&
          response.status === 400 &&
          typeof data?.description === "string" &&
          /^Bad Request: message is not modified(?:$|:)/i.test(
            data.description,
          ),
        reason,
      );
    }
    return data.result;
  };
}

// Process-local only. No chat identifiers, timestamps, prompts or answers.
export function replyTimes() {
  const recent: ReplyTime[] = [];
  return {
    observe(sample: ReplyTime) {
      recent.push(sample);
      if (recent.length > 50) recent.shift();
    },
    status() {
      return timingStatus(recent);
    },
  };
}
type Cursor = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
};
export async function receive(
  bb: BbPluginApi,
  api: Api,
  binding: Binding & { offset: number },
  store: Cursor,
  signal: AbortSignal,
  report: (s: string) => void,
  options: {
    coordinator: Coordinator;
    ledger: RelayStore;
    transcribe?: Speech;
    observe?: (sample: ReplyTime) => void;
    onReady?: () => void;
    // How many threads can take an assignment, or why it is not known.
    routing?: (text: string) => void;
    actions?: Actions;
    questions?: Questions;
    sessions?: Sessions;
    filesEnabled?: () => boolean;
    // A report to the owner about every message of the other accounts.
    reportsEnabled?: () => boolean;
    material?: MaterialReader;
    readOriginal?: ReadOriginal;
    statusIssue?: StatusIssue;
    neighbours?: Neighbours;
  },
) {
  const { transcribe, observe, onReady, coordinator } = options;
  const { actions, questions, sessions, neighbours } = options;
  const me = await whoami(api);
  if (me.id !== binding.botId) throw new BotError(403);
  const webhook = z
    .object({ url: z.string() })
    .parse(await api("getWebhookInfo"));
  if (webhook.url) throw new BotError(409);
  const key = "telegram.offset." + me.id + "." + binding.pairedAt;
  let offset = (await store.get<number>(key)) ?? binding.offset;
  const bot: Identity = {
    ...binding,
    username: me.username,
    files: !!options.material,
  };
  const accounts = linkedAccounts(binding, store);
  let nextPurge = 0;
  const working = new Set<Promise<void>>();
  const controller = new AbortController();
  const active = AbortSignal.any([signal, controller.signal]);
  function track(work: Promise<void>) {
    const job = work
      .catch(() => {
        if (!active.aborted) report("A Telegram answer was not delivered");
      })
      .finally(() => working.delete(job));
    working.add(job);
  }
  const note = (text: string) => options.routing?.(text);
  const desk = alarmDesk(
    binding.ownerId,
    accountName(api),
    api,
    active,
    options.reportsEnabled,
    (text) => bb.log.warn(text),
  );
  const relay = telegramRelay({
    bb,
    name: me.name,
    report: desk.report,
    store: options.ledger,
    readOriginal: options.readOriginal,
    material: options.material,
    filesEnabled: options.filesEnabled,
    chats: coordinator.chats,
    agent: coordinator.agent,
    ownerSteerUserId: coordinator.ownerUserId,
    transcribe,
    binding,
    api,
    observe,
    answered: actions?.answered,
    statusIssue: options.statusIssue,
    signal: active,
    since: accounts.since,
    warn: () => note("Check the delivery of answers and assignments in BB."),
  });
  note(
    "Assignments to pinned BB threads · available now: " +
      (await pinnedThreads(bb, active)
        .then((rows) => rows.length)
        .catch(() => "unknown")) +
      " · the answer goes to the chat after you confirm it",
  );
  const access = accountAccess(
    binding.ownerId,
    accounts,
    relay.acting,
    api,
    active,
  );
  coordinator.relay = relay;
  coordinator.accounts = access;
  coordinator.alarms = desk;
  relay.wake();
  const text = (target: object, value: string) =>
    "guest" in target
      ? api("answerGuestQuery", {
          guest_query_id: target.guest,
          result: {
            type: "article",
            id: randomUUID(),
            title: me.name,
            input_message_content: { rich_message: literalArticle(value) },
          },
        })
      : api("sendRichMessage", {
          ...target,
          rich_message: literalArticle(value),
        });

  // Fixed answers and commands that never reach an agent. What the bot has
  // said is for the report to the owner.
  type Fixed = Exclude<
    NonNullable<ReturnType<typeof readUpdate>>,
    { call: Call }
  >;
  async function respond(read: Fixed) {
    if ("fresh" in read) await relay.reset(chatKey(read.fresh));
    const value =
      "say" in read
        ? read.say
        : "Started a new conversation. I no longer remember the earlier messages of this chat.";
    await text(read.target, value);
    return value;
  }
  async function handle(read: Fixed, seen?: Seen) {
    let answer: string | undefined;
    try {
      answer = await respond(read);
    } finally {
      if (seen) await desk.report({ ...seen, answer });
    }
  }

  // Account credentials only work in the sender's own dialog with the bot.
  // The command, the invitation and the list of IDs never reach an agent.
  async function pair(
    update: Update,
    m: z.infer<typeof incoming>,
    from: { id: number; is_bot: boolean },
  ) {
    const now = Math.floor(Date.now() / 1000);
    if (
      from.is_bot ||
      m.has_protected_content ||
      m.date < binding.pairedAt ||
      now - m.date > 300 ||
      m.date > now + 60 ||
      update.guest_message !== undefined ||
      m.guest_query_id ||
      m.chat.type !== "private" ||
      m.chat.id !== from.id
    )
      return;
    const value = await accounts.command(from.id, m.text!);
    if (!value || active.aborted) return;
    const copy = value.match(/\/join [0-9a-f]{32}$/)?.[0];
    return async () => {
      await api("sendRichMessage", {
        ...personalTarget(from.id),
        rich_message: literalArticle(value),
        ...(copy && {
          reply_markup: {
            inline_keyboard: [
              [{ text: "Copy the command", copy_text: { text: copy } }],
            ],
          },
        }),
      });
    };
  }

  // Only an update that could be a call from a linked account reads the list:
  // a private message, a tag or a reply to the bot. This is also how an
  // account the owner has named by @username proves that the name is its own.
  async function identity(update: Update, m?: z.infer<typeof incoming>) {
    if (!m?.from || m.from.id === binding.ownerId) return { who: bot };
    if (m.from.is_bot) return;
    if (
      update.guest_message === undefined &&
      m.chat.type !== "private" &&
      !(m.text ?? m.caption ?? "")
        .toLowerCase()
        .includes("@" + me.username.toLowerCase()) &&
      m.reply_to_message?.from?.id !== binding.botId
    )
      return;
    const { id, username } = m.from;
    const known = await accounts.since(id);
    const since =
      known ?? (username && (await accounts.claim(id, username, m.date)));
    if (since)
      return { who: { ...bot, linked: { id, since } }, joined: !known };
  }
  const ready = "@" + me.username + " · receiving messages";
  onReady?.();
  if (actions) track(actions.sweep(true));
  if (questions) track(questions.tick());
  if (sessions) track(sessions.sweep());
  let failures = 0;
  // The first answer comes at once, so the state is right from the start.
  let confirmed = false;
  try {
    while (!active.aborted) {
      if (onReady && Date.now() >= nextPurge) {
        nextPurge = Date.now() + 3_600_000;
        if (actions) track(actions.sweep());
        if (sessions) track(sessions.sweep());
      }
      let batch: Update[];
      let received: number;
      try {
        const updatesReceived = await api("getUpdates", {
          offset,
          timeout: confirmed ? 20 : 0,
          limit: 100,
          allowed_updates: [...subscription, ...(neighbours?.updates() ?? [])],
        });
        received = performance.now();
        batch = z.array(updateSchema).parse(updatesReceived);
        if (!active.aborted) report(ready);
        failures = 0;
        confirmed = true;
      } catch (e) {
        if (active.aborted) return;
        confirmed = false;
        if (!(e instanceof BotError) || [401, 403, 409].includes(e.code))
          throw e;
        report("Reconnecting to Telegram");
        await sleep(
          Math.max(e.delay, Math.min(60, 2 ** ++failures)) * 1000,
          undefined,
          { signal: active },
        );
        continue;
      }
      for (const update of batch) {
        if (active.aborted) return;
        if (update.update_id < offset) continue;
        if (actions)
          await actions
            .observe(update)
            .catch(() =>
              report("Could not update the list of groups for publishing."),
            );
        if (active.aborted) return;
        const m = incoming.safeParse(
          update.guest_message ?? update.message,
        ).data;
        // Stage requests and one-use button decisions durably *before* moving
        // the cursor. A redelivery finds the same source receipt.
        let read: ReturnType<typeof readUpdate>;
        let acknowledge: (() => Promise<void>) | undefined;
        let from: Awaited<ReturnType<typeof identity>>;
        let offer: Awaited<ReturnType<Neighbours["offer"]>> | undefined;
        try {
          offer = await neighbours?.offer(update);
          if (offer?.taken) {
            // It belongs to another plugin of this bot.
          } else if (update.callback_query !== undefined)
            acknowledge =
              actions?.click(update.callback_query) ??
              questions?.click(update.callback_query) ??
              sessions?.click(update.callback_query) ??
              access.click(update.callback_query) ??
              (await relay.click(update.callback_query));
          else {
            acknowledge = questions?.reply(update.message);
            from = acknowledge ? undefined : await identity(update, m);
            if (from)
              read = readUpdate(
                update,
                from.who,
                Math.floor(Date.now() / 1000),
              );
            if (read && "call" in read) {
              if (!read.call.linked) read.call.context = offer?.context;
              await relay.stage(read.call, received);
            }
          }
        } catch {
          report("Could not save a request. Trying again in 10 seconds.");
          await sleep(10000, undefined, { signal: active });
          break;
        }
        // Checkpoint before starting any outgoing work.
        offset = update.update_id + 1;
        await store.set(key, offset);
        if (offer?.taken) continue;
        if (from?.joined && from.who.linked)
          track(access.announce(from.who.linked.id, from.who.linked.since));
        if (acknowledge || (read && "call" in read)) {
          if (acknowledge) track(acknowledge());
          relay.wake();
          continue;
        }
        if (update.callback_query !== undefined) continue;
        // A request for an agent is reported together with its answer.
        const seen =
          from?.who.linked &&
          !(read && "call" in read) &&
          linkedMessage(update, from.who, Math.floor(Date.now() / 1000));
        const ignored = async () => {
          if (seen) await desk.report({ ...seen, answer: null });
        };
        if (m?.from && m.text && accountCommand.test(m.text.trim())) {
          // Apply commands in order. Only the receipt may arrive later.
          const receipt = await pair(update, m, m.from);
          track(receipt ? receipt() : ignored());
          continue;
        }
        if (active.aborted || (read && "call" in read)) continue;
        track(read ? handle(read, seen || undefined) : ignored());
      }
    }
  } finally {
    controller.abort();
    await relay.close();
    await Promise.allSettled(working);
  }
}

export type TelegramSettings = {
  enabled: boolean;
  // Other plugins that use the same bot.
  neighbours: string[];
  files: boolean;
  questions: boolean;
  reports: boolean;
  // USD for Gemini over the whole life of this installation.
  decisionLimit: number;
  // Where the owner opens BB, for the links on the cards.
  address?: string;
};
// Read for every use. A key never stays in a variable of the plugin.
export type TelegramKeys = () => Promise<{
  bot?: string;
  openrouter?: string;
  deepgram?: string;
}>;
const retryAfter = 60_000;

export function registerTelegram(
  bb: BbPluginApi,
  settings: () => TelegramSettings,
  keys: TelegramKeys,
  ownerUser: () => Promise<string | undefined>,
) {
  let state = "Off";
  let routingStatus = "";
  let lastStatusIssue = "";
  let lastReplyIssue = "";
  let ledger: RelayStore | undefined;
  let running:
    | {
        coordinator: Coordinator;
        actions: Actions;
        questions: Questions;
        sessions: Sessions;
        drafts: ReturnType<typeof ownerDrafts>;
        neighbours: Neighbours;
        pilot: DecisionPilot;
        speech: boolean;
      }
    | undefined;
  let bot: Bot | undefined;
  let paired = false;
  // Set from pairing to the greeting. Holds the last thing the owner was told.
  let welcome: { said?: string } | undefined;
  const store = memory(bb);
  const invitation = pairing();
  const timings = replyTimes();
  const live = (flag: "files" | "questions") => () =>
    settings().enabled && settings()[flag];
  let current: AbortController | undefined;
  // A saved setting or a new link must not wait for the next attempt.
  let nudge = Promise.withResolvers<void>();
  const wake = () => {
    nudge.resolve();
    current?.abort();
  };
  async function pause(signal: AbortSignal, ms?: number) {
    const timer = new AbortController();
    const active = AbortSignal.any([signal, timer.signal]);
    await Promise.race([
      nudge.promise,
      // Without a time limit only a changed setting or a restart helps.
      sleep(ms ?? 2 ** 31 - 1, undefined, { signal: active }).catch(() => {}),
    ]);
    timer.abort();
  }

  // BB announces every pending question, but not its answer.
  bb.events.on("interaction.pending", ({ thread, interaction }) => {
    if (!live("questions")()) return;
    noteQuestion(bb, thread.id, interaction);
    running?.questions.wake();
  });
  // Without a connection the next start finds the finished session itself.
  for (const event of ["thread.idle", "thread.failed"] as const)
    bb.events.on(event, ({ thread }) => running?.sessions.look(thread.id));

  const tell = (api: Api, ownerId: number, value: string) =>
    api("sendRichMessage", {
      chat_id: ownerId,
      rich_message: literalArticle(value),
    }).then(
      () => {},
      () => {},
    );
  const greeting = ({ name, username }: Bot) =>
    "Done, I work for you now. I am " +
    name +
    " and I answer only you.\n\nWrite me any question here. To call me in a group, add @" +
    username +
    " to it and mention me in a message. /new starts the conversation over, /bb hands work to a pinned BB thread, /link connects another account of yours.";

  // One connection from the key to the first error.
  async function connect(token: string, active: AbortSignal) {
    const api = botApi(token, active);
    state = "Connecting";
    bot = await whoami(api);
    await store.remember(bot);
    let binding = await store.binding(bot.id);
    if (!binding) {
      const webhook = z
        .object({ url: z.string() })
        .parse(await api("getWebhookInfo"));
      if (webhook.url) throw new BotError(409);
      paired = false;
      state =
        "@" +
        bot.username +
        " · waiting for its owner. Get the one-time link in the plugin settings or with bb sidekick setup and press Start in Telegram";
      binding = await invitation.run(api, bot, active);
      await store.forget();
      await store.pair(binding);
      welcome = {};
    }
    const { ownerId } = binding;
    paired = true;
    state = "@" + bot.username + " · preparing the bot's thread";
    const place = await ensurePlace(bb, bot.name, active).catch(async (e) => {
      if (welcome && e instanceof Notice && welcome.said !== e.message) {
        welcome.said = e.message;
        await tell(api, ownerId, "Almost done. " + e.message);
      }
      throw e;
    });
    if (welcome) await tell(api, ownerId, greeting(bot));
    welcome = undefined;

    const pilot = await decisionPilot(bb, {
      key: async () => (await keys()).openrouter,
      limit: () => settings().decisionLimit,
    });
    const coordinator = telegramCoordinator(
      bb,
      binding,
      bot.name,
      place,
      active,
      {
        decide: pilot.decide,
        suspect: pilot.suspect,
        ownerUserId: await ownerUser(),
      },
    );
    const actions = await telegramActions(
      bb,
      binding,
      api,
      active,
      coordinator,
    );
    const heard = !!(await keys()).deepgram;
    const transcribe = speech(
      token,
      api,
      async () => (await keys()).deepgram,
      active,
    );
    const questions = telegramQuestions(bb, ownerId, api, active, {
      enabled: live("questions"),
      transcribe,
    });
    const sessions = telegramSessions(bb, ownerId, place, api, active, {
      acting: async (threadId) => coordinator.relay?.acting(threadId),
      address: () => settings().address,
    });
    const others = neighbours(
      bb,
      ownerId,
      api,
      active,
      () => settings().neighbours,
    );
    const files = live("files");
    await receive(
      bb,
      api,
      binding,
      bb.storage.kv,
      active,
      (s) => {
        state = s;
      },
      {
        coordinator,
        ledger: (ledger ??= relayStore(bb)),
        transcribe,
        actions,
        questions,
        sessions,
        neighbours: others,
        filesEnabled: files,
        reportsEnabled: () => settings().reports,
        readOriginal: files() ? originalReader(api, token, files) : undefined,
        material: files()
          ? materialReader(api, token, transcribe, files)
          : undefined,
        observe: timings.observe,
        routing: (text) => {
          routingStatus = text;
        },
        statusIssue(method, code) {
          if (active.aborted) return;
          if (
            !method.startsWith("editMessageText") &&
            method !== "renderReply"
          ) {
            lastStatusIssue =
              "Last error of a first status · " + method + " · " + code;
            bb.log.warn(lastStatusIssue);
            return;
          }
          const detail = method + " · " + code;
          if (code === "ok" || code === "unchanged") {
            lastReplyIssue = "Last confirmed edit · " + detail;
            bb.log.info(lastReplyIssue);
          } else {
            lastReplyIssue = "Last answer error · " + detail;
            bb.log.warn(lastReplyIssue);
          }
        },
        onReady: () => {
          running = {
            coordinator,
            actions,
            questions,
            sessions,
            pilot,
            speech: heard,
            neighbours: others,
            drafts: ownerDrafts(ownerId, api, active),
          };
        },
      },
    );
  }

  // What went wrong in the owner's words, and when to try again. Nothing is
  // retried on its own when only the owner can fix it.
  function trouble(error: unknown): { text: string; retry?: number } {
    if (error instanceof Unsure) return { text: error.message };
    if (error instanceof Notice)
      return { text: error.message, retry: retryAfter };
    if (!(error instanceof BotError))
      return { text: "Could not connect", retry: retryAfter };
    if ([401, 403, 404].includes(error.code))
      return {
        text: "Telegram did not accept the bot key. Copy it from BotFather again",
      };
    if (error.code === 409)
      return {
        text: "Another program already uses this bot. Stop it or create a separate bot",
        retry: retryAfter,
      };
    return {
      text: "Reconnecting to Telegram",
      retry: Math.max(10, error.delay) * 1000,
    };
  }

  bb.background.service("telegram", {
    async start(signal) {
      while (!signal.aborted) {
        nudge = Promise.withResolvers();
        // From here on a changed setting cancels this attempt.
        const controller = new AbortController();
        current = controller;
        const token = settings().enabled ? (await keys()).bot : undefined;
        if (!token || !botOf(token)) {
          state = !settings().enabled
            ? "Off"
            : token
              ? "The bot key looks wrong. Copy it from BotFather again"
              : "The bot needs its key from BotFather";
          bot = undefined;
          await pause(signal);
          continue;
        }
        const active = AbortSignal.any([signal, controller.signal]);
        let next: ReturnType<typeof trouble> | undefined;
        try {
          await connect(token, active);
        } catch (error) {
          if (!active.aborted) next = trouble(error);
        } finally {
          running = undefined;
          controller.abort();
          current = undefined;
        }
        if (!next) continue;
        state = next.text;
        bb.log.warn(state);
        await pause(signal, next.retry);
      }
    },
  });

  return {
    status: () => {
      const { coordinator, actions, questions, sessions, pilot, speech } =
        running ?? {};
      const absent = settings().files ? missingTools() : [];
      return (
        [
          state,
          running && routingStatus,
          lastStatusIssue,
          lastReplyIssue,
          ...(coordinator && actions && questions && sessions && pilot
            ? [
                "A BB thread for every chat · up to 3 chats at once · answers mentions and replies to its own messages",
                "Files and pictures · " +
                  (live("files")() ? "on" : "off") +
                  (absent.length ? " · missing: " + absent.join(", ") : ""),
                "Voice messages · " +
                  (speech ? "on" : "need a Deepgram key in the settings"),
                pilot.status(),
                coordinator.alarms &&
                  "Other accounts · check before the answer " +
                    (pilot.suspect ? "on" : "off") +
                    " · " +
                    coordinator.alarms.status(),
                "Posts, edits and group pictures · at once when you ask in Telegram, after your Yes when a BB thread asks · known groups: " +
                  actions.count() +
                  " · cards waiting: " +
                  actions.waiting(),
                live("questions")()
                  ? "Questions of BB agents · after 5 minutes without an answer · open now: " +
                    questions.waiting()
                  : "Questions of BB agents · off",
                "New BB sessions from Telegram · running now: " +
                  sessions.waiting(),
                settings().neighbours.length &&
                  "Other plugins of this bot · " + running?.neighbours.status(),
              ]
            : []),
        ]
          .filter(Boolean)
          .join("\n") + timings.status()
      );
    },
    // What the owner sees in the settings of the plugin.
    setup: () => ({
      state,
      ...(bot && { bot: { name: bot.name, username: bot.username } }),
      paired: !!bot && paired,
      waiting: !!invitation.waiting,
      ...(invitation.link && { link: invitation.link }),
    }),
    invite: () => invitation.invite(),
    // The next person to press Start on a new link becomes the owner.
    async release() {
      await store.forget();
      paired = false;
      wake();
    },
    wake,
    actions: () => running?.actions,
    sessions: () => running?.sessions,
    coordinator: () => running?.coordinator,
    async send(value: z.infer<typeof note>) {
      if (!running)
        throw new Notice("The bot is not connected to Telegram right now.");
      return running.neighbours.send(value);
    },
    draft(value: ReturnType<typeof prepareDraft>, signal?: AbortSignal) {
      if (!running)
        throw new Notice("The bot is not connected to Telegram right now.");
      return running.drafts(value, signal);
    },
  };
}
