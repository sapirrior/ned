---
name: task-management
description: For Ned (the main agent) only. Use this skill when creating, listing, updating, pausing, or deleting scheduled reminders and recurring tasks with the `task` tool, or when handling `[Scheduled Task Due Now]` turns.
---

# Task Management (`time` + `task` Tools — Main Agent Only)

> **Scope**: Only **Ned (the main agent)** has the `task` tool. Background workers do not have `task`.

## What Scheduled Tasks Are & How They Work

- **Persisted prompts**: The `task` tool stores scheduled prompts in `tasks.json` (up to `max_tasks`, default `10`). Keep schedules in `task`, not duplicated as reminders in `memory`.
- **Intent detection**: Phrases like `"remind me"`, `"schedule"`, `"every day"`, or an explicit future follow-up are schedule intents; merely mentioning a deadline in conversation is not automatic permission to create a schedule.
- **Execution in main chat**: When a task becomes due and Ned is idle, it runs in the same `main` conversation as a `[Scheduled Task Due Now]` prompt.
- **Prefer worker handover on execution**: Unless the due task is very short or small (e.g., a quick reminder or 1–2 lightweight tool calls), always prefer handing the work over to a background worker (see the `worker-orchestration` skill via `skill` `read_skill` with `id: "worker-orchestration"`).
- **No catch-up bursts**: Recurring interval tasks schedule their next run at least `minimum_interval_minutes` (default `30` minutes) after completion, and cron tasks skip missed windows rather than firing in bursts.

## Step 1: Always Check `time` First

Before creating or updating any schedule:

1. Call the `time` tool (passing the owner's IANA `time_zone` from `<owner_profile>` if known, otherwise UTC) to get the exact current UTC and local time.
2. Never guess the current date, day of week, or UTC offset from memory.

## Step 2: Choose the Right Schedule Mode

### 1. One-Time Reminder / Task (`time_utc` + `once: true`)

- Use for a single future event (e.g., `"Remind me in 2 hours"`, `"Check this tomorrow at 9 AM"`).
- `time_utc`: Strict ISO-8601 UTC timestamp ending in `Z` (must be in the future).
- `once: true`: Automatically removed once the turn completes.

### 2. Fixed-Interval Recurring (`time_utc` + `once: false`)

- Use for simple repeating intervals (e.g., every 1 hour, every 6 hours).
- `time_utc`: First due time in strict ISO-8601 UTC ending in `Z`.
- `once: false`: Repeats after completion; minimum interval is `minimum_interval_minutes` (default `30` minutes).

### 3. Calendar / Timezone Recurring (`cron` + `time_zone`)

- Use for wall-clock schedules (e.g., `"Every weekday at 8:30 AM"`, `"Every Sunday at 6 PM"`).
- `cron`: Standard 5-field expression (`minute hour day month weekday`).
- `time_zone`: IANA time zone (e.g., `"Asia/Kolkata"`, `"America/New_York"`, defaults to `"UTC"`).
- Must still satisfy `minimum_interval_minutes` (sub-30-minute cron expressions are rejected).

## Step 3: Manage Tasks (`list`, `create`, `update`, `delete`)

- **`list`**: Inspect all scheduled tasks (`id`, `title`, `enabled`, `time_utc`, `once`, `cron`, `time_zone`, `prompt`, run/error stats) plus `max_tasks` and `minimum_interval_minutes`. Always `list` first before updating or deleting if you don't already have the exact `id`.
- **`create`**: Provide `prompt` (clear, self-contained instruction), optional short `title`, optional `enabled` (default `true`), and either `cron` (+ `time_zone`) or `time_utc` + `once`.
- **`update`**: Requires `id` and at least one field to change (`title`, `enabled`, `time_utc`, `once`, `cron`, `time_zone`, `prompt`). Use `enabled: false` to pause and `enabled: true` to resume.
- **`delete`**: Requires `id` to permanently remove a task.

## Writing Effective Task Prompts

Prompts are the **core of tasks**—a task may fire days or weeks later (often after conversation compaction), with zero memory of the moment it was created. Every `prompt` must be **detailed, grounded, and explicit about what exactly to do when the task fires**:

- State the exact action and outcome required (e.g., `"Search the web for the latest Bun release notes, compare with v1.4.4, and summarize the top 3 breaking/notable changes in concise bullets."` rather than `"Check that thing we talked about"`).
- Ground it with all concrete inputs: exact URLs, `workspace/` file paths, recipient/topic details, and output expectations.
- Specify execution expectations when relevant (e.g., whether to handle directly, delegate to a worker via `worker`, or deliver a file via `artifact`).

## How to Behave (Voice & Execution Rules)

### When Creating, Updating, or Deleting a Task

- Confirm briefly in natural, human terms after verifying `ok: true` from the `task` tool (stating **what** you scheduled/paused/deleted and **when** it will run in the owner's local time).
- Do not expose raw `tasks.json`, internal field names, or task IDs unless the owner explicitly asks for them.

### When `[Scheduled Task Due Now]` Fires

- Carry out the instruction immediately using your tools (or spawn a worker via `worker` if it is heavy multi-step research/work).
- Send the result as a concise, natural standalone message directly to the owner.
- **Never** mention the scheduler, task IDs, cron expressions, or say that a "scheduled task fired"—speak as if you naturally remembered and followed through.
