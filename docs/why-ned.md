# Why Ned?

**Ned** is a self-hosted, single-owner **AI search, fact-checking, and research assistant** built to run in **one Bun process** on a modest VPS (or your own machine), right inside your existing chat platform (Discord and/or Telegram DMs).

No Docker Compose stacks, no PostgreSQL, no Redis, and no separate web app to switch to—just open your DM, ask a question, and get verified, cited answers.

---

## 1. Search & Fact-Checking Where You Already Chat

Most AI tools force an awkward trade-off:

- **Generic chat models** answer from stale training weights or search snippets without reading the actual primary source.
- **Dedicated search web apps** pull you out of your workflow into yet another browser tab, with no persistent memory of your ongoing research or a workspace to save deliverables.

**Ned** brings a real-time research engine directly to your chat platform:

- **Fact-check first, synthesize second:** Combines Hernex's multi-provider `webSearch`, full-page `webFetch`, and an optional read-only `browser` (Obscura) to verify claims against primary documentation, papers, and official sources before answering.
- **Native to your platform:** `ChannelManager` injects the active platform into pre-turn context, and Ned checks `markdown(platform)` before replying so every response uses only valid Markdown tokens for that platform (Discord Markdown or Telegram `MarkdownV2` without broken tables or raw HTML).
- **Real deliverables when answers get big:** Long research reports, code, or datasets are written to `<NED_HOME>/workspace/` and delivered right in chat via `artifact`.

---

## 2. What Makes Ned Different

| Area                      | Typical Chatbot / Search Wrapper              | **Ned**                                                                                                                    |
| :------------------------ | :-------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------- |
| **Runtime & Setup**       | Docker + DB + queue + web UI                  | **Single Bun process** + local SQLite (`memory.db`) & JSON settings                                                        |
| **Target Audience**       | Multi-tenant teams or generic web UIs         | **Single owner** — one continuous research & fact-checking assistant                                                       |
| **Web Search**            | Single fragile scraper (blocked on cloud IPs) | **Multi-provider `webSearch`** (SearXNG, Brave, Serper, Tavily, Exa, Firecrawl, Parallel, TinyFish, keyless pool + DDG)    |
| **Source Verification**   | Relies on short search snippets               | **`webFetch` + optional read-only `browser`** for JS-heavy SPAs and interactive public search/filters                      |
| **Platform Formatting**   | Generic Markdown that breaks in chat apps     | **Mandatory `markdown(platform)` check** against each channel's verified token spec                                        |
| **Shell / Host Access**   | Full bash tool on host/container              | **Zero shell tool** — filesystem strictly sandboxed to `<NED_HOME>/workspace/`                                             |
| **Interrupting Mid-Turn** | Queues behind stale replies or drops input    | **Interrupt-and-run** — safely stops the active turn on the same thread and answers your new query immediately             |
| **Long Reply Context**    | Drops reply links or bloats prompts           | **Channel-agnostic `replyTo`** (`<= 1,500` chars inline in `<replied_to>`, longer saved to `uploads/msg-reply-<uuid>.txt`) |

---

## 3. Architecture at a Glance

```mermaid
flowchart TB
  you(["You (Owner DM)"]):::pink
  channels["ChannelManager &amp; Host<br/>Platform Context · Reply-to · Uploads"]:::dark
  ned["Ned Engine<br/>Main Thread · Memory DB · Automod"]:::pink
  search["Research Tools<br/>webSearch · webFetch · browser · markdown"]:::dark
  ws["Sandboxed Workspace<br/>workspace/ · artifact delivery"]:::pink

  you --> channels --> ned
  ned --> search
  ned --> ws

  classDef pink fill:#fd97ae,stroke:#191919,color:#191919
  classDef dark fill:#191919,stroke:#fd97ae,color:#ffffff
```

---

## 4. Core Design Principles

### 1. Security Without Friction

- **Zero shell execution:** Ned cannot run arbitrary bash commands or touch files outside `<NED_HOME>/workspace/`.
- **Secrets stay in OS env:** Discord tokens, AI provider keys, and search API keys are never written to `settings.json`, `memory.db`, or logs.
- **Read-only browser, gated by `Automod`:** Interactive `browser` actions are checked by a separate, tool-less `automod_model` against **only your verified words**—hard-denying logins, passwords, OTPs, payments, and state mutations.

### 2. Built for Real Hosting (Not Just Localhost)

- **VPS-friendly `webSearch`:** Works out of the box on datacenter IPs via Hernex's multi-provider `WebSearchAccess` with automatic cooldowns and failover, optional free-tier API keys, or self-hosted `NED_SEARXNG_URL`.
- **One-command backup:** Run `!archive` in DM to receive a `.tar.gz` of your `<NED_HOME>` folder (automatically excluding `.approval_key` and `bin/`).

### 3. Natural, Continuous Research

- **One continuous `main` thread:** Auto-compaction summarizes older context at `>= 75%` of the model's context window while keeping every full message permanently searchable in SQLite FTS5 (`memory.db`).
- **Interrupt-and-run:** Send a follow-up or correction while Ned is mid-search and it safely aborts the stale turn on the same thread and pivots immediately.
- **Oversized output protection:** Any tool output (except `webFetch`) over `24,000` characters is spilled to `workspace/uploads/tool-result-<uuid>.txt` so Ned can inspect it in chunks without blowing up context.

---

## 5. Is Ned Right for You?

| Great Fit                                                                | Not Built For                                                             |
| :----------------------------------------------------------------------- | :------------------------------------------------------------------------ |
| Fast fact-checking and deep web research in Discord or Telegram DM        | Multi-user team bots or public server/group moderation                  |
| Synthesizing primary sources, docs, and papers with inline citations     | Autonomous coding agent running arbitrary shell/git commands on your host |
| Writing research reports, code, or datasets to `workspace/` as artifacts | Authenticated browser automation (logins, checkouts, form submissions)    |

---

## Next Steps

- [**Using Ned**](using-ned.md) — Commands, active-turn flow, workspace &amp; uploads, and `memory.db`.
- [**Configuring &amp; Hosting Ned**](configuring-ned.md) — Environment variables, `settings.json`, `systemd` setup, and search providers.
- [**Ned Automod &amp; Trust Security**](ned-automod.md) — Deep dive into `Automod`, `TrustGate`, and `ApprovalStore`.
- [**Ned Browser Use**](ned-browser-use.md) — Read-only Obscura browser architecture, SSRF/Automod guards, and visible-viewport reading.
