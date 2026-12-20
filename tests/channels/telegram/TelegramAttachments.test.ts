import { describe, expect, test } from "bun:test";
import {
  createTelegramAttachmentOpener,
  validateTelegramFilePath,
} from "../../../src/channels/telegram/TelegramAttachments.ts";

describe("TelegramAttachments", () => {
  test("rejects traversal, absolute, and null-byte file paths", () => {
    expect(() => validateTelegramFilePath("../secret.txt")).toThrow();
    expect(() => validateTelegramFilePath("/etc/passwd")).toThrow();
    expect(() => validateTelegramFilePath("documents/a\u0000b.txt")).toThrow();
    expect(validateTelegramFilePath("documents/file_1.pdf")).toBe(
      "documents/file_1.pdf",
    );
  });

  test("resolves getFile metadata and fetches attachment bytes", async () => {
    const requestedUrls: string[] = [];
    const opener = createTelegramAttachmentOpener({
      botToken: "123:abc",
      fileId: "FILE_1",
      fetchFn: async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes("/getFile?")) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: {
                file_id: "FILE_1",
                file_path: "documents/notes.txt",
              },
            }),
            { status: 200 },
          );
        }
        return new Response("hello telegram", { status: 200 });
      },
    });

    const res = await opener(new AbortController().signal);
    expect(res.ok).toBe(true);
    expect(await res.text()).toBe("hello telegram");
    expect(requestedUrls).toEqual([
      "https://api.telegram.org/bot123%3Aabc/getFile?file_id=FILE_1",
      "https://api.telegram.org/file/bot123%3Aabc/documents/notes.txt",
    ]);
  });
});
