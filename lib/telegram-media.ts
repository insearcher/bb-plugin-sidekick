import { execFile } from "node:child_process";
import { z } from "zod";
import { program } from "./local-tools.ts";
const file = z.object({
  file_id: z.string().regex(/^[A-Za-z0-9_-]+$/),
  file_size: z.number().nonnegative().optional(),
  mime_type: z.string().optional(),
});
// Telegram sometimes sends a generic content type for Markdown and images.
// Retain the type hint only, never the sender's filename.
const hints: Record<string, string> = {
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  xml: "application/xml",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
};
const document = file
  .extend({ file_name: z.string().optional() })
  .transform(({ file_name, ...ref }) => {
    const ext = file_name?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
    if (
      ext &&
      Object.hasOwn(hints, ext) &&
      (!ref.mime_type || ref.mime_type === "application/octet-stream")
    )
      ref.mime_type = hints[ext];
    return ref;
  });
const media = z.object({
  photo: z.array(file).optional(),
  animation: file.optional(),
  video: file.optional(),
  video_note: file.optional(),
  sticker: file.optional(),
  document: document.optional(),
  audio: file.optional(),
  voice: file.optional(),
});

export function attachment(value: unknown) {
  const decoded = media.safeParse(value);
  if (!decoded.success) return;
  const m = decoded.data;
  if (m.photo?.length) return { kind: "photo" as const, ...m.photo.at(-1)! };
  for (const kind of [
    "animation",
    "video",
    "video_note",
    "sticker",
    "audio",
    "voice",
    "document",
  ] as const) {
    const f = m[kind];
    if (f) return { kind, ...f };
  }
}
export type FileRef = NonNullable<ReturnType<typeof attachment>>;

export type Preview =
  | { type: "image"; mimeType: "image/jpeg"; data: string }
  | { type: "text"; text: string };

export function hasTracks(ref: FileRef) {
  return (
    ["video", "video_note", "audio", "animation"].includes(ref.kind) ||
    (ref.kind === "document" && /^(?:audio|video)\//i.test(ref.mime_type ?? ""))
  );
}

export async function stillPreview(
  bytes: Buffer,
  signal: AbortSignal,
  edge = 1024,
): Promise<Extract<Preview, { type: "image" }>> {
  const filter =
    "scale=w='min(iw," +
    edge +
    ")':h='min(ih," +
    edge +
    ")':force_original_aspect_ratio=decrease";
  const tool = program("ffmpeg");
  const image = await new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      tool,
      [
        "-nostdin",
        "-v",
        "error",
        "-max_alloc",
        "67108864",
        "-protocol_whitelist",
        "pipe",
        "-format_whitelist",
        "jpeg_pipe,png_pipe,webp_pipe,gif,mov,matroska,webm",
        "-threads",
        "1",
        "-i",
        "pipe:0",
        "-an",
        "-vf",
        filter,
        "-frames:v",
        "1",
        "-f",
        "image2pipe",
        "-vcodec",
        "mjpeg",
        "pipe:1",
      ],
      { signal, timeout: 12000, maxBuffer: edge * 1600, encoding: "buffer" },
      (error, stdout) =>
        error || !stdout.length ? reject(Error()) : resolve(stdout),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(bytes);
  });
  return {
    type: "image",
    mimeType: "image/jpeg",
    data: image.toString("base64"),
  };
}
