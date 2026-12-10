import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatOwnerMessageWithUploads,
  sanitizeUploadFilename,
  UploadService,
  WorkspaceService,
} from "../../src/workspace/index.ts";

let tempHome = "";

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "ned-upload-test-"));
});

afterEach(async () => {
  if (tempHome) {
    await rm(tempHome, { recursive: true, force: true });
    tempHome = "";
  }
});

describe("sanitizeUploadFilename", () => {
  test("strips path traversal and unsafe characters while keeping safe extensions", () => {
    expect(sanitizeUploadFilename("../../evil/report (final).pdf")).toEqual({
      stem: "report-final",
      ext: ".pdf",
    });
    expect(sanitizeUploadFilename("..")).toEqual({
      stem: "upload",
      ext: "",
    });
  });
});

describe("UploadService", () => {
  test("ingests valid attachments into workspace/uploads with unique names and formats XML", async () => {
    const ws = new WorkspaceService({ homeDir: tempHome });
    const uploads = new UploadService({ workspace: ws });

    const result = await uploads.ingest([
      {
        name: "../../notes.txt",
        mimeType: "text/plain",
        sizeBytes: 16,
        open: async () =>
          new Response("hello attachment", {
            status: 200,
            headers: { "content-length": "16" },
          }),
      },
    ]);

    expect(result.failed).toEqual([]);
    expect(result.saved).toHaveLength(1);
    const saved = result.saved[0]!;
    expect(saved.path).toMatch(/^uploads\/notes-[a-f0-9]{8}\.txt$/);
    expect(saved.sizeBytes).toBe(16);

    const fileText = (await ws.read(saved.path)).content;
    expect(fileText).toBe("hello attachment");

    const xml = formatOwnerMessageWithUploads({
      messageRef: "msg-1",
      text: "",
      saved: result.saved,
      failed: result.failed,
    });
    expect(xml).toContain('message_ref="msg-1"');
    expect(xml).toContain('path="uploads/notes-');
    expect(xml).toContain("without accompanying text");
  });

  test("rejects declared oversize, content-length oversize, and streamed overflows", async () => {
    const ws = new WorkspaceService({ homeDir: tempHome });
    const uploads = new UploadService({
      workspace: ws,
      maxUploadBytes: 10,
    });

    const result = await uploads.ingest([
      {
        name: "declared-big.txt",
        sizeBytes: 25,
        open: async () => new Response("unused", { status: 200 }),
      },
      {
        name: "header-big.txt",
        sizeBytes: 5,
        open: async () =>
          new Response("small", {
            status: 200,
            headers: { "content-length": "50" },
          }),
      },
      {
        name: "big-stream.txt",
        sizeBytes: 5, // spoofed declared size, actual stream is 16 > 10
        open: async () => new Response("0123456789abcdef", { status: 200 }),
      },
    ]);

    expect(result.saved).toEqual([]);
    expect(result.failed).toHaveLength(3);
    expect(result.failed[0]!.reason).toContain("exceeds size limit");
    expect(result.failed[1]!.reason).toContain("content-length exceeds limit");
    expect(result.failed[2]!.reason).toContain("exceeded limit");
  });
});
