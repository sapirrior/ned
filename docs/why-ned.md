# Why Ned?

**Ned** is a self-hosted, single-owner personal AI agent built to run in **one Bun process** on a modest VPS (or your own machine), controlled through a single continuous chat (currently Discord DMs).

No Docker Compose stacks, no PostgreSQL, no Redis, no separate worker clusters, and no high-end hardware required.

---

## 1. Personal Agent vs. AI-Powered Smart Automations

Today, two completely different ideas are often lumped together under the label _"personal AI agent"_:

1. **AI-Powered Smart Automations & Computer-Use Bots** _(such as **OpenClaw** with shell `exec`, **Grokbot** with cloud terminals and browsers, **ChatGPT Dots** with dedicated cloud computers and browsers, or browser-chore tools like **n8n Nod**)_:
   - These systems are built to **operate a computer**—running terminal commands, driving a browser, clicking UI buttons, filling forms, ordering tickets, or executing automated workflows.
   - That is valuable **automation**, not a personal assistant. Give two different people the same automation, and it produces the same mechanical behavior—because it is optimizing for clicking and executing, not for understanding a person.

2. **A Real Personal Agent (Personal Assistant)**:
   - **Never needs to control a computer or have shell access.** Handing an assistant a bash terminal or full desktop control does not make it personal—it only turns a conversation into a security and sandboxing problem.
   - What actually makes an agent _personal_ is **continuity, taste, and fit with your work**:
     - **It knows _you_:** Your background, your timezone, your ongoing projects, your constraints, and what you decided weeks ago—so you never start over from scratch.
     - **It knows _your taste_:** How you like information structured, what tone feels right, which trade-offs you care about, and what you dislike—so its work feels tailored to _you_, not a generic prompt template.
     - **It knows how to connect with _your work_:** It understands your routines, follows how you work, and connects cleanly with your documents, schedules, and external tools under your explicit word—without ever needing a shell or a mouse.

| Dimension            | AI-Powered Smart Automation _(e.g. OpenClaw, Grokbot, ChatGPT Dots, Nod)_   | **Real Personal Agent**                                                |
| :------------------- | :-------------------------------------------------------------------------- | :--------------------------------------------------------------------- |
| **Core Purpose**     | Operating computers, running shell commands, clicking UIs, ordering tickets | Knowing **you**, **your taste**, and **how to connect with your work** |
| **Computer & Shell** | Requires a terminal, desktop, or browser session                            | **Never needs computer control or shell access**                       |
| **Relationship**     | Interchangeable tool—anyone running it gets the same output                 | Built around one person's memory, context, and judgment                |
| **Taste & Style**    | Generic unless re-explained every single prompt                             | Adapts to your preferences, standards, and voice over time             |
| **Risk Surface**     | Broad OS/browser permissions requiring VMs or Docker isolation              | Narrow, intentional capabilities with clear owner approval             |

In short: **an agent that clicks buttons on a computer is smart automation; an agent that knows you, your taste, and your work is a personal assistant.** Ned is built strictly for the second category.

---

## 2. What Makes Ned Different

| Area                      | Typical Self-Hosted Agent                      | **Ned**                                                                                                                    |
| :------------------------ | :--------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------- |
| **Runtime & Setup**       | Docker + DB + queue + web UI                   | **Single Bun process** + local SQLite & JSON files                                                                         |
| **Target Audience**       | Multi-tenant teams or IDE coding               | **Single owner** — one continuous personal assistant                                                                       |
| **Shell / Host Access**   | Full bash tool on host/container               | **Zero shell tool** — filesystem strictly sandboxed to `<NED_HOME>/workspace/`                                             |
| **MCP Security**          | Blindly trusts tool calls or static allowlists | **Fail-closed `Automod` + `TrustGate`** + HMAC-signed `approvals.json`                                                     |
| **Background Work**       | Blocking turns or full-privilege subagents     | **Literal background workers** with safe/local tools only (no `mcp`, no `memory` writes)                                   |
| **VPS Web Search**        | Scrapes DuckDuckGo (404s/blocks on cloud IPs)  | **Multi-provider `webSearch`** (keyless + optional API keys/SearXNG, auto-failover)                                        |
| **Interrupting Mid-Turn** | Queues behind stale replies or drops messages  | **Interrupt-and-run** — safely stops the active turn on the same thread and answers you immediately                        |
| **Long Reply Context**    | Drops reply links or bloats prompts            | **Channel-agnostic `replyTo`** (`<= 1,500` chars inline in `<replied_to>`, longer saved to `uploads/msg-reply-<uuid>.txt`) |

---

## 3. Architecture at a Glance

