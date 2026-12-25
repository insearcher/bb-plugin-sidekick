import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Event = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>
>[number];
export type Requested = Extract<Event, { type: "client/turn/requested" }>;

// The owner's own message in a BB thread, not one of an agent or of BB itself.
export function ownerRequest(r: Requested, userId: string) {
  return (
    r.data.initiator === "user" &&
    r.data.senderUserId === userId &&
    !r.data.senderThreadId &&
    // BB uses "unlabeled" for ordinary direct sends and steers.
    (r.data.systemMessageKind === undefined ||
      r.data.systemMessageKind === "unlabeled") &&
    r.data.systemMessageSubject == null &&
    !r.data.retryOfRequestId &&
    !r.data.retryAttempt &&
    (r.data.inputGroups?.length ?? 0) <= 1
  );
}

// A thread of one Telegram chat, created by this plugin.
export const chatThread = (
  bb: BbPluginApi,
  origin: string | null | undefined,
  parent: string | null | undefined,
) => !!parent && origin === bb.pluginId;
