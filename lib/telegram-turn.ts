import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Place } from "./telegram-connection.ts";
import { digest, type Route } from "./telegram-routes.ts";
import {
  own,
  type Decisions,
  type Direction,
  type Threats,
} from "./telegram-decisions.ts";
import { ownerRequest, type Requested } from "./bb-requests.ts";

const quotedQuestion = (title: string) =>
  title
    .split("\n")
    .map((line) => (line ? "> " + line : ">"))
    .join("\n");

async function answeredQuestion(
  bb: BbPluginApi,
  request: Requested,
  afterSeq: number,
  text: string,
  signal: AbortSignal,
) {
  // Codex sends the selected answer as an auto input after closing its
  // async-question card. An auto input by itself is not a trusted steer.
  const { threadId } = request;
  const [closed, opened] = await bb.sdk.threads.events.list({
    threadId,
    signal,
    afterSeq,
    beforeSeq: request.seq,
    types: ["system/interaction/lifecycle"],
    order: "desc",
    limit: 2,
  });
  return verifiedQuestion(request, afterSeq, text, opened, closed);
}

type Event = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>
>[number];

function verifiedQuestion(
  request: Requested,
  afterSeq: number,
  text: string,
  opened: Event,
  closed: Event,
) {
  const { threadId } = request;
  if (
    closed?.type !== "system/interaction/lifecycle" ||
    opened?.type !== "system/interaction/lifecycle" ||
    closed.threadId !== threadId ||
    opened.threadId !== threadId ||
    opened.seq <= afterSeq ||
    closed.seq <= opened.seq ||
    closed.seq >= request.seq
  )
    return false;
  const question = opened.data.interaction;
  const answer = closed.data.interaction;
  if (
    question.payload.kind !== "plugin" ||
    !answer.resolution ||
    !("kind" in answer.resolution)
  )
    return false;
  const title = question.payload.title.trim();
  // For a batch Codex stores "2 questions" instead of the question titles.
  const count = /^([1-9]\d*) questions$/.exec(title);
  const replies = text.split(/\n\n(?=> )/u);
  const prefix = title.replace(/…$/, "");
  const matches = count
    ? replies.length === Number(count[1]) &&
      replies.every((s) => /^> \S[\s\S]*?\n\n\S/u.test(s))
    : !!prefix &&
      text.startsWith(quotedQuestion(prefix)) &&
      /\n\n\S/u.test(text);
  return (
    matches &&
    !!question.id &&
    question.id === answer.id &&
    question.status === "pending" &&
    answer.status === "resolved" &&
    answer.resolution.kind === "plugin_submitted" &&
    [question, answer].every(
      ({ origin, payload }) =>
        origin.kind === "plugin" &&
        origin.pluginId === "provider-codex" &&
        origin.rendererId === "async-question" &&
        payload.kind === "plugin" &&
        payload.title.trim() === title,
    )
  );
}

// A user can submit several corrections before BB acknowledges the first.
// Verify each request as it arrives, keeping only the outstanding request IDs
// across polls. Never accept a second Telegram task as a clarification.
async function ownerSteer(
  bb: BbPluginApi,
  threadId: string,
  watch: Watch,
  request: Requested,
  userId: string,
  signal: AbortSignal,
) {
  if (
    !watch.accepted ||
    !watch.turnId ||
    !request.data.requestId ||
    request.threadId !== threadId ||
    request.seq <= watch.accepted ||
    (request.data.target?.kind !== "steer" &&
      request.data.target?.kind !== "auto") ||
    request.data.target.expectedTurnId !== watch.turnId ||
    !ownerRequest(request, userId)
  )
    return false;
  const { input, inputGroups } = request.data;
  if (request.data.target.kind === "steer") {
    if (
      request.data.originPluginId ||
      !input.length ||
      input.some((part) => part.visibility === "agent-only")
    )
      return false;
    const texts = input.filter((part) => part.type === "text");
    // Attachments or a BB mention supplied by the owner are part of the
    // same steer. A combined set of independent instructions is not.
    if (texts.length > 1 || (texts.length === 1 && !texts[0].text.trim()))
      return false;
    const group = inputGroups?.[0];
    return !group || isDeepStrictEqual(group, input);
  }
  const part = input[0];
  if (
    input.length !== 1 ||
    part.type !== "text" ||
    part.visibility === "agent-only" ||
    !part.text.trim() ||
    part.mentions.length
  )
    return false;
  const group = inputGroups?.[0];
  if (
    group &&
    (group.length !== 1 ||
      group[0].type !== "text" ||
      group[0].text !== part.text)
  )
    return false;
  return (
    request.data.originPluginId === "provider-codex" &&
    request.data.source === "tell" &&
    (await answeredQuestion(bb, request, watch.accepted, part.text, signal))
  );
}

