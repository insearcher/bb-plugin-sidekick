import { articles, guestExcerpt, type Article } from "./telegram-articles.ts";
import type { ChatReply } from "./telegram-chats.ts";
import { confirmedUpload, fileMedia } from "./telegram-file.ts";
import { articleText } from "./telegram-format.ts";
import {
  BotError,
  directMessages,
  editReply,
  floodWait,
  replyTarget,
  type Api,
  type StatusIssue,
} from "./telegram-relay-messages.ts";
import type { Address } from "./telegram-relay-store.ts";
import type { Call } from "./telegram-routes.ts";

// Telegram limits a caption to 1024 visible characters.
export const captionLimit = 1024;

export const plainText = (pages: Article[]) =>
  pages
    .flatMap((page) => page.blocks.map(articleText))
    .filter(Boolean)
    .join("\n\n");

// The file itself goes to the owner's own dialog, never to the identifier of
// the other chat.
const ownerFile = (
  api: Api,
  { actor }: Call,
  { media: { type }, result }: ReturnType<typeof fileMedia>,
) =>
  api(type === "photo" ? "sendPhoto" : "sendDocument", {
    chat_id: actor,
    result,
  })
    .then((receipt) => confirmedUpload(receipt, type, actor))
    .catch(() => false);

// The whole answer for the owner alone. The caller tells the chat about it.
// A lost receipt stops the delivery, nothing is repeated.
export async function deliverAside(
  api: Api,
  call: Call,
  { text, file }: ChatReply,
  known: ReadonlySet<string>,
  signal: AbortSignal,
) {
  const sent = !file || (await ownerFile(api, call, fileMedia(file)));
  if (!sent)
    text = (text + "\n\nCould not confirm that the file was sent.").trim();
  const dm = directMessages(api, call.actor, signal);
  for (const rich_message of text ? articles(text, known) : []) {
    signal.throwIfAborted();
    await dm("sendRichMessage", { protect_content: true, rich_message });
  }
}

// Replace the confirmed placeholder with the answer. Every send happens once.
// After a lost receipt nothing is repeated and nothing is overwritten. The
// caption of a delivered file is returned, because it is edited differently.
export async function deliverReply(
  send: Api,
  call: Call,
  address: Address,
  reply: ChatReply,
  known: ReadonlySet<string>,
  signal: AbortSignal,
  issue?: StatusIssue,
): Promise<boolean | { caption: string }> {
  const api: Api = (method, body) => {
    signal.throwIfAborted();
    return send(method, body);
  };
  let { text } = reply;
  let pages: Article[];
  try {
    pages = text ? articles(text, known) : [];
  } catch (error) {
    issue?.("renderReply", "failed");
    throw error;
  }
  const more = async (parts: Article[]) => {
    const target = replyTarget(call, true);
    if ("guest" in target) return;
    for (const rich_message of parts)
      await floodWait(signal, () =>
        api("sendRichMessage", { ...target, rich_message }),
      );
  };
  if (reply.file) {
    const media = fileMedia(reply.file);
    const { type } = media.media;
    const label = type === "photo" ? "picture" : "file";
    if ("inline_message_id" in address) {
      // A guest answer is a single inline text.
      const sent = await ownerFile(api, call, media);
      signal.throwIfAborted();
      const note = sent
        ? "Sent the " + label + " privately."
        : "Could not confirm the delivery. Check the private chat.";
      pages = articles([text, note].filter(Boolean).join("\n\n"), known);
    } else {
      const caption = plainText(pages);
      const short = Array.from(caption).length <= captionLimit;
      try {
        const receipt = await api("editMessageMedia", {
          ...address,
          result: media.result,
          media: { ...media.media, ...(caption && short && { caption }) },
        });
        if (
          !confirmedUpload(receipt, type, address.chat_id, address.message_id)
        )
          return false;
        if (!short) await more(pages);
        return { caption: short ? caption : "" };
      } catch (error) {
        signal.throwIfAborted();
        // The edit may have succeeded without a receipt.
        if (!(error instanceof BotError) || !error.code || error.code >= 500)
          throw error;
        text += "\n\nTelegram did not accept the " + label + ".";
        pages = articles(text.trim(), known);
      }
    }
  }
  if ("inline_message_id" in address && pages.length > 1)
    pages = [guestExcerpt(pages[0], pages[1])];
  const [first, ...rest] = pages;
  if (!(await editReply(api, address, first, signal, issue))) return false;
  await more(rest);
  return true;
}
