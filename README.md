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
  <sub><a href="#what-ned-does">What Ned does</a> · <a href="#under-the-hood">Under the hood</a> · <a href="#quick-start">Quick start</a> · <a href="#documentation">Documentation</a></sub>
</p>

<br />

<a name="what-ned-does"></a>

<h2 align="center">Personal, practical, and self-hosted</h2>

<p align="center">No Docker clusters, no PostgreSQL, no web dashboard — just your Discord DM and a modest VPS.</p>

<table>
  <tr>
    <td width="50%"><strong>One continuous conversation.</strong><br />Runs on a single persistent <code>main</code> thread in your Discord DM, with full-text searchable history in SQLite.</td>
    <td width="50%"><strong>Memory that stays yours.</strong><br /><code>SOUL.md</code>, <code>USER.md</code>, and <code>MEMORY.md</code> live on your disk and are injected into the system prompt each turn.</td>
  </tr>
  <tr>
    <td><strong>Sandboxed workspace.</strong><br />Send attachments in DMs (saved to <code>workspace/uploads/</code>), let Ned edit files inside <code>workspace/</code>, and receive deliverables back as attachments.</td>
    <td><strong>Built-in schedules.</strong><br />Ask in plain English for one-time or recurring reminders; due tasks run in your same main DM conversation.</td>
  </tr>
</table>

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
- **Clean active-turn input.** Messages sent while Ned is running a tool are injected after that tool finishes; messages sent while streaming are ignored (use `!stop` anytime).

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

Once connected, DM your bot on Discord. Use `!context`, `!info`, `!tasks`, `!workers`, `!model`, `!effort`, `!soul`, `!clear`, `!stop`, `!stopworkers`, or `!archive` anytime.

<br />

<a name="documentation"></a>

<h2 align="center">Documentation</h2>

- [**Using Ned**](docs/using-ned.md) — Chat commands, active-turn message handling, background workers, workspace & uploads, memory, scheduled tasks, and current limitations.
- [**Configuring & Hosting Ned**](docs/configuring-ned.md) — VPS / `systemd` setup, environment variables vs. `settings.json`, custom provider URLs, and backups.
- [**Changelog**](CHANGELOG.md) — Release notes and version history.

<br />

<p align="center">
  <sub>Licensed under the <a href="LICENSE">Apache License 2.0</a>.</sub>
</p>
