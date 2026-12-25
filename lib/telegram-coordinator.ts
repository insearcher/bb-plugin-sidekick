import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Notice } from "../messages.ts";
import type { AccountAccess } from "./telegram-accounts.ts";
import type { AlarmDesk } from "./telegram-alarms.ts";
import { chatThreads } from "./telegram-chats.ts";
import { memory, stillPaired, type Place } from "./telegram-connection.ts";
import type { Decisions, Threats } from "./telegram-decisions.ts";
import type { telegramRelay } from "./telegram-relay.ts";
import type { Binding } from "./telegram-routes.ts";
import { telegramAgent } from "./telegram-turn.ts";

// One connection of the bot: its owner, its agent and the parts that need
// each other. The tools of an agent look here for the request it answers.
export type Coordinator = ReturnType<typeof telegramCoordinator>;
export function telegramCoordinator(
  bb: BbPluginApi,
  binding: Binding,
  name: string,
  place: Place,
  lifetime: AbortSignal,
  options: {
    decide?: Decisions;
    suspect?: Threats;
    // The BB user who may add a clarification to a running task.
    ownerUserId?: string;
  } = {},
) {
  const store = memory(bb);
  async function current(signal: AbortSignal) {
    signal.throwIfAborted();
    if (!(await stillPaired(store, binding)))
      throw new Notice("The owner of the bot has changed. Nothing was sent.");
    signal.throwIfAborted();
  }
  const { decide, suspect, ownerUserId } = options;
  const agent = telegramAgent(place, current, lifetime, decide, suspect);
  return {
    name,
    current,
    agent,
    ownerUserId,
    chats: chatThreads(bb, agent, name),
    relay: undefined as
      | Pick<ReturnType<typeof telegramRelay>, "acting" | "aside" | "alarm">
      | undefined,
    accounts: undefined as Pick<AccountAccess, "run"> | undefined,
    alarms: undefined as AlarmDesk | undefined,
  };
}
