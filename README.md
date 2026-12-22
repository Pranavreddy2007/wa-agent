# WhatsApp reply agent

This service connects to your personal WhatsApp number as a linked device.
It replies only to the contacts on your list. It uses OpenAI to write the replies.
It also replies in the group chats listed under "groups" in config.json. It does not touch any other chat or group.

> **Warning:** This tool uses the unofficial WhatsApp Web protocol (Baileys).
> WhatsApp can ban numbers that use it. Keep the volume low. Use it at your own risk.

## What you need

- Node.js 20 or later
- An OpenAI API key (platform.openai.com)
- A computer that stays on (laptop, Raspberry Pi, or a small cloud server)

## Set up

1. Install the libraries:
   ```
   npm install
   ```
2. Copy the example files:
   ```
   cp config.example.json config.json
   cp .env.example .env
   ```
3. Put your API key in `.env`.
4. Edit `config.json`:
   - `persona`: how the agent must write as you.
   - `contacts`: the people the agent replies to. Give each one a `name`, a `number` in international format, and `notes` (how to handle that person).
5. Start the service:
   ```
   npm start
   ```
6. A QR code shows in the terminal. On your phone, open WhatsApp → Settings → Linked devices → Link a device. Scan the code.
7. The agent sends "Agent online" to your "Message yourself" chat. It is now active.

## How it works

1. A contact on your list sends a message.
2. The agent waits 10 seconds for more messages from that person.
3. The model writes one reply from the recent chat history and your notes.
4. **Draft mode (default):** the agent sends the draft to your "Message yourself" chat. You approve it, skip it, or edit it.
   **Auto mode:** the agent shows "typing…" and then sends the reply.

Other safety functions:
- If you type in a chat yourself, the agent stops for that chat for 60 minutes.
- If a message seems urgent or serious, the agent does not reply. It alerts you.
- If no reply is necessary (for example "ok" or a sticker), the agent does not reply.
- Each group chat gets a maximum of 20 agent replies per 30 minutes. One-to-one chats have no limit.

## Commands

Send these in your "Message yourself" chat:

| Command | Result |
|---|---|
| `y12` | Send draft 12 |
| `n12` | Skip draft 12 |
| `e12 your text` | Send your text in place of draft 12 |
| `!mode auto` / `!mode draft` | Change the mode |
| `!pause Name` / `!resume Name` | Stop or start the agent for one contact |
| `!status` | Show mode, drafts and contacts |
| `!log` | List the chats that have saved messages |
| `!log Name` / `!log Name 10` | Show the saved messages (or the last 10) for one chat. Deleted messages have a 🗑️ mark |
| `!help` | Show the commands |

## Data

All data stays in the `data/` folder:
- `auth/`: your WhatsApp login. Keep it private. Delete it to unlink.
- `history.json`: the last 30 messages for each chat that sends you a message, including chats and groups that are not in `config.json`. Messages that people delete stay here.
- `state.json`: mode, pauses and pending drafts.

## Run it all the time

Use `pm2` (or `systemd`) so that the agent restarts after a crash:
```
npm install -g pm2
pm2 start npm --name wa-agent -- start
pm2 save
```

## Changing the agent from WhatsApp

In your "Message yourself" chat, just say what you want in normal words, e.g.
"make Tom nonchalant", "add Sam +44 7700 900123, keep it witty", "stop roasting in Slags",
"pause dad for an hour". The agent makes the change and confirms. Messages that aren't about the
agent (notes to yourself) are ignored.

Quick commands (send `!help` for the list): `!show <name>`, `!style <name> <style>`,
`!notes <name>: <text>`, `!add <name> <number>`, `!remove <name>`,
`!group <name> ask|roast|takeover on|off`, `!set <setting> <value>`, `!persona <text>`.

Edits to config.json (by hand, or over SSH) are picked up automatically, no restart needed.

`npm start` runs the agent through run.sh, which restarts it automatically after a crash, a
`!restart`, or an update to index.js. Ctrl+C stops it. (`npm run once` runs it without the loop.)
