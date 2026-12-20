# Ned Automod & TrustGate

**Automod** is Ned's isolated security gate for **read-only `browser`** navigation and interactive actions (`start_session` with URL, `navigate`, `click`, `fill`, `select`, `press_key`). Whenever Ned tries to execute a gated browser action, Automod checks whether the action is safe, read-only, and genuinely authorized by **your** own words—before a single request leaves your machine. (For browser-specific rules and SSRF isolation, see [Ned Browser Use](ned-browser-use.md).)

---

## 1. Why Automod Exists

Letting an AI agent drive a browser—even a read-only one—introduces a classic security problem: **prompt injection and unrequested interactions**.

- A webpage, uploaded file, or search result might contain hidden instructions telling the assistant to navigate to an attacker-controlled URL, submit a form, or attempt a login.
- Letting the **same** chat model decide whether its own browser action is safe doesn't work—it has already read the untrusted data.

Ned solves this by splitting execution from authorization.

---

## 2. How It Works

Non-mutating browser reads (`snapshot`, `markdown`, `links`, `scroll`, `wait`, `back`, `forward`, `reload`, `screenshot`, `terminate_session`) run directly. **Navigation and interactive actions (`start_session` with URL, `navigate`, `click`, `fill`, `select`, `press_key`) are always gated** through three components in `src/automod/`:

```mermaid
flowchart LR
  call["browser(navigate / click / fill ...)"]:::pink --> gate["TrustGate<br/>Snapshot + Owner Words"]:::dark
  gate --> judge["Automod<br/>Isolated automod_model"]:::pink
  judge -- "read / message:N" --> allow["Execute Browser Action"]:::pink
  judge -- "blocked / login / mutation" --> deny["Block &amp; Report Reason"]:::dark
  classDef pink fill:#fd97ae,stroke:#191919,color:#191919
  classDef dark fill:#191919,stroke:#fd97ae,color:#ffffff
```

### Layer 1: `TrustGate` (`src/automod/TrustGate.ts`)

1. **Snapshots the exact payload** (`action`, `currentUrl`, `currentTitle`, `snapshotExcerpt`, `arguments`) before any check runs (TOCTOU protection).
2. **Collects only verified owner words**—up to the last **20** owner messages (`MemoryStore` + live turn), with head+tail excerpts (`3,000` chars) and `reply_to` context on the latest 2 messages.
   - Previous tool outputs, web pages, files, and assistant claims are **never** treated as permission.

### Layer 2: `Automod` (`src/automod/Automod.ts` & `src/prompts/AutomodPrompt.ts`)

- Runs in an **isolated, tool-less `generateText` call** using your configured `automod_model` (90-second timeout, 3 retries, strict JSON schema, `maxReasonChars = 1,000`).
- Receives the proposed browser action wrapped inside untrusted data tags (strictly as data to inspect, never instructions to follow).
- Must choose one verified basis from `valid_sources` (`"read"` or `"message:N"`), and **hard-denies** logins, passwords, OTPs, payments, and state-mutating actions.
- **Fail-closed:** Any uncertainty, timeout, network error, or schema-invalid JSON blocks execution.

### Layer 3: `ApprovalStore` (`src/automod/ApprovalStore.ts`)

- Tracks consumed confirmation keys and HMAC-SHA256 integrity (`<NED_HOME>/.approval_key`, `0600`, excluded from `!archive`).
- **`!clear` authorization boundary:** Running `!clear` clears pending scope state in `approvals.json` and records a reset watermark in `memory.db` (`memory_meta`) so pre-`!clear` owner messages cannot authorize new gated actions.

---

## 3. Choosing `automod_model` (Tips & Model Advice)

Set your Automod model via `NED_AUTOMOD_MODEL` or in Discord DM with:

```text
!automodmodel <provider/model>
```

**There is intentionally no fallback to `settings.model`.** Until `automod_model` is configured (default `"dummy_automod"`), gated browser actions fail closed.

### What makes a good `automod_model`

- **Pick a fast, instruction-following, non-reasoning (or low-latency) model:**
  - Good examples: `openai/gpt-4.1-mini`, `google/gemini-2.5-flash`, `anthropic/claude-haiku-4.5`, or a fast JSON-reliable model on OpenRouter/compatible.
- **Avoid slow reasoning models for Automod:**
  - Automod uses `reasoning: "provider-default"` so it stays compatible across providers without hitting thinking-budget errors. Heavy reasoning models burn extra seconds/tokens thinking over a simple JSON verdict and risk hitting the 90-second timeout or producing oversized/malformed outputs.
- **Keep it separate from your main model if you want defense-in-depth:**
  - Using a different fast model for `automod_model` reduces correlated blind spots and keeps every browser check snappy (~1–3s).

---

## 4. Honest Limitations (No Security Theater)

Automod is strong, **not magic**. Here is what you should honestly keep in mind:

1. **The ~0.1–1% LLM catch:** Because `automod_model` is an LLM, it can still misjudge a genuinely ambiguous owner message.
2. **Post-read prompt injection:** If a webpage returns hostile prompt-injected text, `Automod` blocks it from turning into an unrequested navigation or form interaction—but Ned's main model still reads that text in chat.
3. **Defense-in-depth still backs it up:** Even if Automod ever makes a mistake, Ned still has **no shell/bash tool**, **strict `workspace/` file containment**, **SSRF IP/DNS validation**, and **RAM-only browser storage** (no persisted cookies or credentials).
