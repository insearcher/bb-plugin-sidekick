import test from "node:test";
import assert from "node:assert/strict";
import {
  actionWorld,
  binding,
  games,
  groups,
  small,
  news,
} from "./telegram-actions-fixture.mjs";
import { publicationGroups } from "../lib/telegram-publication-groups.ts";
import { botApi } from "../telegram.ts";

const signal = new AbortController().signal;
const reads = (calls) =>
  calls.filter((c) => c.method.startsWith("get")).map((c) => c.method);

test("transient lookups retry once without retrying permission failures", async (t) => {
  const f = await actionWorld(t);
  f.chats.delete(small);
  const calls = [];
  const known = await publicationGroups(f.bb, binding, async (method, body) => {
    if (body.chat_id === small) throw { code: 403 };
    calls.push(method);
    if (body.chat_id === games) throw { code: 403 };
    if (calls.length === 1) throw { code: 0 };
    return f.api(method, body);
  });
  const list = await known.list(signal);
  assert.deepEqual(
    list.map((g) => g.chat),
    [news],
  );
  assert.deepEqual(calls, [
    "getChat",
    "getChat",
    "getChat",
    "getChatMember",
    "getChatMember",
  ]);
});

test("groups are learned from the bot's own events without any message text", async (t) => {
  const f = await actionWorld(t);
  const create = () => publicationGroups(f.bb, binding, f.api);
  const g = await create();
  for (const type of ["private", "channel"])
    await g.observe({ message: { chat: { id: -123, type } } });
  const chat = {
    id: -123,
    type: "group",
    title: "Club",
    permissions: { can_send_messages: true },
  };
  f.chats.set(chat.id, chat);
  await g.observe({ guest_message: { chat } });
  assert.equal(g.count(), 3);
  await g.observe({ message: { chat, text: "sensitive" } });
  await g.observe({ message: { chat } });
  assert.equal((await create()).count(), 4);
  const [key] = await f.bb.storage.kv.list("telegram.publication.");
  assert.deepEqual(await f.bb.storage.kv.get(key), [news, games, small, -123]);
  const list = () => g.list(signal);
  f.flags.role = "member";
  assert.equal((await list()).length, 4);
  chat.permissions.can_send_messages = false;
  assert.equal((await list()).length, 3);
  f.flags.owner = "left";
  assert.equal((await list()).length, 0);
  const event = (status) => ({
    my_chat_member: {
      chat,
      new_chat_member: { user: { id: binding.botId, is_bot: true }, status },
    },
  });
  await g.observe(event("left"));
  assert.equal(g.count(), 3);
  await g.observe(event("administrator"));
  assert.equal(g.count(), 4);
  assert.equal(await g.pinned(-777, signal), undefined);
  assert.deepEqual(f.writes, []);
  // Another pairing of the same bot starts with an empty list.
  const next = await publicationGroups(
    f.bb,
    { ...binding, pairedAt: 11 },
    f.api,
  );
  assert.equal(next.count(), 0);
});

test("a group is found by its title or public name", async (t) => {
  const known = [
    ...groups.slice(0, 2),
    { chat: -123, title: "1000000000000 members" },
  ];
  const f = await actionWorld(t, { known });
  f.chats.get(news).username = "club";
  for (const [group, chat] of [
    ["Newsroom", news],
    ["  newsROOM  ", news],
    ["1000000000000 members", -123],
    ["@club", news],
  ]) {
    f.writes.length = 0;
    await f.actions.publish(f.owner(), { group, text: "# Post" });
    assert.equal(f.writes[0].body.chat_id, chat, group);
  }
  f.chats.get(games).title = "Newsroom";
  await assert.rejects(
    f.actions.publish(f.owner(), { group: "Newsroom", text: "# Post" }),
    /Several groups/,
  );
});

test("a known group needs only its own live rights", async (t) => {
  const extra = Array.from({ length: 9 }, (_, i) => ({
    chat: -400 - i,
    title: "Group " + i,
  }));
  const known = [...groups.slice(0, 2), ...extra];
  const f = await actionWorld(t, { known });
  f.calls.length = 0;
  const input = { group: "Newsroom", text: "# Plan" };
  await f.actions.publish(f.work, input);
  // Names come from every known group, rights only from the one that matches.
  assert.equal(reads(f.calls).filter((m) => m === "getChat").length, 11);
  assert.equal(reads(f.calls).filter((m) => m === "getChatMember").length, 2);
  f.calls.length = 0;
  await f.click("yes");
  assert.deepEqual(reads(f.calls), [
    "getChat",
    "getChatMember",
    "getChatMember",
  ]);
  assert.equal(f.writes.length, 1);
});

test("a namesake without rights does not block the group photo", async (t) => {
  const f = await actionWorld(t);
  f.flags.owner = "creator";
  const find = async (name) =>
    (await publicationGroups(f.bb, binding, f.api)).avatarTarget(signal, name);
  f.chats.get(small).title = "Newsroom";
  await assert.rejects(find("Newsroom"), /Several available groups/);
  f.chats.delete(small);
  assert.equal((await find("newsroom")).id, news);
  assert.equal((await find(games)).id, games);
  await assert.rejects(find(-999), /no available group/);
});

test("the photo upload accepts only a JPEG for a group", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_, params) => {
    requests.push(params);
    return Response.json({ ok: true, result: true });
  });
  const api = botApi("90015:" + "x".repeat(34), signal);
  const photo = new File([Buffer.from("ffd8ff", "hex")], "avatar.jpg", {
    type: "image/jpeg",
  });
  for (const body of [
    { chat_id: news, photo: "https://example.test" },
    { chat_id: 42, photo },
    {
      chat_id: news,
      photo: new File(["x"], "a.png", { type: "image/png" }),
    },
  ])
    await assert.rejects(api("setChatPhoto", body));
  await api("setChatPhoto", { chat_id: news, photo });
  assert.equal(requests.length, 1);
  const form = requests[0].body;
  assert.deepEqual([...form.keys()], ["chat_id", "photo"]);
  assert.equal(form.get("chat_id"), String(news));
  assert.equal(form.get("photo").type, "image/jpeg");
});
