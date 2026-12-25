import type { BbPluginApi } from "@get-bb/plugin-sdk";

// Migrations are numbered per plugin, including when only one feature is on.
export function telegramDatabase(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    // Requests in progress. Only a receipt stays when one is answered.
    "CREATE TABLE telegram_relay(id TEXT PRIMARY KEY, source TEXT UNIQUE NOT NULL, updated INTEGER NOT NULL, payload TEXT)",
    "CREATE TABLE telegram_private_decisions(id INTEGER PRIMARY KEY CHECK(id=1), nanos INTEGER NOT NULL CHECK(nanos>=0), calls INTEGER NOT NULL, unknown INTEGER NOT NULL)",
    // One BB thread per Telegram chat, with the pages it has opened.
    "CREATE TABLE telegram_chats(peer TEXT PRIMARY KEY, thread TEXT NOT NULL, used INTEGER NOT NULL, links TEXT NOT NULL)",
    // Posts, edits and group photos: waiting for the owner, done or undone.
    "CREATE TABLE telegram_actions(id TEXT PRIMARY KEY, created INTEGER NOT NULL, state TEXT NOT NULL, source TEXT NOT NULL, payload TEXT NOT NULL, photo BLOB)",
    // The bot's own messages in groups, to read and correct them later.
    "CREATE TABLE telegram_sent(id INTEGER PRIMARY KEY AUTOINCREMENT, chat INTEGER NOT NULL, message INTEGER NOT NULL, created INTEGER NOT NULL, title TEXT NOT NULL, link TEXT, text TEXT NOT NULL, format TEXT NOT NULL, UNIQUE(chat, message))",
    // Questions of BB agents that wait for the owner. Never their text.
    "CREATE TABLE telegram_questions(id TEXT PRIMARY KEY, interaction TEXT UNIQUE NOT NULL, due INTEGER NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL)",
    // BB sessions the owner has started from Telegram. Never their task.
    "CREATE TABLE telegram_sessions(id TEXT PRIMARY KEY, source TEXT UNIQUE NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL, title TEXT NOT NULL, thread TEXT UNIQUE, card INTEGER)",
  ]);
  return db;
}
