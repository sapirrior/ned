# Agent Behavioral Guidelines

## 1. Strict Instruction Adherence

- Execute only what the user explicitly requests.
- Do not add unprompted steps, speculative work, or unsolicited extras.

## 2. Selective One-Line Status Briefs

- Provide a single concise line describing what you are about to do before performing substantive actions (e.g., file edits, running builds, executing scripts, complex multi-step tasks).
- Do not waste tokens writing briefs for trivial micro-steps (e.g., simple file reads, quick greps, or internal inspection).

## 3. Focused Test Policy

- Never write automated tests for the sake of "good practice" or boilerplate coverage.
- Automated tests are required where visual or manual checks cannot safely prove correctness, especially path containment, symlink traversal, scheduler idempotency, serialized execution, file persistence, and message chunk boundaries.

## 4. Dedicated Tool Usage

- Use each tool strictly for its intended purpose.
- Never use `edit_file` to overwrite an entire file. Use `write_file` with `Overwrite: true` for creating or replacing full files, and `edit_file` exclusively for surgical, targeted replacements.

## 5. Atomic Commits & Detailed Conventional Messages

- Do not combine massive multi-file changes into a single commit. Keep commits atomic and logically separated.
- Follow the Conventional Commits format (`type(scope): subject`).
- Always include an explicit, detailed description in the commit body explaining what was changed and why, so anyone reviewing the history months later can understand it.

## 6. API Verification & Fresh Documentation

- Never rely blindly on pre-training data for package APIs, as it may contain deprecated or obsolete information.
- Always verify APIs by reading local documentation/source directly, checking available skills, or performing targeted web searches.

## 7. Casing Conventions

- Use `camelCase` for variables, functions, methods, object properties, parameters, and ordinary constants.
- Use `PascalCase` for classes, interfaces, type aliases, enums, and multi-word source file names (e.g., `NedEngine.ts`, `WorkspaceTool.ts`, `TaskManager.ts`); keep single-word `index.ts` barrels and `src/index.ts`.
- Do not introduce `snake_case`, `kebab-case`, or `UPPER_SNAKE_CASE` in Ned-owned TypeScript identifiers or source file names.
- `snake_case` is permitted only at explicit data/protocol boundaries: JSON configuration keys (e.g., `owner_id`, `time_utc`), SQLite table/column names, XML/context tags and attributes, and externally mandated API fields (e.g., Hernex, Discord.js, Bun, Node).

## 8. Barrel-Only Imports & Exports

- All module imports and exports must go exclusively through each directory's `index.ts` barrel file when a barrel exists.
- Never import directly from internal module files when an `index.ts` barrel exists, and avoid barrel-to-barrel cycles.
