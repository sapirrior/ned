# Using Ned

Welcome to **Ned** — your personal, single-owner AI assistant that lives in your Discord DMs. This guide walks through how to chat with Ned, what commands are available, how Ned handles messages while it's busy, and what it can (and can't) do right now.

---

## 1. Talking to Ned

Ned works **only in Direct Messages (DMs)** with you (the configured owner). It ignores messages in Discord servers, messages from other users, and bots.

Everything happens in **one continuous main conversation** (`main`), so you don't have to manage separate chat threads.

---

## 2. Chat Commands

All commands start with your configured command prefix (by default `!`) and reply with Discord embeds.

| Command                          | What it does                                                                                                                                                                                                                                                                                                |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `!stop`                          | Immediately stops Ned's active response. This is the **only** command that works while Ned is busy (along with `!stopworkers`).                                                                                                                                                                             |
| `!stopworkers`                   | Stops all currently running background workers.                                                                                                                                                                                                                                                             |
| `!clear`                         | Clears the active `main` conversation transcript and resets the MCP authorization history boundary so you can start fresh (Ned also auto-compacts at 75% context usage). Your `memories/` (`SOUL.md`, `USER.md`, `MEMORY.md`), `history.db`, `workspace/`, and `tasks.json` are **kept safe**.              |
| `!soul`                          | Shows the current contents of `SOUL.md`.                                                                                                                                                                                                                                                                    |
| `!soul <text>`                   | Replaces `SOUL.md` with `<text>` (useful for tuning Ned's personality or tone).                                                                                                                                                                                                                             |
| `!model`                         | Shows the currently active AI model.                                                                                                                                                                                                                                                                        |
| `!model <provider/model>`        | Switches Ned to a different model (e.g., `!model openai/gpt-4.1` or `!model google/gemini-2.5-flash`) and saves it to `settings.json`. Append an optional `[context]` tag between `8k` and `1m` (e.g., `[100k]`, `[1m]`, `[128000]`) to override the context window used by `!context` and auto-compaction. |
| `!mediamodel`                    | Shows the currently configured multimodal `media_model` used by the `media` tool.                                                                                                                                                                                                                           |
| `!mediamodel <provider/model>`   | Sets the multimodal `media_model` used for audio/image transcription (e.g., `!mediamodel google/gemini-2.5-flash`) and saves it to `settings.json`.                                                                                                                                                         |
| `!automodmodel`                  | Shows the currently configured `automod_model` used by Automod to gate MCP tool executions.                                                                                                                                                                                                                 |
| `!automodmodel <provider/model>` | Sets the `automod_model` used for MCP security checks (e.g., `!automodmodel openai/gpt-4.1-mini`) and saves it to `settings.json`.                                                                                                                                                                          |
| `!effort`                        | Shows the current reasoning effort level.                                                                                                                                                                                                                                                                   |
| `!effort <level>`                | Sets reasoning effort (`provider-default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) and saves it to `settings.json`.                                                                                                                                                                     |
| `!context`                       | Displays a clean embed with your active model, context window usage bar (auto-compacts at 75%), active thread turn/message/tool counts, thread token usage, memory character counts vs. limits, and history entry count.                                                                                    |
| `!info`                          | Shows system runtime details (platform, Bun version, uptime, RSS memory), `<NED_HOME>` storage stats, and active settings/limits.                                                                                                                                                                           |
| `!tasks`                         | Lists your scheduled one-time and recurring tasks sorted by next run time (`time_utc`), along with task IDs, cron/timezone details, run counts, pause state, last run/error, and prompts.                                                                                                                   |
| `!workers`                       | Lists background workers, their status (`running`, `waiting`, `completed`, `failed`, `stopped`, `interrupted`), turn counts, and active/storage limits.                                                                                                                                                     |
| `!archive`                       | Packs your entire `<NED_HOME>` directory (settings, memories, history, thread, tasks, workers, and workspace) into a `.tar.gz` file and sends it to you in Discord DM so you can back up or move Ned to another server.                                                                                     |

---

## 3. What Happens If You Message Ned While It's Replying?

Ned runs **one turn at a time** so replies never collide or get out of order. While idle, Ned's Discord custom status shows `Sleeping...`; while working on a turn, it rotates through active status verbs. How your message is handled depends on what Ned is doing at that exact moment:

1. **Ned is idle**: Your message starts a new turn right away.
2. **Ned is busy** (thinking, streaming text, or running a tool): Ned **safely stops the active turn** on the same thread, waits for it to finish cleaning up, and immediately runs your new message as the next turn. (If you just want to cancel without sending a new prompt, send `!stop`.)
3. **Replying to an older message**: If you use your channel's **Reply** feature, texts `<= 1,500` characters are included inline in `<replied_to>`, while longer texts are saved to `workspace/uploads/msg-reply-<uuid>.txt` so Ned can read them without bloating the prompt.

```mermaid
flowchart LR
  dm(["New Owner Message"]):::pink --> check{"Ned busy?"}:::dark
  check -- "No (idle)" --> run["Run New Turn"]:::pink
  check -- "Yes" --> abort["Safely Abort Active Turn<br/>&amp; Wait for Cleanup"]:::dark --> run
  classDef pink fill:#fd97ae,stroke:#191919,color:#191919
  classDef dark fill:#191919,stroke:#fd97ae,color:#ffffff
```

---

## 4. Workspace & File Uploads

Ned has its own sandboxed folder at `<NED_HOME>/workspace/`. It cannot read, edit, or see anything outside that folder.

- **Sending files to Ned:** Drag and drop files into your Discord DM (with or without text). Ned safely downloads them into `<NED_HOME>/workspace/uploads/` with unique filenames and inspects them.
- **Receiving files from Ned:** When Ned writes a report, code snippet, CSV, or document in `workspace/`, it can send that file back to you as a Discord attachment. The file also stays in `workspace/` until you ask Ned to delete it.

> **Important:** It is completely fine to add or edit files inside `<NED_HOME>/workspace/`, and you can edit `settings.json` if needed—but **never** manually edit files inside `thread/` or `history.db` (they are managed by Hernex and SQLite, and a single wrong change can break your thread or history).

---

## 5. Memory & Searchable History

Ned has two kinds of memory:

- **Live Personal Memory (`memories/`):**
  - `SOUL.md` — Ned's personality and custom instructions.
  - `USER.md` — facts about you (preferences, projects, timezone).
  - `MEMORY.md` — durable notes Ned wants to remember across resets.
  - These files are injected into the **system prompt** at the start of every turn (not repeated inside every chat message). You can ask Ned to remember or forget things anytime.
- **Searchable History (`history.db`):**
  - Completed turns (messages, tool calls, and tool-injected follow-ups) are stored in SQLite with full-text search. Even after `!clear` or auto-compaction, Ned can still search old conversations if you ask.
  - A lightweight `history_meta` table (created automatically via `CREATE TABLE IF NOT EXISTS`, preserving existing `history.db` data) records the `!clear` boundary so older pre-`!clear` messages remain searchable without authorizing new MCP actions.
- **Oversized Tool Output Spillover (`uploads/tool-result-<uuid>.txt`):**
  - If any tool (except `webFetch`) returns more than `24,000` characters, Ned automatically writes the full output to `workspace/uploads/tool-result-<uuid>.txt` and returns a `4,000`-character preview with `full_output_path` so it can read the rest cleanly in chunks.

---

## 6. Scheduled Reminders & Tasks

You can ask Ned in plain language to remind you about something later or run a recurring check (for example, _"Remind me at 18:00 UTC to check the deploy"_ or _"Remind me every hour to stretch"_).

- **One-time tasks** run once at the scheduled UTC time and are removed once completed (if a run hits `maxSteps`, `lengthExceeded`, or `contentFilter` before finishing, it is paused with `last_error` instead of being deleted).
- **Recurring tasks** run at least **30 minutes after the previous run finishes** (to prevent overlapping or catch-up bursts if Ned was offline).
- When a task is due, it runs right in your **same main conversation** and replies on the **last-used channel** (whichever configured channel you most recently messaged or ran a command on, falling back to the first connected channel if offline or on fresh boot — e.g. Discord or the local API/WebSocket channel).
- You can ask Ned to list, update, or cancel your scheduled tasks anytime.

---

## 7. Background Workers

For longer research, multi-step workspace work, or parallel subtasks, Ned can spawn **background workers** that run in their own isolated threads without blocking your `main` conversation.

- Workers report progress or questions back to Ned, and Ned relays anything important to you in your DM.
- Use `!workers` to inspect active and past workers, or `!stopworkers` to stop all running workers immediately.

---

## 8. Skills (Cookbooks & Custom Workflows)

Ned and background workers can discover and read modular **skills** (`SKILL.md` playbooks plus optional `references/` or `examples/` files) via the `skill` tool:

- **Built-in skills** (`src/utils/skills/`): `artifact-skill`, `find-skills`, `memory-and-history`, `task-management`, and `worker-orchestration`.
- **User-added skills** (`<NED_HOME>/skills/<skill-folder>/SKILL.md`): Drop custom or community skill folders into `<NED_HOME>/skills/` on your host—no restart required. Each skill is identified by its folder name (if a folder name matches a built-in skill, the user skill gets ` (2)` appended).

---

## 9. Current Limitations

Here are things Ned **does not support right now**:

- **Audio format compatibility:** With `!mediamodel` set, Ned can transcribe audio and images via the `media` tool, though OpenAI-compatible backends only accept `.wav`/`.mp3` (use a Gemini `google/...` `media_model` for `.ogg` voice notes).
- **No shell or code execution:** Ned has no terminal access and cannot run bash commands, scripts, or Git on your server.
- **DM-only, single owner:** Ned does not work in Discord servers/channels and only responds to one configured owner.
- **Archive size limit:** `!archive` respects your configured upload limit (default 25 MiB). If your `workspace/` grows larger than that, back up `<NED_HOME>` directly from your server.
