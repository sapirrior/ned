import { resolve } from "node:path";
import type { AgentReasoningLevel } from "@amaranthic/hernex";

export const validEfforts: readonly AgentReasoningLevel[] = [
  "provider-default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const defaultSchemaVersion = 1;
export const defaultModel = "dummy";
export const defaultMediaModel = "dummy_multimodel";
export const defaultAutomodModel = "dummy_automod";
export const defaultEffort: AgentReasoningLevel = "medium";
export const defaultMemoryCharLimit = 2200;
export const defaultUserCharLimit = 1400;
export const defaultFallbackContextTokens = 128_000;
export const defaultPendingMessageCharLimit = 2000;
export const defaultPendingContextMaxItems = 10;
export const defaultPendingContextMaxChars = 10000;
export const defaultMaxTasks = 10;
export const defaultTaskPollIntervalMs = 15000;
export const defaultTaskMinimumIntervalMinutes = 30;
export const defaultMaxWorkers = 20;
export const defaultMaxActiveWorkers = 10;
export const defaultWorkerMaxSteps = 30;
export const defaultWorkspaceMaxUploadBytes = 25 * 1024 * 1024;
export const defaultWorkspaceMaxReadBytes = 256 * 1024;
export const defaultWorkspaceMaxWriteBytes = 10 * 1024 * 1024;
export const defaultToolOutputMaxChars = 24_000;
export const defaultToolOutputPreviewChars = 4_000;

export function resolveHomeDir(override?: string): string {
  const fromOverride = override?.trim();
  if (fromOverride) return resolve(fromOverride);
  const fromEnv = Bun.env.NED_HOME_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  return resolve(process.cwd(), ".ned");
}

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