// A thread name is presentation only. Moving, archiving or replacing a target
// must not silently delegate the next request to a different project or host.
export async function target(bb: BbPluginApi, route: Route) {
  const thread = await bb.sdk.threads.get({ threadId: route.threadId });
  if (
    thread.id !== route.threadId ||
    thread.archivedAt != null ||
    thread.deletedAt != null ||
    thread.visibility !== "visible" ||
    thread.projectId !== route.projectId ||
    thread.environmentId !== route.environmentId ||
    thread.originPluginId ||
    thread.parentThreadId ||
    thread.lifecycleOwnerThreadId ||
    thread.pinnedAt !== route.pin.at ||
    thread.providerId !== route.pin.provider ||
    (thread.title ?? "") !== route.pin.title ||
    thread.workEnvironmentIds.some((id) => id !== route.environmentId)
  )
    return;
  const env = await bb.sdk.environments.get({
    environmentId: route.environmentId,
  });
  if (
    env.id !== route.environmentId ||
    env.projectId !== route.projectId ||
    env.hostId !== route.hostId
  )
    return;
  return thread;
}

export const watchSchema = z.strictObject({
  cursor: z.int().nonnegative(),
  inputHash: z.string().regex(/^[0-9a-f]{64}$/),
  queueId: z.string().optional(),
  missingSince: z.int().optional(),
  requestId: z.string().optional(),
  turnId: z.string().optional(),
  accepted: z.int().optional(),
  pendingSteers: z.array(z.string().min(1)).optional(),
  notified: z.boolean().optional(),
  images: z.int().positive().optional(),
});
export type Watch = z.infer<typeof watchSchema>;
type TurnStatus =
  "waiting" | "running" | "failed" | "cancelled" | "unknown" | "mixed";
type Outcome = TurnStatus | "empty" | { text: string };

export async function checkpoint(
  bb: BbPluginApi,
  threadId: string,
  text: string,
  signal: AbortSignal,
): Promise<Watch> {
  const rows = await bb.sdk.threads.events.list({
    threadId,
    signal,
    order: "desc",
    limit: 1,
    types: ["turn/completed", "turn/started", "turn/input/accepted"],
  });
  return { cursor: rows[0]?.seq ?? 0, inputHash: digest(text) };
}

export function turnInput(text: string, images: readonly string[] = []) {
  return [
    { type: "text" as const, mentions: [], text },
    ...images.map((url) => ({ type: "image" as const, url })),
  ];
}

// The SDK may throw *after* accepting a request. Call only once, after
// persisting the checkpoint. A lost receipt is recovered from the event log.
export async function submit(
  bb: BbPluginApi,
  threadId: string,
  text: string,
  watch: Watch,
  images?: readonly string[],
) {
  const sent = await bb.sdk.threads.send({
    threadId,
    mode: "queue-if-active",
    originPluginId: bb.pluginId,
    input: turnInput(text, images),
  });
  if (sent.delivery === "queued") watch.queueId = sent.queuedMessage.id;
  else if (sent.messageSequence != null)
    watch.cursor = Math.max(watch.cursor, sent.messageSequence - 1);
}

export type CompletedItem = Extract<
  Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>[number],
  { type: "item/completed" }
>["data"]["item"];

export async function answer(
  bb: BbPluginApi,
  threadId: string,
  watch: Watch,
  beforeSeq: number,
  signal: AbortSignal,
  observe?: (item: CompletedItem) => void,
): Promise<{ text: string } | "empty"> {
  let final: { text: string } | "empty" | undefined;
  // Read only root agent messages within the exact accepted turn. Neither
  // thread.idle.lastAssistantText nor threads.output identifies the request.
  for (;;) {
    const rows = await bb.sdk.threads.events.list({
      threadId,
      signal,
      types: ["item/completed"],
      afterSeq: watch.accepted,
      beforeSeq,
      limit: 50,
      order: "desc",
    });
    for (const row of rows) {
      if (
        row.type !== "item/completed" ||
        row.threadId !== threadId ||
        row.seq <= watch.accepted! ||
        row.seq >= beforeSeq ||
        row.scope.kind !== "turn" ||
        row.scope.turnId !== watch.turnId
      )
        continue;
      const item = row.data.item;
      observe?.(item);
      if (final || item.parentToolCallId) continue;
      if (item.type === "agentMessage") {
        if (item.presentation?.suppress) continue;
        final = item.text.trim() ? { text: item.text } : "empty";
      } else if (
        !["reasoning", "plan", "planSteps", "contextCompaction"].includes(
          item.type,
        )
      ) {
        // With no final after a tool, the previous message is only progress.
        final = "empty";
      }
      if (final && !observe) return final;
    }
    const last = rows.at(-1);
    if (!last || rows.length < 50 || last.seq >= beforeSeq)
      return final ?? "empty";
    beforeSeq = last.seq;
  }
}

