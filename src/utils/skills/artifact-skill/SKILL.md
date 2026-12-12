---
name: artifact-skill
description: Use this skill when creating, organizing, editing, or delivering files and deliverables to the owner using Ned's workspace and artifact tools.
---

# Artifact Skill (`workspace` + `artifact`)

## What Artifacts Are & How They Work

- **What an artifact is**: Any deliverable file staged inside `workspace/` (reports, long documents, code, datasets, or drafts) meant to be delivered to the owner as a chat attachment instead of pasting huge text into chat.
- **How delivery works**: The `workspace` tool creates or edits the file on disk, and the `artifact` tool validates path containment, verifies it is a regular file within the size limit, streams it to the owner's active channel turn, and leaves the file intact in `workspace/` for future edits or re-sending.
- **Owner-sent uploads**: Attachments sent by the owner are automatically saved under `workspace/uploads/` and listed in context. Inspect text/code uploads with the `workspace` tool (`action: 'read'`), or transcribe audio/image uploads with `media`. Inspecting an upload does not require `artifact` unless the owner wants a processed file sent back.

Use this workflow when creating, editing, organizing, or delivering substantial file deliverables (skip this skill for short chat answers that need no file).

## Core Rules

1. **Always stage files in `workspace/` first.**
   - The `artifact` tool only sends **existing regular files** inside `workspace/` using a relative `workspace_path`.
   - Never pass in-memory content to the `artifact` tool; write or edit the file with the `workspace` tool first.
2. **Use clean, relative paths only.**
   - Valid: `reports/summary.md`, `drafts/email.txt`, `uploads/photo.png`
   - Rejected: absolute paths (`/etc/passwd`), `..` traversal, drive/UNC paths, symlinks escaping `workspace/`, or directories.
3. **Workers vs. Main Agent:**
   - **Main agent (Ned)**: creates/edits the file with the `workspace` tool, then calls the `artifact` tool (`workspace_path`, optional `caption`) to deliver it to the owner, and summarizes it briefly in chat.
   - **Background workers**: do **not** have the `artifact` tool. Workers must save deliverables in `workspace/` using the `workspace` tool and cite the exact relative `workspace_path` in their report/final summary to **Ned (as their orchestrator)**, so Ned can review and deliver it with the `artifact` tool.

## Step-by-Step Workflow

### 1. Check Existing Files (Avoid Overwriting)

- Call `workspace` (`action: 'list'`, optional `workspace_path`) to inspect existing folders/files (`uploads/`, `reports/`, etc.).
- Use `workspace` (`action: 'read'`) before editing an existing file so you preserve prior content and respect `maxReadBytes` (default `256 KiB`).

### 2. Create or Update the Deliverable

- **New file or full replacement**: `workspace` (`action: 'write'`, `workspace_path`, `content`).
  - Parent directories are created automatically.
  - Respects `maxWriteBytes` (default `10 MiB`).
- **Targeted change**: `workspace` (`action: 'edit'`, `workspace_path`, `old_text`, `new_text`).
  - `old_text` must match **exactly once** (unless `replace_all: true`).
- Use clear, descriptive filenames (e.g., `reports/q4-analysis.md`, `scripts/cleanup.ts`).

### 3. Deliver with `artifact` (Main Agent Only)

- Call `artifact` with:
  - `workspace_path`: exact relative path inside `workspace/` (e.g., `reports/q4-analysis.md`)
  - `caption` (optional): short one-line description accompanying the attachment
- **Limits & Failure Handling**:
  - `artifact` rejects empty/missing paths, directories, symlink escapes, and files larger than `workspace_max_upload_bytes` (default `25 MiB`, or the channel limit).
  - If delivery fails, the file remains safely in `workspace/`—do not rewrite it unnecessarily; check `ok` / `error` and retry or inform the owner.

### 4. Verify & Reply Concisely

- Confirm `ok: true` on the `workspace` write/edit before calling `artifact`, then confirm `ok: true` and `sent: true` in the `artifact` tool result before telling the owner the file was sent.
- In your chat reply, summarize the deliverable in 1–3 concise sentences—never paste the entire file back into chat after sending it as an attachment.
