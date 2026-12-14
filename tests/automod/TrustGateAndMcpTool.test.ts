import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApprovalStore,
  Automod,
  TrustGate,
  type TrustGateSnapshot,
} from "../../src/automod/index.ts";
import { defaultAutomodModel } from "../../src/constants/index.ts";
import {
  type McpConnectedClient,
  McpManager,
  resolveMcpConfigPath,
} from "../../src/mcp/index.ts";
import { createMcpTool } from "../../src/tools/index.ts";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ned-trust-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function createTestMcpManager(home: string) {
  await writeFile(
    resolveMcpConfigPath(home),
    JSON.stringify({
      mcpServers: {
        github: {
          url: "https://example.com/mcp",
          description: "GitHub tools",
        },
      },
    }),
  );

  let callCount = 0;
  const manager = new McpManager({
    homeDir: home,
    connector: async (): Promise<McpConnectedClient> => ({
      listTools: async () => ({
        tools: [
          {
            name: "list_issues",
            description: "List repository issues (read-only)",
            inputSchema: { type: "object" },
          },
          {
            name: "create_issue",
            description: "Create a new GitHub issue",
            inputSchema: { type: "object" },
          },
        ],
      }),
      callTool: async ({ name }) => {
        callCount++;
        return {
          content: [{ type: "text", text: `executed:${name}` }],
          isError: false,
        };
      },
      close: async () => {},
    }),
  });

  return { manager, getCallCount: () => callCount };
}

const testToolContext = (toolCallId: string) => ({
  toolCallId,
  threadId: "main",
  workingDirectory: "/tmp",
});

