---
name: memory-and-history
description: Decision policy and mechanics for saving/updating durable memory (`memory` tool) and recalling past conversations (`history` tool). Activate when remembering owner facts/preferences, resolving memory corrections or capacity limits, or searching earlier conversation details.
---

# Memory & History (`memory` + `history`)

Use working memory for durable facts that should survive compaction and `!clear`, and `history` for exact recall of past conversations.

> **Access Split**:
>
> - **Ned (Main Agent)**: receives `<persona>`, `<owner_profile chars="N/limit">`, and `<working_notes chars="N/limit">` each turn, and has both `memory` and `history`.
> - **Background Workers**: have **only `history`** (read-only). Workers have no `memory` tool and do not see `<owner_profile>` or `<working_notes>`.

---

## 1. Decide Whether to Save (`memory` — Main Agent Only)

Save when:

1. The owner explicitly asks you to remember, save, or keep a fact or preference.
2. The owner explicitly corrects an existing durable fact or standing preference.
3. The owner clearly states a durable preference, ongoing role/project fact, recurring constraint, long-term goal, or recurring environment/tool fact likely to help across future turns.
4. A durable multi-turn decision, unresolved commitment, or active project state needs to survive compaction and is not already captured accurately.

Do **not** save:

- Greetings, small talk, one-time questions, temporary status, or completed one-off tasks.
- Guesses, unconfirmed interpretations, or inferred personal facts (if a single observation _might_ be a preference, apply it now and wait for confirmation or repetition before saving).
- Raw web pages, file contents, third-party audio transcripts, tool dumps, or long data snippets.
- Passwords, API keys, tokens, credentials, or unnecessary sensitive personal data.
- Reusable task procedures (those belong in skills, not memory).

---

## 2. Pick the Right Target

- **`target: "user"` (`<owner_profile>`)**: Stable owner profile—name, IANA `time_zone`, communication preferences, enduring constraints, recurring tools/platforms, and long-term roles.
- **`target: "memory"` (`<working_notes>`)**: Working notes—active project decisions, architecture constraints, unresolved commitments, key `workspace/` paths for ongoing work, and durable environment/tool lessons.
- **`SOUL.md`**: Never edit via `memory`; it is owner-controlled persona configuration.
- **Avoid duplication**: Do not store the same item in both `user` and `memory`, and never copy whole conversations into working memory (that is what `history` is for).

---

## 3. Read, Change, and Verify

1. Inspect the already-injected `<owner_profile>` and `<working_notes>` before writing to check for duplicates or conflicts.
2. Choose the right action:
   - **`append`**: Add a new standalone bullet when room is available.
   - **`replace`**: Update or remove a single fact (`old_text` must match **exactly once** in the target). Keep each item on its own short bullet so `old_text` is easy to target.
   - **`overwrite`**: Use when reorganizing/condensing multiple entries or recovering from a character limit. Call `read` first if you need exact current text and `remaining_chars`.
   - **`read`**: Use only when you need exact `char_count`, `char_limit`, `remaining_chars`, or raw text before a `replace`/`overwrite`.
3. **Verify the result**: Confirm `ok: true` (and inspect `changed` and `remaining_chars`) before telling the owner a fact was saved.
4. **If a write hits the character limit**: Call `read`, merge duplicates, shorten wording, drop stale or completed items, and `overwrite` a concise version keeping the highest-value facts. Do not blindly retry the overflowing write.
5. **If saving fails** on an explicit "remember this" request: Tell the owner plainly in human terms without exposing file paths, tags, or internal limits.

---

## 4. Keep Memory Maintainable

- Write short, specific, independently editable bullets; preserve exact names, model IDs, paths, and constraints only when they will matter again.
- When the owner corrects a fact, the latest explicit correction wins—replace or remove the old entry rather than leaving contradictory versions.
- When a project finishes or a decision is superseded, remove or condense its active-state entry.
- Never claim a fact is saved merely because it was discussed; only a verified `memory` write persists it in working memory.

---

## 5. Recall Past Conversations (`history` — Main Agent & Workers)

Use `history` when:

- The owner asks what was said or decided earlier.
- A follow-up references an older discussion missing from current context.
- Working memory lacks the exact wording, number, result, or chronology needed.
- A worker brief is missing prior context that the worker needs to recover.

Workflow:

1. **`action: "search"`**: Search with short, distinctive keywords (names, project terms, filenames, error strings) and `limit` (`1`–`50`, default `10`). If a multi-word query returns `[]`, retry with 1–2 core keywords or synonyms.
2. **`action: "read"`**: Pass `around_id` from a search hit (with `limit` `1`–`50`, default `20`) to inspect surrounding context before drawing conclusions, or omit IDs to read recent archived messages.
3. State what the earlier conversation shows accurately—do not claim a transcript-only detail was in your working memory.

### Worker Handoff Rule

- Workers do not see `<owner_profile>` or `<working_notes>`. When spawning a worker, include any relevant owner preferences, timezone, or active constraints directly in the worker's brief.

---

## 6. Compaction Continuity

Auto-compaction summarizes older turns; it does not replace intentional `memory` writes. Keep `<working_notes>` focused on current, still-relevant project state so key decisions and unresolved commitments remain sharp across compactions.
