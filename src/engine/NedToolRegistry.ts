import {
  type AgentTool,
  createWebFetchTool,
  ToolRegistry,
} from "@amaranthic/hernex";
import type { TrustGate } from "../automod/index.ts";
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
import type { WebSearchAccess } from "../utils/index.ts";
import type { WorkspaceService } from "../workspace/index.ts";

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

export function createNedToolRegistry(
  ctx: NedToolContext,
  extraProviders: readonly NedToolProvider[] = [],
): ToolRegistry {
  const registry = new ToolRegistry({ includeDefaults: false });

  for (const provider of [...coreToolProviders, ...extraProviders]) {
    for (const tool of provider(ctx)) {
      registry.register(tool);
    }
  }

  return registry;
}

export function createWorkerToolRegistry(
  ctx: WorkerToolRegistryContext,
): ToolRegistry {
  const registry = new ToolRegistry({ includeDefaults: false });

  registry.register(createWebSearchTool({ access: ctx.webSearchAccess }));
  registry.register(createWebFetchTool());
  if (ctx.historyStore) {
    registry.register(createHistoryTool(ctx.historyStore));
  }
  registry.register(createTimeTool());
  registry.register(createWorkspaceTool(ctx.workspaceService));
  if (ctx.homeDir) {
    registry.register(
      createSkillTool({
        homeDir: ctx.homeDir,
        maxReadBytes: ctx.maxReadBytes,
      }),
    );
  }
  if (ctx.resolveMediaProvider) {
    registry.register(
      createMediaTool({
        workspace: ctx.workspaceService,
        maxBytes: ctx.maxUploadBytes,
        resolveProvider: ctx.resolveMediaProvider,
      }),
    );
  }
  registry.register(createWorkerReportTool(ctx.reportSink));

  return registry;
}