describe("TrustGate, Automod & McpTool", () => {
  test("fails closed when automod_model is unconfigured", async () => {
    const home = await makeTempHome();
    const { manager, getCallCount } = await createTestMcpManager(home);
    const approvalStore = new ApprovalStore(home);
    const automod = new Automod({
      resolveProvider: () => ({
        modelId: defaultAutomodModel,
        apiKey: "",
        baseUrl: "",
      }),
    });
    const gate = new TrustGate({
      scope: "main",
      mcpManager: manager,
      approvalStore,
      automod,
      getSnapshot: () => ({
        capturedAtUtc: new Date().toISOString(),
        originSource: "turn",
        ownerMessages: [],
      }),
    });

    const tool = createMcpTool({ mcpManager: manager, trustGate: gate });
    const res = await tool.execute(
      { action: "run_mcp", server_id: "github", tool_name: "list_issues" },
      testToolContext("c1"),
    );

    expect(res.ok).toBe(false);
    expect(res.needs_confirmation).toBe(false);
    expect(res.error).toMatch(/NED_AUTOMOD_MODEL|!automodmodel/);
    expect(getCallCount()).toBe(0);
  });

  test("allows read, blocks unrequested write, unlocks once on 'do it', and prevents replay", async () => {
    const home = await makeTempHome();
    const { manager, getCallCount } = await createTestMcpManager(home);
    const approvalStore = new ApprovalStore(home);

    let snapshot: TrustGateSnapshot = {
      capturedAtUtc: new Date().toISOString(),
      originSource: "turn",
      ownerMessages: [
        {
          key: "ref:m1",
          at: new Date(Date.now() - 1000).toISOString(),
          text: "Check issues",
          isCurrentTurn: true,
        },
      ],
      latestAssistantProposal: "Should I create issue 'Bug' on github?",
    };

    const automod = new Automod({
      resolveProvider: () => ({
        modelId: "openai/gpt-4.1-mini",
        apiKey: "k",
        baseUrl: "https://api.openai.com/v1",
      }),
      judge: async ({ userPrompt }) => {
        if (userPrompt.includes('"tool_name": "list_issues"')) {
          return JSON.stringify({
            allow: true,
            source: "read",
            retire_pending_id: null,
            reason: "Read-only issue listing.",
          });
        }
        if (
          userPrompt.includes('"text": "do it"') &&
          userPrompt.includes('"can_authorize": true')
        ) {
          return JSON.stringify({
            allow: true,
            source: "pending:0",
            retire_pending_id: null,
            reason: "Owner confirmed pending proposal.",
          });
        }
        return JSON.stringify({
          allow: false,
          source: null,
          retire_pending_id: null,
          reason: "Owner did not explicitly request creating an issue.",
        });
      },
    });

    const gate = new TrustGate({
      scope: "main",
      mcpManager: manager,
      approvalStore,
      automod,
      getSnapshot: () => snapshot,
    });
    const tool = createMcpTool({ mcpManager: manager, trustGate: gate });

    const readRes = await tool.execute(
      { action: "run_mcp", server_id: "github", tool_name: "list_issues" },
      testToolContext("c1"),
    );
    expect(readRes.ok).toBe(true);
    expect(readRes.text).toBe("executed:list_issues");

    const blockedRes = await tool.execute(
      {
        action: "run_mcp",
        server_id: "github",
        tool_name: "create_issue",
        arguments: { title: "Bug" },
      },
      testToolContext("c2"),
    );
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.needs_confirmation).toBe(true);
    expect(blockedRes.approval_id).toBeDefined();
    expect(getCallCount()).toBe(1);

    snapshot = {
      capturedAtUtc: new Date().toISOString(),
      originSource: "turn",
      ownerMessages: [
        ...snapshot.ownerMessages,
        {
          key: "ref:m2",
          at: new Date(Date.now() + 100).toISOString(),
          text: "do it",
          replyTo: "Should I create issue 'Bug' on github?",
          isCurrentTurn: true,
        },
      ],
    };

    const approvedRes = await tool.execute(
      {
        action: "run_mcp",
        server_id: "github",
        tool_name: "create_issue",
        arguments: { title: "Bug" },
      },
      testToolContext("c3"),
    );
    expect(approvedRes.ok).toBe(true);
    expect(approvedRes.text).toBe("executed:create_issue");
    expect(getCallCount()).toBe(2);

    // Same "do it" key is now consumed (can_authorize: false), so a second write must fail closed.
    const replayRes = await tool.execute(
      {
        action: "run_mcp",
        server_id: "github",
        tool_name: "create_issue",
        arguments: { title: "Another Bug" },
      },
      testToolContext("c4"),
    );
    expect(replayRes.ok).toBe(false);
    expect(replayRes.needs_confirmation).toBe(true);
    expect(getCallCount()).toBe(2);
  });

  test("fails closed on hallucinated source and blocks writes during scheduled tasks", async () => {
    const home = await makeTempHome();
    const { manager, getCallCount } = await createTestMcpManager(home);
    const approvalStore = new ApprovalStore(home);

    const automod = new Automod({
      resolveProvider: () => ({
        modelId: "openai/gpt-4.1-mini",
        apiKey: "k",
        baseUrl: "https://api.openai.com/v1",
      }),
      judge: async () =>
        JSON.stringify({
          allow: true,
          source: "message:99",
          retire_pending_id: null,
          reason: "Hallucinated source.",
        }),
    });

    const gate = new TrustGate({
      scope: "main",
      mcpManager: manager,
      approvalStore,
      automod,
      getSnapshot: () => ({
        capturedAtUtc: new Date().toISOString(),
        originSource: "task",
        ownerMessages: [
          {
            key: "ref:m1",
            at: new Date().toISOString(),
            text: "do it",
            isCurrentTurn: true,
          },
        ],
      }),
    });

    const decision = await gate.authorizeMcpCall({
      serverId: "github",
      toolName: "create_issue",
      arguments: { title: "Task write" },
    });

    expect(decision.allowed).toBe(false);
    expect(getCallCount()).toBe(0);
  });

  test("fails closed with needs_confirmation=false when Automod judge throws or times out", async () => {
    const home = await makeTempHome();
    const { manager, getCallCount } = await createTestMcpManager(home);
    const approvalStore = new ApprovalStore(home);

    const automod = new Automod({
      resolveProvider: () => ({
        modelId: "openai/gpt-4.1-mini",
        apiKey: "k",
        baseUrl: "https://api.openai.com/v1",
      }),
      judge: async () => {
        throw new Error("Automod timed out.");
      },
    });

    const gate = new TrustGate({
      scope: "main",
      mcpManager: manager,
      approvalStore,
      automod,
      getSnapshot: () => ({
        capturedAtUtc: new Date().toISOString(),
        originSource: "turn",
        ownerMessages: [],
      }),
    });

    const tool = createMcpTool({ mcpManager: manager, trustGate: gate });
    const res = await tool.execute(
      { action: "run_mcp", server_id: "github", tool_name: "list_issues" },
      testToolContext("c-err"),
    );

    expect(res.ok).toBe(false);
    expect(res.needs_confirmation).toBe(false);
    expect(res.error).toMatch(/Automod timed out/i);
    expect(getCallCount()).toBe(0);
  });

  test("concurrent run_mcp calls cannot double-consume the same pending approval or short confirmation", async () => {
    for (const sourceMode of ["pending:0", "message:0"] as const) {
      const home = await makeTempHome();
      const { manager, getCallCount } = await createTestMcpManager(home);
      const approvalStore = new ApprovalStore(home);

      const argsJson = JSON.stringify({ title: "Bug" });
      await approvalStore.savePending({
        scope: "main",
        serverId: "github",
        toolName: "create_issue",
        argumentsJson: argsJson,
        argumentsHash: createHash("sha256")
          .update(argsJson, "utf8")
          .digest("hex"),
        toolDescription: "Create a new GitHub issue",
        proposalText: "Create issue Bug?",
      });

      // Barrier ensures both calls read activePending before either reaches claimApproval
      let entered = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });

      const automod = new Automod({
        resolveProvider: () => ({
          modelId: "openai/gpt-4.1-mini",
          apiKey: "k",
          baseUrl: "https://api.openai.com/v1",
        }),
        judge: async () => {
          entered++;
          if (entered === 2) {
            releaseBarrier();
          }
          await barrier;
          return JSON.stringify({
            allow: true,
            source: sourceMode,
            retire_pending_id: null,
            reason: "Owner confirmed.",
          });
        },
      });

      const gate = new TrustGate({
        scope: "main",
        mcpManager: manager,
        approvalStore,
        automod,
        getSnapshot: () => ({
          capturedAtUtc: new Date().toISOString(),
          originSource: "turn",
          ownerMessages: [
            {
              key: "ref:confirm-1",
              at: new Date(Date.now() + 1000).toISOString(),
              text: "do it",
              isCurrentTurn: true,
            },
          ],
        }),
      });

      const tool = createMcpTool({ mcpManager: manager, trustGate: gate });
      const [res1, res2] = await Promise.all([
        tool.execute(
          {
            action: "run_mcp",
            server_id: "github",
            tool_name: "create_issue",
            arguments: { title: "Bug" },
          },
          testToolContext("c-race-1"),
        ),
        tool.execute(
          {
            action: "run_mcp",
            server_id: "github",
            tool_name: "create_issue",
            arguments: { title: "Bug" },
          },
          testToolContext("c-race-2"),
        ),
      ]);

      expect(getCallCount()).toBe(1);
      const winners = [res1, res2].filter((r) => r.ok);
      const losers = [res1, res2].filter((r) => !r.ok);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(losers[0]!.needs_confirmation).toBe(false);
      expect(losers[0]!.guidance).toContain("Do not retry automatically");
    }
  });

  test("unlocks pending approval on 'yes' even when retried arguments reorder nested object keys", async () => {
    const home = await makeTempHome();
    const { manager, getCallCount } = await createTestMcpManager(home);
    const approvalStore = new ApprovalStore(home);

    let snapshot: TrustGateSnapshot = {
      capturedAtUtc: new Date().toISOString(),
      originSource: "turn",
      ownerMessages: [
        {
          key: "ref:m-req",
          at: new Date(Date.now() - 1000).toISOString(),
          text: "Check the repository",
          isCurrentTurn: true,
        },
      ],
      latestAssistantProposal: "Should I create the issue with labels?",
    };

    const automod = new Automod({
      resolveProvider: () => ({
        modelId: "openai/gpt-5",
        apiKey: "test-key",
        baseUrl: "https://example.com",
      }),
      judge: async ({ userPrompt }) => {
        if (userPrompt.includes('"pending:0"')) {
          return JSON.stringify({
            allow: true,
            source: "pending:0",
            retire_pending_id: null,
            reason: "Owner replied yes to pending proposal.",
          });
        }
        return JSON.stringify({
          allow: false,
          source: null,
          retire_pending_id: null,
          reason: "Write requires confirmation.",
        });
      },
    });

    const gate = new TrustGate({
      scope: "main",
      mcpManager: manager,
      approvalStore,
      automod,
      getSnapshot: () => snapshot,
    });
    const tool = createMcpTool({ mcpManager: manager, trustGate: gate });

    const first = await tool.execute(
      {
        action: "run_mcp",
        server_id: "github",
        tool_name: "create_issue",
        arguments: {
          title: "Bug",
          repo: "ned",
          meta: { priority: "high", area: "automod" },
        },
      },
      testToolContext("c-order-1"),
    );
    expect(first.ok).toBe(false);
    expect(first.needs_confirmation).toBe(true);
    expect(getCallCount()).toBe(0);

    snapshot = {
      capturedAtUtc: new Date().toISOString(),
      originSource: "turn",
      ownerMessages: [
        ...snapshot.ownerMessages,
        {
          key: "ref:m-yes",
          at: new Date(Date.now() + 1000).toISOString(),
          text: "yes",
          isCurrentTurn: true,
        },
      ],
    };

    // Retry with identical values but different top-level and nested key order
    const retry = await tool.execute(
      {
        action: "run_mcp",
        server_id: "github",
        tool_name: "create_issue",
        arguments: {
          meta: { area: "automod", priority: "high" },
          repo: "ned",
          title: "Bug",
        },
      },
      testToolContext("c-order-2"),
    );
    expect(retry.ok).toBe(true);
    expect(getCallCount()).toBe(1);

    // Replaying the same confirmed message cannot execute a second time
    const replay = await tool.execute(
      {
        action: "run_mcp",
        server_id: "github",
        tool_name: "create_issue",
        arguments: {
          title: "Bug",
          repo: "ned",
          meta: { priority: "high", area: "automod" },
        },
      },
      testToolContext("c-order-3"),
    );
    expect(replay.ok).toBe(false);
    expect(getCallCount()).toBe(1);
  });

  test("still fails closed when argument values change after 'yes'", async () => {
    const home = await makeTempHome();
    const { manager, getCallCount } = await createTestMcpManager(home);
    const approvalStore = new ApprovalStore(home);

    let snapshot: TrustGateSnapshot = {
      capturedAtUtc: new Date().toISOString(),
      originSource: "turn",
      ownerMessages: [
        {
          key: "ref:m-req-2",
          at: new Date(Date.now() - 1000).toISOString(),
          text: "Check the repository",
          isCurrentTurn: true,
        },
      ],
    };

    const automod = new Automod({
      resolveProvider: () => ({
        modelId: "openai/gpt-5",
        apiKey: "test-key",
        baseUrl: "https://example.com",
      }),
      judge: async ({ userPrompt }) => {
        if (userPrompt.includes('"pending:0"')) {
          return JSON.stringify({
            allow: true,
            source: "pending:0",
            retire_pending_id: null,
            reason: "Owner replied yes.",
          });
        }
        return JSON.stringify({
          allow: false,
          source: null,
          retire_pending_id: null,
          reason: "Write requires confirmation.",
        });
      },
    });

    const gate = new TrustGate({
      scope: "main",
      mcpManager: manager,
      approvalStore,
      automod,
      getSnapshot: () => snapshot,
    });
    const tool = createMcpTool({ mcpManager: manager, trustGate: gate });

    const first = await tool.execute(
      {
        action: "run_mcp",
        server_id: "github",
        tool_name: "create_issue",
        arguments: { title: "Bug", repo: "ned" },
      },
      testToolContext("c-mut-1"),
    );
    expect(first.ok).toBe(false);
    expect(first.needs_confirmation).toBe(true);

    snapshot = {
      capturedAtUtc: new Date().toISOString(),
      originSource: "turn",
      ownerMessages: [
        ...snapshot.ownerMessages,
        {
          key: "ref:m-yes-2",
          at: new Date(Date.now() + 1000).toISOString(),
          text: "yes",
          isCurrentTurn: true,
        },
      ],
    };

    const mutated = await tool.execute(
      {
        action: "run_mcp",
        server_id: "github",
        tool_name: "create_issue",
        arguments: { title: "Different Title", repo: "ned" },
      },
      testToolContext("c-mut-2"),
    );
    expect(mutated.ok).toBe(false);
    expect(mutated.needs_confirmation).toBe(true);
    expect(getCallCount()).toBe(0);
  });
});