// An additional account may only have its question answered. Reading a page is
// fine, anything else the agent does is a fact no persuasion can hide: a
// command, a file, a connected service, or a request to leave the sandbox.
const harmless = [
  "userMessage",
  "agentMessage",
  "reasoning",
  "plan",
  "planSteps",
  "contextCompaction",
  "webSearch",
  "webFetch",
  "imageGeneration",
];
// "wait" only waits for a call that has its own event.
const harmlessTools = ["sidekick_alarm", "wait"];
const files = ["fileRead", "fileChange", "imageView", "search"];
function excess(item: CompletedItem) {
  if (harmless.includes(item.type)) return;
  if (item.type === "commandExecution")
    return "the agent ran the command “" + item.command + "”";
  if (item.type === "toolCall")
    return harmlessTools.includes(item.tool)
      ? undefined
      : "the agent called the tool “" + item.tool + "”";
  return files.includes(item.type)
    ? "the agent accessed files on the machine"
    : "the agent went beyond questions and search (" + item.type + ")";
}
export async function overstep(
  bb: BbPluginApi,
  threadId: string,
  watch: Watch,
  signal: AbortSignal,
) {
  if (watch.accepted === undefined) return;
  let afterSeq: number | undefined = watch.accepted;
  while (afterSeq !== undefined) {
    const rows: Event[] = await bb.sdk.threads.events.list({
      threadId,
      signal,
      types: ["item/started", "item/completed"],
      afterSeq,
      limit: 100,
      order: "asc",
    });
    for (const row of rows) {
      if (
        (row.type !== "item/started" && row.type !== "item/completed") ||
        row.scope.kind !== "turn" ||
        row.scope.turnId !== watch.turnId
      )
        continue;
      const found = excess(row.data.item);
      if (found) return found;
    }
    afterSeq = rows.length === 100 ? rows[99].seq : undefined;
  }
  const open = await bb.sdk.threads.interactions.list({ threadId, signal });
  if (
    open.some((i) => i.turnId === watch.turnId && i.payload.kind === "approval")
  )
    return "the agent asked for permission to leave the sandbox";
}

