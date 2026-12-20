import type { PlatformMarkdownSpec } from "../contracts/index.ts";
import type { ChannelDescriptor } from "./ChannelFactory.ts";
import { discordChannelDescriptor } from "./discord/index.ts";
import { telegramChannelDescriptor } from "./telegram/index.ts";
import { whatsappChannelDescriptor } from "./whatsapp/index.ts";

export const channelDescriptors: readonly ChannelDescriptor[] = [
  discordChannelDescriptor,
  telegramChannelDescriptor,
  whatsappChannelDescriptor,
];

export function collectChannelMarkdownSpecs(
  descriptors: readonly ChannelDescriptor[] = channelDescriptors,
): Readonly<Record<string, PlatformMarkdownSpec>> {
  const specs: Record<string, PlatformMarkdownSpec> = {};
  for (const descriptor of descriptors) {
    if (descriptor.markdownSpec) {
      specs[descriptor.id.toLowerCase()] = descriptor.markdownSpec;
    }
  }
  return specs;
}
