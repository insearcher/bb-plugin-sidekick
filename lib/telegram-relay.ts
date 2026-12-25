import { addressed, pinnedThreads } from "./telegram-pinned-threads.ts";
import { voiceRequest, type Speech } from "./voice.ts";
import { saveOriginal } from "./telegram-project-reply.ts";
import type { MaterialReader, ReadOriginal } from "./telegram-material.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Notice } from "../messages.ts";
import {
  chatKey,
  chatLabel,
  chatMessage,
  chatReply,
  pagesIn,
  hideCredentials,
  type Chats,
} from "./telegram-chats.ts";
import { clip } from "./telegram-format.ts";
import type { Acting } from "./telegram-actions.ts";
import { requestWords, type Seen } from "./telegram-alarms.ts";
import { deliverAside, deliverReply } from "./telegram-reply.ts";
import {
  elapsed,
  timedChoice,
  type ReplyClock,
  type ReplyTime,
} from "./telegram-timing.ts";
import {
  type Binding,
  type Call,
  type Route,
  ownDialog,
  callSchema,
  digest,
  instruction,
} from "./telegram-routes.ts";
import {
  type Alarm,
  type RelayJob,
  type RelayStore,
  optionsHash,
  routeHash,
} from "./telegram-relay-store.ts";
import {
  type Api,
  type Status,
  type StatusIssue,
  post,
  edit,
  floodWait,
  matchesClick,
  readClick,
  personalReplies,
  projectArticle,
  projectPreview,
  readReview,
  matchesReview,
  editReply,
  showPinnedPicker,
  closePinnedPicker,
  statuses,
} from "./telegram-relay-messages.ts";
import {
  type TelegramAgent,
  type Watch,
  checkpoint,
  inspectCompletion,
  inspectTurn,
  overstep,
  submit,
  target,
} from "./telegram-turn.ts";

// The bot works in up to three Telegram chats at once. Messages of one
// chat keep their order, and BB queues them behind the running turn.
const maxChats = 3;
const answerTime = 30 * 60_000;
type Goal = "SELF" | "MENU" | "LIST" | "NONE" | Route;

type Context = {
  bb: BbPluginApi;
  binding: Binding;
  // The bot's own name, for a guest answer.
  name: string;
  store: RelayStore;
  transcribe?: Speech;
  api: Api;
  signal: AbortSignal;
  agent: TelegramAgent;
  chats: Chats;
  ownerSteerUserId?: string;
  readOriginal?: ReadOriginal;
  material?: MaterialReader;
  filesEnabled?: () => boolean;
  observe?: (sample: ReplyTime) => void;
  // The bot's own answer has replaced its placeholder in a chat.
  answered?: (
    call: Call,
    message: number,
    text: string,
    caption?: boolean,
  ) => void;
  // A message of an additional account and what has become of it.
  report?: (seen: Seen) => Promise<void>;
  since: (actor: number) => Promise<number | undefined>;
  warn: () => void;
  statusIssue?: StatusIssue;
};

