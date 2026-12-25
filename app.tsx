import { useCallback, useEffect, useState, type ReactNode } from "react";
import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "./server";

type Setup = z.infer<(typeof rpcContract)["setup"]["output"]>;
const refresh = 3000;

function Action({
  children,
  onClick,
}: {
  children: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-8 cursor-pointer items-center rounded-md border border-input px-3 text-xs font-medium hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      {children}
    </button>
  );
}

// The step the owner is on: the key, the one-time link, or a working bot.
function Connection() {
  const rpc = useRpc<typeof rpcContract>();
  const [setup, setSetup] = useState<Setup>();
  const [problem, setProblem] = useState("");
  const [sure, setSure] = useState(false);

  const load = useCallback(async () => {
    try {
      setSetup(await rpc.call("setup"));
    } catch {
      setProblem("The plugin does not respond. Check that it is enabled.");
    }
  }, [rpc]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), refresh);
    return () => clearInterval(timer);
  }, [load]);
  async function run(work: () => Promise<unknown>) {
    setProblem("");
    try {
      await work();
      await load();
    } catch {
      setProblem("That did not work. Try again in a few seconds.");
    }
  }

  const { bot, link, waiting, paired } = setup ?? {};
  return (
    <div className="space-y-3 rounded-lg border border-border bg-card px-4 py-3.5 text-sm">
      {!setup ? (
        <p className="text-subtle-foreground">Loading…</p>
      ) : waiting && bot ? (
        <>
          <p>
            The key works, this is <b>{bot.name}</b> (@{bot.username}). Now show
            the bot its owner.
          </p>
          {link ? (
            <>
              <p>
                <a
                  href={link.url}
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium underline underline-offset-4"
                >
                  Open @{bot.username} in Telegram
                </a>{" "}
                and press Start.
              </p>
              <p className="text-xs text-subtle-foreground">
                The link works once and expires at{" "}
                {new Date(link.until).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
                . Whoever presses Start first becomes the owner of the bot.
              </p>
            </>
          ) : (
            <Action onClick={() => void run(() => rpc.call("invite"))}>
              Get the link
            </Action>
          )}
        </>
      ) : (
        <>
          {setup.status
            .split("\n")
            .filter(Boolean)
            .map((line, i) => (
              <p key={i} className={i ? "text-xs text-subtle-foreground" : ""}>
                {line}
              </p>
            ))}
          {paired &&
            (sure ? (
              <div className="space-y-2">
                <p className="text-xs">
                  The bot will forget you, its chats and its cards. Threads in
                  BB stay. You will need a new link afterwards.
                </p>
                <div className="flex gap-2">
                  <Action
                    onClick={() => {
                      setSure(false);
                      void run(() => rpc.call("release"));
                    }}
                  >
                    Release
                  </Action>
                  <Action onClick={() => setSure(false)}>Keep</Action>
                </div>
              </div>
            ) : (
              <Action onClick={() => setSure(true)}>Change the owner</Action>
            ))}
        </>
      )}
      {problem && (
        <p role="alert" className="text-xs text-destructive-text">
          {problem}
        </p>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "connection",
    title: "Connection",
    description: "The state of the bot and the link for its owner.",
    component: Connection,
  });
});
