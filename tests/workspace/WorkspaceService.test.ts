import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { lstat, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceTool } from "../../src/tools/index.ts";
import { WorkspaceService } from "../../src/workspace/index.ts";

let tempHome = "";
let outsideDir = "";

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "ned-ws-test-"));
  outsideDir = await mkdtemp(join(tmpdir(), "ned-ws-outside-"));
  await Bun.write(join(outsideDir, "secret.txt"), "top-secret");
});

afterEach(async () => {
  if (tempHome) await rm(tempHome, { recursive: true, force: true });
  if (outsideDir) await rm(outsideDir, { recursive: true, force: true });
  tempHome = "";
  outsideDir = "";
});

describe("WorkspaceService", () => {
  test("supports list, mkdir, write, read, edit, and delete inside workspace", async () => {
    const ws = new WorkspaceService({ homeDir: tempHome });
    await ws.ensureInitialized();

    await ws.mkdir("notes/2026");
    await ws.write("notes/2026/todo.md", "hello world");

    const readRes = await ws.read("notes/2026/todo.md");
    expect(readRes.content).toBe("hello world");
    expect(readRes.truncated).toBe(false);

    await ws.edit("notes/2026/todo.md", "world", "ned");
    expect((await ws.read("notes/2026/todo.md")).content).toBe("hello ned");

    const listed = await ws.list("notes/2026");
    expect(listed.entries.map((e) => e.name)).toEqual(["todo.md"]);

    await ws.delete("notes/2026/todo.md");
    const afterDelete = await ws.list("notes/2026");
    expect(afterDelete.entries).toEqual([]);
  });

  test("rejects absolute, traversal, drive, UNC, NUL, and prefix-collision paths", async () => {
    const ws = new WorkspaceService({ homeDir: tempHome });
    await ws.ensureInitialized();

    const evilInputs = [
      "/etc/passwd",
      "../secret.txt",
      "a/../../secret.txt",
      "C:\\Windows\\system.ini",
      "\\\\server\\share\\file.txt",
      "file\0.txt",
      "../workspace-evil/file.txt",
    ];

    for (const bad of evilInputs) {
      await expect(ws.read(bad)).rejects.toThrow();
      await expect(ws.write(bad, "x")).rejects.toThrow();
    }
  });

  test("blocks symlinks pointing outside workspace and deletes link without deleting target", async () => {
    const ws = new WorkspaceService({ homeDir: tempHome });
    await ws.ensureInitialized();

    const linkPath = join(ws.rootDir, "escape-link.txt");
    await symlink(join(outsideDir, "secret.txt"), linkPath);

    const dirLinkPath = join(ws.rootDir, "escape-dir");
    await symlink(outsideDir, dirLinkPath);

    await expect(ws.read("escape-link.txt")).rejects.toThrow(/Symlink/);
    await expect(ws.write("escape-link.txt", "overwrite")).rejects.toThrow(
      /Symlink/,
    );
    await expect(ws.read("escape-dir/secret.txt")).rejects.toThrow(/Symlink/);

    // Listing should not expose external symlink targets
    const listed = await ws.list("");
    expect(listed.entries.map((e) => e.name)).toEqual(["uploads"]);

    // Deleting the symlink removes only the link, leaving outside secret intact
    await ws.delete("escape-link.txt");
    await expect(lstat(linkPath)).rejects.toThrow();
    expect(await Bun.file(join(outsideDir, "secret.txt")).text()).toBe(
      "top-secret",
    );
  });

  test("enforces read/write byte limits and serializes concurrent writes", async () => {
    const ws = new WorkspaceService({
      homeDir: tempHome,
      maxReadBytes: 10,
      maxWriteBytes: 20,
    });
    await ws.ensureInitialized();

    await expect(ws.write("big.txt", "x".repeat(25))).rejects.toThrow(
      /exceeds workspace limit/,
    );

    await ws.write("sample.txt", "0123456789abcdef");
    const readRes = await ws.read("sample.txt");
    expect(readRes.truncated).toBe(true);
    expect(readRes.content).toBe("0123456789");
    expect(readRes.bytesRead).toBe(10);
    expect(readRes.totalBytes).toBe(16);

    // Concurrent writes to same path should not corrupt file
    await Promise.all([
      ws.write("race.txt", "alpha"),
      ws.write("race.txt", "bravo"),
    ]);
    const finalContent = (await ws.read("race.txt")).content;
    expect(["alpha", "bravo"]).toContain(finalContent);
  });

  test("WorkspaceTool returns structured errors instead of throwing on invalid path", async () => {
    const ws = new WorkspaceService({ homeDir: tempHome });
    await ws.ensureInitialized();
    const tool = createWorkspaceTool(ws);

    const res = await tool.execute(
      { action: "read", path: "../outside.txt" },
      {} as never,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain("traversal");
  });
});
