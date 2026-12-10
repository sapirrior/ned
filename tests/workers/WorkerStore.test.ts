import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWorkerStore,
  resolveWorkersPath,
} from "../../src/workers/index.ts";

let tempDir = "";

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "ned-worker-store-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("WorkerStore", () => {
  test("creates workers.json atomically, persists lean records, and reloads cleanly", async () => {
    const store = await createWorkerStore({ homeDir: tempDir, maxWorkers: 5 });
    const created = await store.create({
      title: "Research SQLite",
      prompt: "Compare Bun SQLite options.",
    });

    expect(created.id).toMatch(/^w-/);
    expect(created.thread_id).toBe(created.id);
    expect(created.status).toBe("running");
    expect(created.turn_count).toBe(0);

    const fileContent = await Bun.file(resolveWorkersPath(tempDir)).text();
    const parsed = JSON.parse(fileContent) as {
      workers: Record<string, unknown>[];
    };
    expect(parsed.workers).toHaveLength(1);
    expect(parsed.workers[0]).not.toHaveProperty("result_summary");
    expect(parsed.workers[0]).not.toHaveProperty("waiting_question");

    const reloaded = await createWorkerStore({
      homeDir: tempDir,
      maxWorkers: 5,
    });
    expect(reloaded.list()).toHaveLength(1);
    expect(reloaded.get(created.id)?.title).toBe("Research SQLite");
  });

  test("enforces maxWorkers without auto-pruning finished workers", async () => {
    const store = await createWorkerStore({ homeDir: tempDir, maxWorkers: 2 });
    const first = await store.create({
      title: "First",
      prompt: "Do first job.",
      status: "completed",
    });
    await store.create({
      title: "Second",
      prompt: "Do second job.",
      status: "completed",
    });

    await expect(
      store.create({ title: "Third", prompt: "Should fail." }),
    ).rejects.toThrow("Maximum worker limit reached (2)");

    await store.delete(first.id);
    const third = await store.create({
      title: "Third",
      prompt: "Now succeeds.",
    });
    expect(third.title).toBe("Third");
  });

  test("refuses deleting a running worker until stopped, and marks stranded running workers interrupted", async () => {
    const store = await createWorkerStore({ homeDir: tempDir });
    const running = await store.create({
      title: "Long job",
      prompt: "Keep running.",
      status: "running",
    });

    await expect(store.delete(running.id)).rejects.toThrow(
      `Cannot delete running worker "${running.id}"`,
    );

    const interrupted = await store.markStrandedAsInterrupted();
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]?.status).toBe("interrupted");
    expect(interrupted[0]?.last_error).toBe("Interrupted by process restart.");

    const deleted = await store.delete(running.id);
    expect(deleted?.id).toBe(running.id);
    expect(store.list()).toHaveLength(0);
  });
});