```mermaid
flowchart TB
  you(["You (Owner DM)"]):::pink
  host["Channel Gateway &amp; Host<br/>Reply-to · Uploads · Interrupt-and-Run"]:::dark
  ned["Ned Orchestrator<br/>Main Thread · Memory · Tasks · Automod"]:::pink
  workers["Background Workers<br/>Safe Tools Only (No MCP, No Memory Write)"]:::dark
  mcp["External MCP Servers<br/>Gated by Automod + TrustGate"]:::pink
  search["Web Search Pool<br/>Exa · Tavily · Firecrawl · Parallel · TinyFish · SearXNG"]:::dark

  you --> host --> ned
  ned -- "delegate heavy work" --> workers
  ned -- "approved run_mcp" --> mcp
  ned --> search
  workers --> search

  classDef pink fill:#fd97ae,stroke:#191919,color:#191919
  classDef dark fill:#191919,stroke:#fd97ae,color:#ffffff
```

---

## 4. Five Design Principles

### 1. Security Without Paranoia Friction

- **Zero shell execution:** Ned cannot run arbitrary bash commands or touch files outside `<NED_HOME>/workspace/`.
- **Secrets stay in OS env:** Discord tokens, AI provider keys, and MCP `$ENV_VAR` tokens are never written to `settings.json`, `history.db`, or logs.
- **Reads run fast, writes ask your word:** Read-only `mcp` discovery/queries run smoothly, while side-effecting `run_mcp` calls are checked by a separate, tool-less `automod_model` against **only your verified words**—never web pages, uploaded files, or assistant claims.

### 2. Orchestrator vs. Literal Robots

- **Main Ned** owns your persona (`SOUL.md`), working notes (`USER.md`, `MEMORY.md`), schedules (`tasks.json`), file delivery (`artifact`), and gated `mcp` calls.
- **Background workers** run on isolated threads with **safe tools only** (`webSearch`, `webFetch`, `workspace`, `media`, `history`, `time`, `skill`, `worker_report`) so heavy research runs in parallel without blocking your DM or widening the MCP attack surface.

### 3. Built for Real Hosting (Not Just Localhost)

- **VPS-friendly `webSearch`:** Works out of the box on datacenter IPs with automatic cooldowns and failover across keyless providers, optional free-tier API keys (`EXA_API_KEY`, `TAVILY_API_KEY`, `BRAVE_SEARCH_API_KEY`, `SERPER_API_KEY`, `FIRECRAWL_API_KEY`, `PARALLEL_API_KEY`, `TINYFISH_API_KEY`), or self-hosted `NED_SEARXNG_URL`.
- **One-command backup:** Run `!archive` in DM to receive a `.tar.gz` of your `<NED_HOME>` folder (automatically excluding `.approval_key`).

### 4. Natural, Predictable Conversation

- **One continuous `main` thread:** Auto-compaction summarizes older context at `>= 75%` of the model's context window while keeping every full message permanently searchable in SQLite FTS5 (`history.db`).
- **Interrupt-and-run:** Message Ned while he's mid-thought or mid-tool and he safely aborts the stale turn on the same thread and handles your new message right away.
- **Reply-to awareness:** Reply to any older message—short replies (`<= 1,500` chars) appear inline in `<replied_to>`, while longer ones are saved cleanly to `workspace/uploads/msg-reply-<uuid>.txt`.

### 5. Ned Knows How to Configure Ned

> [!TIP]
> You don't need to memorize flags or JSON schemas—just ask Ned in DM how to set up models, skills, schedules, or MCP servers, and he'll check his own live docs and walk you through it.

---

## 5. Is Ned Right for You?

| Great Fit                                                                       | Not Built For                                                             |
| :------------------------------------------------------------------------------ | :------------------------------------------------------------------------ |
| Personal assistant in Discord DM on a $5 VPS or homelab                         | Multi-user team bots or public Discord server moderation                  |
| Research, writing, voice/image transcription, reminders, workspace deliverables | Autonomous coding agent running arbitrary shell/git commands on your host |
| Safe, owner-confirmed MCP integrations (email, browser, APIs)                   | High-throughput automated scraping pipelines                              |

---

## Next Steps

- [**Using Ned**](using-ned.md) — Commands, active-turn flow, workers, skills, and scheduled tasks.
- [**Configuring & Hosting Ned**](configuring-ned.md) — Environment variables, `settings.json`, `systemd` setup, and search providers.
- [**Ned Automod & Trust Security**](ned-automod.md) — Deep dive into `Automod`, `TrustGate`, and `ApprovalStore`.
- [**Ned Browser Use**](ned-browser-use.md) — Read-only Obscura browser architecture, SSRF/Automod guards, and visible-viewport reading.
