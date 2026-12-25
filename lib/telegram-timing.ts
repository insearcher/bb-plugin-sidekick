// One process-local clock per update. Never put performance.now() or
// correlation identifiers in the durable job or in model input.
export type ReplyClock = {
  received: number;
  first?: number;
  decision?: number;
  execute?: number;
  route?: "SELF" | "PROJECT" | "ERROR";
  interactive?: boolean;
  voice?: boolean;
};
export type ReplyTime = {
  total: number;
  before: number;
  work: number;
  after: number;
  first?: number;
  decision?: number;
  route?: ReplyClock["route"];
  interactive?: boolean;
  voice?: boolean;
};

export async function timedChoice<T>(
  clock: ReplyClock | undefined,
  fn: () => Promise<T>,
) {
  if (!clock) return fn();
  const start = performance.now();
  try {
    return await fn();
  } finally {
    clock.decision = (clock.decision ?? 0) + performance.now() - start;
  }
}

export function elapsed(
  clock: ReplyClock,
  answered: number,
  done = performance.now(),
): ReplyTime {
  const execute = clock.execute ?? answered;
  return {
    total: Math.round(done - clock.received),
    before: Math.max(
      0,
      Math.round(execute - clock.received - (clock.decision ?? 0)),
    ),
    work: Math.round(answered - execute),
    after: Math.round(done - answered),
    ...(clock.first !== undefined && {
      first: Math.round(clock.first - clock.received),
    }),
    ...(clock.decision !== undefined && {
      decision: Math.round(clock.decision),
    }),
    ...(clock.route && { route: clock.route }),
    ...(clock.interactive && { interactive: true }),
    ...(clock.voice && { voice: true }),
  };
}

export function percentiles(numbers: number[]) {
  numbers.sort((a, b) => a - b);
  const at = (p: number) => numbers[Math.ceil(numbers.length * p) - 1];
  return "p50 " + at(0.5) + " ms, p95 " + at(0.95) + " ms";
}

export function timingStatus(recent: ReplyTime[]) {
  const last = recent.at(-1);
  if (!last) return "";
  const parts: string[] = [];
  const plain = recent.filter(
    (s) => !s.interactive && !s.voice && s.route === "SELF",
  );
  if (plain.length) {
    const totals = plain.map((s) => s.total);
    parts.push(
      "Answers to text within 30 s: " +
        totals.filter((t) => t <= 30000).length +
        "/" +
        totals.length +
        ", " +
        percentiles(totals),
    );
  }
  const choices = recent.flatMap((s) =>
    s.decision === undefined ? [] : [s.decision],
  );
  if (choices.length)
    parts.push("Choice (" + choices.length + ") " + percentiles(choices));
  // Only fixed labels. Do not mix long-running project jobs or the time
  // spent waiting for a button with the latency objective for short replies.
  for (const kind of ["PROJECT", "ERROR", "voice", "with a question"]) {
    const samples = recent.filter((s) =>
      s.interactive
        ? kind === "with a question"
        : s.voice
          ? kind === "voice"
          : s.route === kind,
    );
    if (samples.length)
      parts.push(
        kind +
          " (" +
          samples.length +
          ") " +
          percentiles(samples.map((s) => s.total)),
      );
  }
  parts.push(
    "Last one: total " +
      last.total +
      (last.first === undefined ? "" : ", to the status " + last.first) +
      ", preparation " +
      last.before +
      (last.decision === undefined ? "" : ", choice " + last.decision) +
      ", waiting " +
      last.work +
      ", delivery " +
      last.after +
      " ms.",
  );
  return "\n" + parts.join(" · ");
}
