import { z } from "zod";
import { crc32 } from "node:zlib";
import {
  documentLimit,
  fileInfo,
  photoLimit,
  type ResultFile,
} from "./file-types.ts";

// Codex returns the PNG inline in imageGeneration.result. Never dereference
// a path or URL supplied in event metadata, the prompt or assistant prose.
export function generatedPhoto(result: string): ResultFile | undefined {
  if (!result || result.length > 4 * Math.ceil(photoLimit / 3)) return;
  const bytes = Buffer.from(result, "base64");
  if (
    bytes.length > photoLimit ||
    bytes.length < 57 ||
    bytes.toString("base64") !== result ||
    bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString("latin1", 12, 16) !== "IHDR"
  )
    return;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (
    !width ||
    !height ||
    width + height > 10000 ||
    Math.max(width, height) > 20 * Math.min(width, height)
  )
    return;
  let pixels = false;
  for (let i = 8; i + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(i);
    const end = i + 8 + length;
    if (
      end + 4 > bytes.length ||
      crc32(bytes.subarray(i + 4, end)) !== bytes.readUInt32BE(end)
    )
      return;
    const chunk = bytes.toString("latin1", i + 4, i + 8);
    if (chunk === "IDAT" && length) pixels = true;
    if (chunk === "IEND") {
      if (!pixels || length !== 0 || end + 4 !== bytes.length) return;
      return { name: "image.png", mime_type: "image/png", bytes };
    }
    if (chunk === "acTL" || (i !== 8 && chunk === "IHDR")) return;
    i = end + 4;
  }
}

// Only known, non-executable formats. Never silently turn a failed photo
// upload into a document, or give Telegram a signed ChatGPT URL.
export function fileMedia(file: ResultFile) {
  const { name, mime_type } = fileInfo.parse(file);
  const { bytes } = file;
  const mime = mime_type.split(";")[0].trim().toLowerCase();
  const ext = name.split(".").at(-1)?.toLowerCase();
  if (
    !bytes.length ||
    bytes.length > documentLimit ||
    !ext ||
    !name.includes(".") ||
    name.startsWith(".")
  )
    throw Error("Invalid file");
  const photo =
    (ext === "png" &&
      bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
      bytes.subarray(-8).toString("hex") === "49454e44ae426082") ||
    (["jpeg", "jpg"].includes(ext) &&
      bytes.subarray(0, 3).toString("hex") === "ffd8ff" &&
      bytes.subarray(-2).toString("hex") === "ffd9") ||
    (ext === "webp" &&
      bytes.toString("ascii", 0, 4) === "RIFF" &&
      bytes.toString("ascii", 8, 12) === "WEBP");
  if (photo) {
    if (bytes.length > photoLimit) throw Error("Photo too large");
  } else if (mime.startsWith("image/")) throw Error("Unrecognized image");
  else if (ext === "pdf") {
    if (bytes.toString("ascii", 0, 5) !== "%PDF-") throw Error("Invalid PDF");
  } else if (["txt", "csv", "json", "md", "tsv", "log"].includes(ext)) {
    if (bytes.includes(0)) throw Error("Invalid text");
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } else if (
    !["docx", "pptx", "xlsx", "zip", "odt", "ods", "odp"].includes(ext) ||
    bytes.subarray(0, 4).toString("hex") !== "504b0304"
  )
    throw Error("Unsupported document");
  const type = photo ? "photo" : "document";
  const contentType = photo
    ? "image/" + (ext === "jpg" ? "jpeg" : ext)
    : ext === "pdf"
      ? "application/pdf"
      : "application/octet-stream";
  return {
    media: {
      type,
      media: "attach://result",
      ...(!photo && { disable_content_type_detection: true }),
    },
    result: new File([new Uint8Array(bytes)], name, { type: contentType }),
  };
}

// The destination is the bot's own confirmed placeholder. The file itself
// cannot supply one.
export function uploadForm(body: Record<string, unknown>) {
  const { chat_id, message_id, media, result } = body;
  if (!(result instanceof File)) throw Error("Missing file");
  const target = z
    .object({
      chat_id: z.int(),
      message_id: z.int().positive(),
    })
    .parse({ chat_id, message_id });
  const form = new FormData();
  form.set("chat_id", String(target.chat_id));
  form.set("message_id", String(target.message_id));
  form.set("media", JSON.stringify(media));
  form.set("result", result);
  return form;
}

export function avatarUpload(body: Record<string, unknown>) {
  const { chat_id, photo } = z
    .strictObject({
      chat_id: z.int().negative(),
      photo: z.instanceof(File),
    })
    .parse(body);
  if (photo.type !== "image/jpeg" || !photo.size || photo.size > photoLimit)
    throw Error("Invalid avatar");
  const form = new FormData();
  form.set("chat_id", String(chat_id));
  form.set("photo", photo, "avatar.jpg");
  return form;
}

export function privateUpload(
  body: Record<string, unknown>,
  kind: "photo" | "document",
) {
  const { chat_id, result } = body;
  if (!(result instanceof File)) throw Error("Missing file");
  const form = new FormData();
  form.set("chat_id", String(z.int().positive().parse(chat_id)));
  form.set(kind, result);
  return form;
}

export function confirmedUpload(
  raw: unknown,
  kind: string,
  chat: number,
  message?: unknown,
) {
  const media = z.object({ file_id: z.string().min(1) });
  const receipt = z
    .object({
      message_id: z.int().positive(),
      chat: z.object({
        id: z.int(),
        type: z.enum(["private", "group", "supergroup"]),
      }),
      photo: z.array(media).min(1).optional(),
      document: media.optional(),
    })
    .safeParse(raw);
  if (!receipt.success) return false;
  const r = receipt.data;
  return (
    r.chat.id === chat &&
    (r.chat.type === "private") === chat > 0 &&
    (message === undefined || r.message_id === message) &&
    (kind === "photo" ? !!r.photo : kind === "document" && !!r.document)
  );
}
