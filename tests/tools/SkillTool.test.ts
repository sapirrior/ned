import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionContext } from "@amaranthic/hernex";
import { createSkillTool } from "../../src/tools/index.ts";
import { resolveContainedPath } from "../../src/utils/index.ts";

let tempDir = "";

const dummyContext = {
  callId: "test-call",
  abortSignal: new AbortController().signal,
} as unknown as ToolExecutionContext;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "ned-skill-test-"));
});

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("SafePaths & SkillTool", () => {
  test("discovers built-in and user skills by folder ID, disambiguates collisions with (n), and supports fuzzy search", async () => {
    const builtInDir = join(tempDir, "builtin");
    const userDir = join(tempDir, "user");

    await mkdir(join(builtInDir, "research"), { recursive: true });
    await writeFile(
      join(builtInDir, "research", "SKILL.md"),
      "---\nname: Deep Research\ndescription: Systematic web research playbook.\n---\n# Research\nUse citations.",
    );

    await mkdir(join(userDir, "research"), { recursive: true });
    await writeFile(
      join(userDir, "research", "SKILL.md"),
      "---\nname: Custom Research\ndescription: Personal academic research workflow.\n---\n# Custom",
    );

    await mkdir(join(userDir, "discord-digest"), { recursive: true });
    await writeFile(
      join(userDir, "discord-digest", "SKILL.md"),
      "---\nname: Digest\ndescription: Summarize daily notes.\n---\nBody",
    );

    const skillTool = createSkillTool({
      homeDir: tempDir,
      builtInSkillsDir: builtInDir,
      userSkillsDir: userDir,
    });

    const listed = await skillTool.execute(
      { action: "list_skills" },
      dummyContext,
    );
    expect(listed.ok).toBe(true);
    expect(listed.skills?.map((s) => `${s.id}:${s.source}`)).toEqual([
      "research:builtin",
      "discord-digest:user",
      "research (2):user",
    ]);

    const searched = await skillTool.execute(
      { action: "search_skills", query: "resarch" },
      dummyContext,
    );
    expect(searched.ok).toBe(true);
    expect(searched.matches?.length).toBeGreaterThanOrEqual(2);
    expect(searched.matches?.[0]?.folder).toBe("research");

    const readSecond = await skillTool.execute(
      { action: "read_skill", id: "research (2)" },
      dummyContext,
    );
    expect(readSecond.ok).toBe(true);
    expect(readSecond.skill?.content).toContain("# Custom");
  });

  test("lists and reads bundled skill files while blocking traversal and symlink escapes", async () => {
    const builtInDir = join(tempDir, "builtin");
    const userDir = join(tempDir, "user");
    const outsideDir = join(tempDir, "outside");

    await mkdir(join(userDir, "playbook", "references"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "secret.txt"), "TOP_SECRET");
    await writeFile(
      join(userDir, "playbook", "SKILL.md"),
      "---\nname: Playbook\ndescription: Test skill.\n---\nRead references/guide.md.",
    );
    await writeFile(
      join(userDir, "playbook", "references", "guide.md"),
      "Guide content",
    );
    await symlink(
      join(outsideDir, "secret.txt"),
      join(userDir, "playbook", "escape-file.txt"),
    );
    await symlink(outsideDir, join(userDir, "playbook", "escape-dir"));
    await symlink(outsideDir, join(userDir, "outside-skill"));

    const skillTool = createSkillTool({
      homeDir: tempDir,
      builtInSkillsDir: builtInDir,
      userSkillsDir: userDir,
    });

    const listedFiles = await skillTool.execute(
      { action: "list_skill_files", id: "playbook" },
      dummyContext,
    );
    expect(listedFiles.ok).toBe(true);
    expect(listedFiles.files?.map((f) => f.path)).toEqual([
      "references",
      "references/guide.md",
      "SKILL.md",
    ]);

    const okFile = await skillTool.execute(
      {
        action: "read_skill_file",
        id: "playbook",
        file_path: "references/guide.md",
      },
      dummyContext,
    );
    expect(okFile.ok).toBe(true);
    expect(okFile.file?.content).toBe("Guide content");

    const traversal = await skillTool.execute(
      {
        action: "read_skill_file",
        id: "playbook",
        file_path: "../../outside/secret.txt",
      },
      dummyContext,
    );
    expect(traversal.ok).toBe(false);
    expect(traversal.error).toMatch(/traversal/i);

    const symlinkFile = await skillTool.execute(
      {
        action: "read_skill_file",
        id: "playbook",
        file_path: "escape-file.txt",
      },
      dummyContext,
    );
    expect(symlinkFile.ok).toBe(false);
    expect(symlinkFile.error).toMatch(/symlink/i);

    const symlinkDir = await skillTool.execute(
      {
        action: "read_skill_file",
        id: "playbook",
        file_path: "escape-dir/secret.txt",
      },
      dummyContext,
    );
    expect(symlinkDir.ok).toBe(false);
    expect(symlinkDir.error).toMatch(/symlink/i);

    await expect(
      resolveContainedPath(join(userDir, "playbook"), "/etc/passwd"),
    ).rejects.toThrow(/Absolute/);
  });
});
