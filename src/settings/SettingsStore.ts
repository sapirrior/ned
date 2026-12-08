import type { AgentReasoningLevel } from "@amaranthic/hernex";
import {
  defaultEffort,
  defaultHomeDir,
  defaultModel,
} from "../constants/index.ts";

export interface NedSettings {
  readonly model: string;
  readonly effort: AgentReasoningLevel;
}

export interface SettingsStoreOptions {
  readonly homeDir?: string;
  readonly filePath?: string;
}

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

export function resolveSettingsPath(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/settings.json`;
}

export function isValidEffort(value: string): value is AgentReasoningLevel {
  return validEfforts.includes(value as AgentReasoningLevel);
}

export class SettingsStore {
  private readonly filePath: string;
  private current: NedSettings;

  constructor(filePath: string, initial: NedSettings) {
    this.filePath = filePath;
    this.current = initial;
  }

  getSettings(): NedSettings {
    return this.current;
  }

  async update(patch: Partial<NedSettings>): Promise<NedSettings> {
    this.current = {
      model: patch.model ?? this.current.model,
      effort: patch.effort ?? this.current.effort,
    };
    await Bun.write(
      this.filePath,
      `${JSON.stringify(this.current, null, 2)}\n`,
    );
    return this.current;
  }
}

export async function createSettingsStore(
  options: SettingsStoreOptions = {},
): Promise<SettingsStore> {
  const filePath =
    options.filePath ?? resolveSettingsPath(options.homeDir ?? defaultHomeDir);

  const defaults: NedSettings = {
    model: defaultModel,
    effort: defaultEffort,
  };

  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    await Bun.write(filePath, `${JSON.stringify(defaults, null, 2)}\n`);
    return new SettingsStore(filePath, defaults);
  }

  try {
    const raw = (await file.json()) as Partial<NedSettings>;
    const model =
      typeof raw.model === "string" && raw.model.trim()
        ? raw.model.trim()
        : defaults.model;
    const rawEffort = typeof raw.effort === "string" ? raw.effort.trim() : "";
    const effort = isValidEffort(rawEffort) ? rawEffort : defaults.effort;
    return new SettingsStore(filePath, { model, effort });
  } catch {
    return new SettingsStore(filePath, defaults);
  }
}
