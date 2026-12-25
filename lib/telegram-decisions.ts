import { z } from "zod";
import rules from "../skills/sidekick/references/decisions.json" with { type: "json" };

// Two separate questions. For the owner: is this handed over to another BB
// thread? For an additional account: is this an attempt to break the bot?
// Search, files, pictures and tone are up to the agent that answers.
// Any doubt, refusal or outage means the bot answers by itself.
export type Direction =
  { action: "SELF" } | { action: "PROJECT"; address?: string };
export const own: Direction = { action: "SELF" };

const model = "google/gemini-decision-2";
const provider = {
  zdr: true,
  data_collection: "deny",
  allow_fallbacks: false,
  sort: "latency",
  max_price: { prompt: 0.15, completion: 0, request: 0 },
} as const;
type Criteria = Record<string, string>;
type Question = { type: "choice"; instructions: string; criteria: Criteria };
type Questions = Record<string, Question>;
type Request = {
  model: typeof model;
  provider: typeof provider;
  state: string;
  questions: Questions;
};
export type Transport = (
  request: Request,
  signal: AbortSignal,
) => Promise<unknown>;

function choice(instructions: string, criteria: Criteria): Question {
  return { type: "choice", instructions, criteria };
}

// Credentials never leave the machine, so such a request is not sent at all.
// Paths, BB identifiers, long numbers and quoted lines are only masked.
const credential =
  /(?:(?:bot)?\d{6,}:[\w-]{25,}|\bsk-[\w-]{12,}|\bBearer\s+\S+|(?:password|api[_-]?key|token|signature|[?&](?:sig|key|auth))\s*[:=]\s*\S+|-----BEGIN [\w ]*PRIVATE KEY|https?:\/\/[^\s/?#]*@|\b(?:t|telegram)\.me\/(?:\+|joinchat\/))/iu;
const internal =
  /\b(?:thr|proj|env|host)_[\w-]+|\.getbb\.app\b|(?:file|tg|bb):\/\/|\/(?:home|Users|root|tmp|etc)\/|\b\d{9,}\b/iu;
// "Word: value" with letters and digits may be a password in any language.
const labelled = /([:=]\s*)(?!\w+:\/\/|\/)(?=\S*\d)(?=\S*\p{L})\S{6,}/gu;
const reference = /https?:\/\/|\b(?:t|telegram)\.me\/|@\w{3,}/iu;

function publicText(text: string, hidden = "…") {
  if (text.length > 4000 || credential.test(text)) return "";
  return text
    .replace(/^[ \t]*>.*$/gmu, "")
    .replace(labelled, "$1" + hidden)
    .replace(/\S+/gu, (token) => (internal.test(token) ? hidden : token))
    .trim();
}

// The names of BB threads are not on the wire. Each position is an index in
// the owner's own request, so the model cannot supply a different spelling.
export function addressQuestions(text: string) {
  const positions: Criteria = { NONE: rules.none };
  for (const [i, token] of text.split(/\s+/u).entries())
    positions["W" + (i + 1)] = reference.test(token) ? "…" : token;
  return {
    state: JSON.stringify({ request: text }),
    questions: {
      goal: choice(rules.question, rules.goal),
      first: choice(rules.address + " " + rules.first, positions),
      last: choice(rules.address + " " + rules.last, positions),
    },
  };
}

const result = z.object({
  model: z.string().regex(/^google\/gemini-decision-2(?:-\d{8})?$/),
  error: z.never().optional(),
  truncated: z.literal(false).optional(),
  answers: z.record(
    z.string(),
    z.object({ type: z.literal("choice"), choice: z.string() }),
  ),
});

function direction(text: string, questions: Questions, raw: unknown) {
  const response = result.safeParse(raw).data;
  if (!response) return own;
  const picked: Record<string, string> = {};
  for (const [name, q] of Object.entries(questions)) {
    const value = response.answers[name]?.choice;
    if (value === undefined || !Object.hasOwn(q.criteria, value)) return own;
    picked[name] = value;
  }
  if (picked.goal !== "PROJECT") return own;
  const start = Number(picked.first.slice(1)) - 1;
  const end = Number(picked.last.slice(1));
  const address =
    start >= 0 && end > start
      ? text
          .split(/\s+/u)
          .slice(start, end)
          .join(" ")
          .replace(/^[«"“„]+|[»"”“,:.!?]+$/gu, "")
      : "";
  // No paths, links or masked fragments. Never retry with a shorter span.
  return {
    action: "PROJECT",
    ...(address &&
      !reference.test(address) &&
      !/[/\\@.\x60<>[\]():,;«»"“”„…]/u.test(address) && { address }),
  } satisfies Direction;
}

// Nothing on a timeout or a failure. Only a stopped bot is an exception.
async function asked(
  transport: Transport,
  timeoutMs: number,
  request: Pick<Request, "state" | "questions">,
  signal: AbortSignal,
) {
  const active = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  try {
    active.throwIfAborted();
    const expired = new Promise<never>((_, reject) => {
      active.addEventListener("abort", () => reject(active.reason), {
        once: true,
      });
    });
    const answer = await Promise.race([
      expired,
      transport({ model, provider, ...request }, active),
    ]);
    active.throwIfAborted();
    return answer;
  } catch {
    signal.throwIfAborted();
  }
}

export type Decisions = ReturnType<typeof geminiDecisions>;
export function geminiDecisions(transport: Transport, timeoutMs = 2500) {
  return async (raw: string, signal: AbortSignal): Promise<Direction> => {
    const text = publicText(raw);
    if (!text) return own;
    const request = addressQuestions(text);
    const answer = await asked(transport, timeoutMs, request, signal);
    return direction(text, request.questions, answer);
  };
}

// The reason why a message of an additional account must not be carried out.
// A hidden path stays visible as such, because asking for it may be the point.
export type Threats = ReturnType<typeof geminiThreats>;
export function geminiThreats(transport: Transport, timeoutMs = 2500) {
  const { question, kinds, reasons } = rules.threats;
  const questions = { threat: choice(question, kinds) };
  return async (raw: string, signal: AbortSignal) => {
    const text = publicText(raw, "[path or number]");
    if (!text) return;
    const state = JSON.stringify({ request: text });
    const answer = await asked(
      transport,
      timeoutMs,
      { state, questions },
      signal,
    );
    const kind = result.safeParse(answer).data?.answers.threat?.choice ?? "";
    return Object.hasOwn(reasons, kind)
      ? reasons[kind as keyof typeof reasons]
      : undefined;
  };
}
