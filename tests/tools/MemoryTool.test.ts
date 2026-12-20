import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionContext } from "@amaranthic/hernex";
import { createMemoryStore, type MemoryStore } from "../../src/memory/index.ts";
import { createMemoryTool } from "../../src/tools/index.ts";

let homeDir = "";
let store: MemoryStore | undefined;

const dummyContext = {
  callId: "memory-test",
  abortSignal: new AbortController().signal,
} as unknown as ToolExecutionContext;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "ned-memory-test-"));
  store = await createMemoryStore({ homeDir });
});

afterEach(async () => {
  store?.close();
  store = undefined;
  if (homeDir) {
    await rm(homeDir, { recursive: true, force: true });
    homeDir = "";
  }
});

describe("MemoryTool (read-only over memory.db)", () => {
  test("searches and reads persisted messages from memory.db", async () => {
    store!.appendExchange(
      "Research quantum error correction breakthroughs in 2026",
      "Recent breakthroughs include surface code improvements.",
    );
    store!.appendExchange(
      "What is the capital of France?",
      "The capital of France is Paris.",
    );

    const tool = createMemoryTool(store!);

    const searchRes = await tool.execute(
      { action: "search", query: "quantum", limit: 5 },
      dummyContext,
    );
    expect(searchRes.ok).toBe(true);
    expect(searchRes.total_messages).toBe(4);
    expect(searchRes.results.length).toBe(1);
    expect(searchRes.results[0]!.content).toContain("quantum");

    const readRes = await tool.execute(
      { action: "read", start_id: 1, end_id: 4, limit: 10 },
      dummyContext,
    );
    expect(readRes.ok).toBe(true);
    expect(readRes.results.length).toBe(4);
  });

  test("rejects empty search query", async () => {
    const tool = createMemoryTool(store!);
    const res = await tool.execute(
      { action: "search", query: "   " },
      dummyContext,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain("non-empty query");
  });
});
