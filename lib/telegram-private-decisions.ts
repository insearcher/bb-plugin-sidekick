import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { request } from "./network.ts";
import { telegramDatabase } from "./telegram-db.ts";
import {
  geminiDecisions,
  geminiThreats,
  type Decisions,
  type Threats,
  type Transport,
} from "./telegram-decisions.ts";
import { percentiles } from "./telegram-timing.ts";

// One cumulative allowance for this installation, not one per start, key,
// account or day. USD in billionths. Reserve the entire 262144-token
// context at the provider ceiling of $0.15/M (no output or request fees).
const scale = 1_000_000_000;
const hold = 40_000_000;
const endpoint = "https://openrouter.ai/api/v1/decisions";
const usage = z.object({
  input_tokens: z.int().nonnegative().max(262144),
  cost: z
    .number()
    .nonnegative()
    .max(hold / scale),
  is_byok: z.literal(false).optional(),
});
type Balance = { nanos: number; calls: number; unknown: number };
export type DecisionPilot = {
  status: () => string;
  decide?: Decisions;
  suspect?: Threats;
};

const usable = (key: string | undefined) =>
  !!key && /^[a-zA-Z0-9._-]+$/.test(key);

// The owner's own OpenRouter key and limit, read again for every request.
export async function decisionPilot(
  bb: BbPluginApi,
  options: {
    key: () => Promise<string | undefined>;
    // USD for the whole life of this installation.
    limit: () => number;
  },
  send: typeof request = request,
): Promise<DecisionPilot> {
  const budget = () => Math.round(options.limit() * scale);
  const first = await options.key();
  if (!first)
    return {
      status: () =>
        "Assignments to threads · only with /bb without an OpenRouter key, the bot does the rest itself",
    };
  try {
    if (!usable(first)) throw Error("Invalid key");
    const db = telegramDatabase(bb);
    db.prepare(
      "INSERT OR IGNORE INTO telegram_private_decisions VALUES(1,0,0,0)",
    ).run();
    const current = db.prepare(
      "SELECT nanos, calls, unknown FROM telegram_private_decisions WHERE id=1",
    );
    const reserve = db.prepare(
      "UPDATE telegram_private_decisions SET nanos=nanos+?, calls=calls+1, unknown=unknown+1 WHERE id=1 AND nanos<=?",
    );
    const settle = db.prepare(
      "UPDATE telegram_private_decisions SET nanos=nanos-?, unknown=unknown-1 WHERE id=1 AND unknown>0 AND nanos>=?",
    );
    const latency: number[] = [];
    let paused = false;
    const transport: Transport = async (request, signal) => {
      if (paused) throw Error();
      const credential = await options.key();
      if (!usable(credential)) {
        paused = true;
        throw Error();
      }
      signal.throwIfAborted();
      // A conditional SQLite update also protects concurrent requests and
      // persists an unresolved charge if a process dies before the response.
      if (reserve.run(hold, budget() - hold).changes !== 1) throw Error();
      const start = performance.now();
      const res = await send(endpoint, {
        method: "POST",
        signal,
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + credential,
        },
        body: JSON.stringify({
          ...request,
          provider: { ...request.provider, only: ["google-vertex/global"] },
        }),
      });
      if (!res.ok) {
        if ([400, 401, 402, 403, 404].includes(res.status)) paused = true;
        throw Error();
      }
      const result = await res.json();
      signal.throwIfAborted();
      const info = usage.safeParse(result?.usage);
      if (!info.success) {
        paused = true;
        throw Error();
      }
      const amount = Math.ceil(info.data.cost * scale);
      if (settle.run(hold - amount, hold).changes !== 1) throw Error();
      latency.push(Math.round(performance.now() - start));
      if (latency.length > 50) latency.shift();
      return result;
    };
    return {
      decide: geminiDecisions(transport),
      suspect: geminiThreats(transport),
      status() {
        const { nanos, calls, unknown } = current.get() as Balance;
        const state = paused
          ? "paused, the bot answers everything itself"
          : nanos > budget() - hold
            ? "the limit is used up, the bot answers everything itself"
            : "on";
        const dollars = (value: number) =>
          "$" + String(Number((value / scale).toFixed(9)));
        return (
          "Choice of the recipient · Gemini Decision 2 · " +
          state +
          " · requests " +
          calls +
          " · counted " +
          dollars(nanos) +
          " of " +
          dollars(budget()) +
          (unknown ? " · cost not confirmed " + unknown : "") +
          (latency.length
            ? " · API (" + latency.length + ") " + percentiles([...latency])
            : "")
        );
      },
    };
  } catch {
    return {
      status: () =>
        "Choice of the recipient · Gemini is off, check the OpenRouter key. The bot answers everything itself, use /bb for another thread.",
    };
  }
}
