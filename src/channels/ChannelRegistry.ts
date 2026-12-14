import type { ChannelDescriptor } from "./ChannelFactory.ts";
import { apiChannelDescriptor } from "./api/index.ts";
import { discordChannelDescriptor } from "./discord/index.ts";

export const channelDescriptors: readonly ChannelDescriptor[] = [
  discordChannelDescriptor,
  apiChannelDescriptor,
];
