import {
  createWebFetchTool,
  createWebSearchTool,
  ToolRegistry,
} from "@amaranthic/hernex";
import type { HistoryStore } from "../history/index.ts";
import type { TaskStore } from "../tasks/index.ts";
import {
  type ArtifactPayload,
  type ArtifactSender,
  createArtifactTool,
  createHistoryTool,
  createMemoryTool,
  createTaskTool,
  createTimeTool,
  createWorkspaceTool,
} from "../tools/index.ts";
import type { WorkspaceService } from "../workspace/index.ts";

export interface NedToolRegistryDependencies {
  readonly homeDir: string;
  readonly memoryLimit: number;
  readonly userLimit: number;
  readonly maxUploadBytes?: number;
  readonly minimumTaskIntervalMinutes?: number;
  readonly historyStore?: HistoryStore;
  readonly taskStore?: TaskStore;
  readonly workspaceService: WorkspaceService;
  readonly getArtifactSender: () => ArtifactSender | undefined;
}

export function createNedToolRegistry(
  deps: NedToolRegistryDependencies,
): ToolRegistry {
  const registry = new ToolRegistry({ includeDefaults: false });

  registry.register(createWebSearchTool());
  registry.register(createWebFetchTool());
  registry.register(
    createMemoryTool({
      homeDir: deps.homeDir,
      memoryLimit: deps.memoryLimit,
      userLimit: deps.userLimit,
    }),
  );

  if (deps.historyStore) {
    registry.register(createHistoryTool(deps.historyStore));
  }

  registry.register(createTimeTool());

  if (deps.taskStore) {
    registry.register(
      createTaskTool({
        store: deps.taskStore,
        minimumIntervalMinutes: deps.minimumTaskIntervalMinutes,
      }),
    );
  }

  registry.register(createWorkspaceTool(deps.workspaceService));

  registry.register(
    createArtifactTool({
      workspace: deps.workspaceService,
      maxBytes: deps.maxUploadBytes,
      onSend: async (artifact: ArtifactPayload) => {
        const sender = deps.getArtifactSender();
        if (!sender) {
          throw new Error("No active artifact sender for this turn.");
        }
        return await sender(artifact);
      },
    }),
  );

  return registry;
}
