import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

async function collectTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(fullPath);
    }
  }

  return files;
}

const srcRoot = join(process.cwd(), "src");
const platformPattern = /discord|telegram|slack/i;

describe("Architecture boundaries", () => {
  test("core runtime stays channel-agnostic and contracts stay leaf-only", async () => {
    const files = await collectTsFiles(srcRoot);
    const violations: string[] = [];

    for (const file of files) {
      const rel = relative(srcRoot, file).replace(/\\/g, "/");
      const content = await readFile(file, "utf8");

      if (rel.startsWith("contracts/")) {
        const importMatches = [...content.matchAll(/from\s+["']([^"']+)["']/g)];
        for (const match of importMatches) {
          const spec = match[1]!;
          if (!spec.startsWith("./")) {
            violations.push(`${rel} imports outside contracts: ${spec}`);
          }
        }
      }

      if (!rel.startsWith("channels/") && !rel.startsWith("app/")) {
        if (/from\s+["'][^"']*channels\//.test(content)) {
          violations.push(`${rel} imports from channels/`);
        }
      }

      if (!rel.startsWith("channels/")) {
        if (platformPattern.test(content)) {
          violations.push(`${rel} mentions a platform name`);
        }
      }

      if (
        rel.startsWith("channels/") &&
        !rel.includes("/", "channels/".length) &&
        rel !== "channels/ChannelRegistry.ts"
      ) {
        if (platformPattern.test(content)) {
          violations.push(
            `${rel} mentions a platform name outside ChannelRegistry.ts`,
          );
        }
      }

      if (rel === "channels/discord/index.ts") {
        if (/from\s+["']discord\.js["']/.test(content)) {
          violations.push(`${rel} statically imports discord.js`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
