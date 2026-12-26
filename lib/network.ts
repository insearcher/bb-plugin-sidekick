import { setTimeout as sleep } from "node:timers/promises";

// Node allows an address with an IPv6 variant only 250 ms to connect, so one
// lost packet fails the whole request. Until a connection is open nothing has
// left the machine, and repeating such a request cannot do anything twice.
// After that only a request that changes nothing may be repeated.
type Failure = { syscall?: string; errors?: Failure[] };
const neverSent = (error: TypeError) => {
  const cause = error.cause as Failure | undefined;
  return (cause?.errors ?? [cause]).every((a) => a?.syscall === "connect");
};

export async function request(
  url: string,
  init: RequestInit,
  changesNothing = false,
) {
  for (const pause of [100, 300, 900])
    try {
      return await fetch(url, init);
    } catch (error) {
      if (init.signal?.aborted || !(error instanceof TypeError)) throw error;
      if (!changesNothing && !neverSent(error)) throw error;
      await sleep(pause, undefined, { signal: init.signal ?? undefined });
    }
  return fetch(url, init);
}
