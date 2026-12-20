import type {
  ChannelAdapter,
  PlatformMarkdownSpec,
} from "../contracts/index.ts";

export interface ChannelAdapterModule<TConfig> {
  createAdapter(
    config: TConfig,
    env: Readonly<Record<string, string | undefined>>,
  ): ChannelAdapter;
}

/**
 * Light descriptor. Importing it must NOT load a platform SDK.
 * `load()` dynamically imports the heavy adapter module.
 */
export interface ChannelDescriptor<TConfig = unknown> {
  readonly id: string;
  readonly markdownSpec?: PlatformMarkdownSpec;
  /**
   * `slice` is `settings.channels[id]` (or undefined). Returns the validated config,
   * or undefined if the channel is not configured and cannot be bootstrapped from env.
   * Throws on an invalid slice.
   */
  resolveConfig(
    slice: unknown,
    env: Readonly<Record<string, string | undefined>>,
  ): TConfig | undefined;
  load(): Promise<ChannelAdapterModule<TConfig>>;
}
