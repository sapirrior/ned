import {
  type AgentTool,
  createWebFetchTool,
  ToolRegistry,
} from "@amaranthic/hernex";
import type { TrustGate } from "../automod/index.ts";
import {
  defaultToolOutputMaxChars,
  defaultToolOutputPreviewChars,
} from "../constants/index.ts";
import type {
  TurnOutput,
  WorkerControl,
  WorkerReportSink,
} from "../contracts/index.ts";
import type { HistoryStore } from "../history/index.ts";
import type { McpManager } from "../mcp/index.ts";
import type { TaskStore } from "../tasks/index.ts";
import {
  type ArtifactPayload,
  createArtifactTool,
  createBrowserTool,
  createHistoryTool,
  createMcpTool,
  createMediaTool,
  createMemoryTool,
  createSkillTool,
  createTaskTool,
  createTimeTool,
  createWebSearchTool,
  createWorkerReportTool,
  createWorkerTool,
  createWorkspaceTool,
  type ResolvedMediaProvider,
} from "../tools/index.ts";
import type { BrowserManager, WebSearchAccess } from "../utils/index.ts";
import { logger } from "../utils/index.ts";
import { UploadService, type WorkspaceService } from "../workspace/index.ts";

export interface NedToolContext {
  readonly homeDir: string;
  readonly memoryLimit: number;
  readonly userLimit: number;
  readonly maxReadBytes?: number;
  readonly maxUploadBytes?: number;
  readonly minimumTaskIntervalMinutes?: number;
  readonly historyStore?: HistoryStore;
  readonly taskStore?: TaskStore;
  readonly workerControl?: WorkerControl;
  readonly mcpManager?: McpManager;
  readonly browserEnabled?: boolean;
  readonly browserManager?: BrowserManager;
  readonly trustGate?: TrustGate;
  readonly webSearchAccess?: WebSearchAccess;
  readonly workspaceService: WorkspaceService;
  readonly resolveMediaProvider?: () => ResolvedMediaProvider;
  readonly getActiveOutput: () => TurnOutput | undefined;
}

export interface WorkerToolRegistryContext {
  readonly homeDir?: string;
  readonly historyStore?: HistoryStore;
  readonly webSearchAccess?: WebSearchAccess;
  readonly workspaceService: WorkspaceService;
  readonly resolveMediaProvider?: () => ResolvedMediaProvider;
  readonly maxReadBytes?: number;
  readonly maxUploadBytes?: number;
  readonly reportSink: WorkerReportSink;
}

export type NedToolProvider = (ctx: NedToolContext) => readonly AgentTool[];

const coreToolProviders: readonly NedToolProvider[] = [
  (ctx) => [
    createWebSearchTool({ access: ctx.webSearchAccess }),
    createWebFetchTool(),
  ],
  (ctx) => [
    createMemoryTool({
      homeDir: ctx.homeDir,
      memoryLimit: ctx.memoryLimit,
      userLimit: ctx.userLimit,
    }),
  ],
  (ctx) => (ctx.historyStore ? [createHistoryTool(ctx.historyStore)] : []),
  () => [createTimeTool()],
  (ctx) =>
    ctx.taskStore
      ? [
          createTaskTool({
            store: ctx.taskStore,
            minimumIntervalMinutes: ctx.minimumTaskIntervalMinutes,
          }),
        ]
      : [],
  (ctx) => (ctx.workerControl ? [createWorkerTool(ctx.workerControl)] : []),
  (ctx) =>
    ctx.mcpManager && ctx.trustGate
      ? [
          createMcpTool({
            mcpManager: ctx.mcpManager,
            trustGate: ctx.trustGate,
          }),
        ]
      : [],
  (ctx) =>
    ctx.browserEnabled && ctx.browserManager && ctx.trustGate
      ? [
          createBrowserTool({
            browserManager: ctx.browserManager,
            trustGate: ctx.trustGate,
            workspaceService: ctx.workspaceService,
          }),
        ]
      : [],
  (ctx) => [createWorkspaceTool(ctx.workspaceService)],
  (ctx) => [
    createSkillTool({
      homeDir: ctx.homeDir,
      maxReadBytes: ctx.maxReadBytes,
    }),
  ],
  (ctx) =>
    ctx.resolveMediaProvider
      ? [
          createMediaTool({
            workspace: ctx.workspaceService,
            maxBytes: ctx.maxUploadBytes,
            resolveProvider: ctx.resolveMediaProvider,
          }),
        ]
      : [],
  (ctx) => [
    createArtifactTool({
      workspace: ctx.workspaceService,
      maxBytes: ctx.maxUploadBytes,
      onSend: async (artifact: ArtifactPayload) => {
        const output = ctx.getActiveOutput();
        if (!output) {
          throw new Error("No active artifact sender for this turn.");
        }
        const sent = await output.sendFile({
          filePath: artifact.filePath,
          filename: artifact.filename,
          bytes: artifact.bytes,
          caption: artifact.caption,
        });
        return { messageId: sent?.ref };
      },
    }),
  ],
];

