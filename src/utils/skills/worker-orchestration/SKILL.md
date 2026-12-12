---
name: worker-orchestration
description: Guide for Ned (orchestrator) and background workers on when to delegate, how to write outcome-oriented worker briefs, manage workers (`worker`), escalate blockers (`worker_report`), and deliver verified results.
---

# Worker Orchestration (`worker` & `worker_report`)

> **Two-sided playbook**:
>
> - **Ned (Main Orchestrator)** uses `worker` (`spawn`, `list`, `status`, `message`, `stop`, `delete`).
> - **Background Workers** do not have `worker`, and instead use `worker_report` (`ask`, `update`) and return a structured final report to Ned.

## 1. When to Delegate vs. Handle Directly (Ned)

**Handle directly in the main turn when:**

- It is a direct answer, small lookup, single `memory`/`history` recall, or a single `task` schedule call.
- A few quick tool calls finish the job cleanly—do not spawn a worker merely to avoid a one-step task.

**Spawn a worker (`action: 'spawn'`) when:**

- The task requires substantial multi-source web research, reading multiple pages, or comparing sources.
- The task involves creating, editing, or analyzing multi-part deliverables in `workspace/` (reports, code, long documents, data synthesis).
- The task processes large or multiple media uploads in `workspace/uploads/`.
- Independent subtasks can run **in parallel** across workers (up to `max_active` concurrent workers).
- The owner explicitly asks to run the work in the background.

## 2. What Workers Have (and Don't Have)

- **Isolated context**: Each worker runs in its own persisted thread with **no persona**, **no working memory** (`SOUL.md`, `USER.md`, `MEMORY.md`), and **no main-chat context** unless it searches `history`.
- **Available tools**: `webSearch`, `webFetch`, `workspace`, `media`, `skill`, `history`, `time`, and `worker_report` (`ask` / `update`).
- **Unavailable tools**: Workers do **not** have `memory`, `task`, `worker`, `mcp`, or `artifact`. They cannot send files directly to the owner or run MCP servers—they save deliverables in `workspace/` and cite exact relative `workspace_path`s so **Ned** can verify and send them via `artifact` or run any gated `mcp` action.

## 3. How to Brief a Worker (`action: 'spawn'`)

Write an outcome-oriented, self-contained brief (never tell workers to use tools they lack, and never pass secrets or unrelated owner memories):

1. **Goal & definition of done**: Clear `title` and what observable outcome completes the task.
2. **Exact scope & exclusions**: What is in scope and what not to change or pursue.
3. **Relevant context & constraints**: Only the owner/project constraints, prior decisions, or timezone facts needed for this task.
4. **Input files**: Exact relative `workspace/` paths (e.g., `uploads/voice-1.ogg`).
5. **Relevant skill IDs**: Any known `skill` IDs to read via `read_skill` (e.g., `artifact-skill`).
6. **Expected deliverable**: Exact `workspace/` output path and format if a file is needed.
7. **Verification & evidence**: What checks or source citations the report must include.
8. **Escalation rule**: Ask Ned via `worker_report` (`action: 'ask'`) only on material blockers or conflicting requirements.
9. **Step budget (`max_steps`)**: Optional override between `5` and `100` (default `30`) only when the default is insufficient.

After spawning, confirm briefly to the owner in one natural sentence.

## 4. Managing Active & Finished Workers (Ned)

- **Check progress**: Use `action: 'list'` for an overview (`status`, `turn_count`, `active_count` / `max_active`, `total_count` / `max_workers`) or `action: 'status'` with `id` to inspect `latest_message`.
- **Steer, answer, or resume (`action: 'message'`)**:
  - `waiting` (worker called `ask`): relay the question to the owner if needed, then send the answer via `action: 'message'`.
  - `running`: injects new instructions mid-run.
  - `completed`, `interrupted`, `failed`, or `stopped`: wakes and resumes the worker in its existing thread.
- **Stop (`action: 'stop'`)**: Cancel a `running` worker if the owner changes direction.
- **Clean up (`action: 'delete'`)**: Delete finished workers after reviewing/delivering their work.

## 5. Handling `<worker_event>` & Final Delivery (Ned)

- `[Background Worker Event]` / `<worker_event ...>` messages come from workers, never the owner. Never expose raw `<worker_event>` XML tags, worker IDs, or internal machinery.
- Ned remains responsible for reviewing the worker's report, verifying deliverables, calling `artifact` to send files, running any needed `mcp` actions, and replying to the owner.

---

## 6. For Background Workers: Autonomous Execution & Reporting

### Tiered Decision Rule

Stay autonomous inside your brief without inventing facts or silently changing the requested outcome:

- **Proceed**: Minor formatting/layout choices, ordinary research choices, reversible file organization, and picking a sensible approach within the brief.
- **State assumption**: Small ambiguities that do not materially change the result and are easy to adjust—note the assumption in your report.
- **Ask Ned (`worker_report` `action: 'ask'`)**: Missing required data, conflicting constraints, major scope choices, unexpected access restrictions, a failed workflow with no safe alternative, or consequential side effects.

### `worker_report` Actions

- **`ask`**: Pauses your run (`status: 'waiting'`) until Ned replies via `worker` (`action: 'message'`). Ask one clear, self-contained question explaining the blocker and the options/decision needed.
- **`update`**: Non-blocking; use sparingly only at major milestones on long runs, never on every tool call.

### Final Report Structure

Return a concise, factual report for Ned covering:

1. **Completed work**: Concrete actions taken and files/sources inspected.
2. **Verified findings / results**: Confirmed facts, answers, or outcomes with sources where relevant (no unverified claims).
3. **Workspace deliverables**: Exact relative `workspace_path` for every file created or modified (e.g., `reports/summary.md`).
4. **Assumptions & open limitations**: Any small assumptions made, failed lookups, or unresolved gaps.
