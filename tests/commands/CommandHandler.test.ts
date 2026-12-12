import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../../src/commands/index.ts";
import type {
  ChannelLimits,
  ParsedCommand,
} from "../../src/contracts/index.ts";
import type { TurnDispatcher } from "../../src/engine/index.ts";

describe("CommandHandler !archive", () => {
  let homeDir: string;

  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), "ned-cmd-archive-"));
  });

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true });
  });

  test("creates a non-empty .tar.gz with full file contents and excludes .approval_key", async () => {
    const settingsPayload = JSON.stringify({ model: "openai/gpt-4.1-mini" });
    const memoryPayload = "# Memory\nUser likes concise answers.\n";
    await writeFile(join(homeDir, "settings.json"), settingsPayload, "utf8");
    await writeFile(join(homeDir, "MEMORY.md"), memoryPayload, "utf8");
    await writeFile(join(homeDir, ".approval_key"), "secret-hmac-key", "utf8");
    await mkdir(join(homeDir, "bin"), { recursive: true });
    await writeFile(join(homeDir, "bin", "obscura"), "binary-bytes", "utf8");
    await writeFile(join(homeDir, "bin", "browser.json"), "{}", "utf8");

    const engine = {
      getContextInfo: async () => ({
        homeDir,
        maxArchiveBytes: 25 * 1024 * 1024,
      }),
    } as unknown as TurnDispatcher;

    const cmd: ParsedCommand = {
      name: "archive",
      arg: "",
    };
    const limits: ChannelLimits = {
      maxFileBytes: 25 * 1024 * 1024,
    };

    const reply = await runCommand(cmd, engine, limits, "!");
    expect(reply).toBeDefined();
    expect(reply!.file).toBeDefined();
    expect(reply!.file!.bytes).toBeGreaterThan(0);

    const archiveBytes = await Bun.file(reply!.file!.filePath).arrayBuffer();
    const extracted = await new Bun.Archive(archiveBytes).files();

    expect(extracted.has(".approval_key")).toBe(false);
    expect(extracted.has("bin/obscura")).toBe(false);
    expect(extracted.has("bin/browser.json")).toBe(false);
    expect(await extracted.get("settings.json")?.text()).toBe(settingsPayload);
    expect(await extracted.get("MEMORY.md")?.text()).toBe(memoryPayload);
  });
});
