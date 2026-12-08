import { resolve } from "node:path";
import type { AgentReasoningLevel } from "@amaranthic/hernex";

const validEfforts: readonly AgentReasoningLevel[] = [
  "provider-default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseEffort(
  raw: string | undefined,
  fallback: AgentReasoningLevel,
): AgentReasoningLevel {
  if (!raw) return fallback;
  const normalized = raw.trim() as AgentReasoningLevel;
  return validEfforts.includes(normalized) ? normalized : fallback;
}

function parseEmbedColor(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const cleaned = raw.trim().replace(/^#/, "");
  const parsed = Number.parseInt(cleaned, 16);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 0xffffff
    ? parsed
    : fallback;
}

export function resolveHomeDir(override?: string): string {
  const fromOverride = override?.trim();
  if (fromOverride) return resolve(fromOverride);
  const fromEnv = Bun.env.NED_HOME_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  return resolve(process.cwd(), ".ned");
}

export const defaultHomeDir = resolveHomeDir();

export const nedDiscordToken = Bun.env.NED_DISCORD_TOKEN?.trim() || "";
export const nedMasterId = Bun.env.NED_MASTER_ID?.trim() || "";

export const memoryCharLimit = parsePositiveInt(
  Bun.env.NED_MEMORY_CHAR_LIMIT,
  2200,
);
export const userCharLimit = parsePositiveInt(
  Bun.env.NED_USER_CHAR_LIMIT,
  1400,
);

export const defaultModel = Bun.env.NED_MODEL?.trim() || "dummy";
export const defaultEffort = parseEffort(Bun.env.NED_EFFORT, "medium");

export const embedColor = parseEmbedColor(Bun.env.NED_EMBED_COLOR, 0xff92ac);
export const commandPrefix = Bun.env.NED_COMMAND_PREFIX?.trim() || "!";

export const defaultProviderBaseUrls: Readonly<Record<string, string>> = {
  anthropic: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com/v1",
  groq: "https://api.groq.com/openai/v1",
  xai: "https://api.x.ai/v1",
  openrouter: "https://openrouter.ai/api/v1",
  togetherai: "https://api.together.xyz/v1",
  mistral: "https://api.mistral.ai/v1",
  cohere: "https://api.cohere.com/v2",
  alibaba: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  nvidiaNim: "https://integrate.api.nvidia.com/v1",
  vercelgateway: "https://ai-gateway.vercel.sh/v1",
  compatible: "http://localhost:8080/v1",
};

export const providerEnvKeys: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["ANTHROPIC_API_KEY"],
  google: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  groq: ["GROQ_API_KEY"],
  xai: ["XAI_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  togetherai: ["TOGETHER_API_KEY", "TOGETHERAI_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  cohere: ["COHERE_API_KEY"],
  alibaba: ["DASHSCOPE_API_KEY", "ALIBABA_API_KEY"],
  nvidiaNim: ["NVIDIA_API_KEY", "NVIDIANIM_API_KEY"],
  vercelgateway: ["AI_GATEWAY_API_KEY", "VERCELGATEWAY_API_KEY"],
  compatible: ["COMPATIBLE_API_KEY", "OPENAI_API_KEY"],
};

export const canonicalProviderIds: Readonly<Record<string, string>> = {
  anthropic: "anthropic",
  google: "google",
  openai: "openai",
  deepseek: "deepseek",
  groq: "groq",
  xai: "xai",
  openrouter: "openrouter",
  togetherai: "togetherai",
  mistral: "mistral",
  cohere: "cohere",
  alibaba: "alibaba",
  nvidianim: "nvidiaNim",
  vercelgateway: "vercelgateway",
  compatible: "compatible",
};
