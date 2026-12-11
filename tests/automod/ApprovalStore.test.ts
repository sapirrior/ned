import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalStore } from "../../src/automod/index.ts";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ned-approval-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ApprovalStore", () => {
  test("persists HMAC-signed pending approvals and consumed refs across reloads", async () => {
    const home = await makeTempHome();
    const store = new ApprovalStore(home);

    const saved = await store.savePending({
      scope: "main",
      serverId: "github",
      toolName: "create_issue",
      argumentsJson: '{"title":"Bug"}',
      argumentsHash: "hash-1",
      toolDescription: "Create a GitHub issue",
      proposalText: "Create issue Bug on ned?",
    });

    const keyStats = await stat(store.keyPath);
    expect(keyStats.mode & 0o777).toBe(0o600);

    const reloaded = new ApprovalStore(home);
    const active = await reloaded.getActivePending("main");
    expect(active.length).toBe(1);
    expect(active[0]!.id).toBe(saved.id);

    await reloaded.consume("main", saved.id, "ref:msg-100");
    expect(await reloaded.getActivePending("main")).toEqual([]);
    expect(await reloaded.isConsumed("ref:msg-100")).toBe(true);
  });

  test("wipes pending approvals when approvals.json is tampered with or key is missing", async () => {
    const home = await makeTempHome();
    const store = new ApprovalStore(home);

    await store.savePending({
      scope: "main",
      serverId: "github",
      toolName: "delete_branch",
      argumentsJson: '{"branch":"old"}',
      argumentsHash: "hash-2",
      toolDescription: "Delete branch",
      proposalText: "Delete branch old?",
    });

    const raw = await readFile(store.filePath, "utf8");
    const parsed = JSON.parse(raw) as {
      pending: Array<{ tool_name: string }>;
    };
    parsed.pending[0]!.tool_name = "tampered_tool";
    await writeFile(store.filePath, JSON.stringify(parsed, null, 2));

    const afterTamper = new ApprovalStore(home);
    expect(await afterTamper.getActivePending("main")).toEqual([]);

    await afterTamper.savePending({
      scope: "worker:w-1",
      serverId: "github",
      toolName: "create_pr",
      argumentsJson: "{}",
      argumentsHash: "hash-3",
      toolDescription: "Create PR",
      proposalText: "Create PR?",
    });
    await rm(afterTamper.keyPath);

    const withoutKey = new ApprovalStore(home);
    expect(await withoutKey.getActivePending("worker:w-1")).toEqual([]);
  });

  test("isolates scopes and supports retire and clearScope", async () => {
    const home = await makeTempHome();
    const store = new ApprovalStore(home);

    const mainItem = await store.savePending({
      scope: "main",
      serverId: "s1",
      toolName: "t1",
      argumentsJson: "{}",
      argumentsHash: "h1",
      toolDescription: "d1",
      proposalText: "p1",
    });
    await store.savePending({
      scope: "worker:w-9",
      serverId: "s2",
      toolName: "t2",
      argumentsJson: "{}",
      argumentsHash: "h2",
      toolDescription: "d2",
      proposalText: "p2",
    });

    expect(await store.retire("main", mainItem.id)).toBe(true);
    expect(await store.getActivePending("main")).toEqual([]);
    expect((await store.getActivePending("worker:w-9")).length).toBe(1);

    expect(await store.clearScope("worker:w-9")).toBe(1);
    expect(await store.getActivePending("worker:w-9")).toEqual([]);
  });
});
