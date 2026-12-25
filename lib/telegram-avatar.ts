import { createHash } from "node:crypto";
import { isAbsolute, join, relative } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Notice, Unsure } from "../messages.ts";
import { photoLimit } from "./file-types.ts";
import { generatedPhoto } from "./telegram-file.ts";
import { avatarJpeg } from "./telegram-material.ts";
import {
  avatarChat,
  type publicationGroups,
} from "./telegram-publication-groups.ts";
import { BotError, type Api } from "./telegram-relay-messages.ts";

type Directory = Awaited<ReturnType<typeof publicationGroups>>;
type Target = Awaited<ReturnType<Directory["avatarTarget"]>>;
const invalid = () =>
  new Notice(
    "A finished PNG or JPEG picture up to 10 MiB is needed. Make it in this run or pass file from the storage of this thread.",
  );

function bytesOf(content: string, path: string) {
  if (!content || content.length > 4 * Math.ceil(photoLimit / 3))
    throw invalid();
  const bytes = Buffer.from(content, "base64");
  if (
    bytes.length > photoLimit ||
    bytes.toString("base64") !== content ||
    !(/\.png$/i.test(path)
      ? bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
      : /\.jpe?g$/i.test(path) &&
        bytes.subarray(0, 3).toString("hex") === "ffd8ff")
  )
    throw invalid();
  return bytes;
}

// Only the storage of the calling thread, on the machine where it runs.
async function stored(
  bb: BbPluginApi,
  threadId: string,
  file: string,
  signal: AbortSignal,
) {
  const { hostId, storageRootPath: rootPath } =
    await bb.sdk.threads.storageLocation({ threadId });
  const name = isAbsolute(file) ? relative(rootPath, file) : file;
  if (
    !isAbsolute(rootPath) ||
    rootPath === "/" ||
    name.length > 512 ||
    name
      .split("/")
      .some((part) => !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(part))
  )
    throw invalid();
  const path = join(rootPath, name);
  const read = await bb.sdk.files
    .read({ hostId, rootPath, path, signal })
    .catch(() => {
      throw invalid();
    });
  if (read.contentEncoding !== "base64" || read.path !== path) throw invalid();
  const bytes = bytesOf(read.content, path);
  if (
    read.sizeBytes !== bytes.length ||
    read.sha256 !== createHash("sha256").update(bytes).digest("hex")
  )
    throw invalid();
  return bytes;
}

// The named file, the last picture generated in the running turn, or the one
// picture attached to its request. Never a path or URL from the agent's text.
export async function avatarImage(
  bb: BbPluginApi,
  threadId: string,
  file: string | undefined,
  signal: AbortSignal,
) {
  if (file) return avatarJpeg(await stored(bb, threadId, file, signal), signal);
  const list = bb.sdk.threads.events.list;
  const [accepted] = await list({
    threadId,
    signal,
    types: ["turn/input/accepted"],
    order: "desc",
    limit: 1,
  });
  if (
    accepted?.type !== "turn/input/accepted" ||
    accepted.threadId !== threadId ||
    accepted.scope.kind !== "turn"
  )
    throw invalid();
  const { turnId } = accepted.scope;
  const items = await list({
    threadId,
    signal,
    types: ["item/completed"],
    order: "desc",
    limit: 100,
  });
  for (const row of items) {
    if (
      row.type !== "item/completed" ||
      row.threadId !== threadId ||
      row.scope.kind !== "turn" ||
      row.scope.turnId !== turnId
    )
      continue;
    const { item } = row.data;
    if (item.type !== "imageGeneration" || item.parentToolCallId) continue;
    const photo =
      item.status === "completed" &&
      !item.error &&
      !item.truncation?.result &&
      item.result
        ? generatedPhoto(item.result)
        : undefined;
    if (!photo) throw invalid();
    return avatarJpeg(photo.bytes, signal);
  }
  const requests = await list({
    threadId,
    signal,
    types: ["client/turn/requested"],
    order: "desc",
    limit: 5,
  });
  const request = requests.find(
    (r) =>
      r.type === "client/turn/requested" &&
      r.threadId === threadId &&
      r.data.requestId === accepted.data.clientRequestId,
  );
  const images =
    request?.type === "client/turn/requested"
      ? request.data.input.filter(
          (x) => x.type !== "text" && x.visibility !== "agent-only",
        )
      : [];
  const [image] = images;
  if (images.length !== 1 || !image || image.type === "text") throw invalid();
  if (image.type === "image") {
    const data = /^data:image\/(png|jpeg);base64,(.+)$/u.exec(image.url);
    if (!data) throw invalid();
    return avatarJpeg(bytesOf(data[2], "image." + data[1]), signal);
  }
  return avatarJpeg(await stored(bb, threadId, image.path, signal), signal);
}

export async function changePhoto(api: Api, target: Target, jpeg: Buffer) {
  const chat_id = target.id;
  const photo = new File([new Uint8Array(jpeg)], "avatar.jpg", {
    type: "image/jpeg",
  });
  try {
    if ((await api("setChatPhoto", { chat_id, photo })) !== true) throw Error();
  } catch (e) {
    if (
      e instanceof BotError &&
      e.reason !== "unconfirmed" &&
      e.code >= 400 &&
      e.code < 500
    )
      throw new Notice(
        "Telegram refused to change the group picture. Check the right to change the group info.",
      );
    throw new Unsure(
      "Telegram did not confirm the change of the group picture. Look at the group. It will not be repeated.",
    );
  }
  // Telegram processes uploads. A new photo ID confirms a change, not byte equality.
  const after = avatarChat.safeParse(
    await api("getChat", { chat_id }).catch(() => null),
  ).data;
  if (
    !after?.photo ||
    after.id !== chat_id ||
    after.photo.big_file_unique_id === target.photo?.big_file_unique_id
  )
    throw new Unsure(
      "Telegram accepted the picture, but the change could not be checked. Look at the group. It will not be repeated.",
    );
}
