# Sidekick

A plugin for [BB](https://getbb.app) that gives you your own Telegram bot. It answers in direct chats and groups, hands work to BB threads, starts new sessions, publishes posts and brings you agents' questions. You choose the name, the picture and the character of the bot, Sidekick is only the name of the project.

> **Early version.** The tests pass, but few people have installed it from scratch yet. If you get stuck, [open an issue](https://github.com/insearcher/bb-plugin-sidekick/issues), say at which step and add the output of `bb sidekick status`. Never show anyone the bot key or the one-time link.

The whole approach rests on three decisions.

- **The bot listens to one person.** Whoever connected it is the owner. The owner's request is carried out at once, and anything an agent in BB proposes waits for a Yes.
- **The agent understands the request, not the code.** The rules are plain text in the `skills/` folder. The code is responsible for access, delivery and undo.
- **Every chat has its own BB thread.** The bot remembers the conversation and never mixes chats.

The full list of features is in [PLUGIN_OVERVIEW.md](PLUGIN_OVERVIEW.md).

## What you need

- A machine with BB 0.52 or newer that is always on. While it sleeps, the bot is silent.
- Codex connected in this BB. Other agents are not supported yet, but your new sessions can use any model in BB.
- Mac or Linux.
- A Telegram account.

Codex handles the requests within your subscription. Keys for Deepgram and OpenRouter are only needed for optional features.

The bot answers in the language you write in. Buttons and service messages are in English.

## Installation

1. Open [@BotFather](https://t.me/BotFather) in Telegram, send `/newbot` and choose a name. The bot will call itself by that name. BotFather sends you a key that looks like `123456:ABC…`.
2. Install the plugin on the machine that runs BB.

   ```sh
   bb plugin install https://github.com/insearcher/bb-plugin-sidekick
   ```

3. Open the settings of the Sidekick plugin in BB and paste the key into “Bot key”.
4. In the “Connection” section of the same page press “Get the link”, open it in Telegram and press Start. The link works once, for 15 minutes. Without a BB window you get it with `bb sidekick setup`.
5. Wait for the message “Done” and write any question to the bot.

The plugin creates the thread it needs in the Personal project. `bb plugin update sidekick` installs a new version and keeps your settings.

### Calling the bot in a group

Add it to the group and write `@bot_name` with a question. The bot can change the group picture only if you give it the right to change the group info.

If the bot does not react to a mention in a group, the usual reason is the privacy mode of Telegram. Send BotFather `/setprivacy`, choose the bot and `Disable`, then remove the bot from the group and add it again. It will receive the other messages too, but it skips them: the plugin only takes your requests to the bot.

The bot settings in BotFather also have a Guest Mode. With it you can mention the bot where it has not been added, for example in a conversation with a friend.

## Optional features

| Feature                             | What to do                                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Character of the bot                | Describe it in a couple of sentences in “Character”                                                                     |
| Files, pictures and recordings      | Install `ffmpeg`, run `bb sidekick files` once and turn on “Files and pictures”                                         |
| Voice messages                      | Paste a [Deepgram](https://deepgram.com) key. Recordings go to that service                                             |
| Assignments in words, without `/bb` | Paste an [OpenRouter](https://openrouter.ai) key. The text of a request goes to Gemini, the settings limit the spending |
| An Open button on session cards     | Enter the address at which you open BB                                                                                  |

To give work to a BB thread, pin it. The bot only sees pinned threads.

## Before you install

- **The agent works on your machine with the access BB has.** The owner of the bot can read files, start sessions and write to your groups. Do not give anyone the key or the one-time link.
- **Link only your own accounts.** Linking is meant for your second phone or work profile. Such an account can only ask questions and send voice messages, pictures and files to read, but it is your Codex that answers, and the recordings go to Deepgram with your key.
- **Everyone in a group sees the answer.** Say “answer me privately” if it is only for you.
- **One bot, one program.** If another service already uses the key, create a separate bot.
- The keys stay in the secret settings of BB on your machine. The interface, the logs and the answers do not show them.

## If the bot is silent

`bb sidekick status` says where it stopped. The plugin settings show the same.

| State                                 | What to do                                                           |
| ------------------------------------- | -------------------------------------------------------------------- |
| The bot needs its key                 | Paste the key from BotFather                                         |
| Telegram did not accept the bot key   | Copy the key again or get a new one with `/token` in BotFather       |
| Waiting for its owner                 | Get the link and press Start                                         |
| Another program already uses this bot | Stop it or create a separate bot                                     |
| Codex is not connected                | Connect Codex in the BB settings. The bot notices it within a minute |

To pass the bot to another person or to a new account of yours, press “Change the owner”. The bot forgets its chats, cards and linked accounts.

## Share the bot with another plugin

Telegram gives the messages of a bot to one program only. If another BB plugin wants to work through the same bot, enter its ID in “Plugins that share the bot”. [Greenlight](https://github.com/insearcher/bb-plugin-greenlight) can do this: paste the same key there and turn on “Bot of another plugin”.

To support it in your own plugin, register an RPC method `receive`. Before Sidekick handles an update of the Bot API, it calls the method of every listed plugin in turn:

```ts
receive: {
  input: z.object({ update: z.looseObject({ update_id: z.number() }) }),
  output: z.object({ taken: z.boolean(), context: z.string().optional() }),
},
```

- `taken: true` means that the update is yours. Sidekick does not answer it.
- `context` is added to the owner's request as data, for example the earlier messages of a conversation. In other updates it is ignored.
- Answer within five seconds and do longer work afterwards. Without an answer Sidekick tries twice more and goes on, so the same update can come again.
- Your plugin sees everything the bot receives: groups, edited messages and, if the owner has connected the bot to their Telegram account, their private conversations. Business updates of other people's accounts are not passed on.

The method `send` of Sidekick writes to the owner's direct chat with the bot: `{ text, buttons?: [{ text, data }], press? }`. A press on a button comes to your `receive` as a `callback_query`. Pass its ID as `press` when you answer it.

## Development

```sh
npm install
npm test
npm run typecheck
npm run format
npm run build
```

To try your changes in BB, install the plugin from its folder with `bb plugin install .`, then run `npm run build` and `bb plugin reload sidekick` after each change. Keep the folder, the plugin runs from it.

The tests need no keys, no Telegram and no running BB: `tests/plugin-fixture.mjs` stands in for them. Checks of group pictures and documents are skipped unless `.venv` has the packages from `skills/sidekick-documents/scripts/requirements.txt`.

| Where to look                | What is there                                     |
| ---------------------------- | ------------------------------------------------- |
| `skills/telegram-chat`       | How the bot answers its owner                     |
| `skills/telegram-linked`     | How it answers the owner's other accounts         |
| `skills/sidekick`            | How agents in BB propose posts and drafts         |
| `server.ts`                  | Settings, tools for agents and commands           |
| `telegram.ts`                | The connection and incoming messages              |
| `lib/telegram-connection.ts` | Who the owner is and where the bot's threads live |
| `lib/telegram-relay.ts`      | The way of a request from message to answer       |
| `lib/telegram-actions.ts`    | Posts, edits, group pictures and undo             |

If you want the bot to understand requests differently, change the skill first. Change the code when it is about access, delivery or keeping data safe.

## License

[MIT](LICENSE)
