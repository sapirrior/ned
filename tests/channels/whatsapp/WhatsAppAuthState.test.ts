import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSingleFileWhatsAppAuthState } from "../../../src/channels/whatsapp/WhatsAppAuthState.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("createSingleFileWhatsAppAuthState", () => {
  test("persists creds and signal keys to .whatsapp_auth with 0600 permissions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ned-wa-auth-"));
    tempDirs.push(dir);
    const authPath = join(dir, ".whatsapp_auth");

    const { state, saveCreds } = await createSingleFileWhatsAppAuthState(authPath);
    state.creds.registered = true;
    await saveCreds();
    await state.keys.set({
      "lid-mapping": {
        "12345": "lid_12345",
      },
    });

    if (process.platform !== "win32") {
      const info = await stat(authPath);
      expect(info.mode & 0o777).toBe(0o600);
    }

    const reloaded = await createSingleFileWhatsAppAuthState(authPath);
    expect(reloaded.state.creds.registered).toBe(true);
    const keys = await reloaded.state.keys.get("lid-mapping", ["12345"]);
    expect(keys["12345"]).toBe("lid_12345");
  });

  test("throws on malformed .whatsapp_auth without overwriting", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ned-wa-auth-bad-"));
    tempDirs.push(dir);
    const authPath = join(dir, ".whatsapp_auth");
    await Bun.write(authPath, "{ corrupted");

    await expect(
      createSingleFileWhatsAppAuthState(authPath),
    ).rejects.toThrow(/Malformed WhatsApp auth file/);
  });
});
