# Changelog

All notable changes to Ned will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.15] - 2026-12-20

Refocused Ned into a streamlined, multi-channel AI search and fact-checking assistant with Telegram & WhatsApp support, Hernex `0.9.5` built-in `webSearch`, read-only `memory.db`, and platform-aware `markdown` tool formatting.

### Added

- **Telegram DM Channel (`src/channels/telegram/`, `grammy@1.48.0`)**
  - Added single-owner private DM support via `NED_TELEGRAM_TOKEN` and `NED_MASTER_TELEGRAM_ID` (`channels.telegram`), long-polling, attachments, reply-to context, `!` commands, typing indicator, `statusVerbs` short-description updates, and `MarkdownV2` chunking (`<= 4,096` chars) with automatic plain-text fallback.
- **WhatsApp DM Channel (`src/channels/whatsapp/`, `@whiskeysockets/baileys@7.2.4`)**
  - Added single-owner private DM support via `NED_MASTER_WHATSAPP_ID` (`channels.whatsapp`) with 8-digit pairing code linking, single-file `<NED_HOME>/.whatsapp_auth` persistence (`0600`, excluded from `!archive`), `remoteJidAlt` `@lid` matching, media attachments, reply-to quotes, `!` commands, typing presence, and `<= 4,096`-char fence-safe chunking.
- **Platform-Aware `MarkdownTool` (`src/tools/MarkdownTool.ts`)**
  - Added channel-agnostic `markdown(platform)` tool backed by per-channel `PlatformMarkdownSpec` descriptors (`discord`, `telegram`, `whatsapp`), with `<channel_platform>` prepended to each inbound user message in `NedChannelHost`.
- **AI Search System Prompt (`src/prompts/SystemPrompt.ts`)**
  - Updated system instructions for real-time web research, multi-angle query decomposition, primary-source verification, exact inline citations, and mandatory `markdown` tool checks before replying.

### Changed & Removed

- **Upgraded `@amaranthic/hernex` to `0.9.5` (`package.json`, `NedToolRegistry.ts`)**
  - Replaced Ned's custom `WebSearchAccess` / `WebSearchTool` with Hernex's built-in `createWebSearchTool()`.
- **Unified Read-Only `memory.db` (`src/memory/MemoryStore.ts`, `src/tools/MemoryTool.ts`)**
  - Replaced `HistoryStore` (`history.db`) and writable `MEMORY.md` with `<NED_HOME>/memory.db` and read-only `memory` (`search` / `read`) queries.
- **Removed Extra Subsystems**
  - Removed `workers`, `tasks` (scheduler), `mcp`, `skills`, `media` (`media_model`), `time`, and the `api` channel (`docs/ned-api.md`), keeping `webSearch`, `webFetch`, optional `browser`, `workspace`, `artifact`, auto-compaction, and `automod`.

## [0.1.14] - 2026-12-14

Consolidated persistent personal memory into a single `<NED_HOME>/MEMORY.md` file, moved skill-selection policy and tool contracts into tool descriptions, and streamlined system and worker prompts.

### Breaking Changes

- **Unified `<NED_HOME>/MEMORY.md` Storage (`MemoryTool.ts`, `NedEngine.ts`, `PromptBuilder.ts`)**
  - Replaced the three-file `memories/` layout (`SOUL.md`, `USER.md`, `MEMORY.md`) with a single `<NED_HOME>/MEMORY.md` file injected as `<memory chars="N/limit">`.
  - Removed the `target` parameter from `memory` tool inputs/outputs, `readAllMemories()`, `ensureMemoryFiles()`, and `<persona>` / `<owner_profile>` / `<working_notes>` pre-turn XML tags.
- **Removed `user_char_limit` & `NED_USER_CHAR_LIMIT` (`SettingsSchema.ts`, `SettingsStore.ts`, `Defaults.ts`)**
  - Strict `settings.json` validation no longer accepts `user_char_limit`; `memory_char_limit` now defaults to `2500` (was `2200`).
