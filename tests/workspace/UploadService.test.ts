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
    const uploads = new UploadService({
      workspace: ws,
      fetchFn: (async () =>
        new Response("hello attachment", {
          status: 200,
          headers: { "content-length": "16" },
        })) as unknown as typeof fetch,
    });

    const result = await uploads.ingestAttachments([
      {
        name: "../../notes.txt",
        url: "https://cdn.discordapp.com/attachments/1/2/notes.txt",
        contentType: "text/plain",
        size: 16,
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
      messageId: "msg-1",
      text: "",
      saved: result.saved,
      failed: result.failed,
    });
    expect(xml).toContain('path="uploads/notes-');
    expect(xml).toContain("without accompanying text");
  });

  test("rejects non-HTTPS, disallowed hosts, redirects to evil hosts, and oversized streams", async () => {
    const ws = new WorkspaceService({ homeDir: tempHome });
    const uploads = new UploadService({
      workspace: ws,
      maxUploadBytes: 10,
      fetchFn: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("redirect-evil")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://evil.example.com/payload" },
          });
        }
        return new Response("0123456789abcdef", { status: 200 });
      }) as unknown as typeof fetch,
    });

    const result = await uploads.ingestAttachments([
      {
        name: "http.txt",
        url: "http://cdn.discordapp.com/a.txt",
        size: 5,
      },
      {
        name: "ssrf.txt",
        url: "https://169.254.169.254/latest/meta-data",
        size: 5,
      },
      {
        name: "redir.txt",
        url: "https://cdn.discordapp.com/redirect-evil",
        size: 5,
      },
      {
        name: "big-stream.txt",
        url: "https://cdn.discordapp.com/big.txt",
        size: 5, // spoofed declared size, actual stream is 16 > 10
      },
    ]);

    expect(result.saved).toEqual([]);
    expect(result.failed).toHaveLength(4);
    expect(result.failed[0]!.reason).toContain("HTTPS");
    expect(result.failed[1]!.reason).toContain("Disallowed");
    expect(result.failed[2]!.reason).toContain("Disallowed");
    expect(result.failed[3]!.reason).toContain("exceeded limit");
  });
});
