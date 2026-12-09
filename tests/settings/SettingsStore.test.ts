import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSettingsStore,
  resolveSettingsPath,
} from "../../src/settings/index.ts";

let tempDir = "";

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "ned-settings-test-"));
});

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("SettingsStore", () => {
  test("bootstraps from allowed env vars when settings.json is missing", async () => {
    const store = await createSettingsStore({
      homeDir: tempDir,
      env: {
        NED_MASTER_ID: "123456789012345678",
        NED_MODEL: "openai/gpt-4.1",
        NED_EFFORT: "high",
        NED_COMMAND_PREFIX: "?",
        NED_MEMORY_CHAR_LIMIT: "3000",
        COMPATIBLE_BASE_URL: "https://custom.compatible.example/v1",
        OPENAI_BASE_URL: "https://ignored.openai.example/v1",
      },
    });

    const settings = store.getSettings();
    expect(settings.owner_id).toBe("123456789012345678");
    expect(settings.model).toBe("openai/gpt-4.1");
    expect(settings.effort).toBe("high");
    expect(settings.command_prefix).toBe("?");
    expect(settings.memory_char_limit).toBe(3000);
    expect(settings.compatible_base_url).toBe(
      "https://custom.compatible.example/v1",
    );

    const filePath = resolveSettingsPath(tempDir);
    const persisted = await Bun.file(filePath).json();
    expect(persisted.owner_id).toBe("123456789012345678");

    if (process.platform !== "win32") {
      const info = await stat(filePath);
      expect(info.mode & 0o777).toBe(0o600);
    }
  });

  test("existing settings.json wins over conflicting non-secret env vars", async () => {
    await createSettingsStore({
      homeDir: tempDir,
      env: {
        NED_MASTER_ID: "123456789012345678",
        NED_MODEL: "openai/gpt-4.1",
        NED_EFFORT: "low",
      },
    });

    const reloaded = await createSettingsStore({
      homeDir: tempDir,
      env: {
        NED_MASTER_ID: "999999999999999999",
        NED_MODEL: "anthropic/claude-3-5-sonnet",
        NED_EFFORT: "max",
        NED_COMMAND_PREFIX: "$",
        COMPATIBLE_BASE_URL: "https://override.example/v1",
      },
    });

    const settings = reloaded.getSettings();
    expect(settings.owner_id).toBe("123456789012345678");
    expect(settings.model).toBe("openai/gpt-4.1");
    expect(settings.effort).toBe("low");
    expect(settings.command_prefix).toBe("!");
    expect(settings.compatible_base_url).toBeUndefined();
  });

  test("preserves malformed settings.json and throws on startup", async () => {
    const filePath = resolveSettingsPath(tempDir);
    await Bun.write(filePath, "{ invalid json");

    await expect(
      createSettingsStore({
        homeDir: tempDir,
        env: { NED_MASTER_ID: "123456789012345678" },
      }),
    ).rejects.toThrow(/Malformed settings\.json/);

    expect(await Bun.file(filePath).text()).toBe("{ invalid json");
  });

  test("rejects invalid owner_id, effort, or provider base_url", async () => {
    await expect(
      createSettingsStore({
        homeDir: tempDir,
        env: { NED_MASTER_ID: "not-a-snowflake" },
      }),
    ).rejects.toThrow();

    const store = await createSettingsStore({
      homeDir: tempDir,
      env: { NED_MASTER_ID: "123456789012345678" },
    });

    await expect(store.update({ effort: "ultra" as never })).rejects.toThrow();
    expect(store.getSettings().effort).toBe("medium");

    await expect(
      store.update({
        compatible_base_url: "ftp://invalid.example",
      }),
    ).rejects.toThrow();
    expect(store.getSettings().compatible_base_url).toBeUndefined();
  });

  test("serializes concurrent updates without losing fields", async () => {
    const store = await createSettingsStore({
      homeDir: tempDir,
      env: { NED_MASTER_ID: "123456789012345678" },
    });

    await Promise.all([
      store.update({ model: "openai/gpt-4.1" }),
      store.update({ effort: "high" }),
      store.update({ max_tasks: 20 }),
    ]);

    const current = store.getSettings();
    expect(current.model).toBe("openai/gpt-4.1");
    expect(current.effort).toBe("high");
    expect(current.max_tasks).toBe(20);
  });
});
