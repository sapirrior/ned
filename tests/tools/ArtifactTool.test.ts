import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ArtifactPayload,
  artifactToolInputSchema,
  createArtifactTool,
} from "../../src/tools/index.ts";
import { WorkspaceService } from "../../src/workspace/index.ts";

let tempHome = "";
let outsideDir = "";

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "ned-artifact-test-"));
  outsideDir = await mkdtemp(join(tmpdir(), "ned-artifact-outside-"));
  await Bun.write(join(outsideDir, "secret.txt"), "external-secret");
});

afterEach(async () => {
  if (tempHome) await rm(tempHome, { recursive: true, force: true });
  if (outsideDir) await rm(outsideDir, { recursive: true, force: true });
  tempHome = "";
  outsideDir = "";
});

describe("ArtifactTool", () => {
  test("shares a valid workspace file with basename, bytes, and message_id", async () => {
    const ws = new WorkspaceService({ homeDir: tempHome });
    await ws.ensureInitialized();
    await ws.write("reports/summary.md", "# Summary\nAll good.");

    let delivered: ArtifactPayload | undefined;
    const tool = createArtifactTool({
      workspace: ws,
      onSend: async (artifact) => {
        delivered = artifact;
        return { messageId: "dm-msg-42" };
      },
    });

    const result = await tool.execute(
      { workspace_path: "reports/summary.md", caption: "Here is the report" },
      {} as never,
    );

    expect(result.ok).toBe(true);
    expect(result.sent).toBe(true);
    expect(result.filename).toBe("summary.md");
    expect(result.workspace_path).toBe("reports/summary.md");
    expect(result.bytes).toBe(
      Buffer.byteLength("# Summary\nAll good.", "utf8"),
    );
    expect(result.message_id).toBe("dm-msg-42");
    expect(delivered?.filePath).toBe(join(ws.rootDir, "reports/summary.md"));
    expect(delivered?.caption).toBe("Here is the report");
    // File remains in workspace after delivery
    expect((await ws.read("reports/summary.md")).content).toBe(
      "# Summary\nAll good.",
    );
  });

  test("rejects missing file, directory, outside path, and symlink escape", async () => {
    const ws = new WorkspaceService({ homeDir: tempHome });
    await ws.ensureInitialized();
    await ws.mkdir("subdir");
    await symlink(
      join(outsideDir, "secret.txt"),
      join(ws.rootDir, "escape.txt"),
    );

    let sendCount = 0;
    const tool = createArtifactTool({
      workspace: ws,
      onSend: async () => {
        sendCount += 1;
        return { messageId: "x" };
      },
    });

    const missing = await tool.execute(
      { workspace_path: "nope.txt" },
      {} as never,
    );
    expect(missing.ok).toBe(false);
    expect(missing.sent).toBe(false);

    const dir = await tool.execute({ workspace_path: "subdir" }, {} as never);
    expect(dir.ok).toBe(false);
    expect(dir.error).toContain("directory");

    const traversal = await tool.execute(
      { workspace_path: "../secret.txt" },
      {} as never,
    );
    expect(traversal.ok).toBe(false);

    const symlinkEscape = await tool.execute(
      { workspace_path: "escape.txt" },
      {} as never,
    );
    expect(symlinkEscape.ok).toBe(false);
    expect(symlinkEscape.error).toContain("Symlink");

    expect(sendCount).toBe(0);
  });

  test("rejects old in-memory { filename, content } input at schema level", () => {
    const parsed = artifactToolInputSchema.safeParse({
      filename: "a.txt",
      content: "hello",
    });
    expect(parsed.success).toBe(false);
  });

  test("rejects oversized files before calling onSend", async () => {
    const ws = new WorkspaceService({ homeDir: tempHome });
    await ws.ensureInitialized();
    await ws.write("large.txt", "x".repeat(50));

    let called = false;
    const tool = createArtifactTool({
      workspace: ws,
      maxBytes: 20,
      onSend: async () => {
        called = true;
      },
    });

    const res = await tool.execute(
      { workspace_path: "large.txt" },
      {} as never,
    );
    expect(res.ok).toBe(false);
    expect(res.sent).toBe(false);
    expect(res.error).toContain("exceeds attachment limit");
    expect(called).toBe(false);
  });

  test("returns failure and leaves workspace file intact when Discord send fails", async () => {
    const ws = new WorkspaceService({ homeDir: tempHome });
    await ws.ensureInitialized();
    await ws.write("keep.txt", "important");

    const tool = createArtifactTool({
      workspace: ws,
      onSend: async () => {
        throw new Error("Discord 503");
      },
    });

    const res = await tool.execute({ workspace_path: "keep.txt" }, {} as never);
    expect(res.ok).toBe(false);
    expect(res.sent).toBe(false);
    expect(res.error).toContain("remains in workspace");
    expect((await ws.read("keep.txt")).content).toBe("important");
  });
});
