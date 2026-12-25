import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { Notice } from "../messages.ts";
import { chatThread } from "./bb-requests.ts";
import { literalArticle } from "./telegram-format.ts";
import {
  materialArticles,
  type Article,
  type MaterialFormat,
} from "./telegram-articles.ts";

// Any thread of this BB may prepare a material. It only ever goes to the
// owner's own dialog with the bot. CLI arguments never select a host, another
// thread or a Telegram chat.
export async function draftSource(
  bb: BbPluginApi,
  threadId: string,
  projectId: string | undefined,
) {
  const denied = new Notice(
    "This BB thread cannot send material to the owner.",
  );
  const thread = await bb.sdk.threads.get({ threadId });
  if (
    thread.id !== threadId ||
    chatThread(bb, thread.originPluginId, thread.parentThreadId) ||
    thread.deletedAt ||
    !thread.projectId ||
    (projectId && projectId !== thread.projectId)
  )
    throw denied;
  // Server-side providers have no environment. They can supply text directly
  // but must never fall back to reading the BB server's filesystem.
  if (!thread.environmentId) return { thread, hostId: undefined };
  const { hostId, projectId: owner } = await bb.sdk.environments.get({
    environmentId: thread.environmentId,
  });
  if (!hostId || owner !== thread.projectId) throw denied;
  return { thread, hostId };
}

export async function draftFile(
  bb: BbPluginApi,
  threadId: string,
  threadHost: string | undefined,
  name: string,
  signal?: AbortSignal,
) {
  // A basename in the invoking thread's storage, never an arbitrary path on
  // the server. Pass rootPath to the SDK to confine symlink resolution too.
  if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_ .-]*\.(md|txt)$/iu.test(name))
    throw new Notice(
      "Give the name of a .md or .txt file in BB_THREAD_STORAGE without a path.",
    );
  if (!threadHost)
    throw new Notice(
      "This thread has no machine. Pass the finished text directly with sidekick_draft.",
    );
  const { hostId, storageRootPath } = await bb.sdk.threads.storageLocation({
    threadId,
  });
  if (hostId !== threadHost || !storageRootPath)
    throw new Notice("The storage is not on the machine of this thread.");
  const file = await bb.sdk.files.read({
    hostId,
    rootPath: storageRootPath,
    path: join(storageRootPath, name),
    signal,
  });
  if (
    file.contentEncoding !== "utf8" ||
    Buffer.byteLength(file.content) !== file.sizeBytes
  )
    throw new Notice("A complete text file in UTF-8 is needed.");
  return file.content;
}

export function draftHeader(label: string) {
  const title = label.trim();
  if (
    !title ||
    title.length > 255 ||
    /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(title)
  )
    throw new Notice("Give the recipient in one line of up to 255 characters.");
  return literalArticle("This is for " + title + ".");
}

export function prepareDraft(
  label: string,
  value: string,
  format: MaterialFormat = "article",
) {
  const header = draftHeader(label);
  if (!value.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(value))
    throw new Notice(
      "The text must not be empty or contain control characters.",
    );
  return {
    header,
    parts: materialArticles(value, format),
  };
}

type Draft = ReturnType<typeof prepareDraft>;
type Api = (method: string, body: Record<string, unknown>) => Promise<unknown>;
const receipt = z.object({
  message_id: z.int().positive(),
  chat: z.object({ id: z.int().positive(), type: z.literal("private") }),
  has_protected_content: z.boolean().optional(),
});

// The only address is the primary DM of the already verified, running bot.
// Serialize a whole set so two simultaneous BB requests cannot mix their labels.
export function ownerDrafts(ownerId: number, api: Api, lifetime: AbortSignal) {
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0)
    throw Error("Invalid owner");
  let tail = Promise.resolve();
  let nextSend = 0;
  return (draft: Draft, signal?: AbortSignal) => {
    const active = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
    const work = tail.then(async () => {
      let delivered = 0;
      const send = async (rich_message: Article, header = false) => {
        active.throwIfAborted();
        // Telegram recommends at most one message per second in one chat.
        // Pace the whole queue, including boundaries between two drafts.
        const delay = Math.ceil(nextSend - performance.now());
        if (delay > 0) await sleep(delay, undefined, { signal: active });
        active.throwIfAborted();
        nextSend = performance.now() + 1000;
        const sent = receipt.parse(
          await api("sendRichMessage", {
            chat_id: ownerId,
            ...(header && { protect_content: true }),
            rich_message,
          }),
        );
        if (sent.chat.id !== ownerId) throw Error("Unexpected chat");
        if (!header && sent.has_protected_content)
          throw new Notice(
            "Telegram does not allow forwarding in this dialog. Check the content protection of your chat with the bot.",
          );
      };
      try {
        await send(draft.header, true);
        for (const part of draft.parts) {
          await send(part);
          delivered++;
        }
        return delivered;
      } catch (error) {
        if (error instanceof Notice) throw error;
        throw new Notice(
          "Could not confirm the delivery. Confirmed parts of the material: " +
            delivered +
            " of " +
            draft.parts.length +
            ". Check your chat with the bot before you repeat it.",
        );
      }
    });
    tail = work.then(
      () => {},
      () => {},
    );
    return work;
  };
}