- **Removed `!soul` Command (`CommandHandler.ts`)**
  - Removed the `!soul` chat command and updated `!context` and `!info` to report the single `MEMORY` character usage and limit.

### Changed

- **Skill-First Policy & Streamlined Prompts (`SkillTool.ts`, `SystemPrompt.ts`, `WorkerPrompt.ts`, `src/tools/*.ts`)**
  - Moved the `<available_skills>`-first inspection contract, purpose-based matching, and `search_skills` / `list_skills` overflow fallback into `SkillTool`'s description.
  - Simplified `SystemPrompt.ts` and `WorkerPrompt.ts` to global identity, reasoning discipline, continuity, trust boundaries, and worker isolation rules.
  - Audited and aligned tool descriptions across `MemoryTool`, `HistoryTool`, `BrowserTool`, `WorkspaceTool`, `MediaTool`, `ArtifactTool`, `WorkerTool`, and `McpTool` with their actual schemas and limits.

### Documentation

- Updated built-in skills (`memory-and-history`, `task-management`, `worker-orchestration`), `README.md`, `docs/using-ned.md`, `docs/configuring-ned.md`, and `docs/why-ned.md` for `<NED_HOME>/MEMORY.md`, the `2500` default limit, and removal of `!soul`.

## [0.1.13] - 2026-12-14

Fixed Automod / `TrustGate` approval matching when confirmed MCP calls are retried with reordered JSON keys, and deduplicated owner message snapshots.

### Fixed

- **Automod Confirmation Matching (`TrustGate.ts`, `NedEngine.ts`)**
  - Added `canonicalJsonStringify()` so `TrustGate` hashes and compares tool arguments with sorted object keys regardless of property insertion order, while keeping value mutations fail-closed.
  - Deduplicated `ownerMessages` by `key` in `NedEngine.getTrustGateSnapshot()` so identical `message_ref` entries are not included twice across history and live turn state.

## [0.1.12] - 2026-12-14

Extended the API channel status endpoint to expose the active media and automod models.

### Changed

- **API Status Snapshot (`ApiChannel.ts`, `ChannelHost.ts`, `ChannelContract.ts`, `docs/ned-api.md`)**
  - Added `media_model` and `automod_model` fields to `ChannelStatusSnapshot`, `NedChannelHost.getStatus()`, and `GET /status` responses.

## [0.1.11] - 2026-12-14

Added authenticated `GET /history` and `GET /status` endpoints to the API channel (`channels.api`) so desktop and external clients can load conversation history, catch up after reconnects, search via FTS5, and display live runtime status.

### Added

- **API History & Status Endpoints (`ApiChannel.ts`, `HistoryStore.ts`, `ChannelHost.ts`, `ChannelManager.ts`)**
  - Added `HistoryStore.queryHistory()` with role filtering (`user`/`assistant` default, optional `include_tools=true`), cursor pagination (`before_id`/`after_id` with `has_more`), and SQLite FTS5 search (`q`).
  - Added leaf-only history/status contract types (`ChannelContract.ts`) and wired `getHistory`/`getStatus` through `NedChannelHost`, `ChannelManager` (`enabled_channels`, `last_active_channel`), and `Application`.
  - Added `GET /status` and `GET /history` HTTP routes with strict query validation, null-byte rejection, and documentation in `docs/ned-api.md`.

## [0.1.10] - 2026-12-14

Added a secure local-first HTTP + WebSocket API channel (`channels.api`) powered by `Bun.serve`, with single-session enforcement, localhost/reverse-proxy hardening, and zero-copy file streaming.

### Added

