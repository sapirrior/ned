import { chmod, mkdir } from "node:fs/promises";
import { ApprovalStore, Automod } from "../automod/index.ts";
import {
  channelDescriptors,
  ChannelManager,
  NedChannelHost,
} from "../channels/index.ts";
import {
  defaultAutomodModel,
  defaultMediaModel,
  resolveHomeDir,
} from "../constants/index.ts";
import {
  createNedEngine,
  createWorkerToolRegistry,
  type NedEngine,
  resolveModelAndAuth,
  TurnCoordinator,
} from "../engine/index.ts";
import { McpManager } from "../mcp/index.ts";
import { createSettingsStore, type SettingsStore } from "../settings/index.ts";
import {
  createTaskStore,
  TaskManager,
  type TaskStore,
} from "../tasks/index.ts";
import {
  type BrowserManager,
  createBrowserManager,
  createWebSearchAccess,
  logger,
} from "../utils/index.ts";
import {
  createWorkerStore,
  WorkerManager,
  type WorkerStore,
} from "../workers/index.ts";
import { UploadService, WorkspaceService } from "../workspace/index.ts";

export interface ApplicationOptions {
  readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const initialGreeting = "Hello sir! I am Ned, your personal assistant. 👋";

export class Application {
  private readonly homeDir: string;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private settingsStore: SettingsStore | undefined;
  private taskStore: TaskStore | undefined;
  private taskManager: TaskManager | undefined;
  private workerStore: WorkerStore | undefined;
  private workerManager: WorkerManager | undefined;
  private browserManager: BrowserManager | undefined;
  private engine: NedEngine | undefined;
  private coordinator: TurnCoordinator | undefined;
  private channels: ChannelManager | undefined;
  private shutdownPromise: Promise<void> | undefined;
  private shuttingDown = false;

