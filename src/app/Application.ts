import { chmod, mkdir } from "node:fs/promises";
import { ApprovalStore, Automod } from "../automod/index.ts";
import {
  channelDescriptors,
  ChannelManager,
  collectChannelMarkdownSpecs,
  NedChannelHost,
} from "../channels/index.ts";
import { defaultAutomodModel, resolveHomeDir } from "../constants/index.ts";
import {
  createNedEngine,
  type NedEngine,
  resolveModelAndAuth,
  TurnCoordinator,
} from "../engine/index.ts";
import { createSettingsStore, type SettingsStore } from "../settings/index.ts";
import {
  type BrowserManager,
  createBrowserManager,
  logger,
} from "../utils/index.ts";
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

    const uploadService = new UploadService({
      workspace: workspaceService,
      maxUploadBytes: settings.workspace_max_upload_bytes,
    });

    this.browserManager = createBrowserManager({ homeDir: this.homeDir });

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

    this.engine = await createNedEngine({
      homeDir: this.homeDir,
      settingsStore: this.settingsStore,
      workspaceService,
      browserManager: this.browserManager,
      approvalStore,
      automod,
      markdownSpecs: collectChannelMarkdownSpecs(channelDescriptors),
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
      memory: this.engine.memoryDb,
    });

    const channels = new ChannelManager({
      descriptors: channelDescriptors,
      settings: this.settingsStore,
      env: this.env,
      host,
    });
    this.channels = channels;

    this.coordinator.onBusyChange((busy) => {
      channels.setPresenceState(busy);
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
    if (status.turnCount === 0 && status.memoryCount === 0) {
      await channels
        .ownerOutput()
        ?.sendText(initialGreeting)
        .catch((err) => {
          logger.error("Failed to send initial greeting", err, {
            subsystem: "app",
          });
        });
    }
  }

  async stop(reason = "Application shutting down."): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shuttingDown = true;
    this.shutdownPromise = (async () => {
      logger.log(reason, { subsystem: "app" });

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
            "Shutdown wait timed out before active turn settled; deferring memory database close.",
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
        if (turnSettled) {
          this.engine.close();
          logger.info("Memory database closed", { subsystem: "app" });
        } else {
          void this.engine.waitForIdle(0).then(() => {
            this.engine?.close();
            logger.info("Memory database closed after deferred settlement", {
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
