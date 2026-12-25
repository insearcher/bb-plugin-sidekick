import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { plainLetters } from "./telegram-format.ts";
import type { Route } from "./telegram-routes.ts";

// The owner's pins in BB are the whole list of possible recipients. Never use
// titleFallback: it can contain the start of a conversation. Stable ordering
// matters because buttons refer to positions.
export async function pinnedThreads(
  bb: BbPluginApi,
  signal: AbortSignal,
  threadId?: string,
): Promise<Route[]> {
  const targets = new Map<string, Route>();
  const limit = 200;
  for (let offset = 0; ; offset += limit) {
    signal.throwIfAborted();
    const rows = await bb.sdk.threads.list({
      archived: false,
      includeHidden: false,
      hasParent: false,
      ...(threadId && { threadIds: [threadId] }),
      offset,
      limit,
      signal,
    });
    for (const t of rows) {
      if (
        (threadId && threadId !== t.id) ||
        t.pinnedAt == null ||
        t.parentThreadId ||
        t.lifecycleOwnerThreadId ||
        t.originPluginId ||
        t.archivedAt != null ||
        t.deletedAt != null ||
        t.visibility !== "visible" ||
        !t.environmentId ||
        !t.environmentHostId ||
        t.workEnvironmentIds.some((id) => id !== t.environmentId)
      )
        continue;
      const label =
        (t.title ?? "").replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ").trim() ||
        "Untitled";
      targets.set(t.id, {
        label,
        name: Array.from(label).slice(0, 55).join(""),
        threadId: t.id,
        projectId: t.projectId,
        environmentId: t.environmentId,
        hostId: t.environmentHostId,
        pin: { at: t.pinnedAt, provider: t.providerId, title: t.title ?? "" },
      });
    }
    if (rows.length < limit || threadId) break;
  }
  return [...targets.values()].sort(
    (a, b) => b.pin.at - a.pin.at || a.threadId.localeCompare(b.threadId),
  );
}

const words = (value: string) =>
  plainLetters(value)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

// Many languages inflect names, so a request has another ending than the title.
// Words are close when they share a beginning and differ in the last two letters.
function close(a: string, b: string) {
  if (a === b) return true;
  if (!/^\p{L}+$/u.test(a + b)) return false;
  let same = 0;
  while (same < a.length && a[same] === b[same]) same++;
  const [short, long] = [a.length, b.length].sort((x, y) => x - y);
  return same >= Math.max(3, Math.min(4, short)) && long - same <= 2;
}
const inflected = (a: string, b: string) => {
  const [left, right] = [a.split(" "), b.split(" ")];
  return (
    left.length === right.length && left.every((w, i) => close(w, right[i]))
  );
};

// The model selects a single literal span. Only BB knows which threads exist.
export function addressed(address: string, options: Route[]) {
  const full = words(address);
  if (!full || full === "bb") return;
  const find = (name: string, same: (a: string, b: string) => boolean) =>
    options.filter(({ pin, name: button }) =>
      [pin.title, pin.title.split(" · ")[0], button].some((label) =>
        same(words(label), name),
      ),
    );
  // "BB Design" is the thread Design in BB, unless a title starts with BB too.
  // An exact name goes first, and two candidates always mean a question.
  for (const name of [full, full.replace(/^bb /u, "")])
    for (const same of [Object.is, inflected]) {
      const matches = find(name, same);
      if (matches.length) return matches.length === 1 ? matches[0] : undefined;
    }
}