  constructor(options: ApplicationOptions = {}) {
    this.homeDir = resolveHomeDir(options.homeDir);
    this.env = options.env ?? Bun.env;
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  async start(): Promise<void> {
    await mkdir(this.homeDir, { recursive: true, mode: 0o700 });
    await chmod(this.homeDir, 0o700).catch(() => {});

    this.settingsStore = await createSettingsStore({
      homeDir: this.homeDir,
      env: this.env,
    });
    const settings = this.settingsStore.getSettings();

    const workspaceService = new WorkspaceService({
      homeDir: this.homeDir,
      maxReadBytes: settings.workspace_max_read_bytes,
      maxWriteBytes: settings.workspace_max_write_bytes,
    });
    await workspaceService.ensureInitialized();
    const webSearchAccess = createWebSearchAccess({ env: this.env });
    this.browserManager = createBrowserManager({ homeDir: this.homeDir });

    const uploadService = new UploadService({
      workspace: workspaceService,
      maxUploadBytes: settings.workspace_max_upload_bytes,
    });

    this.taskStore = await createTaskStore({
      homeDir: this.homeDir,
      maxTasks: settings.max_tasks,
    });

    this.workerStore = await createWorkerStore({
      homeDir: this.homeDir,
      maxWorkers: settings.max_workers,
    });

    const mcpManager = new McpManager({
      homeDir: this.homeDir,
      env: this.env,
    });
    const approvalStore = new ApprovalStore(this.homeDir);
    const automod = new Automod({
      resolveProvider: () => {
        const currentSettings = this.settingsStore!.getSettings();
        const automodModel =
          this.engine?.automodModel ?? currentSettings.automod_model;
        if (automodModel === defaultAutomodModel) {
          return {
            modelId: defaultAutomodModel,
            apiKey: "",
            baseUrl: "",
          };
        }
        const resolved = resolveModelAndAuth(automodModel, {
          compatibleBaseUrl: currentSettings.compatible_base_url,
        });
        return {
          modelId: resolved.modelId,
          apiKey: resolved.apiKey,
          baseUrl: resolved.baseUrl,
        };
      },
    });

    this.workerManager = new WorkerManager({
      homeDir: this.homeDir,
      store: this.workerStore,
      maxActiveWorkers: settings.max_active_workers,
      defaultMaxSteps: settings.worker_max_steps,
      resolveProvider: () => {
        const currentSettings = this.settingsStore!.getSettings();
        const model = this.engine?.model ?? currentSettings.model;
        const reasoning = this.engine?.effort ?? currentSettings.effort;
        const resolved = resolveModelAndAuth(model, {
          compatibleBaseUrl: currentSettings.compatible_base_url,
        });
        return {
          modelId: resolved.modelId,
          contextModel: resolved.configuredModelId,
          apiKey: resolved.apiKey,
          baseUrl: resolved.baseUrl,
          reasoning,
        };
      },
      createWorkerTools: (sink) =>
        createWorkerToolRegistry({
          homeDir: this.homeDir,
          historyStore: this.engine?.historyDb,
          webSearchAccess,
          workspaceService,
          maxReadBytes: settings.workspace_max_read_bytes,
          maxUploadBytes: settings.workspace_max_upload_bytes,
          resolveMediaProvider: () => {
            const currentSettings = this.settingsStore!.getSettings();
            const mediaModel =
              this.engine?.mediaModel ?? currentSettings.media_model;
            if (mediaModel === defaultMediaModel) {
              return {
                modelId: defaultMediaModel,
                apiKey: "",
                baseUrl: "",
              };
            }
            const resolved = resolveModelAndAuth(mediaModel, {
              compatibleBaseUrl: currentSettings.compatible_base_url,
            });
            return {
              modelId: resolved.modelId,
              apiKey: resolved.apiKey,
              baseUrl: resolved.baseUrl,
            };
          },
          reportSink: sink,
        }),
    });

    this.engine = await createNedEngine({
      homeDir: this.homeDir,
      settingsStore: this.settingsStore,
      taskStore: this.taskStore,
      workerControl: this.workerManager,
      workspaceService,
      mcpManager,
      browserManager: this.browserManager,
      approvalStore,
      automod,
      webSearchAccess,
    });
    this.coordinator = new TurnCoordinator({
      engine: this.engine,
      maxMessageChars: settings.pending_message_char_limit,
      maxPendingItems: settings.pending_context_max_items,
      maxPendingChars: settings.pending_context_max_chars,
    });

    const host = new NedChannelHost({
      coordinator: this.coordinator,
      uploads: uploadService,
      history: this.engine.historyDb,
    });

    const channels = new ChannelManager({
      descriptors: channelDescriptors,
      settings: this.settingsStore,
      env: this.env,
      host,
    });
    this.channels = channels;

    this.workerManager.bindOrchestrator({
      getPhase: () => this.coordinator!.phase,
      hasActiveOutput: () => channels.ownerOutput() !== undefined,
      submitBackgroundContext: (input) =>
        this.coordinator!.submitBackgroundContext(input),
      runWorkerWakeTurn: async (prompt) => {
        const output = channels.ownerOutput();
        if (!output) {
          throw new Error("No active owner channel output.");
        }
        await this.coordinator!.runTurn(
          prompt,
          { output },
          "worker_event",
          "worker",
        );
      },
      onIdle: (listener) => this.coordinator!.onIdle(listener),
    });

    this.coordinator.onBusyChange((busy) => {
      channels.setPresenceState(busy);
    });

    this.taskManager = new TaskManager({
      store: this.taskStore,
      coordinator: this.coordinator,
      getOutput: () => channels.ownerOutput(),
      pollIntervalMs: settings.task_poll_interval_ms,
      minimumIntervalMinutes: settings.task_minimum_interval_minutes,
    });

    let credentialsConfigured = false;
    if (settings.model !== "dummy") {
      try {
        resolveModelAndAuth(settings.model, {
          compatibleBaseUrl: settings.compatible_base_url,
        });
        credentialsConfigured = true;
      } catch {
        credentialsConfigured = false;
      }
    }

    logger.info("Ned core initialized", {
      subsystem: "app",
      homeDir: this.homeDir,
      schemaVersion: settings.schema_version,
      model: settings.model,
      effort: settings.effort,
      credentialsConfigured,
    });

    await channels.start();

    const status = this.coordinator.getStatus();
    if (status.turnCount === 0 && status.historyCount === 0) {
      await channels
        .ownerOutput()
        ?.sendText(initialGreeting)
        .catch((err) => {
          logger.error("Failed to send initial greeting", err, {
            subsystem: "app",
          });
        });
    }

    if (!this.shuttingDown) {
      await this.workerManager.start();
      this.taskManager.start();
    }
  }

  async stop(reason = "Application shutting down."): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shuttingDown = true;
    this.shutdownPromise = (async () => {
      logger.log(reason, { subsystem: "app" });

      if (this.taskManager) {
        this.taskManager.stop();
      }

      const workersSettled = this.workerManager
        ? await this.workerManager.stopAll(reason)
        : true;
      if (!workersSettled) {
        logger.warn(
          "Shutdown wait timed out before all workers settled; deferring history database close.",
          { subsystem: "app" },
        );
      }

      if (this.coordinator) {
        this.coordinator.markShuttingDown(reason);
      } else if (this.engine) {
        this.engine.abort(reason);
      }

      const turnSettled = this.engine
        ? await this.engine.waitForIdle(5000)
        : true;
      if (this.engine) {
        if (turnSettled) {
          logger.info("Active turn settled", { subsystem: "app" });
        } else {
          logger.warn(
            "Shutdown wait timed out before active turn settled; deferring history database close.",
            { subsystem: "app" },
          );
        }
      }

      if (this.browserManager) {
        await this.browserManager.terminateSession(reason);
        logger.info("Browser session terminated", { subsystem: "app" });
      }

      if (this.channels) {
        await this.channels.stop();
        logger.info("Channels stopped", { subsystem: "app" });
      }

      if (this.engine) {
        if (workersSettled && turnSettled) {
          this.engine.close();
          logger.info("History database closed", { subsystem: "app" });
        } else {
          void Promise.allSettled([
            this.workerManager?.stopAll(reason, 0) ?? Promise.resolve(true),
            this.engine.waitForIdle(0),
          ]).then(() => {
            this.engine?.close();
            logger.info("History database closed after deferred settlement", {
              subsystem: "app",
            });
          });
        }
      }
    })();

    return this.shutdownPromise;
  }
}

export function createApplication(
  options: ApplicationOptions = {},
): Application {
  return new Application(options);
}