const spilloverExcludedToolNames = new Set(["webFetch"]);
const preservedSpilloverFields = [
  "ok",
  "action",
  "current_url",
  "current_title",
  "is_error",
  "server_id",
  "tool_name",
  "provider",
] as const;

function pickPreservedSpilloverFields(
  result: unknown,
): Record<string, unknown> {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return {};
  }
  const source = result as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of preservedSpilloverFields) {
    if (source[key] !== undefined) {
      picked[key] = source[key];
    }
  }
  return picked;
}

function serializeToolResult(result: unknown): string {
  if (typeof result === "string") {
    return result;
  }
  try {
    return JSON.stringify(result, null, 2) ?? String(result);
  } catch {
    return String(result);
  }
}

export function wrapToolWithOutputSpillover(
  tool: AgentTool,
  workspace: WorkspaceService,
  maxChars: number = defaultToolOutputMaxChars,
  previewChars: number = defaultToolOutputPreviewChars,
): AgentTool {
  if (spilloverExcludedToolNames.has(tool.name)) {
    return tool;
  }

  const uploadService = new UploadService({ workspace });

  return new Proxy(tool, {
    get(target, prop, receiver) {
      if (prop === "execute") {
        return async (args: unknown, context: unknown) => {
          const result = await target.execute(args as never, context as never);
          const serialized = serializeToolResult(result);
          if (serialized.length <= maxChars) {
            return result;
          }

          const preserved = pickPreservedSpilloverFields(result);
          const preview = serialized.slice(0, previewChars);

          try {
            const saved = await uploadService.saveTextUpload(
              `tool-result-${crypto.randomUUID()}`,
              ".txt",
              serialized,
            );
            return {
              ...preserved,
              truncated: true,
              full_output_path: saved.path,
              full_output_chars: serialized.length,
              preview,
              guidance: `Full tool output (${serialized.length} chars) exceeded the ${maxChars}-char limit and was saved to "${saved.path}". Use workspace(action="read", path="${saved.path}", offset=0, limit=200) to inspect specific sections.`,
            };
          } catch (err) {
            logger.warn(
              `Failed to spill oversized output for tool "${target.name}" to uploads/: ${err instanceof Error ? err.message : String(err)}`,
              { subsystem: "tool" },
            );
            return {
              ...preserved,
              truncated: true,
              full_output_chars: serialized.length,
              preview,
            };
          }
        };
      }

      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function createNedToolRegistry(
  ctx: NedToolContext,
  extraProviders: readonly NedToolProvider[] = [],
): ToolRegistry {
  const registry = new ToolRegistry({ includeDefaults: false });

  for (const provider of [...coreToolProviders, ...extraProviders]) {
    for (const tool of provider(ctx)) {
      registry.register(
        wrapToolWithOutputSpillover(tool, ctx.workspaceService),
      );
    }
  }

  return registry;
}

export function createWorkerToolRegistry(
  ctx: WorkerToolRegistryContext,
): ToolRegistry {
  const registry = new ToolRegistry({ includeDefaults: false });
  const register = (tool: AgentTool): void => {
    registry.register(wrapToolWithOutputSpillover(tool, ctx.workspaceService));
  };

  register(createWebSearchTool({ access: ctx.webSearchAccess }));
  register(createWebFetchTool());
  if (ctx.historyStore) {
    register(createHistoryTool(ctx.historyStore));
  }
  register(createTimeTool());
  register(createWorkspaceTool(ctx.workspaceService));
  if (ctx.homeDir) {
    register(
      createSkillTool({
        homeDir: ctx.homeDir,
        maxReadBytes: ctx.maxReadBytes,
      }),
    );
  }
  if (ctx.resolveMediaProvider) {
    register(
      createMediaTool({
        workspace: ctx.workspaceService,
        maxBytes: ctx.maxUploadBytes,
        resolveProvider: ctx.resolveMediaProvider,
      }),
    );
  }
  register(createWorkerReportTool(ctx.reportSink));

  return registry;
}
