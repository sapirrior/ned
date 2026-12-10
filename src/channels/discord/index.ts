import type { ChannelDescriptor } from "../ChannelFactory.ts";
import { type DiscordConfig, resolveDiscordConfig } from "./DiscordConfig.ts";

export type { DiscordConfig };

export const discordChannelDescriptor: ChannelDescriptor<DiscordConfig> = {
  id: "discord",
  resolveConfig: (slice, env) => resolveDiscordConfig(slice, env),
  load: async () => await import("./DiscordChannel.ts"),
};
