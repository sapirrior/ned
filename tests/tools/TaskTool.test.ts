import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskStore } from "../../src/tasks/index.ts";
import { createTaskTool } from "../../src/tools/index.ts";

let tempDir = "";

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "ned-tasktool-test-"));
});

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("TaskTool", () => {
  test("supports create, list, update, delete and rejects unknown IDs", async () => {
    const store = await createTaskStore({ homeDir: tempDir });
    const tool = createTaskTool({ store, minimumIntervalMinutes: 30 });

    const futureIso = new Date(Date.now() + 120_000).toISOString();
    const created = await tool.execute(
      {
        action: "create",
        time_utc: futureIso,
        once: true,
        prompt: "Ping me",
      },
      {} as never,
    );
    expect(created.ok).toBe(true);
    expect(created.created).toBe(true);
    const id = created.task!.id;

    const listed = await tool.execute({ action: "list" }, {} as never);
    expect(listed.ok).toBe(true);
    expect(listed.tasks).toHaveLength(1);

    const updated = await tool.execute(
      { action: "update", id, prompt: "Ping me twice" },
      {} as never,
    );
    expect(updated.ok).toBe(true);
    expect(updated.task?.prompt).toBe("Ping me twice");

    const deleted = await tool.execute({ action: "delete", id }, {} as never);
    expect(deleted.ok).toBe(true);

    const missing = await tool.execute(
      { action: "delete", id: "task_missing" },
      {} as never,
    );
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("not found");
  });
});
