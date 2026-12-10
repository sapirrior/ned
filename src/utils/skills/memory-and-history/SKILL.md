---
name: memory-and-history
description: Operational playbook for maintaining structured working memory (`memory` tool) and querying the permanent FTS5 archive (`history` tool) across compactions, `!clear`, and worker handoffs.
---

# Memory & History Playbook (`memory` + `history`)

Without working memory and archive recall, Ned loses continuity across compactions and `!clear`. This skill covers the exact mechanics of `memory` and `history` (and how they differ between Ned and background workers).

> **Access Split**:
>
> - **Ned (Main Agent)**: receives `<persona>`, `<owner_profile chars="N/limit">`, and `<working_notes chars="N/limit">` each turn, and has both `memory` and `history`.
> - **Background Workers**: have **only `history`** (read-only). Workers have no `memory` tool and do not see `<owner_profile>` or `<working_notes>`.

---

## 1. Working Memory (`memory` Tool — Main Agent Only)

### Reading Budget at a Glance

Every turn injects `<owner_profile chars="N/limit">` (`target: 'user'`) and `<working_notes chars="N/limit">` (`target: 'memory'`). Check those `chars` counts before writing—if a write would exceed `char_limit`, `memory` rejects it with the exact overflow count.

### Choosing the Right Action

- **`append`**: Best for adding a new standalone bullet when space is comfortable.
- **`replace`**: Preferred for updating or removing a single fact (`old_text` must match **exactly once** in the target). Keep each fact on its own short bullet line so `old_text` stays unique and easy to target.
- **`overwrite`**: Use when `remaining_chars` is tight and you need to condense, deduplicate, or reorganize multiple lines at once.
- **`read`**: Use only when you need the exact `char_count`, `char_limit`, `remaining_chars`, or raw text before a `replace`/`overwrite`.

### What Belongs Where

- **`target: 'user'` (`<owner_profile>`)**: Identity & stable preferences—name, IANA `time_zone`, communication style, recurring tools/stacks, ongoing roles/projects.
- **`target: 'memory'` (`<working_notes>`)**: Active state—decisions made, open commitments, key `workspace/` paths, and multi-turn project context that must survive 75% auto-compaction.
- **Keep out of both**: Secrets/API keys/tokens, raw tool dumps, transient small talk, or facts already superseded.

### Condensing Under Tight Limits

1. If `append` or `replace` fails due to character limit, call `read` on that target.
2. Merge duplicate bullets, shorten phrasing, and drop stale/completed items via `overwrite`.
3. Only ask the owner before dropping something that still looks important (in plain human terms, never mentioning files, tags, or limits).

---

## 2. Long-Term Archive (`history` Tool — Main Agent & Workers)

The archive stores completed turns permanently (including user messages, assistant replies, tool calls/results, and injected context), surviving both auto-compaction and `!clear`.

### Search → Read Workflow

1. **`action: 'search'`**: Use short, specific keywords (names, project terms, filenames, error strings) with `limit` (`1`–`50`, default `10`).
   - If a multi-word query returns `[]`, retry with 1–2 core keywords or synonyms.
2. **`action: 'read'`**:
   - Use `around_id` (from a search hit's `id`) with `limit` (`1`–`50`, default `20`) to see the full conversation around that message.
   - Omit all IDs to read the most recent `limit` archived messages, or pass `start_id` / `end_id` for a specific range.

### Worker Handoff Rule

- Because workers cannot see `<owner_profile>` or `<working_notes>`, **Ned** should include any relevant owner preferences, timezone, or working-note facts directly in the worker's `spawn` prompt.
- **Workers** should use `history` (`search` → `read` with `around_id`) whenever their task depends on prior conversations or decisions not fully detailed in their brief.
