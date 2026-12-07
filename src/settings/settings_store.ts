import type { AgentReasoningLevel } from "@amaranthic/hernex";
import {
  default_effort,
  default_home_dir,
  default_model,
} from "../constants/index.ts";

export interface ned_settings {
  readonly model: string;
  readonly effort: AgentReasoningLevel;
}

export interface settings_store_options {
  readonly home_dir?: string;
  readonly file_path?: string;
}

const valid_efforts: readonly AgentReasoningLevel[] = [
  "provider-default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function resolve_settings_path(home_dir: string): string {
  const base = home_dir.replace(/\/+$/, "");
  return `${base}/settings.json`;
}

export function is_valid_effort(value: string): value is AgentReasoningLevel {
  return valid_efforts.includes(value as AgentReasoningLevel);
}

export class settings_store {
  private readonly file_path: string;
  private current: ned_settings;

  constructor(file_path: string, initial: ned_settings) {
    this.file_path = file_path;
    this.current = initial;
  }

  get_settings(): ned_settings {
    return this.current;
  }

  async update(patch: Partial<ned_settings>): Promise<ned_settings> {
    this.current = {
      model: patch.model ?? this.current.model,
      effort: patch.effort ?? this.current.effort,
    };
    await Bun.write(
      this.file_path,
      `${JSON.stringify(this.current, null, 2)}\n`,
    );
    return this.current;
  }
}

export async function create_settings_store(
  options: settings_store_options = {},
): Promise<settings_store> {
  const file_path =
    options.file_path ??
    resolve_settings_path(options.home_dir ?? default_home_dir);

  const defaults: ned_settings = {
    model: default_model,
    effort: default_effort,
  };

  const file = Bun.file(file_path);
  if (!(await file.exists())) {
    await Bun.write(file_path, `${JSON.stringify(defaults, null, 2)}\n`);
    return new settings_store(file_path, defaults);
  }

  try {
    const raw = (await file.json()) as Partial<ned_settings>;
    const model =
      typeof raw.model === "string" && raw.model.trim()
        ? raw.model.trim()
        : defaults.model;
    const raw_effort = typeof raw.effort === "string" ? raw.effort.trim() : "";
    const effort = is_valid_effort(raw_effort) ? raw_effort : defaults.effort;
    return new settings_store(file_path, { model, effort });
  } catch {
    return new settings_store(file_path, defaults);
  }
}
