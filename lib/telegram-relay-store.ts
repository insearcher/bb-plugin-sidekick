import { randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  callSchema,
  digest,
  ownDialog,
  type Binding,
  type Call,
  type Route,
} from "./telegram-routes.ts";
import { watchSchema } from "./telegram-turn.ts";
import { telegramDatabase } from "./telegram-db.ts";

const positive = z.int().positive();
export const addressSchema = z.union([
  z.strictObject({ chat_id: z.int(), message_id: positive }),
  z.strictObject({ inline_message_id: z.string().min(1) }),
]);
export type Address = z.infer<typeof addressSchema>;
const id = z.string().regex(/^[a-f0-9]{24}$/);
// Who has noticed an attempt to break the bot: the check before the answer,
// the agent itself, or the look at what the agent has done.
const alarm = z.strictObject({
  by: z.enum(["check", "agent", "action"]),
  reason: z.string().min(1).max(400),
});
export type Alarm = z.infer<typeof alarm>;
const job = z
  .strictObject({
    id,
    call: callSchema.safeExtend({
      text: callSchema.shape.text.or(z.literal("")),
    }),
    // The chosen thread, or before the choice the exact menu.
    route: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    phase: z.enum([
      "new",
      "posting",
      "choice",
      "cancel",
      "chat",
      "answering",
      "bb",
      "watch",
      "delivering",
      "review",
      "approved",
      "kept",
      "applying",
    ]),
    address: addressSchema.optional(),
    picker: z
      .strictObject({ chat_id: positive, message_id: positive })
      .optional(),
    pinThreadId: z
      .string()
      .regex(/^thr_[a-z0-9_-]+$/)
      .optional(),
    // The BB thread that answers for the bot in this chat.
    chat: z.string().optional(),
    // That thread has decided that only the owner should read the answer.
    aside: z.literal(true).optional(),
    // The beginning of an additional account's message, only until it is
    // answered. Then the owner sees both in one report.
    words: z.string().max(1100).optional(),
    alarms: z.array(alarm).max(3).optional(),
    // The preview stays in the owner's DM. Re-read the same completed BB
    // turn and verify the exact rendered content before a public edit.
    review: z
      .strictObject({
        message: positive,
        hash: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .optional(),
    lastStatus: z.string().optional(),
    watch: watchSchema.optional(),
    expires: positive,
  })
  .refine(({ phase, review, watch, address, call, chat }) => {
    if (["review", "approved", "kept"].includes(phase) && !review) return false;
    if (!review) return phase !== "applying" || ownDialog(call) || !!chat;
    return !!(
      watch?.accepted &&
      watch.turnId &&
      !call.self &&
      !ownDialog(call) &&
      address &&
      (call.guest
        ? "inline_message_id" in address
        : "chat_id" in address &&
          call.chat < 0 &&
          address.chat_id === call.chat)
    );
  })
  .refine(
    ({ picker, call }) =>
      !picker || (!call.self && picker.chat_id === call.actor),
  )
  .refine((value) =>
    value.watch ? !value.call.text && !value.call.quote : !!value.call.text,
  )
  .refine(
    ({ call, address }) =>
      !address ||
      ("inline_message_id" in address
        ? !ownDialog(call)
        : address.chat_id === call.chat),
  );
export type RelayJob = z.infer<typeof job>;

// Keep only an opaque deduplication receipt after completion. The plugin DB
// is local to this BB. Never store a thread's transcript, final answer, API
// token or the original Telegram update.
export function relayStore(bb: BbPluginApi) {
  const db = telegramDatabase(bb);
  const insert = db.prepare(
    "INSERT INTO telegram_relay(id,source,updated,payload) VALUES(?,?,?,?) ON CONFLICT(source) DO NOTHING",
  );
  const save = db.prepare(
    "UPDATE telegram_relay SET updated=?, payload=? WHERE id=? AND payload IS NOT NULL",
  );
  const get = db.prepare(
    "SELECT payload FROM telegram_relay WHERE id=? AND payload IS NOT NULL",
  );
  const pending = db.prepare(
    "SELECT id FROM telegram_relay WHERE payload IS NOT NULL ORDER BY rowid",
  );
  const purge = db.prepare(
    "DELETE FROM telegram_relay WHERE (updated < ? AND payload IS NULL) OR updated < ?",
  );
  return {
    add(binding: Binding, call: Call) {
      const now = Date.now();
      const source = digest(
        [
          binding.botId,
          binding.ownerId,
          binding.pairedAt,
          call.chat,
          call.message,
        ].join("/"),
      );
      const value = job.parse({
        id: randomBytes(12).toString("hex"),
        call,
        phase: "new",
        expires: now + 300000,
      });
      return insert.run(value.id, source, now, JSON.stringify(value))
        .changes === 1
        ? value.id
        : undefined;
    },
    save(value: RelayJob) {
      if (
        save.run(Date.now(), JSON.stringify(job.parse(value)), value.id)
          .changes !== 1
      )
        throw Error("Closed Telegram request");
    },
    get(id: string) {
      const row = get.get(id) as { payload: string } | undefined;
      if (!row) return;
      const parsed = job.safeParse(JSON.parse(row.payload));
      if (parsed.success && parsed.data.id === id) return parsed.data;
      // A request from another version cannot be resumed safely.
      save.run(Date.now(), null, id);
    },
    finish(id: string) {
      save.run(Date.now(), null, id);
    },
    pending: () => (pending.all() as { id: string }[]).map((r) => r.id),
    purge() {
      purge.run(Date.now() - 86400000, Date.now() - 8 * 86400000);
    },
  };
}

export const routeHash = (
  { botId, ownerId, pairedAt }: Binding,
  route: Route,
) => digest(JSON.stringify([botId, ownerId, pairedAt, route]));

// Until a decision, bind button positions to the exact ordered menu. After
// selection only the chosen thread is needed to submit and track a request.
export const optionsHash = (binding: Binding, routes: Route[]) =>
  digest(JSON.stringify(routes.map((r) => routeHash(binding, r))));

export type RelayStore = ReturnType<typeof relayStore>;
