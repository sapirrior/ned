import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionContext } from "@amaranthic/hernex";
import {
  ApprovalStore,
  Automod,
  TrustGate,
  type TrustGateSnapshot,
} from "../../src/automod/index.ts";
import { McpManager } from "../../src/mcp/index.ts";
import { createBrowserTool } from "../../src/tools/index.ts";
import {
  BrowserManager,
  type BrowserMcpClient,
  getPinnedObscuraAsset,
  obscuraVersion,
  resolveBrowserBinaryPath,
  resolveBrowserMetadataPath,
} from "../../src/utils/index.ts";
import { WorkspaceService } from "../../src/workspace/index.ts";

let homeDir = "";

const dummyContext = {
  callId: "browser-test",
  abortSignal: new AbortController().signal,
} as unknown as ToolExecutionContext;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "ned-browser-tool-test-"));
});

afterEach(async () => {
  if (homeDir) {
    await rm(homeDir, { recursive: true, force: true });
    homeDir = "";
  }
});

describe("BrowserTool & Browser Automod TrustGate", () => {
  test("allows read-only search/filter actions, blocks password refs deterministically, and enforces Automod hard-deny on logins", async () => {
    const spec = getPinnedObscuraAsset("linux", "x64");
    const fakeBin = new TextEncoder().encode("obscura");
    const binPath = resolveBrowserBinaryPath(homeDir, "linux");
    await Bun.write(binPath, fakeBin);
    await writeFile(
      resolveBrowserMetadataPath(homeDir),
      JSON.stringify({
        version: obscuraVersion,
        platform: "linux",
        arch: "x64",
        asset_name: spec.assetName,
        archive_sha256: spec.sha256,
        binary_sha256: createHash("sha256").update(fakeBin).digest("hex"),
        binary_size_bytes: fakeBin.byteLength,
        binary_path: binPath,
        installed_at_utc: new Date().toISOString(),
      }),
    );

    const browserManager = new BrowserManager({
      homeDir,
      platform: "linux",
      arch: "x64",
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      clientFactory: async (): Promise<BrowserMcpClient> => ({
        callTool: async (params) => {
          if (params.name === "browser_navigate") {
            return {
              text: "URL: https://docs.example.com/\nTitle: Docs\nReady",
            };
          }
          if (params.name === "browser_snapshot") {
            return {
              text: [
                "URL: https://docs.example.com/",
                "Title: Docs",
                "@e1 searchbox 'Search docs'",
                "@e2 textbox 'Password' type=password",
              ].join("\n"),
            };
          }
          if (params.name === "browser_markdown") {
            return { text: "A".repeat(17_500) };
          }
          if (params.name === "browser_evaluate") {
            if (typeof params.arguments?.expression !== "string") {
              return {
                isError: true,
                text: "Error: Missing expression parameter",
              };
            }
            return {
              text: "URL: https://docs.example.com/\nTitle: Docs\nViewport: 0..900 / 3200 px\n\n# Visible Heading",
            };
          }
          return { text: "filled search" };
        },
        close: async () => {},
      }),
    });

    const snapshot: TrustGateSnapshot = {
      capturedAtUtc: new Date().toISOString(),
      originSource: "turn",
      ownerMessages: [
        {
          key: "msg-1",
          at: new Date().toISOString(),
          text: "Open docs.example.com and search for bun test",
          isCurrentTurn: true,
        },
      ],
    };

    const automod = new Automod({
      resolveProvider: () => ({
        modelId: "openai/gpt-4.1-mini",
        apiKey: "sk-test",
        baseUrl: "https://api.openai.com/v1",
      }),
      judge: async ({ userPrompt }) => {
        if (userPrompt.includes("login") || userPrompt.includes("signin")) {
          return JSON.stringify({
            allow: false,
            source: null,
            retire_pending_id: null,
            reason: "Login actions are strictly prohibited.",
          });
        }
        return JSON.stringify({
          allow: true,
          source: "message:0",
          retire_pending_id: null,
          reason: "Owner-requested public documentation search.",
        });
      },
    });

    const trustGate = new TrustGate({
      scope: "main",
      mcpManager: new McpManager({ homeDir }),
      approvalStore: new ApprovalStore(homeDir),
      automod,
      getSnapshot: () => snapshot,
    });

    const workspaceService = new WorkspaceService({ homeDir });
    await workspaceService.ensureInitialized();
    const tool = createBrowserTool({
      browserManager,
      trustGate,
      workspaceService,
    });

    const nav = await tool.execute(
      { action: "navigate", url: "https://docs.example.com/" },
      dummyContext,
    );
    expect(nav.ok).toBe(true);

    const snap = await tool.execute({ action: "snapshot" }, dummyContext);
    expect(snap.ok).toBe(true);

    const visibleMd = await tool.execute({ action: "markdown" }, dummyContext);
    expect(visibleMd.ok).toBe(true);
    expect(visibleMd.output).toContain("# Visible Heading");

    const fullMd = await tool.execute(
      { action: "markdown", full_page: true },
      dummyContext,
    );
    expect(fullMd.ok).toBe(true);
    expect(fullMd.truncated).toBe(true);
    expect(fullMd.workspace_path).toMatch(/^uploads\/browser-.*\.txt$/);
    const savedContent = await readFile(
      join(homeDir, "workspace", fullMd.workspace_path!),
      "utf8",
    );
    expect(savedContent.length).toBe(17_500);

    const searchFill = await tool.execute(
      { action: "fill", ref: "@e1", value: "bun test" },
      dummyContext,
    );
    expect(searchFill.ok).toBe(true);

    const passwordFill = await tool.execute(
      { action: "fill", ref: "@e2", value: "hunter2" },
      dummyContext,
    );
    expect(passwordFill.ok).toBe(false);
    expect(passwordFill.error).toMatch(/password/i);

    const loginNav = await tool.execute(
      { action: "navigate", url: "https://docs.example.com/login" },
      dummyContext,
    );
    expect(loginNav.ok).toBe(false);
    expect(loginNav.error).toMatch(/prohibited/i);

    const term = await tool.execute(
      { action: "terminate_session" },
      dummyContext,
    );
    expect(term.ok).toBe(true);
  });
});
