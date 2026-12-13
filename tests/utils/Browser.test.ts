import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BrowserManager,
  type BrowserMcpClient,
  getPinnedObscuraAsset,
  obscuraVersion,
  resolveBrowserBinaryPath,
  resolveBrowserMetadataPath,
  validateBrowserUrl,
} from "../../src/utils/index.ts";

let homeDir = "";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "ned-browser-test-"));
});

afterEach(async () => {
  if (homeDir) {
    await rm(homeDir, { recursive: true, force: true });
    homeDir = "";
  }
});

describe("BrowserManager SSRF, installer, and lifecycle", () => {
  test("validateBrowserUrl rejects private/loopback/metadata IPs, bad schemes, credentials, and private DNS resolutions", async () => {
    const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
    const ok = await validateBrowserUrl("https://example.com/docs", publicDns);
    expect(ok.hostname).toBe("example.com");

    const blockedUrls = [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://user:pass@example.com/",
      "http://localhost:3000",
      "http://127.0.0.1:8080",
      "http://[::1]:8080",
      "http://[::ffff:127.0.0.1]/",
      "http://10.0.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/",
      "http://[fc00::1]/",
    ];

    for (const url of blockedUrls) {
      await expect(validateBrowserUrl(url, publicDns)).rejects.toThrow();
    }

    await expect(
      validateBrowserUrl("https://rebind.example.com", async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ]),
    ).rejects.toThrow(/non-public IP/i);
  });

  test("ensureInstalled caches browser.json, prevents duplicate downloads, and rejects SHA-256 mismatch", async () => {
    const spec = getPinnedObscuraAsset("linux", "x64");
    const fakeBinBytes = new TextEncoder().encode("#!/bin/sh\necho obscura\n");
    const archive = new Bun.Archive(
      { [spec.binaryFileName]: fakeBinBytes },
      { compress: "gzip" },
    );
    const archiveBytes = await archive.bytes();

    let downloadCount = 0;
    const mismatchManager = new BrowserManager({
      homeDir,
      platform: "linux",
      arch: "x64",
      fetchImpl: async () => {
        downloadCount++;
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      },
    });
    await expect(mismatchManager.ensureInstalled()).rejects.toThrow(
      /SHA-256 verification failed/i,
    );
    expect(downloadCount).toBe(1);
    expect(existsSync(resolveBrowserBinaryPath(homeDir, "linux"))).toBe(false);

    const binPath = resolveBrowserBinaryPath(homeDir, "linux");
    const metaPath = resolveBrowserMetadataPath(homeDir);
    let cacheFetchCalls = 0;
    const cachedManager = new BrowserManager({
      homeDir,
      platform: "linux",
      arch: "x64",
      fetchImpl: async () => {
        cacheFetchCalls++;
        return new Response(archiveBytes, { status: 200 });
      },
    });
    await Bun.write(binPath, fakeBinBytes);
    await writeFile(join(homeDir, "bin", "old-obscura"), "stale-binary");
    await mkdir(join(homeDir, "bin", "extra-dir"), { recursive: true });
    await writeFile(join(homeDir, "bin", "extra-dir", "junk.txt"), "junk");
    await writeFile(
      metaPath,
      JSON.stringify({
        version: obscuraVersion,
        platform: "linux",
        arch: "x64",
        asset_name: spec.assetName,
        archive_sha256: spec.sha256,
        binary_sha256: sha256Hex(fakeBinBytes),
        binary_size_bytes: fakeBinBytes.byteLength,
        binary_path: binPath,
        installed_at_utc: new Date().toISOString(),
      }),
    );

    const [p1, p2] = await Promise.all([
      cachedManager.ensureInstalled(),
      cachedManager.ensureInstalled(),
    ]);
    expect(p1).toBe(binPath);
    expect(p2).toBe(binPath);
    expect(cacheFetchCalls).toBe(0);
    expect(await readFile(metaPath, "utf8")).toContain(obscuraVersion);
    const binEntries = (await readdir(join(homeDir, "bin"))).sort();
    expect(binEntries).toEqual(["browser.json", "obscura"]);
  });

  test("enforces single-tab popup cleanup, idle timeout termination, and explicit terminateSession", async () => {
    const spec = getPinnedObscuraAsset("linux", "x64");
    const fakeBinBytes = new TextEncoder().encode("obscura-bin");
    const binPath = resolveBrowserBinaryPath(homeDir, "linux");
    await Bun.write(binPath, fakeBinBytes);
    await writeFile(join(homeDir, "bin", "old-obscura"), "stale-binary");
    await mkdir(join(homeDir, "bin", "extra-dir"), { recursive: true });
    await writeFile(join(homeDir, "bin", "extra-dir", "junk.txt"), "junk");
    await writeFile(
      resolveBrowserMetadataPath(homeDir),
      JSON.stringify({
        version: obscuraVersion,
        platform: "linux",
        arch: "x64",
        asset_name: spec.assetName,
        archive_sha256: spec.sha256,
        binary_sha256: sha256Hex(fakeBinBytes),
        binary_size_bytes: fakeBinBytes.byteLength,
        binary_path: binPath,
        installed_at_utc: new Date().toISOString(),
      }),
    );

    const calls: string[] = [];
    let closedCount = 0;
    const manager = new BrowserManager({
      homeDir,
      platform: "linux",
      arch: "x64",
      idleTimeoutMs: 60,
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      clientFactory: async (): Promise<BrowserMcpClient> => ({
        callTool: async (params) => {
          calls.push(params.name);
          if (params.name === "browser_tab_list") {
            return {
              text: JSON.stringify([{ id: "tab-0" }, { id: "tab-popup" }]),
            };
          }
          if (params.name === "browser_navigate") {
            return {
              text: "URL: https://example.com/\nTitle: Example Domain\nHello",
            };
          }
          return { text: "ok" };
        },
        close: async () => {
          await new Promise((r) => setTimeout(r, 15));
          closedCount++;
        },
      }),
    });

    const nav = await manager.startSession("https://example.com/");
    expect(nav.currentUrl).toBe("https://example.com/");
    expect(calls).toContain("browser_tab_list");
    expect(calls).toContain("browser_tab_close");

    await expect(
      manager.callAllowedAction("browser_evaluate", { function: "1+1" }),
    ).rejects.toThrow(/not permitted/i);

    await new Promise((r) => setTimeout(r, 120));
    expect(closedCount).toBe(1);
    expect(manager.getPageState().active).toBe(false);

    await manager.startSession();
    await Promise.all([
      manager.terminateSession("first"),
      manager.terminateSession("second"),
    ]);
    expect(closedCount).toBe(2);
    expect(manager.getPageState().active).toBe(false);
  });
});
