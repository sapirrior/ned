import type {
  ChannelAdapter,
  ChannelHost,
  TurnOutput,
} from "../contracts/index.ts";
import type { SettingsStore } from "../settings/index.ts";
import { logger } from "../utils/index.ts";
import type { ChannelDescriptor } from "./ChannelFactory.ts";

export interface ChannelManagerOptions {
  readonly descriptors: readonly ChannelDescriptor[];
  readonly settings: SettingsStore;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly host: ChannelHost;
  readonly stopTimeoutMs?: number;
}

const defaultStopTimeoutMs = 3000;

export class ChannelManager {
  private readonly descriptors: readonly ChannelDescriptor[];
  private readonly settings: SettingsStore;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly host: ChannelHost;
  private readonly stopTimeoutMs: number;
  private adapters: ChannelAdapter[] = [];

  constructor(options: ChannelManagerOptions) {
    this.descriptors = options.descriptors;
    this.settings = options.settings;
    this.env = options.env;
    this.host = options.host;
    this.stopTimeoutMs = options.stopTimeoutMs ?? defaultStopTimeoutMs;
  }

  get hasChannels(): boolean {
    return this.adapters.length > 0;
  }

  async start(): Promise<void> {
    const currentChannels = this.settings.getSettings().channels;
    const enabled: Array<{
      readonly descriptor: ChannelDescriptor;
      readonly config: unknown;
    }> = [];
    const bootstrapped: Record<string, unknown> = {};

    for (const descriptor of this.descriptors) {
      const existingSlice = currentChannels[descriptor.id];
      const config = descriptor.resolveConfig(existingSlice, this.env);
      if (config === undefined) {
        continue;
      }
      if (existingSlice === undefined) {
        bootstrapped[descriptor.id] = config;
      }
      enabled.push({ descriptor, config });
    }

    if (Object.keys(bootstrapped).length > 0) {
      await this.settings.update({
        channels: { ...currentChannels, ...bootstrapped },
      });
    }

    if (enabled.length === 0) {
      throw new Error(
        "No channel configured. Configure at least one channel in settings.json or environment variables (see docs/configuring-ned.md).",
      );
    }

    const loaded = await Promise.all(
      enabled.map(async ({ descriptor, config }) => {
        const mod = await descriptor.load();
        return mod.createAdapter(config, this.env);
      }),
    );

    this.adapters = loaded;
    await Promise.all(loaded.map((adapter) => adapter.start(this.host)));
  }

  async stop(): Promise<void> {
    const current = this.adapters;
    this.adapters = [];
    if (current.length === 0) return;

    await Promise.all(
      current.map(async (adapter) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            adapter.stop(),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, this.stopTimeoutMs);
            }),
          ]);
        } catch (err) {
          logger.error(`Failed to stop channel '${adapter.id}'`, err, {
            subsystem: "channels",
          });
        } finally {
          if (timer) clearTimeout(timer);
        }
      }),
    );
  }

  ownerOutput(): TurnOutput | undefined {
    for (const adapter of this.adapters) {
      const output = adapter.openOwnerOutput();
      if (output) return output;
    }
    return undefined;
  }

  setPresenceState(busy: boolean): void {
    for (const adapter of this.adapters) {
      adapter.setPresenceState?.(busy);
    }
  }
}