// This object lives inside the one authenticated Telegram polling session.
// It never reads getUpdates or opens another Telegram connection.
export function telegramRelay(ctx: Context) {
  const { bb, binding, store, signal, api, agent, chats } = ctx;
  const jobs = new Map<string, Promise<void>>();
  const clocks = new Map<string, ReplyClock>();
  const locked = new Set<string>();
  let lastScheduled: string | undefined;
  const dm = personalReplies(api, signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = 0;
  let purgeAt = 0;
  // Messages that wait for an earlier one in the same chat or for a slot.
  let waiting = false;

  // The owner, or an additional account while the same grant is still valid.
  const admitted = async (call: Call) =>
    call.linked
      ? call.at >= call.linked && (await ctx.since(call.actor)) === call.linked
      : call.actor === binding.ownerId;

  // The threads this request may go to right now, or nothing if it may not
  // go on at all. A changed pin never redirects or extends a pending request.
  async function current(job: RelayJob): Promise<Route[] | undefined> {
    if (signal.aborted) return;
    try {
      if (!(await admitted(job.call))) return;
      await agent.current(signal);
      if (signal.aborted) return;
      // An answer in the chat's own thread needs no recipient.
      if (job.call.self || job.chat || job.phase === "chat") return [];
      // No enumeration of threads for ordinary messages. Rebuild a menu on a
      // click. A submitted request is bound to its original pin and machine.
      if (job.phase === "choice") {
        const choices = await pinnedThreads(bb, signal);
        return choices.length && optionsHash(binding, choices) === job.route
          ? choices
          : undefined;
      }
      if (job.phase !== "bb" && !job.watch) return [];
      if (!job.pinThreadId) return;
      const rows = await pinnedThreads(bb, signal, job.pinThreadId);
      return rows.length === 1 && routeHash(binding, rows[0]) === job.route
        ? rows
        : undefined;
    } catch {
      /* An outage never extends a pending request. */
    }
  }

  async function show(job: RelayJob, status: Status, options?: Route[]) {
    if (signal.aborted || job.lastStatus === status) return;
    try {
      await floodWait(signal, () => edit(api, job, status, options));
      // A DM click can arrive while a group status edit is in flight.
      if (
        (job.phase !== "choice" && job.phase !== "review") ||
        store.get(job.id)?.phase === job.phase
      )
        store.save(job);
      return true;
    } catch {
      if (!signal.aborted) ctx.warn();
      return false;
    }
  }

  function raise(job: RelayJob, by: Alarm["by"], reason: string) {
    if (job.alarms?.some((a) => a.by === by)) return;
    const text = clip(hideCredentials(reason).trim(), 400);
    job.alarms = [...(job.alarms ?? []), { by, reason: text }];
    store.save(job);
  }

  // The owner sees a message of another account once, when its outcome is
  // known. After a crash in between the report repeats, which is better than
  // a silent alarm.
  async function end(job: RelayJob, status?: Status, answer?: string) {
    if (status && job.alarms) status = "refused";
    if (status) {
      if (job.phase === "choice" && job.picker)
        await closePinnedPicker(api, job, status).catch(() => ctx.warn());
      if (await show(job, status)) answer = statuses[status];
    }
    if (!signal.aborted && job.review && job.call.actor === binding.ownerId) {
      // Remove only the controls. Keep the protected preview in the DM.
      await api("editMessageReplyMarkup", {
        chat_id: job.call.actor,
        message_id: job.review.message,
        reply_markup: { inline_keyboard: [] },
      }).catch(() => ctx.warn());
    }
    clocks.delete(job.id);
    if (job.call.actor !== binding.ownerId && !signal.aborted)
      await ctx
        .report?.({
          call: job.call,
          words: job.words ?? requestWords(job.call),
          alarms: job.alarms,
          answer,
        })
        .catch(() => ctx.warn());
    if (!signal.aborted) store.finish(job.id);
  }

  // Decide once, before any agent starts. A project needs a direct handoff,
  // everything else, including a failed choice, stays with the bot.
  async function recipient(
    call: Call,
    clock?: ReplyClock,
  ): Promise<{ goal: Goal; options: Route[] }> {
    if (call.self) return { goal: "SELF", options: [] };
    const plan = call.manual
      ? undefined
      : await timedChoice(clock, () => agent.plan(call.text, signal));
    if (plan?.action === "SELF") return { goal: "SELF", options: [] };
    const options = await pinnedThreads(bb, signal);
    if (!options.length) return { goal: "NONE", options };
    if (call.manual === "list") return { goal: "LIST", options };
    const found = plan?.address && addressed(plan.address, options);
    return { goal: found || "MENU", options };
  }

  // True when the request is ready for a project thread.
  async function start(job: RelayJob): Promise<true | undefined> {
    const { call } = job;
    const clock = clocks.get(job.id);
    const heard = !call.voice || (await listen(call, clock));
    const choice = heard
      ? await recipient(call, clock)
      : { goal: "SELF" as const, options: [] };
    const danger =
      call.linked &&
      (await timedChoice(clock, () => agent.suspect(call.text, signal)));
    if (danger) raise(job, "check", danger);
    if (!(await current(job)) || job.expires <= Date.now())
      return void (await end(job));
    const { goal } = choice;
    job.phase = "posting";
    store.save(job);
    job.address = await post(
      async (method, body) => {
        const send = async () => {
          if (
            !(await current(job)) ||
            signal.aborted ||
            job.expires <= Date.now()
          )
            throw Error("Telegram route expired");
          return api(method, body);
        };
        // A format fallback is a single attempt. A later flood wait must
        // never restart the original sendRichMessage from the beginning.
        return method === "sendMessage" ? send() : floodWait(signal, send);
      },
      job,
      ctx.name,
      ctx.statusIssue,
      goal === "SELF",
    );
    job.lastStatus = "thinking";
    if (clock) clock.first = performance.now();
    if (!heard) return void (await end(job, "noVoice"));
    if (goal === "SELF") {
      job.phase = "chat";
      job.expires = Date.now() + answerTime;
      store.save(job);
      return;
    }
    if (call.projectReply?.unavailable)
      return void (await end(job, "missingMaterial"));
    if (goal === "NONE") return void (await end(job, "noPins"));
    if (goal === "LIST") {
      await show(job, "threads", choice.options);
      return void (await end(job));
    }
    if (goal !== "MENU") {
      job.phase = "bb";
      job.route = routeHash(binding, goal);
      job.pinThreadId = goal.threadId;
      store.save(job);
      return true;
    }
    job.phase = "choice";
    job.route = optionsHash(binding, choice.options);
    if (clock) clock.interactive = true;
    job.expires = Date.now() + 600000;
    store.save(job);
    const sent = await showPinnedPicker(api, job, choice.options).catch(
      () => false,
    );
    if (!sent) return void (await end(job, "pickerFailed"));
    // In the owner's dialog the menu replaces the placeholder itself.
    if (!job.picker) job.lastStatus = "destination";
    store.save(job);
    if (job.picker) await show(job, "pickPrivately");
  }

  // The transcript replaces the recording.
  async function listen(call: Call, clock?: ReplyClock) {
    const text = await voiceRequest(ctx.transcribe, call.chat, call.voice!);
    signal.throwIfAborted();
    delete call.voice;
    if (clock) clock.voice = true;
    if (!text) return false;
    call.text = text;
    return true;
  }

  // Put the message into the thread of its Telegram chat. The placeholder is
  // already there, so a later crash can only leave it without an answer.
  async function ask(job: RelayJob) {
    const { call } = job;
    const peer = chatKey(call);
    // Of a dangerous message the agent only gets the words, to joke about.
    const danger = job.alarms?.[0].reason;
    const ref = danger ? undefined : call.projectReply?.file;
    let material;
    try {
      if (ref) material = await ctx.material?.(ref, call.chat, signal);
      if (ref && !material) throw new Notice("Attachments are turned off.");
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof Notice)) throw error;
      return finish(job, { text: error.message, opened: [] }, []);
    }
    const chat = await chats.find(peer);
    const text = chatMessage(call, job.id, material, danger);
    const images = material?.images ?? [];
    if (!(await current(job))) return end(job);
    let watch: Watch;
    if (chat) {
      watch = await checkpoint(bb, chat.id, text, signal);
      job.chat = chat.id;
    } else {
      // A spawned thread has no receipt until it exists. Never repeat it.
      job.phase = "answering";
      store.save(job);
      watch = { cursor: 0, inputHash: digest(text) };
      job.chat = await chats.start(
        peer,
        chatLabel(call),
        text,
        images,
        !!call.linked,
      );
    }
    if (images.length) watch.images = images.length;
    chats.remember(
      peer,
      job.chat,
      pagesIn(call.text, call.quote, call.projectReply?.link, material?.text),
    );
    job.watch = watch;
    forget(job);
    job.phase = "watch";
    job.expires = Date.now() + answerTime;
    const clock = clocks.get(job.id);
    if (clock) {
      clock.execute = performance.now();
      clock.route = "SELF";
    }
    store.save(job);
    if (!chat) return;
    signal.throwIfAborted();
    try {
      await submit(bb, chat.id, text, watch, images);
      store.save(job);
    } catch {
      // Reconcile on the next poll. No automatic re-submission.
      if (!signal.aborted) ctx.warn();
    }
  }

  // The digest is enough to recognize the exact request, even if BB queued
  // it. Do not retain the personal text while waiting for a turn.
  const sentCall = (call: Call): Call => ({
    actor: call.actor,
    chat: call.chat,
    kind: call.kind,
    topic: call.topic,
    message: call.message,
    at: call.at,
    ...(call.self && { self: true as const }),
    ...(call.linked && { linked: call.linked }),
    ...(call.people && { people: call.people }),
    ...(call.peerLabel && { peerLabel: call.peerLabel }),
    ...(call.guest && { guest: "answered" }),
    ...(call.replied && { replied: call.replied }),
    ...(call.caption !== undefined && { caption: call.caption }),
    text: "",
  });

  function forget(job: RelayJob) {
    if (job.call.actor !== binding.ownerId) job.words = requestWords(job.call);
    job.call = sentCall(job.call);
  }

  async function follow(job: RelayJob, threadId: string, watch: Watch) {
    if (!(await chats.live(threadId))) return end(job, "noAnswer");
    const before = JSON.stringify(watch);
    const result = await inspectCompletion(
      bb,
      threadId,
      watch,
      signal,
      ctx.ownerSteerUserId,
    );
    signal.throwIfAborted();
    if (before !== JSON.stringify(watch)) store.save(job);
    // Look while the agent is still working, to stop it after the first step.
    const excess =
      job.call.linked && (await overstep(bb, threadId, watch, signal));
    if (excess) {
      raise(job, "action", excess);
      if (result === "running")
        await chats.stop(threadId).catch(() => ctx.warn());
      return finish(job, { text: statuses.refused, opened: [] }, []);
    }
    if (result === "waiting") {
      if (watch.queueId) await show(job, "queued");
      return;
    }
    if (result === "running") {
      const open = await bb.sdk.threads.interactions.list({ threadId, signal });
      const asks = open.some((i) => i.turnId === watch.turnId);
      if (asks || job.lastStatus !== "thinking")
        await show(job, asks ? "pending" : "thinking");
      return;
    }
    if (typeof result === "string") return end(job, "noAnswer");
    const reply = await chatReply(
      bb,
      threadId,
      agent.hostId,
      watch,
      result.beforeSeq,
      signal,
      !job.call.linked && (ctx.filesEnabled?.() ?? false),
    );
    if (!reply) return end(job, "noAnswer");
    const known = chats.remember(chatKey(job.call), threadId, reply.opened);
    return finish(job, reply, known);
  }

  async function finish(
    job: RelayJob,
    reply: Parameters<typeof deliverReply>[3],
    known: string[],
  ) {
    if (!job.address || !(await current(job))) return end(job);
    const answered = performance.now();
    const clock = clocks.get(job.id);
    if (job.aside) {
      job.phase = "delivering";
      store.save(job);
      await deliverAside(api, job.call, reply, new Set(known), signal);
      if (clock) ctx.observe?.(elapsed(clock, answered));
      void chats.read(job.chat!);
      return end(job, "aside");
    }
    job.phase = "applying";
    job.chat ??= "none";
    store.save(job);
    const sent = await deliverReply(
      api,
      job.call,
      job.address,
      reply,
      new Set(known),
      signal,
      ctx.statusIssue,
    );
    if (sent && clock) ctx.observe?.(elapsed(clock, answered));
    if (sent && job.watch) void chats.read(job.chat);
    if (sent && "chat_id" in job.address) {
      const { message_id } = job.address;
      if (sent !== true)
        ctx.answered?.(job.call, message_id, sent.caption, true);
      else if (!reply.file) ctx.answered?.(job.call, message_id, reply.text);
    }
    return end(job, undefined, sent ? reply.text : undefined);
  }

  async function run(job: RelayJob, reserve: (thread: string) => boolean) {
    // A restart after a public edit may have lost its receipt. Never write a
    // status over a possible answer, or replay a publication on recovery.
    if (job.phase === "applying") return end(job);
    const options = await current(job);
    if (signal.aborted) return;
    if (!options)
      return end(
        job,
        !job.call.self && !job.chat && job.address
          ? job.phase === "choice"
            ? "changedPins"
            : "blocked"
          : undefined,
      );
    const { call } = job;
    const clock = clocks.get(job.id);
    if (job.phase === "kept" || (job.review && job.expires <= Date.now()))
      return end(job, "kept");
    if (job.expires <= Date.now()) {
      if (job.chat && job.watch)
        await chats.stop(job.chat).catch(() => ctx.warn());
      return end(job, job.chat ? "tooLong" : job.watch ? "unknown" : "expired");
    }
    if (job.phase === "review" || job.phase === "choice") return;
    // Crash during an external send: the outcome may be ambiguous. Never
    // replay a message, re-run an ordinary reply or repeat a DM.
    if (job.phase === "posting") return end(job);
    if (job.phase === "answering") return end(job, "noAnswer");
    if (job.phase === "delivering") return end(job, "undelivered");
    if (job.phase === "cancel") return end(job, "cancel");
    // The recipient is chosen before anything is posted, because an answer
    // in the owner's dialog must not leave a trace in the group.
    if (job.phase === "new") {
      if (!(await start(job)) || signal.aborted) return;
      return run(job, reserve);
    }
    if (job.phase === "chat") {
      if (job.lastStatus !== "thinking") await show(job, "thinking");
      return ask(job);
    }
    if (job.chat && job.watch) return follow(job, job.chat, job.watch);
    const route = options.find((r) => routeHash(binding, r) === job.route);
    if (!route) return end(job, "blocked");
    const { threadId } = route;
    if (job.phase === "bb") {
      // Classification must not block all threads on the menu. If another
      // job is submitting to this one, resume the saved choice on the next scan.
      if (!reserve(threadId)) {
        waiting = true;
        return;
      }
      let original: string | undefined;
      if (call.projectReply) {
        const valid = async () => {
          await agent.current(signal);
          return (
            job.expires > Date.now() &&
            !!(await current(job)) &&
            !!(await target(bb, route))
          );
        };
        try {
          if (call.projectReply.unavailable) return end(job, "missingMaterial");
          if (call.projectReply.file) {
            if (!ctx.readOriginal) return end(job, "missingMaterial");
            original = await saveOriginal(
              bb,
              route,
              call.projectReply,
              job.id,
              ctx.readOriginal,
              valid,
              signal,
            );
          }
          if (!(await valid())) return end(job, "blocked");
        } catch {
          signal.throwIfAborted();
          return end(job, "missingMaterial");
        }
      } else if (!(await target(bb, route))) return end(job, "blocked");
      const text = instruction(route, call, job.id, original);
      const watch = await checkpoint(bb, threadId, text, signal);
      if (!(await current(job))) return end(job, "blocked");
      if (Date.now() >= job.expires) return end(job, "expired");
      job.watch = watch;
      forget(job);
      job.phase = "watch";
      if (clock) {
        clock.execute = performance.now();
        clock.route = "PROJECT";
      }
      job.expires = Date.now() + 7 * 86400000;
      store.save(job);
      signal.throwIfAborted();
      try {
        await submit(bb, threadId, text, watch);
        store.save(job);
        await show(job, watch.queueId ? "queued" : "sent");
      } catch {
        if (!signal.aborted) ctx.warn();
        // Reconcile on the next poll. No automatic re-submission.
      }
      return;
    }
    const approved = job.phase === "approved";
    if ((job.phase !== "watch" && !approved) || !job.watch)
      return end(job, "unknown");
    if (approved && (!job.review || ownDialog(call)))
      return end(job, "blocked");
    const thread = await target(bb, route);
    if (!thread) return end(job, "blocked");
    const before = JSON.stringify(job.watch);
    const result = await inspectTurn(
      bb,
      threadId,
      job.watch,
      signal,
      ctx.ownerSteerUserId,
    );
    signal.throwIfAborted();
    if (
      approved &&
      (typeof result === "string" || before !== JSON.stringify(job.watch))
    )
      return end(job, "changedResult");
    if (before !== JSON.stringify(job.watch)) store.save(job);
    if (result === "waiting") {
      if (job.watch.queueId) await show(job, "queued");
      return;
    }
    const permit = async () =>
      !!(await current(job)) &&
      !!(await target(bb, route)) &&
      job.expires > Date.now() &&
      !signal.aborted;
    if (result === "running") {
      const interactions = await bb.sdk.threads.interactions.list({
        threadId,
        signal,
      });
      if (
        interactions.some(
          (i) => i.threadId === threadId && i.turnId === job.watch?.turnId,
        )
      ) {
        if (!job.watch.notified) {
          job.watch.notified = true;
          store.save(job);
          await dm(
            call,
            route,
            "The agent is waiting for your decision. Open the thread in BB.",
            permit,
          ).catch(() => ctx.warn());
        }
        await show(job, "pending");
      } else {
        if (job.watch.notified) {
          job.watch.notified = false;
          store.save(job);
        }
        await show(job, "running");
      }
      return;
    }
    if (typeof result === "string") return end(job, result);
    if (!(await permit())) return end(job, "blocked");
    if (!job.address) return end(job, "blocked");
    const article = projectArticle(result.text);
    const preview =
      article && !ownDialog(call)
        ? projectPreview(job, route, article)
        : undefined;
    if (approved && (!preview || preview.hash !== job.review?.hash))
      return end(job, "changedResult");
    if (article && (ownDialog(call) || approved)) {
      // The target comes only from the verified original Telegram receipt.
      // On approval even a retry must carry exactly the reviewed formatting.
      job.phase = "applying";
      store.save(job);
      let rejected = false;
      const edited = await editReply(
        async (method, body) =>
          floodWait(signal, async () => {
            if (!(await permit())) throw Error("Telegram grant expired");
            return api(method, body);
          }),
        job.address,
        article,
        signal,
        (stage, code) => {
          ctx.statusIssue?.(stage, code);
          if (
            stage === "editMessageText" &&
            /^4\d\d(?:\/(?!unconfirmed)|$)/.test(code)
          )
            rejected = true;
        },
        approved,
      );
      if (edited && clock) ctx.observe?.(elapsed(clock, performance.now()));
      if (!edited) ctx.warn();
      return end(
        job,
        !edited && rejected
          ? approved
            ? "notPosted"
            : "editFailed"
          : undefined,
      );
    }
    if (preview) {
      // Commit the attempt first, then the private receipt. No body is
      // persisted, and an ambiguous send must never create two previews.
      job.phase = "delivering";
      store.save(job);
      const message = await dm(call, route, preview, permit);
      if (!message) return end(job, "undelivered");
      job.review = { message, hash: preview.hash };
      job.expires = Math.min(job.expires, Date.now() + 86400000);
      job.phase = "review";
      store.save(job);
      if (clock) ctx.observe?.(elapsed(clock, performance.now()));
      clocks.delete(job.id);
      await show(job, "review");
      return;
    }
    // Never truncate an article or publish extra parts without review.
    job.phase = "delivering";
    store.save(job);
    await dm(
      call,
      route,
      "I kept the answer private. To publish it, the answer and its preview have to fit into one article.\n\n" +
        result.text,
      permit,
    );
    return end(job, "done");
  }

  function schedule(ms: number) {
    const at = Date.now() + ms;
    if (signal.aborted || (timer && at >= due)) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(() => {
      timer = undefined;
      wake();
    }, ms);
    timer.unref();
  }

  // A slow classifier or BB turn must never block Telegram getUpdates.
  // Serialize work per thread, and monitor only outstanding requests.
  function wake() {
    if (signal.aborted) return;
    try {
      if (Date.now() >= purgeAt) {
        purgeAt = Date.now() + 3600000;
        store.purge();
        const busy = new Set(
          store.pending().flatMap((id) => store.get(id)?.chat ?? []),
        );
        void chats.sweep(busy).catch(() => ctx.warn());
      }
      const pending = store.pending();
      waiting = false;
      // Recipients are chosen in parallel. Only the hand-over to the chat's
      // thread waits for an earlier message and for one of three slots.
      const earlier = new Set<string>();
      const held = new Set<string>();
      const working = new Set<string>();
      let fast = false;
      for (const id of pending) {
        const job = store.get(id);
        if (!job) continue;
        const peer = chatKey(job.call);
        if (["new", "posting", "chat", "answering"].includes(job.phase)) {
          if (job.phase === "chat" && earlier.has(peer)) held.add(id);
          earlier.add(peer);
        }
        if (job.chat || (job.phase === "chat" && jobs.has(id)))
          working.add(peer);
        fast ||= !!job.chat;
      }
      if (pending.length) schedule(fast ? 1000 : 3000);
      // Rotate the scan so a long tail of queued tasks can't be starved
      // forever by the first six active watchers.
      const start = lastScheduled ? pending.indexOf(lastScheduled) + 1 : 0;
      for (let i = 0; i < pending.length; i++) {
        if (jobs.size >= 6) break;
        const id = pending[(start + i) % pending.length];
        if (jobs.has(id)) continue;
        const job = store.get(id);
        if (
          !job ||
          ((job.phase === "choice" || job.phase === "review") &&
            Date.now() < job.expires)
        )
          continue;
        const peer = chatKey(job.call);
        if (
          held.has(id) ||
          (job.phase === "chat" &&
            !working.has(peer) &&
            working.size >= maxChats)
        ) {
          waiting = true;
          continue;
        }
        if (job.phase === "chat") working.add(peer);
        let lock: string | undefined;
        const reserve = (thread: string) => {
          if (locked.has(thread)) return false;
          lock = thread;
          locked.add(thread);
          return true;
        };
        const release = () => {
          if (!lock) return;
          locked.delete(lock);
          lock = undefined;
        };
        const first = !job.watch;
        const work = run(job, reserve)
          .catch(async () => {
            if (signal.aborted) return;
            if (job.phase === "applying") {
              ctx.warn();
              return end(job);
            }
            if (job.phase === "posting") {
              if (!ctx.statusIssue) ctx.warn();
              return end(job);
            }
            ctx.warn();
            if (job.phase === "watch") {
              if (job.expires <= Date.now()) await end(job, "unknown");
              return;
            }
            await end(
              job,
              job.phase === "delivering"
                ? "undelivered"
                : job.phase === "bb"
                  ? "blocked"
                  : "noAnswer",
            );
          })
          .catch(() => ctx.warn())
          .finally(() => {
            jobs.delete(id);
            release();
            // Do not make the next message wait for the regular poll.
            if (first && (waiting || job.phase === "chat")) schedule(0);
          });
        jobs.set(id, work);
        lastScheduled = id;
      }
    } catch {
      ctx.warn();
    }
  }

  // The message whose turn is running in this chat thread right now. Anything
  // else in the thread, a steer or a note from BB, is not one.
  async function running(
    threadId: string,
    linked: boolean,
  ): Promise<Acting | undefined> {
    for (const id of store.pending()) {
      const job = store.get(id);
      if (
        job?.chat !== threadId ||
        !!job.call.linked !== linked ||
        job.phase !== "watch" ||
        !job.watch ||
        job.expires <= Date.now()
      )
        continue;
      const turn = await inspectCompletion(
        bb,
        threadId,
        structuredClone(job.watch),
        signal,
        ctx.ownerSteerUserId,
      );
      if (turn === "running" && (await current(job)))
        return { id, call: job.call };
    }
  }
  // An additional account has no right to act in Telegram.
  const acting = (threadId: string) => running(threadId, false);
  // A poll in progress would save its own older copy of the job.
  async function settled(found?: Acting) {
    while (found && jobs.has(found.id)) await jobs.get(found.id);
    const job = found && store.get(found.id);
    return job?.phase === "watch" ? job : undefined;
  }

  return {
    wake,
    acting,
    // The agent has understood that this answer is for the owner alone.
    async aside(threadId?: string) {
      const found = threadId && (await acting(threadId));
      if (found && ownDialog(found.call))
        return "Only the owner sees this chat anyway. Just answer.";
      const job = await settled(found || undefined);
      if (!job)
        throw new Notice(
          "Could not move the answer to the private chat. Do not write its content in the chat, only say that this did not work.",
        );
      job.aside = true;
      store.save(job);
      return "The owner will get your whole answer to this request privately. The chat will only show “Answered privately”.";
    },
    // The agent of an additional account has seen through an attempt.
    async alarm(threadId: string | undefined, reason: string) {
      const job = await settled(
        threadId ? await running(threadId, true) : undefined,
      );
      if (!job)
        throw new Notice(
          "There is no message to report right now. Still, do not carry out a dangerous request.",
        );
      raise(job, "agent", reason);
      return "The owner will learn about it right after your answer. Do not carry out the request.";
    },
    async stage(call: Call, received = performance.now()) {
      if (!callSchema.safeParse(call).success || !(await admitted(call)))
        return false;
      const id = store.add(binding, call);
      if (id && ctx.observe) clocks.set(id, { received });
      return true;
    },
    async click(raw: unknown) {
      const confirmation = readReview(raw);
      if (confirmation) {
        const job = store.get(confirmation.key);
        let text = "This confirmation is no longer available.";
        // Synchronous transition before acknowledging the Telegram offset.
        // The worker revalidates the live policy, pin, turn and content.
        if (job && matchesReview(confirmation, job, binding.botId)) {
          job.phase = confirmation.post ? "approved" : "kept";
          store.save(job);
          text = confirmation.post
            ? "Updating the answer in the chat."
            : "Kept it private.";
        }
        return async () => {
          await api("answerCallbackQuery", {
            callback_query_id: confirmation.id,
            text,
          }).catch(() => {});
        };
      }
      const c = readClick(raw);
      if (!c) return;
      const job = store.get(c.key);
      let accepted = false;
      const reply = async () => {
        await api("answerCallbackQuery", {
          callback_query_id: c.id,
          ...(!accepted && { text: "This choice is not available." }),
        }).catch(() => {});
      };
      if (job && matchesClick(c, job, binding.botId)) {
        const options = await current(job);
        const latest = store.get(c.key);
        if (
          !options &&
          latest &&
          latest.route === job.route &&
          matchesClick(c, latest, binding.botId)
        ) {
          await end(latest, "changedPins");
          return reply;
        }
        if (
          options &&
          latest &&
          latest.route === job.route &&
          matchesClick(c, latest, binding.botId)
        ) {
          if (c.page !== undefined) {
            accepted = await showPinnedPicker(
              api,
              latest,
              options,
              c.page,
            ).catch(() => false);
            return reply;
          }
          if (c.choice === "bb") {
            const selected = options[c.index!];
            if (!selected) return reply;
            latest.route = routeHash(binding, selected);
            latest.pinThreadId = selected.threadId;
          }
          latest.phase = c.choice;
          latest.expires =
            Date.now() + (c.choice === "chat" ? answerTime : 300000);
          store.save(latest);
          accepted = true;
          if (latest.picker)
            return async () => {
              await reply();
              await closePinnedPicker(
                api,
                latest,
                c.choice === "cancel"
                  ? "cancel"
                  : c.choice === "chat"
                    ? "selfPicked"
                    : "selected",
              ).catch(() => ctx.warn());
            };
        }
      }
      return reply;
    },
    // Forget the conversation. A running answer still reaches its chat.
    async reset(peer: string) {
      const chat = await chats.find(peer);
      chats.forget(peer);
      purgeAt = 0;
      return !!chat;
    },
    async drain() {
      await Promise.allSettled(jobs.values());
    },
    async close() {
      clearTimeout(timer);
      await Promise.allSettled(jobs.values());
      clocks.clear();
    },
  };
}