- **API & WebSocket Channel (`src/channels/api/`, `ChannelRegistry.ts`)**
  - Added `ApiChannel` (`id: "api"`) supporting standalone operation or side-by-side operation with Discord and automatic last-used channel routing / offline fallback.
  - Added `ApiConfig.ts` with strict Zod validation (`host`, `port`, `command_prefix`, `allowed_hosts`, `allowed_origins`, `max_file_bytes`) and env bootstrap requiring `NED_API_TOKEN` (>= 32 chars in env only).
  - Added `ApiAuth.ts` enforcing constant-time SHA-256 `Authorization: Bearer` checks, `Host` DNS-rebinding validation, `Origin` + `Sec-Fetch-Site: cross-site` CSWSH/CSRF protection, per-IP rate limiting (`429`), null-byte rejection (`400`), and security response headers.
  - Added `ApiProtocol.ts` and `ApiChannel.ts` with single-session `/ws` locking (`409 Conflict` on duplicate connection), `sendPings`/`idleTimeout`/`drain` backpressure handling, `client_message_id` deduplication, and concurrent `!command` execution while turns are active.
  - Added `ApiFileStore.ts` for streamed inbound upload staging (`POST /uploads` in a `0o700` dir with `max_file_bytes` enforcement) and zero-copy `Bun.file()` outbound downloads (`GET /files/:fileId` with `Range` support, `sandbox` CSP, and `deleteAfterSend` cleanup).
- **Documentation (`docs/ned-api.md`, `docs/configuring-ned.md`, `docs/using-ned.md`)**
  - Added complete API channel reference, security model, WebSocket protocol, reverse-proxy TLS hosting guide, and Bun client example.

## [0.1.9] - 2026-12-13

Last-used channel routing for proactive turns (`ChannelManager`) and expanded MCP/channel configuration documentation.

### Changed

- **Last-Used Channel Routing (`ChannelManager.ts`)**
  - Wrapped the shared `ChannelHost` per adapter via `createScopedHost(channelId)` during `ChannelManager.start()`, keeping `ChannelContract`, `NedChannelHost`, and existing adapters unchanged.
  - Updated `ChannelManager.ownerOutput()` to route proactive turns (scheduled tasks, worker wake turns, and startup/background alerts) to the channel that most recently delivered an accepted message (`started` / `injected`) or handled a command (`CommandReply`), falling back automatically to the first available active adapter when unset or offline.

### Documentation

- Added `mcp_config.json` schema example and field reference table to `docs/configuring-ned.md` (Section 8).
- Documented last-used channel routing and offline fallback behavior in `docs/using-ned.md`.

## [0.1.8] - 2026-12-13

Optional read-only browser support (`browser_use: false` by default) powered by pinned Obscura `v0.2.9`, screenshot capture into `uploads/` for isolated `media` inspection, and mandatory skill checks for main and worker agents.

### Added

- **Optional Read-Only Browser (`Browser.ts`, `BrowserTool.ts`, `SettingsSchema.ts`, `NedToolRegistry.ts`)**
  - Added `browser_use` setting (defaults to `false`) in `settings.json`; unless explicitly enabled, `browser` is omitted from `NedToolRegistry` and unavailable to Ned (and never registered for background workers).
  - Integrated pinned Obscura `v0.2.9` (`-stealth`) over private `stdio` with stripped environment, isolated temp `HOME`, RAM-only storage, single-tab popup cleanup, balanced V8 heap/execution budgets (`--max-old-space-size=192`), 2-minute idle timeout, `ipaddr.js` + DNS SSRF validation, and `TrustGate`/`Automod` read-only moderation.
  - Added `action: "screenshot"` saving PNG/image bytes directly via `UploadService.saveBinaryUpload()` to `workspace/uploads/browser-tool-screenshot-<uuid>.<ext>` (never returning base64 to chat context) for inspection via `media(action="transcribe_image")` or delivery via `artifact`, with optional `wait_text` and `settle_ms` (`0..10000`, default `500`) settle handling.
  - Added `docs/ned-browser-use.md`, `browser-use` skill, and `configuring-ned.md` / `README.md` documentation.

### Changed & Fixed

