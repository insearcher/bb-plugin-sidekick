import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materialReader } from "../lib/telegram-material.ts";
import { speech } from "../lib/voice.ts";
import { readUpdate } from "../lib/telegram-update.ts";

const run = promisify(execFile);
const tools = process.platform === "darwin" ? "/opt/homebrew/bin" : "/usr/bin";
const ffmpeg = join(tools, "ffmpeg");
const avTest = {
  skip:
    ![ffmpeg, join(tools, "ffprobe")].every((f) => existsSync(f)) &&
    "ffmpeg and ffprobe required",
};
const signal = new AbortController().signal;
const bot = {
  inbox: true,
  files: true,
  ownerId: 42,
  botId: 43,
  username: "test_bot",
  pairedAt: 100,
};
const file = { file_id: "abc", file_unique_id: "stable", duration: 13 };
const group = {
  message_id: 12,
  date: 500,
  chat: { id: -101, type: "supergroup", title: "test" },
  from: { id: 42, is_bot: false },
  entities: [{ type: "mention", offset: 0, length: 9 }],
  text: "@test_bot what is this clip about, the sound alone is enough",
};
const parse = (quote, fields = {}) =>
  readUpdate(
    {
      message: {
        ...group,
        reply_to_message: {
          message_id: 11,
          from: { id: 7, is_bot: false },
          ...quote,
        },
        ...fields,
      },
    },
    bot,
    501,
    [],
  )?.call;
const getFile = async () => ({ file_path: "videos/file_12.mp4" });
async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), "media-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function clip(dir, inputs, outputs, name) {
  const path = join(dir, name);
  await run(ffmpeg, [
    "-nostdin",
    "-loglevel",
    "error",
    ...inputs,
    ...outputs,
    path,
  ]);
  return readFile(path);
}
const sound = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000"];
const picture = ["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=10"];
const video = [
  "-t",
  "13",
  "-c:v",
  "libx264",
  "-threads",
  "1",
  "-preset",
  "ultrafast",
];
test("video and audio replies are scoped to the owner's request, including voice questions", () => {
  for (const kind of ["video", "video_note", "audio", "voice"]) {
    const call = parse({ [kind]: file });
    assert.equal(call.projectReply.file.kind, kind);
    assert.equal(call.voice, undefined);
    for (const patch of [
      { has_protected_content: true },
      { ephemeral_message_id: 1 },
    ])
      assert.equal(
        parse({ [kind]: file, ...patch }).projectReply.file,
        undefined,
      );
    assert.equal(
      parse({ [kind]: file }, { from: { id: 7, is_bot: false } }),
      undefined,
    );
    assert.equal(parse({ [kind]: file }, { text: "no call" }), undefined);
  }
  // A spoken question about a video keeps both the voice and the video.
  const question = parse(
    { video: file },
    { chat: { id: 42, type: "private" }, voice: file, text: undefined },
  );
  assert.ok(question.voice);
  assert.equal(question.projectReply.file.kind, "video");
  assert.equal(
    parse({ video: file }, { message_thread_id: 11, is_topic_message: true })
      .projectReply,
    undefined,
  );
});

test(
  "old and fast-start MP4 give the same four frames, and timecoded speech",
  avTest,
  async (t) => {
    const home = await temporary(t);
    const late = await clip(
      home,
      [...picture, ...sound],
      [...video, "-c:a", "aac"],
      "late.mp4",
    );
    const early = await clip(
      home,
      ["-i", join(home, "late.mp4")],
      ["-c", "copy", "-movflags", "+faststart"],
      "early.mp4",
    );
    assert.ok(late.indexOf("moov") > late.indexOf("mdat"));
    assert.ok(early.indexOf("moov") < early.indexOf("mdat"));
    let body = late,
      downloads = 0;
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (url.includes("telegram.org")) {
        downloads++;
        return new Response(body);
      }
      calls.push({ url, options });
      return Response.json({
        results: {
          utterances: [
            { start: 1.9, end: 4.7, transcript: "Synthetic speech." },
          ],
        },
      });
    });
    const asr = speech("private-token", getFile, async () => "test", signal);
    const read = materialReader(getFile, "private-token", asr, () => true);
    const preview = (kind) => read({ kind, ...file }, -101, signal);
    const { text, images } = await preview("video");
    const frames = images;
    assert.equal(images.length, 4);
    assert.ok(images.every((im) => im.startsWith("data:image/jpeg;base64,")));
    assert.equal(new Set(images).size, 4);
    assert.match(text, /00:00, 00:04, 00:08, 00:12/);
    assert.match(text, /00:01–00:04.*Synthetic speech/);
    const repeat = await preview("video_note");
    assert.equal(calls.length, 1);
    assert.deepEqual(repeat.images, frames);
    body = early;
    const fast = await preview("video");
    assert.deepEqual(fast.images, frames);
    assert.equal(calls.length, 2);
    assert.equal(downloads, 3);
    for (const { url, options } of calls) {
      assert.ok(
        url.includes("utterances=true") && url.includes("mip_opt_out=true"),
      );
      assert.ok(!url.includes("private-token"));
      assert.equal(options.headers["content-type"], "audio/ogg");
      assert.equal(options.body.subarray(0, 4).toString(), "OggS");
      assert.ok(options.body.includes("OpusHead"));
      assert.ok(!options.body.includes("ftyp"));
    }
  },
);

