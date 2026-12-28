import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { Notice } from "../messages.ts";

type Store = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
};
type Binding = { botId: number; ownerId: number; pairedAt: number };
const positive = z.int().positive();
const state = z.strictObject({
  accounts: z.array(z.strictObject({ id: positive, since: positive })),
  invite: z
    .strictObject({
      digest: z.string().regex(/^[a-f0-9]{64}$/),
      issued: positive,
    })
    .optional(),
  // Named by the owner as @username. Telegram does not tell a bot the ID, so
  // the grant waits for the first message of that account.
  waiting: z
    .array(z.strictObject({ username: z.string(), asked: positive }))
    .optional(),
});
type State = z.infer<typeof state>;
const lifetime = 10 * 60 * 1000;
const patience = 24 * 3600 * 1000;
export const welcome =
  "The account is connected. Write to me directly or mention me in groups I am a member of. I search the web, answer text and voice messages, and read pictures, files and recordings. /new starts the conversation over. Posts and assignments to BB stay with the main account.";
const hash = (code: string) => createHash("sha256").update(code).digest();

// Called only for original, authenticated private messages from userId.
// The primary binding is never changed here.
export function linkedAccounts(
  { botId, ownerId, pairedAt }: Binding,
  store: Store,
  now: () => number = Date.now,
) {
  const key = `telegram.accounts.${botId}.${ownerId}.${pairedAt}`;
  const secondary = (id: number) =>
    Number.isSafeInteger(id) && id > 0 && id !== botId && id !== ownerId;
  async function read() {
    const raw = await store.get(key);
    if (raw === undefined) return { accounts: [] } as State;
    const data = state.safeParse(raw).data;
    if (
      !data ||
      data.accounts.some((a) => !secondary(a.id) || a.since < pairedAt)
    )
      return;
    return data;
  }
  // A changed list always keeps what it does not touch.
  async function change<T>(edit: (data: State) => T | undefined) {
    const data = await read();
    if (!data)
      throw new Notice(
        "Could not read the list of accounts. Nothing was changed.",
      );
    const waiting = data.waiting?.filter((w) => now() - w.asked < patience);
    const next = { ...data, waiting: waiting ?? [] };
    const result = edit(next);
    if (result !== undefined) {
      const { waiting: left, ...rest } = next;
      await store.set(key, left.length ? next : rest);
    }
    return result;
  }
  // The moment of the grant identifies it: a new one is never the old one.
  function add(data: State, id: number, at: number) {
    if (!secondary(id) || data.accounts.some((a) => a.id === id)) return;
    const since = Math.max(at, pairedAt);
    data.accounts.push({ id, since });
    return since;
  }
  const seconds = () => Math.floor(now() / 1000);
  async function update(userId: number, text: string) {
    const cmd = text.trim();
    const join = /^\/join[ \t]+([0-9a-f]{32})$/i.exec(cmd);
    if (join && secondary(userId)) {
      const data = await read();
      const time = now();
      const invite = data?.invite;
      if (
        !data ||
        !invite ||
        time < invite.issued ||
        time - invite.issued >= lifetime ||
        !timingSafeEqual(
          hash(join[1].toLowerCase()),
          Buffer.from(invite.digest, "hex"),
        )
      )
        return;
      const accounts = data.accounts;
      const since = Math.floor(time / 1000);
      if (since < pairedAt) return;
      if (!accounts.some((a) => a.id === userId))
        accounts.push({ id: userId, since });
      // One write both consumes the invitation and grants access.
      const { invite: _, ...rest } = data;
      await store.set(key, { ...rest, accounts });
      return welcome;
    }
    if (userId !== ownerId || !/^\/(?:link|accounts|unlink)(?:\s|$)/i.test(cmd))
      return;
    const data = await read();
    if (!data)
      return "Could not read the list of accounts. Nothing was changed.";
    if (/^\/link$/i.test(cmd)) {
      const code = randomBytes(16).toString("hex");
      await store.set(key, {
        ...data,
        invite: { digest: hash(code).toString("hex"), issued: now() },
      });
      return (
        "Switch to your other account and send me the command below in a direct chat. The code works once, for 10 minutes. Do not share it. The account will be able to ask me questions. Posts and assignments to BB stay with the main account.\n\n/join " +
        code
      );
    }
    if (/^\/accounts$/i.test(cmd)) {
      if (!data.accounts.length)
        return "There are no linked accounts yet. Send /link to connect one.";
      const ids = data.accounts
        .map((a) => a.id + " · linked " + a.since)
        .join("\n");
      return (
        "Linked accounts\n" +
        ids +
        "\n\nTo disconnect an account send /unlink ID."
      );
    }
    if (/^\/unlink(?:\s|$)/i.test(cmd)) {
      const id = Number(/^\/unlink[ \t]+([1-9]\d{0,15})$/i.exec(cmd)?.[1]);
      if (!secondary(id))
        return "Add the ID of a linked account from /accounts after /unlink.";
      const accounts = data.accounts.filter((a) => a.id !== id);
      if (accounts.length === data.accounts.length)
        return "No such account is connected.";
      const { waiting: _, ...rest } = data;
      await store.set(key, { ...rest, accounts });
      return "The account is disconnected.";
    }
  }
  let tail = Promise.resolve();
  function serial<T>(work: () => Promise<T>) {
    const run = tail.then(work);
    tail = run.then(
      () => {},
      () => {},
    );
    return run;
  }
  const named = (username: string) => username.toLowerCase();
  return {
    // The owner has pointed at this account. Undefined when it has access.
    grant: (id: number) =>
      serial(() => change((data) => add(data, id, seconds()))),
    expect: (username: string) =>
      serial(() =>
        change((data) => {
          const others = data.waiting!.filter(
            (w) => w.username !== named(username),
          );
          data.waiting = [
            ...others.slice(-9),
            { username: named(username), asked: now() },
          ];
          return true;
        }),
      ),
    // The expected account has written. The grant covers this very message.
    claim: (id: number, username: string, at: number) =>
      serial(async () => {
        const mine = (w: { username: string }) =>
          w.username === named(username);
        if (!(await read())?.waiting?.some(mine)) return;
        return change((data) => {
          const found = data.waiting!.find(mine);
          if (!found || at < Math.floor(found.asked / 1000)) return;
          data.waiting = data.waiting!.filter((w) => !mine(w));
          return add(data, id, Math.min(at, seconds()));
        });
      }),
    forget: (username: string) =>
      serial(() =>
        change((data) => {
          const left = data.waiting!.filter(
            (w) => w.username !== named(username),
          );
          if (left.length === data.waiting!.length) return;
          data.waiting = left;
          return true;
        }),
      ),
    revoke: (id: number, since?: number) =>
      serial(() =>
        change((data) => {
          const left = data.accounts.filter(
            (a) => a.id !== id || (since !== undefined && a.since !== since),
          );
          if (left.length === data.accounts.length) return;
          data.accounts = left;
          // One of the expected names may be this very account.
          data.waiting = [];
          return true;
        }),
      ),
    async list() {
      const data = await read();
      return {
        active: data?.accounts.map((a) => a.id) ?? [],
        waiting: (data?.waiting ?? [])
          .filter((w) => now() - w.asked < patience)
          .map((w) => w.username),
      };
    },
    async since(userId: number) {
      if (!secondary(userId)) return;
      const value = (await read())?.accounts.find(
        (a) => a.id === userId,
      )?.since;
      return value && value <= Math.floor(now() / 1000) ? value : undefined;
    },
    command: (userId: number, text: string) =>
      serial(() => update(userId, text)),
  };
}
