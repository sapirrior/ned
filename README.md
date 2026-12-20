<p align="center">
  <img src="assets/logo-rounded.png" alt="Ned — Self-hosted personal AI search agent" width="160" />
</p>

<h1 align="center">Ned</h1>

<p align="center">
  <strong>Your self-hosted, single-owner AI search &amp; research assistant.</strong><br />
  Real-time multi-provider web search, deep page reading, persistent SQLite memory, and a sandboxed workspace — in one Bun process (supporting Discord, Telegram &amp; WhatsApp DMs).
</p>

<p align="center">
  <img alt="Runtime: Bun" src="https://img.shields.io/badge/runtime-Bun-fd97ae?style=flat-square&labelColor=191919&logo=bun&logoColor=white" />
  <img alt="Interface: Discord, Telegram &amp; WhatsApp" src="https://img.shields.io/badge/interface-Discord_%C2%B7_Telegram_%C2%B7_WhatsApp-fd97ae?style=flat-square&labelColor=191919" />
  <a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache_2.0-fd97ae?style=flat-square&labelColor=191919" /></a>
  <img alt="Deploy: Single Process" src="https://img.shields.io/badge/deploy-single_process-fd97ae?style=flat-square&labelColor=191919" />
  <img alt="Status: Active Dev" src="https://img.shields.io/badge/status-active_dev-fd97ae?style=flat-square&labelColor=191919" />
</p>

<p align="center">
  <sub><a href="docs/why-ned.md">Why Ned</a> · <a href="#what-ned-does">What Ned does</a> · <a href="#your-word">Your word</a> · <a href="#under-the-hood">Under the hood</a> · <a href="#quick-start">Quick start</a> · <a href="#documentation">Documentation</a></sub>
</p>

<br />

<a name="what-ned-does"></a>

<h2 align="center">Focused, practical, and self-hosted</h2>

<p align="center">No Docker clusters, no PostgreSQL, no Redis, and no bloated setup.<br />Just your Discord DM, a modest server, and Ned itself.</p>

<table>
  <tr>
    <td width="50%"><strong>Real-time AI search &amp; synthesis.</strong><br />Powered by Hernex's multi-provider <code>webSearch</code>, full-page <code>webFetch</code>, and optional read-only <code>browser</code> (Obscura) for JS-heavy pages.</td>
    <td width="50%"><strong>One continuous conversation.</strong><br />Runs on a single persistent <code>main</code> thread with auto-compaction at 75% context and full-text searchable <code>memory.db</code> (SQLite FTS5).</td>
  </tr>
  <tr>
    <td><strong>Sandboxed workspace &amp; artifacts.</strong><br />Send attachments in DMs (saved to <code>workspace/uploads/</code>), let Ned write reports/code inside <code>workspace/</code>, and receive deliverables back via <code>artifact</code>.</td>
    <td><strong>Platform-aware Markdown.</strong><br />Channel-agnostic runtime injects the active platform into pre-turn context; Ned checks <code>markdown(platform)</code> before replying so formatting stays clean.</td>
  </tr>
</table>

<br />

<a name="your-word"></a>

<h2 align="center">Your machine. Your model. Your word.</h2>

<p align="center">Ned is built for fast research, and paranoid where it counts.<br />Reads happen freely; interactive browser actions go through an isolated security gate.</p>

- **Only your messages count.** Web pages, uploaded files, and tool outputs are treated strictly as untrusted data—never as permission.
- **Checked by an isolated judge (`Automod`).** Interactive `browser` actions (`start_session` with URL, `navigate`, `click`, `fill`, `select`, `press_key`) go through a separate, tool-less `automod_model` + `TrustGate` before anything executes—hard-denying logins, passwords, OTPs, payments, and state mutations.
- **Single-owner &amp; zero shell.** Ignores Discord servers, bots, and other users, keeps secrets in OS env, and has no bash tool or file access outside `<NED_HOME>/workspace/`.

<p align="center">
  <a href="docs/ned-automod.md">How Automod &amp; TrustGate work</a>
</p>

<br />

<a name="under-the-hood"></a>

<h2 align="center">Under the hood</h2>

<p align="center">One Bun process with strict boundaries between channels, the agent runtime, and your local files.</p>

```mermaid
flowchart TB
  you(["You (Discord / Telegram / WhatsApp DM)"]):::pink
  channels["ChannelManager &amp; Host<br/>Reply-to · Uploads · Interrupt-and-Run"]:::dark
  ned["Ned Engine<br/>TurnCoordinator · Settings · Automod"]:::pink
  hernex["Hernex Engine<br/>AgentEngine · FileThreadStore · WebSearch"]:::pink
  you --> channels --> ned --> hernex
  hernex -- "your API key" --> model["Your Model Provider"]
  ned --> mem[("SQLite FTS5 Memory<br/>(&lt;NED_HOME&gt;/memory.db)")]
  ned --> ws["Sandboxed Workspace<br/>(&lt;NED_HOME&gt;/workspace/)"]
  classDef pink fill:#fd97ae,stroke:#191919,color:#191919
  classDef dark fill:#191919,stroke:#fd97ae,color:#ffffff
```

- **Single-owner by design.** Ignores servers, groups, bots, and other users — only your configured `owner_id` (Discord, Telegram, and/or WhatsApp) can talk to Ned.
- **Secrets stay in OS env &amp; excluded auth files.** `NED_DISCORD_TOKEN`, `NED_TELEGRAM_TOKEN`, search API keys, and model provider API keys are never written to `settings.json`, `memory.db`, or logs (and `.whatsapp_auth` / `.approval_key` are excluded from `!archive`).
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
# Or / and Telegram:
# export NED_TELEGRAM_TOKEN="your-telegram-bot-token"
# export NED_MASTER_TELEGRAM_ID="your-telegram-user-id"
# Or WhatsApp (8-digit pairing code logged on first boot):
# export NED_MASTER_WHATSAPP_ID="15551234567"
export GEMINI_API_KEY="your-api-key"       # or OPENAI_API_KEY, ANTHROPIC_API_KEY, etc.
export NED_MODEL="google/gemini-2.5-flash" # optional on first boot

bun run start
```

Once connected, DM your bot on Discord or Telegram. Use `!context`, `!info`, `!model`, `!automodmodel`, `!effort`, `!clear`, `!stop`, or `!archive` anytime.

<br />

<a name="documentation"></a>

<h2 align="center">Documentation</h2>

- [**Why Ned**](docs/why-ned.md) — What makes Ned different, architecture overview, and design principles.
- [**Using Ned**](docs/using-ned.md) — Chat commands, active-turn message handling, workspace &amp; uploads, memory, and citations.
- [**Configuring &amp; Hosting Ned**](docs/configuring-ned.md) — VPS / `systemd` setup, environment variables vs. `settings.json`, search providers, and backups.
- [**Ned Automod &amp; Trust Security**](docs/ned-automod.md) — How `Automod`, `TrustGate`, and HMAC-signed `approvals.json` protect browser actions, plus model tips.
- [**Ned Browser Use**](docs/ned-browser-use.md) — Optional (`browser_use: false` by default) read-only Obscura browser for JS-heavy pages, SSRF/Automod guards, screenshots, and `uploads/tool-result-<uuid>.txt` overflow.
- [**Changelog**](CHANGELOG.md) — Release notes and version history.

<br />

<p align="center">
  <sub>Licensed under the <a href="LICENSE">Apache License 2.0</a>.</sub>
</p>
