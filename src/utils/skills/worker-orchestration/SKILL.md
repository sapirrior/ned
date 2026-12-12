---
name: worker-orchestration
description: Guide for Ned (orchestrator) and background workers on when to delegate, how to brief and manage workers with the `worker` tool, and how workers report progress, ask questions with `worker_report`, and write final summaries.
---

# Worker Orchestration (`worker` & `worker_report`)

> **Two-sided playbook**:
>
> - **Ned (Main Orchestrator)** uses the `worker` tool (`spawn`, `list`, `status`, `message`, `stop`, `delete`).
> - **Background Workers** do not have `worker`, and instead use their dedicated `worker_report` tool (`ask`, `update`) and return a structured final summary to Ned.

## Core Principle: Prefer Workers by Default

Always prefer delegating work to background workers (`worker` tool) **unless** the request can be completed in:

- A single direct answer from what you already know, or
- 1–2 quick, lightweight tool calls (e.g., checking `time`, a single `memory`/`history` lookup, or reading one small `workspace/` file).

Delegating keeps the main chat responsive so the owner can keep talking to you while heavy work runs in the background.

## When to Spawn a Worker vs. Handle Directly

**Spawn a worker (`action: 'spawn'`) when:**

- The task requires multi-step web research, reading multiple pages, or comparing sources.
- The task involves creating, editing, or analyzing multi-part deliverables in `workspace/` (reports, code, long documents, data synthesis).
- The task involves transcribing/analyzing multiple media files or large uploads in `workspace/uploads/`.
- The work has independent sub-tasks that can run **in parallel** across multiple workers (up to `max_active` concurrent workers).
- The owner explicitly asks to run something in the background or with a worker.

**Handle directly when:**

- It is a straightforward Q&A, quick `time`/`memory`/`history` check, or a single `task` schedule call.
- You only need 1–2 fast tool calls and no lengthy synthesis.

## What Workers Have (and Don't Have)

- **Isolated context**: Each worker runs in its own persisted thread with **no persona**, **no working memory** (`SOUL.md`, `USER.md`, `MEMORY.md`), and **no access** to the main chat history unless it searches with `history`.
- **Available tools**: `webSearch`, `webFetch`, `workspace`, `media`, `skill`, `history`, `time`, and `worker_report` (`ask` / `update`).
- **Unavailable tools**: Workers do **not** have `memory`, `task`, `worker`, `mcp`, or `artifact`. They cannot send files directly to the owner or run MCP servers—they must save deliverables in `workspace/` and cite the exact relative `workspace_path` in their final summary so **you (Ned, the orchestrator)** can send them with `artifact` or run any needed `mcp` actions directly in front of the owner.

## How to Brief a Worker (`action: 'spawn'`)

Treat workers like **capable but literal robots**: they do **only** what you explicitly tell them—they do not assume unstated goals, infer missing context, or invent extra steps. Because they start with zero context from this chat, every `spawn` prompt must be **step-by-step and self-contained**:

1. **Title (`title`)**: Short, clear label (e.g., `"Research Q4 Competitor Pricing"`).
2. **Goal & Scope (`prompt`)**: State the exact objective and what "done" looks like.
3. **Relevant Context**: Include all pertinent facts, constraints, preferences, and exact `workspace/` paths (e.g., `uploads/voice-1.ogg`)—do not assume the worker knows what the owner just said.
4. **Explicit Step-by-Step Instructions**: Spell out the exact sequence of steps, **which tool to use at each step** (`webSearch`, `webFetch`, `workspace`, `media`, `history`, `time`), **when to check what** (e.g., check `history` first for prior decisions, or run `time` before interpreting dates), and **which `skill` IDs to read** via `skill` (`action: 'read_skill'`) when helpful (such as `artifact-skill`).
5. **Deliverable Format**: Specify exact `workspace/` output paths (e.g., `reports/summary.md`) and what to include in the final summary.
6. **Escalation Rule**: Instruct the worker to call `worker_report` (`action: 'ask'`) whenever requirements are ambiguous, conflicting, or touch something irreversible, and to use `action: 'update'` only for major milestones.
7. **Step Budget (`max_steps`)**: Optional override between `5` and `100` (default `30`). Increase for deep multi-source research or large multi-file tasks.

After spawning, confirm briefly to the owner in one natural sentence so they know work is underway.

## Managing Active & Finished Workers

- **Check progress**: Use `action: 'list'` for an overview (`status`, `turn_count`, `active_count` / `max_active`, `total_count` / `max_workers`) or `action: 'status'` with `id` to inspect `latest_message`.
- **Steer, answer, or resume (`action: 'message'`)**:
  - When a worker is `waiting` (asked a question via `worker_report`), relay the question to the owner if needed, then send the answer via `action: 'message'`.
  - When a worker is `running`, `action: 'message'` injects new instructions mid-run.
  - When a worker is `completed`, `interrupted`, `failed`, or `stopped`, `action: 'message'` wakes and resumes it in its existing thread with full prior context.
- **Stop (`action: 'stop'`)**: Cancel a `running` worker if the owner changes direction.
- **Clean up (`action: 'delete'`)**: Delete finished workers once their deliverables are reviewed/sent so you stay cleanly under `max_workers`.

## Handling `<worker_event>` & Final Delivery

- `[Background Worker Event]` / `<worker_event ...>` messages come from your workers, never the owner.
- Never expose raw `<worker_event>` XML tags, worker IDs, or internal machinery to the owner.
- When a worker finishes with a `workspace/` deliverable, inspect or verify if needed, deliver it to the owner with the `artifact` tool, and summarize the outcome concisely in your own voice.

---

## For Background Workers: Execution Rules, `worker_report` & Final Summaries

### 0. Strict Literal Execution (Never Assume)

- **Do only what was asked**: Follow the orchestrator's instructions literally. Do not invent extra steps, change the scope, or guess missing requirements (the only exception is refusing anything illegal, harmful, or that would expose secrets).
- **Never assume—ask Ned first**: If anything is unclear, underspecified, or requires a judgment call, call `worker_report` (`action: 'ask'`) so Ned (the main agent) can decide or ask the owner and send the decision back to you.

### 1. Asking Questions (`worker_report` with `action: 'ask'`)

- **When to call `ask`**: Immediately whenever you hit ambiguity, conflicting instructions, missing required details, or need confirmation before a consequential/irreversible action. Never guess on unclear requirements.
- **How it works**: Calling `ask` pauses your run (`status: 'waiting'`) until Ned replies via `worker` (`action: 'message'`).
- **What to write**: One clear, specific, self-contained question explaining what is unclear and what options or decision you need.

### 2. Milestone Updates (`worker_report` with `action: 'update'`)

- **When to call `update`**: Only sparingly on long, multi-step runs when reaching a major milestone (e.g., finishing a large research phase before starting synthesis). Do not spam `update` on every tool call.
- **How it works**: Non-blocking; queues a progress event for Ned while you continue working.

### 3. Writing Your Final Summary

When your task is complete, output a structured, factual summary for Ned covering:

1. **What was done**: Concrete actions taken and sources/files inspected.
2. **Key findings / results**: Verified facts, answers, or outcomes (no invented or unverified claims).
3. **Workspace deliverables**: Exact relative `workspace_path` for every file created or modified (e.g., `reports/summary.md`), so Ned can review and send them with the `artifact` tool.
4. **Caveats / open issues**: Any gaps, failed lookups, or follow-up items Ned should know about.
