# Using Ned

Welcome to **Ned** — your personal, single-owner AI search and research assistant that lives in your Discord and/or Telegram DMs. This guide walks through how to chat with Ned, what commands are available, how Ned handles messages while it's busy, and how its workspace and memory work.

---

## 1. Talking to Ned

Ned works **only in Direct Messages (DMs)** with you (the configured owner). It ignores messages in Discord servers, Telegram groups/channels, messages from other users, and bots.

Everything happens in **one continuous main conversation** (`main`), so you don't have to manage separate chat threads. If both Discord and Telegram are enabled, replies go to whichever channel you messaged on.

---

## 2. Chat Commands

All commands start with your configured command prefix (by default `!`) and reply with Discord embeds.

| Command                          | What it does                                                                                                                                                                                                                                                         |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `!stop`                          | Immediately stops Ned's active response. This is the **only** command that works while Ned is busy.                                                                                                                                                                  |
| `!clear`                         | Clears the active `main` conversation transcript and resets the browser authorization history boundary so you can start fresh (Ned also auto-compacts at 75% context usage). Your `memory.db` and `workspace/` are **kept safe**.                                    |
| `!model`                         | Shows the currently active AI model.                                                                                                                                                                                                                                 |
| `!model <provider/model>`        | Switches Ned to a different model (e.g., `!model openai/gpt-4.1` or `!model google/gemini-2.5-flash`) and saves it to `settings.json`. Append an optional `[context]` tag between `8k` and `1m` (e.g., `[100k]`, `[1m]`, `[128000]`) to override the context window. |
| `!automodmodel`                  | Shows the currently configured `automod_model` used by Automod to gate interactive `browser` actions.                                                                                                                                                                |
| `!automodmodel <provider/model>` | Sets the `automod_model` used for browser security checks (e.g., `!automodmodel openai/gpt-4.1-mini`) and saves it to `settings.json`.                                                                                                                               |
| `!effort`                        | Shows the current reasoning effort level.                                                                                                                                                                                                                            |
| `!effort <level>`                | Sets reasoning effort (`provider-default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) and saves it to `settings.json`.                                                                                                                              |
| `!context`                       | Displays an embed with your active model, context window usage bar (auto-compacts at 75%), active thread turn/message/tool counts, thread token usage, and `memory.db` entry count.                                                                                  |
| `!info`                          | Shows system runtime details (platform, Bun version, uptime, RSS memory), `<NED_HOME>` storage stats, and active settings/limits.                                                                                                                                    |
| `!archive`                       | Packs your `<NED_HOME>` directory (settings, `memory.db`, thread, and workspace—excluding `.approval_key` and `bin/`) into a `.tar.gz` file and sends it to you in Discord DM so you can back up or move Ned to another server.                                      |

---

## 3. What Happens If You Message Ned While It's Replying?

Ned runs **one turn at a time** so replies never collide or get out of order. While idle, Ned's Discord custom status shows `Sleeping...`; while working on a turn, it rotates through active status verbs. How your message is handled depends on what Ned is doing at that exact moment:

1. **Ned is idle**: Your message starts a new turn right away.
2. **Ned is busy** (thinking, streaming text, or running a tool): Ned **safely stops the active turn** on the same thread, waits for it to finish cleaning up, and immediately runs your new message as the next turn. (If you just want to cancel without sending a new prompt, send `!stop`.)
3. **Replying to an older message**: If you use Discord's **Reply** feature, texts `<= 1,500` characters are included inline in `<replied_to>`, while longer texts are saved to `workspace/uploads/msg-reply-<uuid>.txt` so Ned can read them without bloating the prompt.

```mermaid
flowchart LR
  dm(["New Owner Message"]):::pink --> check{"Ned busy?"}:::dark
  check -- "No (idle)" --> run["Run New Turn"]:::pink
  check -- "Yes" --> abort["Safely Abort Active Turn<br/>&amp; Wait for Cleanup"]:::dark --> run
  classDef pink fill:#fd97ae,stroke:#191919,color:#191919
  classDef dark fill:#191919,stroke:#fd97ae,color:#ffffff
```

---

## 4. Platform-Aware Formatting (`markdown` Tool)

When a channel delivers a message, `ChannelManager` passes the active platform ID into Ned's pre-turn context (`Active channel platform: discord` or `telegram`). Before sending a reply, Ned calls the `markdown` tool (`markdown(platform)`) to check which Markdown tokens and message limits are supported on that platform—so replies never contain broken Markdown tables, unsupported headings, or raw HTML.

---

## 5. Workspace & File Uploads

Ned has its own sandboxed folder at `<NED_HOME>/workspace/`. It cannot read, edit, or see anything outside that folder.

- **Sending files to Ned:** Drag and drop files into your Discord DM (with or without text). Ned safely downloads them into `<NED_HOME>/workspace/uploads/` with unique filenames and inspects them.
- **Receiving files from Ned:** When Ned writes a long research report, code snippet, CSV, or dataset in `workspace/`, it can send that file back to you as a Discord attachment via `artifact`. The file also stays in `workspace/` until you ask Ned to delete it.

> **Important:** It is completely fine to add or edit files inside `<NED_HOME>/workspace/`, and you can edit `settings.json` if needed—but **never** manually edit files inside `thread/` or `memory.db` (they are managed by Hernex and SQLite, and a single wrong change can break your thread or memory).

---

## 6. Searchable Memory (`memory.db`) & Tool Spillover

- **Read-Only Searchable Memory (`<NED_HOME>/memory.db`):**
  - Completed turns (messages, tool calls, and tool-injected follow-ups) are stored in SQLite with FTS5 full-text search. Even after `!clear` or auto-compaction, Ned can query older conversations via the read-only `memory` tool (`search` / `read`).
  - A `memory_meta` table records the `!clear` boundary (`auth_reset_min_id`) so pre-`!clear` messages remain searchable without authorizing new `browser` actions.
- **Oversized Tool Output Spillover (`uploads/tool-result-<uuid>.txt`):**
  - If any tool (except `webFetch`) returns more than `24,000` characters, Ned automatically writes the full output to `workspace/uploads/tool-result-<uuid>.txt` and returns a `4,000`-character preview with `full_output_path` so it can read the rest cleanly in chunks via `workspace`.

---

## 7. Current Limitations

- **No shell or code execution:** Ned has no terminal access and cannot run bash commands, scripts, or Git on your server.
- **DM-only, single owner:** Ned does not work in Discord servers or Telegram groups/channels and only responds to one configured owner per channel.
- **Archive size limit:** `!archive` respects your configured upload limit (default 25 MiB). If your `workspace/` grows larger than that, back up `<NED_HOME>` directly from your server.
