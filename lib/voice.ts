import { z } from "zod";
import { request } from "./network.ts";
import { createHash } from "node:crypto";

export const voice = z.object({
  file_id: z.string().min(1),
  file_unique_id: z.string().min(1),
  duration: z.number().int().nonnegative(),
  file_size: z.number().int().nonnegative().optional(),
});
export type Voice = z.infer<typeof voice>;
export const limit = 20 * 1024 * 1024;
export const timestamp = (seconds: number) => {
  const n = Math.max(0, Math.floor(seconds));
  return (
    String(Math.floor(n / 60)).padStart(2, "0") +
    ":" +
    String(n % 60).padStart(2, "0")
  );
};

function timedText(data: unknown, offset: number) {
  const result = z
    .object({
      utterances: z
        .array(
          z.object({
            start: z.number().nonnegative(),
            end: z.number().nonnegative(),
            transcript: z.string(),
          }),
        )
        .nullish(),
      channels: z
        .array(
          z.object({
            alternatives: z.array(z.object({ transcript: z.string() })),
          }),
        )
        .optional(),
    })
    .parse(data);
  const lines = result.utterances
    ?.filter((u) => u.transcript.trim())
    .map(
      (u) =>
        "[" +
        timestamp(u.start + offset) +
        "–" +
        timestamp(u.end + offset) +
        "] " +
        u.transcript.trim(),
    );
  const full = lines?.length
    ? lines.join("\n")
    : result.channels?.[0]?.alternatives?.[0]?.transcript.trim();
  if (full === undefined) throw Error("No transcript");
  return full.length > 32000
    ? full.slice(0, 31900) + "\n[The transcript is cut]"
    : full;
}

export async function download(
  token: string,
  path: string,
  signal: AbortSignal,
) {
  if (!/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(path))
    throw Error("File path");
  const res = await request(
    "https://api.telegram.org/file/bot" + token + "/" + path,
    {
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      redirect: "error",
    },
    true,
  );
  if (!res.ok || !res.body || Number(res.headers.get("content-length")) > limit)
    throw Error("Telegram file unavailable");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw Error("File size");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size);
}

export function speech(
  token: string,
  api: (method: string, body: Record<string, unknown>) => Promise<unknown>,
  key: () => Promise<string | undefined>,
  signal: AbortSignal,
) {
  const cache = new Map<
    string,
    { expires: number; promise: Promise<string> }
  >();
  async function listen(bytes: Buffer, offset?: number) {
    if (bytes.length > limit || bytes.subarray(0, 4).toString() !== "OggS")
      throw Error("Ogg Opus is needed.");
    const secret = await key();
    if (!secret) throw Error("Missing speech configuration");
    const response = await request(
      "https://api.deepgram.com/v1/listen?model=nova-3&language=multi&smart_format=true&mip_opt_out=true" +
        (offset === undefined ? "" : "&utterances=true"),
      {
        method: "POST",
        body: Buffer.from(bytes),
        headers: {
          authorization: "Token " + secret,
          "content-type": "audio/ogg",
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
        redirect: "error",
      },
    );
    if (!response.ok) throw Error("Speech unavailable");
    const data = await response.json();
    if (offset !== undefined) return timedText(data?.results, offset);
    return z
      .string()
      .trim()
      .min(1)
      .parse(data?.results?.channels?.[0]?.alternatives?.[0]?.transcript);
  }
  function cached(id: string, run: () => Promise<string>) {
    for (const [k, v] of cache) if (v.expires <= Date.now()) cache.delete(k);
    const prev = cache.get(id);
    if (prev) return prev.promise;
    if (cache.size >= 100) cache.delete(cache.keys().next().value!);
    const promise = run().catch(() => {
      throw Error("Speech unavailable");
    });
    cache.set(id, { promise, expires: Date.now() + 900000 });
    return promise;
  }
  const command = async (chat: number, item: Voice) => {
    if (item.duration > 600 || (item.file_size ?? 0) > limit)
      throw Error("Voice limit");
    return cached(chat + "/voice/" + item.file_unique_id, async () => {
      const file = z
        .object({
          file_path: z.string(),
          file_size: z.number().max(limit).optional(),
        })
        .parse(await api("getFile", { file_id: item.file_id }));
      return listen(await download(token, file.file_path, signal));
    });
  };
  // Hash the original file. Re-encoding the same track can change the Ogg serial.
  return Object.assign(command, {
    track(chat: number, source: Buffer, ogg: Buffer, offset: number) {
      const digest = createHash("sha256").update(source).digest("hex");
      return cached(chat + "/track/" + digest, () => listen(ogg, offset));
    },
  });
}
export type Speech = ReturnType<typeof speech>;

// Only a typed Telegram command can select a service operation. Transcripts
// are ordinary requests, never another way to submit a command or marker.
export async function voiceRequest(
  transcribe: Speech | undefined,
  chat: number,
  item: Voice,
) {
  if (item.duration > 600 || (item.file_size ?? 0) > limit) return;
  const text = (await transcribe?.(chat, item).catch(() => undefined))?.trim();
  if (text && !/^\/\w+(?:@\w+)?(?:\s|$)/u.test(text)) return text;
}