test(
  "audio-only files, silent video, invalid input and unavailable speech have distinct results",
  avTest,
  async (t) => {
    const dir = await temporary(t);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    t.after(() => {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    });
    let body = await clip(dir, sound, ["-t", "1", "-c:a", "aac"], "sound.m4a");
    t.mock.method(globalThis, "fetch", async () => new Response(body));
    const view = (kind, fn) =>
      materialReader(
        getFile,
        "fake",
        fn && { track: fn },
        () => true,
      )({ kind, ...file, mime_type: "audio/mp4" }, -101, signal);
    let calls = 0;
    for (const kind of ["audio", "document"]) {
      const audio = await view(kind, async () => {
        calls++;
        assert.deepEqual(await readdir(dir), ["sound.m4a"]);
        return "Test";
      });
      assert.deepEqual(audio.images, []);
      assert.match(audio.text, /Test/);
    }
    assert.equal(calls, 2);
    await assert.rejects(
      view("audio", async () => ""),
      /no speech in the recording/,
    );
    body = await clip(dir, picture, video, "silent.mp4");
    const silent = await view("video", async () => {
      calls++;
    });
    assert.equal(calls, 2);
    assert.equal(silent.images.length, 4);
    assert.match(silent.text, /no sound track/);
    body = await clip(
      dir,
      [...picture, ...sound],
      [...video, "-c:a", "aac"],
      "speech.mp4",
    );
    const partial = await view("video", async () => {
      throw Error("private secret");
    });
    assert.equal(partial.images.length, 4);
    assert.match(partial.text, /Deepgram/);
    assert.doesNotMatch(partial.text, /private secret/);
    body = Buffer.from("not media");
    await assert.rejects(view("video"), /Could not open the attachment/);
    assert.equal(
      (await readdir(dir)).filter((n) => n.startsWith("sidekick-media-"))
        .length,
      0,
    );
  },
);

test("oversize attachment is rejected before downloading; speech cache is per chat", async (t) => {
  await assert.rejects(
    materialReader(
      assert.fail,
      "",
      undefined,
      () => true,
    )({ kind: "video", ...file, file_size: 21 * 1024 * 1024 }, -101, signal),
    /20 MB/,
  );
  let paid = 0;
  t.mock.method(globalThis, "fetch", async () => {
    paid++;
    return Response.json({
      results: {
        utterances: [{ start: 123, end: 128, transcript: "Question" }],
      },
    });
  });
  const asr = speech("", getFile, async () => "test", signal);
  const track = (chat) =>
    asr.track(chat, Buffer.from("file"), Buffer.from("OggS"), 2);
  const results = await Promise.all([track(1), track(1), track(2)]);
  assert.equal(paid, 2);
  assert.ok(results.every((s) => s.includes("02:05–02:10")));
});

test(
  "owner media uses local frames and timecoded audio only, with no silent audio-only success",
  avTest,
  async (t) => {
    const { prepareMaterial } = await import("../lib/telegram-material.ts");
    const dir = await temporary(t);
    const movie = await clip(
      dir,
      [...picture, ...sound],
      [...video, "-c:a", "aac"],
      "movie.mp4",
    );
    let calls = 0;
    const asr = async (ogg, offset) => {
      calls++;
      assert.equal(ogg.toString("latin1", 0, 4), "OggS");
      assert.equal(offset, 0);
      return "[00:02–00:07] Blue mockup.";
    };
    const result = await prepareMaterial(
      { ...file, kind: "video" },
      movie,
      signal,
      asr,
    );
    assert.match(result.text, /00:02–00:07.*Blue/);
    assert.equal(result.images.length, 4);
    assert.ok(
      result.images.every((s) => s.startsWith("data:image/jpeg;base64,")),
    );
    const still = await prepareMaterial(
      { ...file, kind: "photo" },
      Buffer.from(result.images[0].split(",")[1], "base64"),
      signal,
      asr,
    );
    assert.equal(still.kind, "image");
    assert.equal(still.images.length, 1);
    assert.equal(calls, 1);
    const audio = await clip(
      dir,
      sound,
      ["-t", "1", "-c:a", "libopus"],
      "voice.ogg",
    );
    const speech = await prepareMaterial(
      { ...file, kind: "voice" },
      audio,
      signal,
      asr,
    );
    assert.match(speech.text, /00:02–00:07.*Blue/);
    assert.deepEqual(speech.images, []);
    await assert.rejects(
      prepareMaterial(
        { ...file, kind: "audio" },
        audio,
        signal,
        async () => "",
      ),
      /no speech in the recording/,
    );
  },
);
