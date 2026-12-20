import type { ChannelDescriptor } from "../ChannelFactory.ts";
import { type DiscordConfig, resolveDiscordConfig } from "./DiscordConfig.ts";
import { discordMarkdownSpec } from "./DiscordMarkdown.ts";

export type { DiscordConfig };

export const discordChannelDescriptor: ChannelDescriptor<DiscordConfig> = {
  id: "discord",
  markdownSpec: discordMarkdownSpec,
  resolveConfig: (slice, env) => resolveDiscordConfig(slice, env),
  load: async () => await import("./DiscordChannel.ts"),
};
