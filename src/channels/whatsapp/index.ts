import type { ChannelDescriptor } from "../ChannelFactory.ts";
import {
  resolveWhatsAppConfig,
  type WhatsAppConfig,
} from "./WhatsAppConfig.ts";
import { whatsappMarkdownSpec } from "./WhatsAppMarkdown.ts";

export type { WhatsAppConfig };

export const whatsappChannelDescriptor: ChannelDescriptor<WhatsAppConfig> = {
  id: "whatsapp",
  markdownSpec: whatsappMarkdownSpec,
  resolveConfig: (slice, env) => resolveWhatsAppConfig(slice, env),
  load: async () => await import("./WhatsAppChannel.ts"),
};