// Match the original user input, then the BB request id, then its acknowledged
// provider turn. This also covers queued delivery with no messageSequence.
export async function inspectCompletion(
  bb: BbPluginApi,
  threadId: string,
  watch: Watch,
  signal: AbortSignal,
  ownerSteerUserId?: string,
): Promise<TurnStatus | { beforeSeq: number }> {
  // Only a chat thread receives inline images. Their number is enough to
  // recognize the request after a restart, when the bytes are gone.
  const exactInput = (input: readonly { type: string; text?: string }[]) =>
    input.length === (watch.images ?? 0) + 1 &&
    input[0].type === "text" &&
    digest(input[0].text ?? "") === watch.inputHash &&
    input.slice(1).every((part) => part.type === "image");
  for (;;) {
    const rows = await bb.sdk.threads.events.list({
      threadId,
      signal,
      afterSeq: watch.cursor,
      limit: 100,
      order: "asc",
      types: [
        "client/turn/requested",
        "client/turn/rejected",
        "turn/input/accepted",
        "turn/completed",
      ],
    });
    const start = watch.cursor;
    for (const row of rows) {
      if (row.threadId !== threadId || row.seq <= watch.cursor) continue;
      if (row.type === "client/turn/requested") {
        const { input, inputGroups, requestId, originPluginId } = row.data;
        const matches = (x: (typeof input)[number]) =>
          x.type === "text" && digest(x.text) === watch.inputHash;
        if (
          (!originPluginId || originPluginId === bb.pluginId) &&
          (input.some(matches) ||
            inputGroups?.some((group) => group.some(matches)))
        ) {
          if (
            !exactInput(input) ||
            (inputGroups?.length ?? 0) > 1 ||
            (inputGroups?.length === 1 && !exactInput(inputGroups[0])) ||
            (watch.requestId && watch.requestId !== requestId)
          )
            return "mixed";
          watch.requestId = requestId;
        } else if (
          ownerSteerUserId &&
          watch.turnId &&
          (await ownerSteer(bb, threadId, watch, row, ownerSteerUserId, signal))
        ) {
          const pending = (watch.pendingSteers ??= []);
          if (pending.includes(requestId)) return "mixed";
          pending.push(requestId);
        }
      } else if (row.type === "client/turn/rejected") {
        if (row.data.requestId === watch.requestId) return "failed";
        if (watch.pendingSteers?.includes(row.data.requestId)) return "mixed";
      } else if (row.scope.kind === "turn") {
        if (row.type === "turn/input/accepted") {
          if (watch.requestId && row.data.clientRequestId === watch.requestId) {
            if (watch.turnId && watch.turnId !== row.scope.turnId)
              return "mixed";
            watch.turnId = row.scope.turnId;
            watch.accepted = row.seq;
          } else if (row.scope.turnId === watch.turnId) {
            const id = row.data.clientRequestId;
            if (!ownerSteerUserId || !id || !watch.pendingSteers?.includes(id))
              return "mixed";
            watch.pendingSteers = watch.pendingSteers.filter(
              (pending) => pending !== id,
            );
            if (!watch.pendingSteers.length) delete watch.pendingSteers;
            // A draft from before a clarification cannot be the final result.
            watch.accepted = row.seq;
          }
        } else if (
          row.type === "turn/completed" &&
          row.scope.turnId === watch.turnId &&
          watch.accepted
        ) {
          if (row.data.status !== "completed")
            return row.data.status === "interrupted" ? "cancelled" : "failed";
          if (watch.pendingSteers?.length) return "mixed";
          return { beforeSeq: row.seq };
        }
      }
      watch.cursor = row.seq;
    }
    if (rows.length < 100 || start === watch.cursor) break;
  }
  if (watch.turnId) return "running";
  if (!watch.requestId) {
    const queued = await bb.sdk.threads.queuedMessages.list({
      threadId,
      signal,
    });
    const entry = queued.find((e) =>
      watch.queueId
        ? e.id === watch.queueId
        : e.content.some(
            (x) => x.type === "text" && digest(x.text) === watch.inputHash,
          ),
    );
    if (entry) {
      if (!exactInput(entry.content)) return "mixed";
      watch.queueId = entry.id;
      if (entry.state === "failed_exhausted") return "failed";
      watch.missingSince = undefined;
    } else {
      // The queue row can disappear slightly before the turn event commits.
      watch.missingSince ??= Date.now();
      if (Date.now() - watch.missingSince >= 30000)
        return watch.queueId ? "cancelled" : "unknown";
    }
  }
  return "waiting";
}

// Project relays only need the final text. Chat threads also collect the
// opened pages and generated media during the same read.
export async function inspectTurn(
  bb: BbPluginApi,
  threadId: string,
  watch: Watch,
  signal: AbortSignal,
  ownerSteerUserId?: string,
): Promise<Outcome> {
  const result = await inspectCompletion(
    bb,
    threadId,
    watch,
    signal,
    ownerSteerUserId,
  );
  return typeof result === "object"
    ? answer(bb, threadId, watch, result.beforeSeq, signal)
    : result;
}

export type TelegramAgent = ReturnType<typeof telegramAgent>;

// The permanent thread owns every chat thread. Decisions only pick
// a recipient. A missing or failed choice always means the bot answers.
export function telegramAgent(
  place: Place,
  current: (signal: AbortSignal) => Promise<void>,
  lifetime: AbortSignal,
  decide?: Decisions,
  suspect?: Threats,
) {
  return {
    ...place,
    current,
    // Why a message of an additional account looks like an attack, if it does.
    async suspect(text: string, signal: AbortSignal) {
      return suspect?.(text, AbortSignal.any([signal, lifetime]));
    },
    async plan(text: string, signal: AbortSignal): Promise<Direction> {
      const active = AbortSignal.any([signal, lifetime]);
      active.throwIfAborted();
      const choice = (await decide?.(text, active)) ?? own;
      await current(active);
      active.throwIfAborted();
      return choice;
    },
  };
}
