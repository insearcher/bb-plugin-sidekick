import { execFile } from "node:child_process";
import { z } from "zod";
import { Notice } from "../messages.ts";
import { documentScript, python } from "./local-tools.ts";
import { mediaTracks } from "./media-tracks.ts";
import { hasTracks, stillPreview, type FileRef } from "./telegram-media.ts";
import { download, limit, type Speech } from "./voice.ts";

export type Material = {
  kind: "image" | "document" | "recording";
  text?: string;
  images: string[];
};
export type MaterialReader = (
  ref: FileRef,
  chat: number,
  signal: AbortSignal,
) => Promise<Material>;

const maxText = 64000;

async function documentProcess(
  mode: "pdf" | "office" | "avatar",
  input: Buffer,
  signal: AbortSignal,
) {
  const tool = python();
  if (!tool)
    throw new Notice(
      "Documents and group pictures are not set up yet. The owner has to run bb sidekick files once on the machine with BB.",
    );
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      tool,
      ["-I", "-B", documentScript, mode],
      {
        signal,
        timeout: 18000,
        maxBuffer: 8 * 1024 * 1024,
        encoding: "buffer",
        env: { LANG: "C.UTF-8", PATH: "/usr/bin:/bin" },
      },
      (error, stdout) =>
        error || !stdout.length
          ? reject(
              new Notice(
                mode === "avatar"
                  ? "Could not prepare the group picture. One valid PNG or JPEG up to 16 megapixels is needed."
                  : "Could not read the document. Check its format and password protection.",
              ),
            )
          : resolve(stdout),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

export const avatarJpeg = (bytes: Buffer, signal: AbortSignal) =>
  documentProcess("avatar", bytes, signal);

const extracted = z.object({
  text: z
    .string()
    .trim()
    .min(1)
    .max(maxText + 100),
  images: z.array(z.string().base64()).max(6),
});
const asJpeg = (data: string) => "data:image/jpeg;base64," + data;

export async function prepareMaterial(
  ref: FileRef,
  bytes: Buffer,
  signal: AbortSignal,
  speech?: (ogg: Buffer, offset: number) => Promise<string>,
): Promise<Material> {
  signal.throwIfAborted();
  const mime = ref.mime_type?.split(";")[0].trim().toLowerCase() ?? "";
  if (!bytes.length || bytes.length > limit)
    throw new Notice(
      "Send a file that is not empty and not larger than 20 MB.",
    );
  if (hasTracks(ref) || ref.kind === "voice") {
    const parts = await mediaTracks(
      bytes,
      signal,
      ref.kind === "animation",
      speech,
    );
    const images = parts.flatMap((p) =>
      p.type === "image" ? [asJpeg(p.data)] : [],
    );
    const text = parts
      .flatMap((p) => (p.type === "text" ? [p.text] : []))
      .join("\n");
    if (!images.length && !text.includes("Transcript\n"))
      throw new Notice(
        text.includes("No speech found.")
          ? "Found no speech in the recording."
          : "Could not get frames or a transcript. Check that the recording has a picture or speech.",
      );
    return { kind: "recording", text, images };
  }
  if (
    ref.kind === "photo" ||
    (ref.kind === "document" && /^image\/(?:png|jpeg|webp)$/.test(mime))
  ) {
    const image = await stillPreview(bytes, signal, 2048);
    return { kind: "image", images: [asJpeg(image.data)] };
  }
  if (ref.kind !== "document")
    throw new Notice("Send a picture, a document, audio or video.");
  if (
    bytes.toString("latin1", 0, 5) === "%PDF-" ||
    bytes.toString("latin1", 0, 4) === "PK\x03\x04"
  ) {
    const data = await documentProcess(
      bytes[0] === 37 ? "pdf" : "office",
      bytes,
      signal,
    );
    const doc = extracted.safeParse(JSON.parse(data.toString()));
    if (!doc.success)
      throw new Notice("The document has no readable text or pages.");
    return {
      kind: "document",
      text: doc.data.text,
      images: doc.data.images.map(asJpeg),
    };
  }
  if (
    /^(?:text\/(?:plain|csv|markdown|tab-separated-values)|application\/(?:json|xml))$/.test(
      mime,
    ) &&
    !bytes.includes(0)
  ) {
    const value = new TextDecoder("utf-8", { fatal: true })
      .decode(bytes)
      .trim();
    if (value)
      return {
        kind: "document",
        images: [],
        text:
          value.length > maxText
            ? value.slice(0, maxText) + "\n[The text of the document is cut.]"
            : value,
      };
  }
  throw new Notice(
    "Send a document in PDF, DOCX, XLSX or a UTF-8 text format.",
  );
}

export type ReadOriginal = (
  ref: FileRef,
  signal: AbortSignal,
) => Promise<Buffer>;
type Api = (method: string, body: Record<string, unknown>) => Promise<unknown>;

export function originalReader(
  api: Api,
  token: string,
  enabled: () => boolean,
): ReadOriginal {
  return async (ref, signal) => {
    const check = () => {
      signal.throwIfAborted();
      if (!enabled()) throw new Notice("Attachments are turned off.");
    };
    check();
    const tooLarge = new Notice(
      "The file is larger than 20 MB. Send the part you need.",
    );
    if ((ref.file_size ?? 0) > limit) throw tooLarge;
    const file = z
      .object({
        file_path: z.string(),
        file_size: z.int().nonnegative().optional(),
      })
      .parse(await api("getFile", { file_id: ref.file_id }));
    if ((file.file_size ?? 0) > limit) throw tooLarge;
    check();
    const bytes = await download(token, file.file_path, signal);
    check();
    if (file.file_size !== undefined && file.file_size !== bytes.length)
      throw Error();
    return bytes;
  };
}

export function materialReader(
  api: Api,
  token: string,
  speech: Speech | undefined,
  enabled: () => boolean,
): MaterialReader {
  const read = originalReader(api, token, enabled);
  return async (ref, chat, signal) => {
    let bytes: Buffer | undefined;
    try {
      const file = (bytes = await read(ref, signal));
      return await prepareMaterial(
        ref,
        file,
        signal,
        speech?.track
          ? (ogg, offset) => {
              signal.throwIfAborted();
              if (!enabled()) throw new Notice("Attachments are turned off.");
              return speech.track(chat, file, ogg, offset);
            }
          : undefined,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Notice) throw error;
      throw new Notice(
        bytes
          ? "Could not open the attachment. Try sending it as a separate file."
          : "Could not download the file from Telegram. Repeat the request a little later.",
      );
    }
  };
}
