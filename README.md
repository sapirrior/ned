<p align="center">
  <img src="assets/logo-rounded.png" alt="Ned — Self-hosted personal Discord AI agent" width="160" />
</p>

<h1 align="center">Ned</h1>

<p align="center">
  <strong>Your self-hosted, single-owner personal AI agent.</strong><br />
  One continuous conversation, persistent memory, sandboxed workspace, and scheduled prompts — in one Bun process (currently supporting Discord DMs).
</p>

<p align="center">
  <img alt="Runtime: Bun" src="https://img.shields.io/badge/runtime-Bun-fd97ae?style=flat-square&labelColor=191919&logo=bun&logoColor=white" />
  <img alt="Interface: Discord DM" src="https://img.shields.io/badge/interface-Discord_DM-fd97ae?style=flat-square&labelColor=191919&logo=discord&logoColor=white" />
  <a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache_2.0-fd97ae?style=flat-square&labelColor=191919" /></a>
  <img alt="Deploy: Single Process" src="https://img.shields.io/badge/deploy-single_process-fd97ae?style=flat-square&labelColor=191919" />
  <img alt="Status: Active Dev" src="https://img.shields.io/badge/status-active_dev-fd97ae?style=flat-square&labelColor=191919" />
</p>

<p align="center">
  <sub><a href="docs/why-ned.md">Why Ned</a> · <a href="#what-ned-does">What Ned does</a> · <a href="#your-word">Your word</a> · <a href="#under-the-hood">Under the hood</a> · <a href="#quick-start">Quick start</a> · <a href="#documentation">Documentation</a></sub>
</p>

<br />

<a name="what-ned-does"></a>

<h2 align="center">Personal, practical, and self-hosted</h2>

<p align="center">No Docker clusters, no PostgreSQL, no high-end VPS, and no deep technical setup needed.<br />Just your Discord DM, a modest server, and Ned itself — Ned knows how to configure and use Ned, so just ask!</p>

<table>
  <tr>
    <td width="50%"><strong>One continuous conversation.</strong><br />Runs on a single persistent <code>main</code> thread in your Discord DM, with full-text searchable history in SQLite.</td>
    <td width="50%"><strong>Memory that stays yours.</strong><br /><code>SOUL.md</code>, <code>USER.md</code>, and <code>MEMORY.md</code> live on your disk and are injected into the system prompt each turn.</td>
  </tr>
  <tr>
    <td><strong>Sandboxed workspace.</strong><br />Send attachments in DMs (saved to <code>workspace/uploads/</code>), let Ned edit files inside <code>workspace/</code>, and receive deliverables back as attachments.</td>
    <td><strong>Built-in schedules &amp; workers.</strong><br />Ask in plain English for cron/one-time reminders, or let background workers tackle heavy research while keeping <code>main</code> responsive.</td>
  </tr>
  <tr>
    <td><strong>Skills &amp; multimodal media.</strong><br />Cookbooks in <code>skills/</code> guide complex workflows, and <code>media_model</code> transcribes voice notes and images dropped in your DM.</td>
    <td><strong>Streamable HTTP MCPs, gated.</strong><br />Connect external MCP servers in <code>mcp_config.json</code> with <code>$ENV_VAR</code> secrets—discovered lazily and checked before they act.</td>
  </tr>
</table>

<br />

<a name="your-word"></a>

<h2 align="center">Your machine. Your model. Your word.</h2>

<p align="center">Ned is friendly in chat, and paranoid where it counts.<br />Reads happen freely; anything that changes the outside world waits for your word.</p>

- **Only your messages count.** Web pages, uploaded files, assistant claims, and MCP outputs are treated strictly as untrusted data—never as permission.
- **Checked by an isolated judge (`Automod`).** Every `run_mcp` call goes through a separate, tool-less `automod_model` + `TrustGate` before anything leaves your server.
- **Waits for `"do it"`—and never replays it.** Unrequested writes pause for your explicit confirmation, and each `"do it"` unlocks that single proposal once (`can_authorize: false` afterward).
- **Tamper-evident approvals.** Pending proposals live in `<NED_HOME>/approvals.json` signed with HMAC-SHA256 (`.approval_key`). Touch it by hand and every pending approval wipes clean.
- **Single-owner &amp; zero shell.** Ignores Discord servers, bots, and other users, keeps secrets in OS env, and has no bash tool or file access outside `<NED_HOME>/workspace/`.

