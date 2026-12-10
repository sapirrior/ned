import { chmod, mkdir } from "node:fs/promises";
import { resolveHomeDir } from "../constants/index.ts";
import {
  createDiscordBot,
  type NedDiscordBot,
} from "../channels/discord/index.ts";
import {
  createNedEngine,
  type NedEngine,
  resolveModelAndAuth,
  TurnCoordinator,
} from "../engine/index.ts";
import { logger } from "../utils/index.ts";
import { createSettingsStore, type SettingsStore } from "../settings/index.ts";
import {
  createTaskStore,
  TaskManager,
  type TaskStore,
} from "../tasks/index.ts";
import { UploadService, WorkspaceService } from "../workspace/index.ts";

export interface ApplicationOptions {
  readonly homeDir?: string;
  readonly token?: string;
  readonly masterId?: string;
}

export class Application {
  private readonly homeDir: string;
  private readonly token?: string;
  private readonly masterId?: string;
  private settingsStore: SettingsStore | undefined;
  private taskStore: TaskStore | undefined;
  private taskManager: TaskManager | undefined;
  private engine: NedEngine | undefined;
  private coordinator: TurnCoordinator | undefined;
  private bot: NedDiscordBot | undefined;
  private shutdownPromise: Promise<void> | undefined;
  private shuttingDown = false;

  constructor(options: ApplicationOptions = {}) {
    this.homeDir = resolveHomeDir(options.homeDir);
    this.token = options.token;
    this.masterId = options.masterId;
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  async start(): Promise<void> {
    await mkdir(this.homeDir, { recursive: true, mode: 0o700 });
    await chmod(this.homeDir, 0o700).catch(() => {});

    this.settingsStore = await createSettingsStore({ homeDir: this.homeDir });
    const settings = this.settingsStore.getSettings();
    const discordChannel = settings.channels.discord as
      { owner_id?: string; command_prefix?: string } | undefined;
    const ownerId =
      this.masterId ??
      discordChannel?.owner_id ??
      Bun.env.NED_MASTER_ID?.trim() ??
      "";

    const workspaceService = new WorkspaceService({
      homeDir: this.homeDir,
      maxReadBytes: settings.workspace_max_read_bytes,
      maxWriteBytes: settings.workspace_max_write_bytes,
    });
    await workspaceService.ensureInitialized();

    const uploadService = new UploadService({
      workspace: workspaceService,
      maxUploadBytes: settings.workspace_max_upload_bytes,
    });

    this.taskStore = await createTaskStore({
      homeDir: this.homeDir,
      maxTasks: settings.max_tasks,
    });

    this.engine = await createNedEngine({
      homeDir: this.homeDir,
      settingsStore: this.settingsStore,
      taskStore: this.taskStore,
      workspaceService,
    });
    this.coordinator = new TurnCoordinator({
      engine: this.engine,
      maxMessageChars: settings.pending_message_char_limit,
      maxPendingItems: settings.pending_context_max_items,
      maxPendingChars: settings.pending_context_max_chars,
    });
    this.taskManager = new TaskManager({
      store: this.taskStore,
      coordinator: this.coordinator,
      getOutput: () => this.bot?.getOwnerDmTurnOutput(),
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

    logger.info("Starting Ned", {
      subsystem: "app",
      homeDir: this.homeDir,
      schemaVersion: settings.schema_version,
      model: settings.model,
      effort: settings.effort,
      credentialsConfigured,
    });

    this.bot = createDiscordBot({
      coordinator: this.coordinator,
      token: this.token,
      masterId: ownerId,
      commandPrefix: discordChannel?.command_prefix,
      uploadService,
      onReady: () => {
        if (!this.shuttingDown) {
          this.taskManager?.start();
        }
      },
    });
    await this.bot.start();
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

      if (this.coordinator) {
        this.coordinator.markShuttingDown(reason);
      } else if (this.engine) {
        this.engine.abort(reason);
      }

      if (this.engine) {
        await this.engine.waitForIdle(5000);
        logger.info("Active turn settled", { subsystem: "app" });
      }

      if (this.bot) {
        await Promise.race([
          this.bot.stop().catch((err) => {
            logger.error("Failed to stop Discord bot cleanly", err, {
              subsystem: "app",
            });
          }),
          Bun.sleep(3000),
        ]);
        logger.info("Discord client destroyed", { subsystem: "app" });
      }

      if (this.engine) {
        this.engine.close();
        logger.info("History database closed", { subsystem: "app" });
      }
    })();

    return this.shutdownPromise;
  }
}

export function createApplication(options?: ApplicationOptions): Application {
  return new Application(options);
}
