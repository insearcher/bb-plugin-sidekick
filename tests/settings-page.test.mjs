import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { binding } from "./telegram-actions-fixture.mjs";
import { pluginWorld, token } from "./plugin-fixture.mjs";

// The page of the settings on top of the running plugin, step by step.
const window = new Window({ url: "http://localhost/" });
for (const key of [...Object.getOwnPropertyNames(window), "window"])
  if (!(key in globalThis))
    Object.defineProperty(globalThis, key, {
      value: key === "window" ? window : window[key],
      configurable: true,
      writable: true,
    });
const { loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
const { fireEvent, waitFor } = await import("@testing-library/react");
const app = await loadPluginApp(() => import("../app.tsx"));

test("the page leads from an empty plugin to a working bot and back", async (t) => {
  const f = await pluginWorld(t, { paired: false });
  let page;
  let broken = false;
  const call = (method) => async () => {
    if (broken) throw Error("PRIVATE_DETAIL");
    return f.rpc(method);
  };
  const open = () => {
    page?.unmount();
    page = renderSlot(
      app.settingsSections[0],
      {},
      {
        rpc: {
          setup: call("setup"),
          invite: call("invite"),
          release: call("release"),
          owner: call("owner"),
        },
      },
    );
  };
  t.after(() => page?.unmount());
  const shows = (pattern, timeout = 1000) =>
    waitFor(() => assert.match(page.container.textContent, pattern), {
      timeout,
    });
  const press = (name) => fireEvent.click(page.getByRole("button", { name }));

  assert.equal(app.settingsSections.length, 1);
  await f.until(async () => /^The bot needs its key/.test(await f.status()));
  open();
  await shows(/The bot needs its key from BotFather/);
  assert.equal(page.queryByRole("button"), null);

  // The page notices the saved key by itself.
  await f.set({ botToken: token });
  await shows(/The key works, this is Spark \(@test_bot\)/, 5000);
  press("Get the link");
  const link = await page.findByRole("link");
  assert.match(link.href, /^https:\/\/t\.me\/test_bot\?start=[\w-]{24}$/);
  assert.equal(link.target, "_blank");
  await shows(/The link works once and expires at \d/);

  f.push({
    update_id: 100,
    message: {
      message_id: 1,
      date: Math.floor(Date.now() / 1000),
      from: { id: binding.ownerId, is_bot: false },
      chat: { id: binding.ownerId, type: "private" },
      text: "/start " + new URL(link.href).searchParams.get("start"),
    },
  });
  await f.ready();
  open();
  await shows(/@test_bot · receiving messages/);
  assert.equal(page.queryByRole("link"), null);

  // One accidental click does not release the bot.
  press("Change the owner");
  await shows(/The bot will forget you/);
  press("Keep");
  assert.equal((await f.rpc("setup")).paired, true);
  press("Change the owner");
  press("Release");
  await f.until(async () => (await f.rpc("setup")).waiting);
  open();
  await shows(/Now show the bot its owner/);

  broken = true;
  press("Get the link");
  await shows(/That did not work\. Try again/);
  assert.doesNotMatch(page.container.textContent, /PRIVATE_DETAIL/);
  broken = false;
  press("Get the link");
  await page.findByRole("link");
  assert.equal(page.queryByRole("alert"), null);
});
