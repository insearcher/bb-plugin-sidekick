import { randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { chatThread } from "./bb-requests.ts";
import { articles, type Article } from "./telegram-articles.ts";
import { hideCredentials } from "./telegram-chats.ts";
import { telegramDatabase } from "./telegram-db.ts";
import { clip, literalArticle } from "./telegram-format.ts";
import {
  directMessages,
  failureCode,
  type Api,
} from "./telegram-relay-messages.ts";
import { voice, voiceRequest, type Speech } from "./voice.ts";

// The owner usually answers in BB within a minute. Only a question that is
// still open after five reaches Telegram.
const patience = 5 * 60_000;
const poll = 15_000;
// Minutes before a card that Telegram has not confirmed is sent again.
const pauses = [1, 5, 15];
const maxShown = 10;
const recordLife = 8 * 24 * 3600_000;
const buttonText = 60;
const answerText = 4000;

const positive = z.int().positive();
const rowSchema = z.object({
  thread: z.string(),
  interaction: z.string(),
  card: positive.optional(),
  step: z.int().nonnegative(),
  // How many times the first card was sent.
  tries: z.int().nonnegative().optional(),
  // Enough to read a press without asking BB. The question itself is not kept.
  shape: z.array(
    z.object({ options: z.int(), multi: z.boolean(), free: z.boolean() }),
  ),
  answers: z.array(
    z.object({ pick: z.array(z.int()), text: z.string().optional() }),
  ),
});
type Content = z.infer<typeof rowSchema>;
type State = "wait" | "shown" | "sending" | "closed";
type Row = Content & { id: string; due: number; state: State };

type Question = {
  id: string;
  prompt: string;
  options: { value: string; label: string; description?: string }[];
  multi: boolean;
  free: boolean;
};
type Interaction = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["interactions"]["get"]>
>;
const codexQuestions = z.object({
  questions: z
    .array(
      z.object({
        title: z.string().trim().min(1),
        options: z.array(z.string()).max(20).default([]),
      }),
    )
    .min(1)
    .max(10),
});
const fromCodex = (i: Interaction) =>
  i.origin?.kind === "plugin" &&
  i.origin.pluginId === "provider-codex" &&
  i.origin.rendererId === "async-question";

// Questions of Codex and Claude only. A request for a secret, a permission
// for a command or a card of another plugin has a different shape.
function questionsOf(i: Interaction): Question[] | undefined {
  const { payload } = i;
  if (payload.kind === "user_question" && "questions" in payload)
    return payload.questions.map((q) => ({
      id: q.id,
      prompt: q.prompt,
      options: q.options ?? [],
      multi: q.multiSelect,
      free: q.allowFreeText,
    }));
  if (!fromCodex(i) || !("data" in payload)) return;
  return codexQuestions.safeParse(payload.data).data?.questions.map((q, n) => ({
    id: "question-" + (n + 1),
    prompt: q.title,
    options: q.options.map((label, k) => ({
      value: "option-" + (k + 1),
      label,
    })),
    multi: false,
    free: true,
  }));
}

const press = z.object({
  id: z.string().min(1),
  data: z.string().regex(/^kq:\d{1,2}:(?:ok|\d{1,2}):[a-f0-9]{24}$/),
  from: z.object({ id: positive }),
  inline_message_id: z.never().optional(),
  message: z.object({
    message_id: z.int(),
    chat: z.object({ id: z.int(), type: z.literal("private") }),
  }),
});
const written = z.object({
  message_id: positive,
  from: z.object({ id: positive, is_bot: z.literal(false) }),
  chat: z.object({ id: z.int(), type: z.literal("private") }),
  text: z.string().optional(),
  voice: voice.optional(),
  forward_origin: z.never().optional(),
  reply_to_message: z.object({ message_id: z.int() }),
});

function store(bb: BbPluginApi) {
  const db = telegramDatabase(bb);
  const add = db.prepare(
    "INSERT INTO telegram_questions(id,interaction,due,state,payload) VALUES(?,?,?,'wait',?) ON CONFLICT(interaction) DO NOTHING",
  );
  const get = db.prepare("SELECT * FROM telegram_questions WHERE id=?");
  const all = db.prepare(
    "SELECT * FROM telegram_questions WHERE state=? ORDER BY due",
  );
  const save = db.prepare(
    "UPDATE telegram_questions SET due=?, state=?, payload=? WHERE id=?",
  );
  const purge = db.prepare(
    "DELETE FROM telegram_questions WHERE state='closed' AND due<?",
  );
  const row = (value: unknown): Row | undefined => {
    if (!value) return;
    const { id, due, state, payload } = value as Omit<Row, keyof Content> & {
      payload: string;
    };
    return { id, due, state, ...rowSchema.parse(JSON.parse(payload)) };
  };
  return {
    add(thread: string, interaction: string, due: number) {
      const content = { thread, interaction, step: 0, shape: [], answers: [] };
      add.run(
        randomBytes(12).toString("hex"),
        interaction,
        due,
        JSON.stringify(content),
      );
    },
    get: (id: string) => row(get.get(id)),
    in: (state: State) => all.all(state).flatMap((x) => row(x) ?? []),
    save({ id, due, state, ...content }: Row) {
      save.run(due, state, JSON.stringify(content), id);
    },
    purge: () => void purge.run(Date.now() - recordLife),
  };
}

// A question may arrive while the bot reconnects to Telegram. Remember it
// apart from the connection.
export function noteQuestion(
  bb: BbPluginApi,
  threadId: string,
  interaction: Interaction,
) {
  if (questionsOf(interaction))
    store(bb).add(threadId, interaction.id, Date.now() + patience);
}

// Unanswered questions of agents in the owner's dialog with the bot. BB owns
// the question: the first answer wins, wherever it was given.
export type Questions = ReturnType<typeof telegramQuestions>;
export function telegramQuestions(
  bb: BbPluginApi,
  ownerId: number,
  api: Api,
  lifetime: AbortSignal,
  options: { enabled: () => boolean; transcribe?: Speech },
) {
  const { threads, projects } = bb.sdk;
  const db = store(bb);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = Infinity;
  let running: Promise<void> | undefined;

  function schedule(ms: number) {
    const at = Date.now() + ms;
    if (lifetime.aborted || (timer && at >= due)) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(() => {
      timer = undefined;
      void tick();
    }, ms);
    timer.unref();
  }
  lifetime.addEventListener("abort", () => clearTimeout(timer), { once: true });

  // A deleted thread takes its question along. An outage is not an answer.
  const read = (row: Row) =>
    threads.interactions
      .get({ threadId: row.thread, interactionId: row.interaction })
      .catch((error) => {
        if (error?.status === 404) return undefined;
        throw error;
      });

  // A chat thread has its own conversation in Telegram.
  async function place(threadId: string) {
    const t = await threads.get({ threadId });
    if (
      t.archivedAt != null ||
      t.deletedAt != null ||
      chatThread(bb, t.originPluginId, t.parentThreadId)
    )
      return;
    const project =
      t.projectId === "proj_personal"
        ? undefined
        : await projects.get({ projectId: t.projectId });
    return [project?.name, t.title || "Untitled"]
      .filter(Boolean)
      .map((name) => "“" + clip(name!, 100) + "”")
      .join(" · ");
  }

  const dm = directMessages(api, ownerId, lifetime);

  function view(row: Row, questions: Question[], title: string) {
    const { step } = row;
    const q = questions[step];
    const picked = row.answers[step]?.pick ?? [];
    // Long variants are written out, the button repeats their beginning.
    const list = q.options.some(
      (o) => o.label.length > buttonText || o.description,
    );
    const label = (text: string, n: number) =>
      (list ? n + 1 + ". " : "") + text;
    const paragraph = (text: string) => ({ type: "paragraph" as const, text });
    const rich_message: Article = {
      blocks: [
        {
          type: "paragraph",
          text: {
            type: "bold",
            text:
              "Question from the BB thread " +
              title +
              (questions.length > 1
                ? " · " + (step + 1) + " of " + questions.length
                : ""),
          },
        },
        ...(articles(clip(hideCredentials(q.prompt), 12_000))[0]?.blocks ?? []),
        ...(list
          ? q.options.map((o, n) =>
              paragraph(
                hideCredentials(
                  label(o.label, n) +
                    (o.description ? " — " + o.description : ""),
                ),
              ),
            )
          : []),
        ...(q.free
          ? [paragraph("For an answer of your own, reply to this message.")]
          : []),
      ],
      skip_entity_detection: true,
    };
    const button = (text: string, choice: string | number) => [
      { text, callback_data: ["kq", step, choice, row.id].join(":") },
    ];
    return {
      rich_message,
      reply_markup: {
        inline_keyboard: [
          ...q.options.map((o, n) =>
            button(
              (picked.includes(n) ? "✓ " : "") +
                clip(label(hideCredentials(o.label), n), buttonText),
              n,
            ),
          ),
          ...(q.multi ? [button("Done", "ok")] : []),
        ],
      },
    };
  }
  const note = (row: Row, text: string) =>
    dm("editMessageText", {
      message_id: row.card,
      rich_message: literalArticle(text),
      reply_markup: { inline_keyboard: [] },
    }).catch(() => {});

  const remove = (card: number) =>
    api("deleteMessage", { chat_id: ownerId, message_id: card }).catch(
      () => {},
    );

  const closedText = (open?: Interaction) =>
    open?.status === "interrupted"
      ? "The question is withdrawn, no answer is needed any more."
      : "Already answered in BB.";
  async function close(row: Row, text: string) {
    db.save({ ...row, answers: [], state: "closed", due: Date.now() });
    if (row.card) await note(row, hideCredentials(text));
  }

  // Send the first card, or show the current step on the existing one.
  async function show(id: string) {
    const { thread } = db.get(id)!;
    const open = await read(db.get(id)!);
    const questions = open?.status === "pending" && questionsOf(open);
    const title = questions && (await place(thread));
    // Another press may have arrived meanwhile. Show the latest state.
    const row = db.get(id)!;
    if (row.state !== "wait" && row.state !== "shown") return;
    if (!questions || !title) return close(row, closedText(open));
    const body = view(row, questions, title);
    if (row.card) {
      await dm("editMessageText", { message_id: row.card, ...body });
      return;
    }
    const shape = questions.map((q) => ({
      options: q.options.length,
      multi: q.multi,
      free: q.free,
    }));
    // A second copy does no harm, because BB takes only the first answer. A
    // lost card leaves the agent waiting. The attempt is saved before it.
    const tries = (row.tries ?? 0) + 1;
    const pause = pauses[tries - 1];
    db.save({ ...row, shape, tries, due: Date.now() + (pause ?? 1) * 60_000 });
    let card: number;
    try {
      card = await dm("sendRichMessage", body);
    } catch (error) {
      lifetime.throwIfAborted();
      bb.log.warn(
        "A question card did not reach Telegram · " +
          failureCode(error) +
          (pause ? " · next attempt in " + pause + " min" : " · giving up"),
      );
      const now = db.get(id)!;
      if (!pause && now.state === "wait") db.save({ ...now, state: "closed" });
      return;
    }
    // Meanwhile the owner may have used an earlier copy.
    const now = db.get(id)!;
    if (now.state === "wait") db.save({ ...now, card, state: "shown" });
    else await remove(card);
  }

  // BB decides whether the answer is still wanted.
  async function deliver(row: Row) {
    const open = await read(row);
    const questions = open?.status === "pending" && questionsOf(open);
    if (!questions || questions.length !== row.shape.length)
      return closedText(open);
    const target = { threadId: row.thread, interactionId: row.interaction };
    const answers = Object.fromEntries(
      questions.map((q, n) => {
        const { pick, text } = row.answers[n];
        const selected = pick.map((k) => q.options[k].value);
        return [q.id, { selected, ...(text && { freeText: text }) }];
      }),
    );
    try {
      if (fromCodex(open))
        await threads.interactions.respond({ ...target, value: { answers } });
      else
        await threads.interactions.resolve({
          ...target,
          resolution: { kind: "user_answer", answers },
        });
    } catch (error) {
      if ((error as { status?: number })?.status === 409) return closedText();
      throw error;
    }
    const given = questions.map((q, n) => {
      const { pick, text } = row.answers[n];
      const answer = text ?? pick.map((k) => q.options[k].label).join(", ");
      return clip(q.prompt, 200) + "\n→ " + clip(answer, 500);
    });
    return "The agent has your answer.\n\n" + given.join("\n\n");
  }
  // The press and the timer may both find the same finished answer.
  const busy = new Set<string>();
  async function submit(id: string) {
    const row = db.get(id)!;
    if (row.state !== "sending" || busy.has(id)) return;
    busy.add(id);
    try {
      await close(row, await deliver(row));
    } catch {
      // After a restart the saved answer is offered to BB again.
      lifetime.throwIfAborted();
      bb.log.warn("Could not pass on the answer to an agent's question.");
      const answers = row.answers.slice(0, row.step);
      db.save({ ...row, answers, state: "shown" });
      await say("BB did not accept the answer. Try again or answer in BB.");
    } finally {
      busy.delete(id);
    }
  }

  async function say(text: string, reply?: number) {
    await dm("sendRichMessage", {
      ...(reply && {
        reply_parameters: {
          message_id: reply,
          allow_sending_without_reply: true,
        },
      }),
      rich_message: literalArticle(text),
    });
  }

  // Record an answer to the current step before anything is sent.
  function advance(row: Row, answer: Content["answers"][number]) {
    const answers = [...row.answers.slice(0, row.step), answer];
    const last = row.step + 1 >= row.shape.length;
    db.save({
      ...row,
      answers,
      step: last ? row.step : row.step + 1,
      state: last ? "sending" : "shown",
    });
    return () => (last ? submit(row.id) : show(row.id));
  }

  async function work() {
    for (const { id } of db.in("sending")) await submit(id);
    let shown = 0;
    for (const { id } of db.in("shown")) {
      const open = await read(db.get(id)!);
      // The owner may have pressed a button meanwhile.
      const row = db.get(id)!;
      if (row.state !== "shown") continue;
      if (open?.status === "pending") {
        shown++;
        continue;
      }
      await close(row, closedText(open));
    }
    for (const row of db.in("wait")) {
      if (row.due > Date.now()) break;
      if (!options.enabled()) db.save({ ...row, state: "closed" });
      else if (shown++ < maxShown) await show(row.id);
    }
    db.purge();
  }
  function tick(): Promise<void> {
    running ??= work()
      .catch(() => {
        if (!lifetime.aborted)
          bb.log.warn(
            "Agents' questions are temporarily not sent to Telegram.",
          );
      })
      .finally(() => {
        running = undefined;
        if (lifetime.aborted) return;
        if (db.in("shown").length || db.in("sending").length) schedule(poll);
        const [next] = db.in("wait");
        if (next) schedule(Math.max(poll, next.due - Date.now()));
      });
    return running;
  }

  return {
    tick,
    waiting: () => db.in("shown").length,
    wake: () => schedule(patience),
    click(raw: unknown) {
      const c = press.safeParse(raw).data;
      if (!c) return;
      const [, step, choice, id] = c.data.split(":");
      const own = c.from.id === ownerId && c.message.chat.id === ownerId;
      const pressed = c.message.message_id;
      let row = db.get(id);
      // Telegram showed a card without confirming it. Only the owner has seen
      // its random ID, so the card is genuine and becomes the current one.
      let spare: number | undefined;
      if (
        own &&
        row?.tries &&
        row.card !== pressed &&
        (row.state === "wait" || (row.state === "shown" && row.tries > 1))
      ) {
        spare = row.card;
        row = { ...row, card: pressed, state: "shown" };
        db.save(row);
      }
      const shape = row?.shape[row.step];
      const option = Number(choice);
      const picked = row?.answers[row.step]?.pick ?? [];
      let run: (() => Promise<void>) | undefined;
      let hint = "This question is already closed.";
      if (row?.state === "shown" && shape && own && pressed === row.card) {
        // The card is one step behind when Telegram missed the last edit.
        if (row.step !== Number(step)) run = () => show(id);
        else if (choice === "ok") {
          if (shape.multi && picked.length)
            run = advance(row, { pick: picked });
          else hint = "Choose an option first.";
        } else if (option < shape.options) {
          if (!shape.multi) run = advance(row, { pick: [option] });
          else {
            const pick = picked.includes(option)
              ? picked.filter((n) => n !== option)
              : [...picked, option].sort((a, b) => a - b);
            const answers = [...row.answers.slice(0, row.step), { pick }];
            db.save({ ...row, answers });
            run = () => show(id);
          }
        }
      }
      return async () => {
        await api("answerCallbackQuery", {
          callback_query_id: c.id,
          ...(!run && { text: hint }),
        }).catch(() => {});
        if (spare) await remove(spare);
        await run?.();
      };
    },
    // The owner's own words, written or spoken in reply to a card.
    reply(raw: unknown) {
      const m = written.safeParse(raw).data;
      if (!m || m.from.id !== ownerId || m.chat.id !== ownerId) return;
      const text = m.text?.trim();
      if ((!text && !m.voice) || text?.startsWith("/")) return;
      const row = (["shown", "sending", "closed"] as const)
        .flatMap(db.in)
        .find((r) => r.card === m.reply_to_message.message_id);
      const shape = row?.shape[row.step];
      if (!row || !shape) return;
      const refuse = (why: string) => () => say(why, m.message_id);
      const late = refuse(
        "This question is already closed, the agent did not get the answer.",
      );
      if (row.state !== "shown") return late;
      const accept = (value: string) =>
        value.length > answerText
          ? refuse("The answer is longer than 4000 characters. Write it in BB.")
          : advance(row, { pick: [], text: value });
      if (!shape.free) return refuse("You can only choose an option here.");
      if (text) return accept(text);
      return async () => {
        const heard = await voiceRequest(
          options.transcribe,
          m.chat.id,
          m.voice!,
        );
        const now = db.get(row.id);
        if (!heard)
          await refuse(
            "I could not make out the recording. Write the answer as text.",
          )();
        else if (now?.state !== "shown" || now.step !== row.step) await late();
        else await accept(heard)();
      };
    },
  };
}
