import type { AgentReasoningLevel } from "@amaranthic/hernex";

export const default_home_dir = Bun.fileURLToPath(
  new URL("../../.ned", import.meta.url),
);

export const memory_char_limit = 2200;
export const user_char_limit = 1400;

export const default_model = "dummy";
export const default_effort: AgentReasoningLevel = "medium";

export const embed_color = 0xff92ac;
export const command_prefix = "!";
