import {
  type AgentTool,
  createWebFetchTool,
  createWebSearchTool,
  ToolRegistry,
} from "@amaranthic/hernex";
import type { TrustGate } from "../automod/index.ts";
import {
  defaultToolOutputMaxChars,
  defaultToolOutputPreviewChars,
} from "../constants/index.ts";
import type {
  PlatformMarkdownSpec,
  TurnOutput,
} from "../contracts/index.ts";
import type { MemoryStore } from "../memory/index.ts";
import {
  type ArtifactPayload,
  createArtifactTool,
  createBrowserTool,
  createMarkdownTool,
  createMemoryTool,
  createWorkspaceTool,
} from "../tools/index.ts";
import type { BrowserManager } from "../utils/index.ts";
import { logger } from "../utils/index.ts";
import { UploadService, type WorkspaceService } from "../workspace/index.ts";

export interface NedToolContext {
  readonly homeDir: string;
  readonly maxUploadBytes?: number;
  readonly memoryStore?: MemoryStore;
  readonly browserEnabled?: boolean;
  readonly browserManager?: BrowserManager;
  readonly trustGate?: TrustGate;
  readonly workspaceService: WorkspaceService;
  readonly markdownSpecs?: Readonly<Record<string, PlatformMarkdownSpec>>;
  readonly getActiveOutput: () => TurnOutput | undefined;
}

export type NedToolProvider = (ctx: NedToolContext) => readonly AgentTool[];

const coreToolProviders: readonly NedToolProvider[] = [
  (ctx) => [
    createWebSearchTool(),
    createWebFetchTool(),
    createMarkdownTool(ctx.markdownSpecs),
  ],
  (ctx) => (ctx.memoryStore ? [createMemoryTool(ctx.memoryStore)] : []),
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