- **Centralized Browser Spillover & Deduplicated Shutdown (`Browser.ts`, `BrowserTool.ts`, `NedToolRegistry.ts`)**
  - Removed per-tool 16k truncation and `uploads/browser-*.txt` spillover so `browser` text outputs flow through `NedToolRegistry`'s centralized 24k spillover (`uploads/tool-result-<uuid>.txt`) while preserving `current_url` and `current_title`.
  - Deduplicated concurrent `BrowserManager.terminateSession()` calls via an in-flight `terminatePromise` so shutdown awaits full client close and temp-directory cleanup.
- **Mandatory Skill Checking (`SystemPrompt.ts`, `WorkerPrompt.ts`)**
  - Updated main and worker prompts so checking `<available_skills>` (and `search_skills`/`list_skills` if unclear) and loading/following any matching `SKILL.md` is mandatory before acting on non-trivial tasks.

## [0.1.7] - 2026-12-13

Reliability, concurrency, and security-hardening release addressing compaction cancellation and rollback safety, MCP approval atomicity, `!clear` authorization boundaries, bounded search caching, worker lifecycle guards, oversized tool-output spillover, graceful shutdown settlement, and accurate incomplete-turn status reporting.

### Added

- **Centralized Tool-Output Upload Spillover (`NedToolRegistry.ts`, `Defaults.ts`)**
  - Wrapped all tools in `createNedToolRegistry()` and `createWorkerToolRegistry()` (excluding Hernex's already-optimized `webFetch`) with `wrapToolWithOutputSpillover()`.
  - Any tool output exceeding `24,000` characters (`defaultToolOutputMaxChars`) is written to `workspace/uploads/tool-result-<uuid>.txt` and returns a `4,000`-character preview (`defaultToolOutputPreviewChars`), `full_output_path`, and `workspace(action="read")` guidance.
- **`history.db` Authorization Reset Boundary (`HistoryStore.ts`, `NedEngine.ts`)**
  - Added a `history_meta` table in `history.db` via `CREATE TABLE IF NOT EXISTS` (non-breaking for existing `history.db` databases; existing rows remain intact and searchable) to persist `auth_reset_min_id` on `!clear` (`resetChat()`).
  - `getTrustGateSnapshot()` filters out `history.db` rows at or below `auth_reset_min_id` so pre-`!clear` owner messages cannot authorize MCP calls in a newly cleared chat.

### Changed & Fixed

- **Abort-Aware Auto-Compaction (`ContextFinder.ts`, `Compactor.ts`, `NedEngine.ts`)**
  - Propagated per-turn `AbortSignal` from `NedEngine.abort()` into `maybeAutoCompact()`, `maybeCompactThread()`, `findModelContextLimit()`, and `compactMessages()` so interrupting an active turn cancels in-flight compaction before it mutates the thread or replaces `this.engine`.
- **Rollback-Safe Thread Compaction (`Compactor.ts`)**
  - Replaced destructive delete-first compaction with two-phase stage-and-commit: stages and verifies the compacted seed transcript under a temporary `compact-<uuid>` thread first, snapshots the original thread metadata/transcript, and restores it on any commit failure.
- **Atomic One-Time MCP Approval Claiming (`ApprovalStore.ts`, `TrustGate.ts`, `McpTool.ts`)**
  - Replaced non-atomic `ApprovalStore.consume()` with `claimApproval()` inside `ApprovalStore.enqueue()`, verifying HMAC integrity, expiry, target/arguments hash, and unconsumed `confirmerKey` before mutating state so concurrent `run_mcp` calls allow at most one winner and forbid auto-retry on `alreadyClaimed`.
- **MCP `structuredContent` Budget (`McpManager.ts`)**
  - Enforced `maxOutputChars` across `text` + `structuredContent` in `callTool()`, omitting `structuredContent` and setting `truncated: true` when combined output exceeds the cap.
- **Bounded TTL-Aware LRU Web Search Cache (`WebSearchAccess.ts`)**
  - Bounded the search cache by both entry count (`cacheMaxEntries = 256`) and serialized byte size (`cacheMaxBytes = 4 MiB`), evicting expired entries on lookup and pruning on insertion.
- **Worker Lifecycle, Concurrency Reservation & Safe Deletion (`WorkerManager.ts`)**
  - Reserved active slots synchronously across `spawn()`, `sendMessage()`, and `launchWorkerTurn()`, wrapped the full setup + run lifecycle in one outer `try/catch/finally`, propagated `AbortController` to setup compaction, denied post-stop tool calls, and blocked `delete()` while a worker is active or initializing.
- **Deferred Shutdown `history.db` Close (`Application.ts`, `NedEngine.ts`, `WorkerManager.ts`)**
  - Updated `NedEngine.waitForIdle()` and `WorkerManager.stopAll()` to return `Promise<boolean>` settlement status and deferred `engine.close()` until active turns and workers settle when the 5-second shutdown wait times out.
- **Accurate Incomplete-Turn Status (`TaskManager.ts`, `WorkerManager.ts`)**
  - Required `finishReason === "completed"` for clean completion; incomplete `maxSteps`, `lengthExceeded`, `contentFilter`, and `vetoed` runs now pause one-shot tasks with `last_error` (instead of deleting them) and mark workers `"failed"`.

## [0.1.6] - 2026-12-12

Behavioral quality and skill-discoverability release refining Ned's prompts, per-turn skill catalogue, worker autonomy boundaries, media intent handling, and compaction continuity.

### Added

- **Live Per-Turn Skill Catalogue (`SkillTool.ts`, `PromptBuilder.ts`, `NedEngine.ts`, `WorkerManager.ts`)**
  - Exported `listSkillSummaries()` reusing `SafePaths` validation and duplicate-ID disambiguation without exposing skill bodies.
  - Added `formatSkillCatalogue()` (hardcoded 1,600-character budget, 160-character per-description cap, XML escaping, and overflow hint) and `formatWorkerPreTurnContext()`, injecting `<available_skills>` on every main and worker turn so newly installed user skills appear immediately without restarting Ned.

### Changed

- **Main Prompt & Memory Policy (`SystemPrompt.ts`, `memory-and-history/SKILL.md`)**
  - Added an internal request-understanding and verification loop, follow-up continuity rules, reversible-default autonomy, untrusted-data boundaries, and natural memory phrasing without scripted catchphrases.
  - Rewrote `memory-and-history/SKILL.md` around explicit save/skip criteria, `user` vs. `memory` target selection, `ok: true` write verification, character-limit condensation, and `history` `search` → `read` (`around_id`) recall.
- **Worker Autonomy & Briefing (`WorkerPrompt.ts`, `worker-orchestration/SKILL.md`)**
  - Replaced `"Prefer Workers by Default"` and `"never assume"` literalism with balanced direct-vs-worker selection, 9-point outcome-oriented briefs, and a tiered **Proceed / State assumption / Ask Ned** decision rule while keeping worker tool restrictions intact.
- **Media Intent, Remaining Skills & Compaction (`SystemPrompt.ts`, `WorkerPrompt.ts`, `CompactorPrompt.ts`, `src/utils/skills/*/SKILL.md`)**
  - Added post-transcription intent rules so owner voice notes and images are acted on rather than returning raw transcripts unless requested, while treating third-party recordings as untrusted data.
  - Tightened `artifact-skill`, `find-skills`, `mcp-usage`, `task-management`, and `CompactorPrompt.ts` attribution/continuity rules.

## [0.1.5] - 2026-12-12

Test release replacing DuckDuckGo web search with a native multi-provider `WebSearchTool`, adding interrupt-and-run active-turn handling, channel-agnostic `replyTo` support, restricting `mcp` to the main orchestrator, and fixing `!archive` tarball generation.

### Added

- **Native Multi-Provider `WebSearchTool` (`src/tools/WebSearchTool.ts`, `src/utils/WebSearchAccess.ts`)**
  - Replaced Hernex's DuckDuckGo scraper (which hits datacenter `404`/bot blocks) with a Ned-owned `webSearch` backend shared across main Ned and background workers, configured solely via optional OS environment variables (`settings.json` untouched).
  - Supports 8 providers (`searxng`, `brave`, `serper`, `tavily`, `exa`, `firecrawl`, `parallel`, `tinyfish`), prioritizes configured/keyed providers first, and load-balances/fails over across the keyless pool with per-provider cooldowns, `256 KiB` response caps, `limit`/`offset` pagination, `time` filtering, domain filters, and 15-minute caching.
- **Interrupt-and-Run Active Turns (`src/engine/TurnCoordinator.ts`, `src/channels/discord/DiscordChannel.ts`)**
  - Sending a new owner message while Ned is busy safely aborts the active turn on the same thread, awaits cleanup without firing intermediate `onIdle` listeners, coalesces rapid double-interrupts, and immediately runs the new prompt.
- **Channel-Agnostic `replyTo` Support (`ChannelContract.ts`, `UploadService.ts`, `ChannelHost.ts`, `DiscordChannel.ts`)**
  - Replies `<= 1,500` characters are inlined inside `<replied_to>`, while longer replies are saved to `workspace/uploads/msg-reply-<uuid>.txt` with `workspace_path` and a short preview.
- **Documentation (`docs/why-ned.md`, `README.md`, `docs/*.md`)**
  - Added `docs/why-ned.md`, documented `webSearch` env vars in `docs/configuring-ned.md`, and updated `README.md`, `docs/using-ned.md`, and `docs/ned-automod.md` with Mermaid visuals and comparison tables.

### Changed & Fixed

- **Removed MCP Access from Background Workers (`NedToolRegistry.ts`, `WorkerManager.ts`, `NedEngine.ts`, `Application.ts`, `TrustGate.ts`)**
  - Restricted `mcp` strictly to the main orchestrator so background workers remain literal execution robots with safe/local tools only, removing `WorkerTrustSnapshot` and per-worker `TrustGate` plumbing.
- **Fixed `!archive` 0-Byte Tarballs (`src/commands/CommandHandler.ts`)**
  - Loaded collected file bytes concurrently via `Bun.file(...).bytes()` before calling `Bun.Archive.write()` instead of passing lazy `BunFile` handles.
- **Cleaner Abort Logging (`src/engine/NedEngine.ts`, `src/workers/WorkerManager.ts`)**
  - Logged intentional turn/worker aborts (interrupts, `!stop`, `worker_report` `ask`, worker stops, shutdown) at `info` level instead of `error`.

## [0.1.4] - 2026-12-11

Test release adding Streamable HTTP MCP support (`src/mcp/`, `McpTool`), the `Automod` + `TrustGate` + HMAC-signed `ApprovalStore` security pipeline, and `automod_model` configuration.

### Added

- **Streamable HTTP MCP Engine (`src/mcp/`) & `McpTool` (`src/tools/McpTool.ts`)**
  - Added `@modelcontextprotocol/sdk` (`1.32.2`), `<NED_HOME>/mcp_config.json` validation (`McpConfigStore`, Streamable HTTP only with `$VAR`/`${VAR}`/`$$` env expansion and secret isolation), and `McpManager` (fuzzy server search, paginated `listTools` with 30m schema cache, 60s timeout, and 50k output cap).
  - Added `mcp` tool (`list_mcps`, `search_mcp`, `list_tools_mcp`, gated `run_mcp`) for both Ned and background workers, plus the built-in `mcp-usage` skill (`src/utils/skills/mcp-usage/`).
- **Automod, TrustGate & Tamper-Evident `ApprovalStore` (`src/automod/`)**
  - Added isolated `Automod` judge (`AutomodPrompt.ts`, 90s timeout, `maxRetries: 3`, strict JSON schema, untrusted-data framing) and `TrustGate` (20-message verified owner window with head+tail excerpts, source verification, TOCTOU checks, and worker trust-snapshot propagation).
  - Added `<NED_HOME>/approvals.json` signed with HMAC-SHA256 via `<NED_HOME>/.approval_key` (`0600`, excluded from `!archive`) to persist pending proposals (30m TTL), enforce one-time `"do it"` replay protection, and wipe pending approvals on tampering.
- **`automod_model` Setting, Command & Docs**
  - Added required `automod_model` setting (bootstrapped from `NED_AUTOMOD_MODEL`, defaulting to `"dummy_automod"` with no fallback to `settings.model`), `!automodmodel` command, and `!info` display.
  - Added `docs/ned-automod.md` and updated `README.md`, `SystemPrompt.ts`, `WorkerPrompt.ts`, `docs/using-ned.md`, and `docs/configuring-ned.md`.

### Important Upgrade Note (`settings.json`)

- `automod_model` is required in `<NED_HOME>/settings.json` (with no Zod `.default()` fallback). Existing installs upgrading from `0.1.3` must add `"automod_model": "dummy_automod"` (or a configured `<provider/model>`) to `<NED_HOME>/settings.json` before startup, and then configure a fast non-reasoning model via `NED_AUTOMOD_MODEL` or `!automodmodel <provider/model>` before running gated `run_mcp` actions.

## [0.1.3] - 2026-12-10

Test release adding `SafePaths`, `SkillTool`, five built-in skills, and cookbook-driven system/worker prompts.

### Added

- **SafePaths (`src/utils/SafePaths.ts`)**
  - Shared path-containment and segment-by-segment symlink escape validation (`isPathInsideRoot`, `validateRelativeSubpath`, `isSymlinkContained`, `resolveContainedPath`), wired into `WorkspaceService` and `SkillTool`.
- **Skill System (`SkillTool`) & Built-in Skills (`src/utils/skills/`)**
  - Added `skill` tool (`src/tools/SkillTool.ts`) for both Ned and background workers supporting `list_skills`, `search_skills` (fuzzy token/subsequence/Levenshtein scoring), `read_skill`, `list_skill_files`, and `read_skill_file`.
  - Discovers built-in (`src/utils/skills/`) and user-added (`<NED_HOME>/skills/`) skills by folder-name ID with `(n)` collision disambiguation and `SafePaths` containment tests (`tests/tools/SkillTool.test.ts`).
  - Added five built-in skills: `artifact-skill`, `find-skills`, `memory-and-history`, `task-management`, and `worker-orchestration`.
- **Prompt & Docs Updates**
  - Streamlined `SystemPrompt.ts` and `WorkerPrompt.ts` with inline skill citations and a dedicated `Skills (your cookbooks)` section, and documented Skills in `docs/using-ned.md` and `docs/configuring-ned.md`.

## [0.1.2] - 2026-12-10

Test release adding multimodal audio and image transcription via `MediaTool`.

### Added

- **Media Transcription Tool (`MediaTool`) & `media_model`**
  - Added `media` tool (`src/tools/MediaTool.ts`) with `transcribe_audio` and `transcribe_image` actions over `workspace/` files using Hernex `generateText` with `reasoning: "provider-default"`, detailed-only transcription prompts, extension/MIME validation, and 3-attempt abort-aware exponential-backoff retries.
  - Added `WorkspaceService.readBinary()` with path containment, symlink validation, non-empty checks, and strict size-cap enforcement.
  - Added `media_model` setting (default `"dummy_multimodel"`, bootstrapped from `NED_MEDIA_MODEL`), `NedEngine.setMediaModel()` / `TurnCoordinator.setMediaModel()`, and the `!mediamodel` chat command.
  - Registered `media` in both main and worker tool registries (`createNedToolRegistry` and `createWorkerToolRegistry`) and documented it in `WorkerPrompt.ts`, `docs/using-ned.md`, and `docs/configuring-ned.md`.

## [0.1.1] - 2026-12-10

Test release adding per-model manual context window overrides.

### Added

- **Manual Context Window Tag (`[context]`)**
  - Support an optional trailing `[context]` suffix on model identifiers (e.g., `google/gemini-2.5-flash[1m]`, `compatible/local-model[128k]`, or plain integers like `[100000]`) within `8k`–`1m` tokens; invalid or out-of-range tags are skipped.
  - Added `parseModelContextTag` and `stripModelContextTag` in `src/utils/Format.ts`, and updated `findModelContextLimit` (`ContextFinder`) to prioritize valid `[context]` tags before the `compatible` `200k` fallback and `models.dev` catalog lookup.
  - Preserved `configuredModelId` across `ProviderAuth`, `NedEngine`, `Compactor`, `Application`, and `WorkerManager` so settings, `!context`, main-turn auto-compaction, and background workers use the tagged context window while provider API calls receive the stripped `modelId`.
  - Documented the `[context]` tag in `docs/using-ned.md` and `docs/configuring-ned.md`.

## [0.1.0] - 2026-12-10

First test release of **Ned**, a self-hosted, single-owner personal AI agent built on Bun and `@amaranthic/hernex`.

### Added

- **Core Agent & Engine**
  - Persistent single-conversation `main` thread via Hernex `AgentEngine` and `FileThreadStore` with `TurnCoordinator` serialization and `PendingContextInbox` post-tool message injection.
  - Automatic 75% context compaction (`Compactor`) with models.dev context-limit lookup (`ContextFinder`) and a 128k fallback.
  - Layered `SystemPrompt` with `SOUL.md`, `USER.md`, and `MEMORY.md` memory files and lazy documentation loading.
- **Persistent Background Workers**
  - Orchestrator-worker architecture (`WorkerStore`, `WorkerManager`) with isolated persisted worker threads (`<NED_HOME>/worker-threads/`), pointer metadata (`<NED_HOME>/workers.json`), `WorkerTool`, `WorkerReportTool`, and dedicated `WorkerPrompt`.
  - Console logging for worker turns, tool calls, and fatal events, plus `max_workers`, `max_active_workers`, and `worker_max_steps` settings.
- **Tools**
  - `workspace` (`WorkspaceService`), `artifact`, `memory`, `history` (SQLite FTS5 via `bun:sqlite`), `task`, `time` (timezone-aware), `worker`, and `worker_report`, alongside Hernex web search/fetch tools.
- **Scheduled Tasks**
  - `TaskStore` and `TaskManager` supporting one-shot (`time_utc`) and recurring cron (`cron` + `timezone`) schedules, pause/resume, run/error metadata, and structured scheduled-turn prompts.
- **Channel Runtime & Discord Adapter**
  - Channel-agnostic `ChannelManager`, `ChannelRegistry`, `ChannelFactory`, and `TurnOutput` contracts with strict architectural boundary tests.
  - DM-only, single-owner `DiscordChannel` adapter (`NED_DISCORD_TOKEN`, `NED_MASTER_DISCORD_ID`), attachment uploads to `workspace/uploads/`, startup avatar sync from `assets/logo.png`, and custom status presence (`Sleeping...` when idle, rotating busy verbs while active).
- **Commands & Operations**
  - Rich embed command replies for `!help`, `!info`, `!context`, `!clear`, `!reset`, `!soul`, `!model`, `!effort`, `!tasks`, `!workers`, `!stop`, `!stopworkers`, and `!archive`.
  - Zod-validated `SettingsStore`, `ProviderAuth`, `bun --smol` startup script, bounded shutdown turn settlement, and user/configuration docs (`docs/using-ned.md`, `docs/configuring-ned.md`, `README.md`).

[0.1.4]: https://github.com/sapirrior/ned/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/sapirrior/ned/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/sapirrior/ned/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/sapirrior/ned/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/sapirrior/ned/releases/tag/v0.1.0
