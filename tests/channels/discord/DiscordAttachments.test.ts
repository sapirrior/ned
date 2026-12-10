import { describe, expect, test } from "bun:test";
import {
  createDiscordAttachmentOpener,
  validateDiscordAttachmentUrl,
} from "../../../src/channels/discord/DiscordAttachments.ts";

describe("DiscordAttachments", () => {
  test("rejects non-HTTPS, disallowed hosts, and redirects to evil hosts", async () => {
    expect(() =>
      validateDiscordAttachmentUrl("http://cdn.discordapp.com/a.txt"),
    ).toThrow(/HTTPS/);

    expect(() =>
      validateDiscordAttachmentUrl("https://169.254.169.254/latest/meta-data"),
    ).toThrow(/Disallowed/);

    const openRedirect = createDiscordAttachmentOpener(
      "https://cdn.discordapp.com/redirect-evil",
      (async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.com/payload" },
        })) as unknown as typeof fetch,
    );

    await expect(openRedirect(AbortSignal.timeout(5000))).rejects.toThrow(
      /Disallowed/,
    );
  });

  test("follows validated Discord CDN redirects and returns response", async () => {
    let calls = 0;
    const open = createDiscordAttachmentOpener(
      "https://cdn.discordapp.com/start",
      (async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://media.discordapp.net/final" },
          });
        }
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch,
    );

    const res = await open(AbortSignal.timeout(5000));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });
});