<p align="center">
  <a href="docs/ned-automod.md">How Automod &amp; TrustGate work</a>
</p>

<br />

<a name="under-the-hood"></a>

<h2 align="center">Under the hood</h2>

<p align="center">One Bun process with strict boundaries between Discord, the agent runtime, and your local files.</p>

```mermaid
flowchart TB
  you(["You (Discord DM)"]):::pink
  ned["Ned<br/>TurnCoordinator · Settings · Tasks"]:::pink
  hernex["Hernex Engine<br/>AgentEngine · FileThreadStore"]:::pink
  you --> ned
  ned --> hernex
  hernex -- "your API key" --> model["Your Model Provider"]
  ned --> mem[("Memories &amp; SQLite History")]
  ned --> ws["Sandboxed Workspace<br/>(&lt;NED_HOME&gt;/workspace/)"]
  classDef pink fill:#fd97ae,stroke:#191919,color:#191919
```

- **Single-owner by design.** Ignores Discord servers, bots, and other users — only your configured Discord `owner_id` can talk to Ned.
- **Secrets stay in OS env.** `NED_DISCORD_TOKEN` (used by the Discord channel) and provider API keys are never written to `settings.json`, `history.db`, or logs.
- **No shell execution.** Ned has no terminal/bash tool and cannot access files outside `<NED_HOME>/workspace/`.
- **Interrupt-and-run active turns.** Sending a new DM while Ned is busy safely stops the active turn on the same thread and immediately runs your new message (use `!stop` anytime to just cancel).

<br />

<a name="quick-start"></a>

<h2 align="center">Quick start</h2>

```sh
git clone <your-ned-repo-url> ned
cd ned
bun install --frozen-lockfile

export NED_DISCORD_TOKEN="your-discord-bot-token"
export NED_MASTER_DISCORD_ID="your-discord-user-id"
export GEMINI_API_KEY="your-api-key"       # or OPENAI_API_KEY, ANTHROPIC_API_KEY, etc.
export NED_MODEL="google/gemini-2.5-flash" # optional on first boot

bun run start
```

Once connected, DM your bot on Discord. Use `!context`, `!info`, `!tasks`, `!workers`, `!model`, `!mediamodel`, `!automodmodel`, `!effort`, `!soul`, `!clear`, `!stop`, `!stopworkers`, or `!archive` anytime.

<br />

<a name="documentation"></a>

<h2 align="center">Documentation</h2>

- [**Why Ned**](docs/why-ned.md) — What makes Ned different, architecture overview, and when Ned is the right fit.
- [**Using Ned**](docs/using-ned.md) — Chat commands, active-turn message handling, background workers, skills, workspace & uploads, memory, and scheduled tasks.
- [**Configuring & Hosting Ned**](docs/configuring-ned.md) — VPS / `systemd` setup, environment variables vs. `settings.json`, custom provider URLs, and backups.
- [**Ned Automod & Trust Security**](docs/ned-automod.md) — How `Automod`, `TrustGate`, and HMAC-signed `approvals.json` protect `run_mcp`, model tips, and honest trade-offs.
- [**Ned Browser Use**](docs/ned-browser-use.md) — Optional (`browser_use: false` by default) read-only Obscura browser for JS-heavy research/shopping searches, SSRF/Automod guards, screenshots, and `uploads/tool-result-<uuid>.txt` overflow.
- [**Changelog**](CHANGELOG.md) — Release notes and version history.

<br />

<p align="center">
  <sub>Licensed under the <a href="LICENSE">Apache License 2.0</a>.</sub>
</p>
