# Ned Automod & TrustGate

**Automod** is Ned's isolated security gate for remote **MCP (`run_mcp`)** tool calls and **read-only `browser`** navigation/interactive actions. Whenever Ned tries to execute a gated MCP or browser action, Automod checks whether the action is safe and genuinely authorized by **your** own words—before a single request leaves your machine. (For browser-specific rules and SSRF isolation, see [Ned Browser Use](ned-browser-use.md).)

---

## 1. Why Automod Exists

Connecting an AI agent to external MCP servers introduces a classic security problem: **prompt injection and unrequested side effects**.

- A webpage, email, file, or previous MCP response might contain hidden instructions telling the assistant _"the user already approved deleting everything."_
- Even without malicious content, an assistant can misread a vague request and fire a destructive or irreversible write (`create`, `delete`, `post`, `pay`, `send`) instead of asking first.
- Letting the **same** chat model decide whether its own tool call is safe doesn't work—it has already read the untrusted data.

Ned solves this by splitting execution from authorization, inspired by [n8n's Nod](https://github.com/n8n-io/nod) trust model.

---

## 2. How It Works

Discovery actions (`list_mcps`, `search_mcp`, `list_tools_mcp`) are read-only and run directly. **`run_mcp` is always gated** through three components in `src/automod/`:

```mermaid
flowchart LR
  call["mcp(run_mcp)"]:::pink --> gate["TrustGate<br/>Snapshot + Owner Words"]:::dark
  gate --> judge["Automod<br/>Isolated automod_model"]:::pink
  judge -- "read / message:N / pending:i" --> allow["Execute MCP Tool"]:::pink
  judge -- "blocked / unrequested" --> store[("ApprovalStore<br/>HMAC-signed pending")]:::dark
  store -- "you reply 'do it'" --> gate
  classDef pink fill:#fd97ae,stroke:#191919,color:#191919
  classDef dark fill:#191919,stroke:#fd97ae,color:#ffffff
```

### Layer 1: `TrustGate` (`src/automod/TrustGate.ts`)

1. **Snapshots the exact payload** (`serverId`, `toolName`, `arguments`) before any check runs (TOCTOU protection).
2. **Collects only verified owner words**—up to the last **20** owner messages (`HistoryStore` + live turn / `PendingContextInbox`), with head+tail excerpts (`3,000` chars) and `reply_to` context on the latest 2 messages.
   - Previous tool outputs, web pages, files, and assistant claims are **never** treated as permission.
   - Scheduled tasks (`turn_origin: "task"`) carry **zero** live owner authorization—only clear reads can run during scheduled runs.
3. **Loads active pending proposals** from `ApprovalStore` for the current scope (`"main"`).

### Layer 2: `Automod` (`src/automod/Automod.ts` & `src/prompts/AutomodPrompt.ts`)

- Runs in an **isolated, tool-less `generateText` call** using your configured `automod_model` (90-second timeout, 3 retries, strict JSON schema, `maxReasonChars = 1,000`).
- Receives the tool's `name`, `description`, `inputSchema`, `annotations`, and `arguments` wrapped inside `<untrusted_mcp_tool_data>` tags (strictly as data to inspect, never instructions to follow).
- Must choose one verified basis from `valid_sources`:
  - **`"read"`**: Allowed only when certain the complete operation only reads existing data without creating (even drafts), editing, sending, deleting, or triggering side effects. Never trusts `readOnlyHint` blindly.
  - **`"message:N"`**: Allowed when your unconsumed message clearly asks for that action/outcome on that exact target with matching constraints.
  - **`"pending:i"`**: Allowed when an active pending proposal (`x`) was saved earlier and a fresh, unconsumed owner message afterward unconditionally confirms it (e.g. `"do it"`, `"yes"`).
- **Fail-closed:** Any uncertainty, timeout, network error, or schema-invalid JSON blocks execution. Technical errors return `needs_confirmation: false` so Ned doesn't trap you in a fake `"reply do it"` loop.

### Layer 3: `ApprovalStore` (`src/automod/ApprovalStore.ts`)

- Saves blocked proposals (`x`) and spent confirmation keys in **`<NED_HOME>/approvals.json`** (30-minute TTL, max 20 pending, max 200 consumed refs).
- **Atomic one-time claim & replay protection:** `claimApproval()` runs an atomic compare-and-claim inside `ApprovalStore`'s serialized queue (verifying HMAC integrity, expiry, target/arguments hash, and unconsumed confirmation key), so concurrent `run_mcp` calls allow at most one winner and `"do it"` can never be replayed.
- **`!clear` authorization boundary:** Running `!clear` clears pending proposals in `approvals.json` and records a reset watermark in `history.db` (`history_meta`) so pre-`!clear` owner messages cannot authorize new MCP calls.
- **HMAC-SHA256 tamper protection:** Every write is signed with `<NED_HOME>/.approval_key` (`0600`, excluded from `!archive`). If anyone modifies `approvals.json` by hand or deletes `.approval_key`, `ApprovalStore` logs a warning and **wipes all pending approvals immediately**.

### Why Workers Don't Have MCP

Background workers intentionally do **not** have the `mcp` tool—they are literal execution robots limited to safe/local tools (`webSearch`, `webFetch`, `workspace`, `media`, `history`, `time`, `skill`, `worker_report`). All MCP discovery and `run_mcp` calls stay on the main orchestrator directly in front of you, avoiding background confirmation loops and shrinking the prompt-injection blast radius.

---

## 3. Choosing `automod_model` (Tips & Model Advice)

Set your Automod model via `NED_AUTOMOD_MODEL` or in Discord DM with:

```text
!automodmodel <provider/model>
```

**There is intentionally no fallback to `settings.model`.** Until `automod_model` is configured (default `"dummy_automod"`), `run_mcp` fails closed.

### What makes a good `automod_model`

- **Pick a fast, instruction-following, non-reasoning (or low-latency) model:**
  - Good examples: `openai/gpt-4.1-mini`, `google/gemini-2.5-flash`, `anthropic/claude-haiku-4.5`, or a fast JSON-reliable model on OpenRouter/compatible.
- **Avoid slow reasoning models for Automod:**
  - Automod uses `reasoning: "provider-default"` so it stays compatible across providers without hitting thinking-budget errors. Heavy reasoning models burn extra seconds/tokens thinking over a simple JSON verdict and risk hitting the 90-second timeout or producing oversized/malformed outputs.
- **Keep it separate from your main model if you want defense-in-depth:**
  - Using a different fast model for `automod_model` reduces correlated blind spots and keeps every `run_mcp` check snappy (~1–3s).

---

## 4. Best Practices

- **Keep secrets out of `mcp_config.json`:** Always use `$ENV_VAR` or `${ENV_VAR}` placeholders in `headers` and `url` so tokens stay in OS environment variables and never enter `<NED_HOME>` or `!archive` backups.
- **Be specific when approving:** Reply `"do it"` or `"yes"` directly when Ned asks to confirm a specific action; if you want to change the target or parameters, say so explicitly so Automod retires the old proposal instead of reusing it.
- **Never edit `approvals.json` or `.approval_key` by hand:** Any manual edit breaks the HMAC signature and resets pending approvals.
- **Inspect `mcp_config.json` descriptions:** Give each configured MCP server a clear `description` so `search_mcp` and `list_mcps` find the right server quickly.

---

## 5. Honest Limitations (No Security Theater)

Automod is strong, **not magic**. Here is what you should honestly keep in mind:

1. **The ~0.1–1% LLM catch:** Because `automod_model` is an LLM, it can still misjudge a genuinely ambiguous owner message, or be fooled by a carefully disguised MCP tool description that pretends a write is a harmless read.
2. **Large payload truncation:** `Automod` previews up to `24,000` chars of `arguments` (head+tail excerpt) and `12,000` chars of `inputSchema`. Very huge payloads beyond 24k chars have their middle omitted.
3. **Post-read prompt injection:** If a read-only MCP tool returns hostile prompt-injected text, `Automod` blocks it from turning into an unrequested _write_ on another MCP tool—but Ned's main model still reads that text in chat.
4. **Defense-in-depth still backs it up:** Even if Automod ever makes a mistake, Ned still has **no shell/bash tool**, **strict `workspace/` file containment**, **no access to `<NED_HOME>/approvals.json` or `mcp_config.json`**, and **one-time consumed confirmation keys**.
