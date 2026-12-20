import type { ChannelDescriptor } from "../ChannelFactory.ts";
import {
  resolveTelegramConfig,
  type TelegramConfig,
} from "./TelegramConfig.ts";
import { telegramMarkdownSpec } from "./TelegramMarkdown.ts";

export type { TelegramConfig };

export const telegramChannelDescriptor: ChannelDescriptor<TelegramConfig> = {
  id: "telegram",
  markdownSpec: telegramMarkdownSpec,
  resolveConfig: (slice, env) => resolveTelegramConfig(slice, env),
  load: async () => await import("./TelegramChannel.ts"),
};
