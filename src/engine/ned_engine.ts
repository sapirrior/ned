import {
  AgentEngine,
  type AgentReasoningLevel,
  FileThreadStore,
  type ModelMessage,
  type StepTokenUsage,
  ToolRegistry,
  type TurnFinishReason,
  createWebFetchTool,
  createWebSearchTool,
  projectModelMessages,
} from "@amaranthic/hernex";
import {
  default_effort,
  default_home_dir,
  default_model,
  memory_char_limit,
  user_char_limit,
} from "../constants/index.ts";
import {
  create_history_store,
  type history_entry_input,
  type history_store,
} from "../history/index.ts";
import { logger } from "../logger/index.ts";
import {
  create_settings_store,
  type settings_store,
} from "../settings/index.ts";
import {
  type artifact_payload,
  type artifact_sender,
  create_artifact_tool,
  create_history_tool,
  create_memory_tool,
  create_react_tool,
  ensure_memory_files,
  type react_payload,
  type react_sender,
  read_all_memories,
} from "../tools/index.ts";
import {
  type provider_config_map,
  resolve_model_and_auth,
} from "./provider_auth.ts";

export interface ned_engine_options {
  readonly home_dir?: string;
  readonly model?: string;
  readonly effort?: AgentReasoningLevel;
  readonly memory_limit?: number;
  readonly user_limit?: number;
  readonly max_steps?: number;
  readonly provider_config?: provider_config_map;
  readonly base_instructions?: string;
  readonly history_store?: history_store;
  readonly settings_store?: settings_store;
  readonly thread_store?: FileThreadStore;
  readonly initial_messages?: readonly ModelMessage[];
  readonly initial_turn_count?: number;
}

export interface ned_engine_status {
  readonly model: string;
  readonly effort: AgentReasoningLevel;
  readonly is_busy: boolean;
  readonly turn_count: number;
  readonly history_count: number;
  readonly home_dir: string;
}

export interface resolved_provider_check {
  readonly model: string;
  readonly provider: string;
  readonly base_url: string;
}

export interface ned_turn_result {
  readonly text: string;
  readonly finish_reason: TurnFinishReason;
  readonly usage: StepTokenUsage | undefined;
  readonly saved_to_history: boolean;
}

export interface ned_turn_callbacks {
  readonly user_discord_message_id?: string;
  readonly on_message?: (
    text: string,
  ) => Promise<string | void> | string | void;
  readonly on_artifact?: artifact_sender;
  readonly on_react?: react_sender;
}

export interface ned_context_info {
  readonly model: string;
  readonly effort: AgentReasoningLevel;
  readonly user_messages: number;
  readonly assistant_messages: number;
  readonly tool_calls: number;
  readonly total_messages: number;
  readonly usage: StepTokenUsage;
}

export const main_thread_id = "main";

export function resolve_thread_home_dir(home_dir: string): string {
  const base = home_dir.replace(/\/+$/, "");
  return `${base}/thread`;
}

const default_base_instructions = [
  "You are Ned, a personal AI assistant communicating directly with your owner via Discord DMs.",
  "You have access to webSearch, webFetch, memory (for USER.md and MEMORY.md), history (read/search-only over past messages), artifact (create and immediately send files to the user), and react (add emoji reactions to messages).",
  "You do not have shell execution or filesystem access outside your memory files.",
  "Keep replies clear, concise, and helpful.",
].join("\n");

function format_memory_instructions(
  soul: string,
  user: string,
  memory: string,
  user_limit: number,
  memory_limit: number,
): string {
  const sections: string[] = [`Current UTC time: ${new Date().toISOString()}`];

  if (soul.trim()) {
    sections.push(`<soul>\n${soul.trim()}\n</soul>`);
  }

  sections.push(
    `<user_profile chars="${user.length}/${user_limit}">\n${user.trim() || "(empty)"}\n</user_profile>`,
  );

  sections.push(
    `<memory chars="${memory.length}/${memory_limit}">\n${memory.trim() || "(empty)"}\n</memory>`,
  );

  return sections.join("\n\n");
}

export class ned_engine {
  private engine: AgentEngine;
  private readonly home_dir: string;
  private readonly memory_limit: number;
  private readonly user_limit: number;
  private readonly max_steps: number | undefined;
  private readonly base_instructions: string;
  private readonly provider_config: provider_config_map | undefined;
  private readonly history: history_store | undefined;
  private readonly settings: settings_store | undefined;
  private readonly threads: FileThreadStore;
  private readonly tools: ToolRegistry;
  private current_model: string;
  private current_effort: AgentReasoningLevel;
  private running = false;
  private active_artifact_sender: artifact_sender | undefined;
  private active_react_sender: react_sender | undefined;

  constructor(options: ned_engine_options = {}) {
    this.home_dir = options.home_dir ?? default_home_dir;
    this.memory_limit = options.memory_limit ?? memory_char_limit;
    this.user_limit = options.user_limit ?? user_char_limit;
    this.max_steps = options.max_steps;
    this.base_instructions =
      options.base_instructions ?? default_base_instructions;
    this.provider_config = options.provider_config;
    this.history = options.history_store;
    this.settings = options.settings_store;
    this.threads =
      options.thread_store ??
      new FileThreadStore({ home: resolve_thread_home_dir(this.home_dir) });

    const persisted = this.settings?.get_settings();
    this.current_model = options.model ?? persisted?.model ?? default_model;
    this.current_effort = options.effort ?? persisted?.effort ?? default_effort;

    this.tools = new ToolRegistry({ includeDefaults: false });
    this.tools.register(createWebSearchTool());
    this.tools.register(createWebFetchTool());
    this.tools.register(
      create_memory_tool({
        home_dir: this.home_dir,
        memory_limit: this.memory_limit,
        user_limit: this.user_limit,
      }),
    );
    if (this.history) {
      this.tools.register(create_history_tool(this.history));
    }
    this.tools.register(
      create_artifact_tool({
        on_send: async (artifact: artifact_payload) => {
          if (!this.active_artifact_sender) {
            throw new Error("No active artifact sender for this turn.");
          }
          await this.active_artifact_sender(artifact);
        },
      }),
    );
    this.tools.register(
      create_react_tool({
        on_react: async (payload: react_payload) => {
          if (!this.active_react_sender) {
            return {
              ok: false,
              emoji: payload.emoji,
              error: "No active reaction handler for this turn.",
            };
          }
          return await this.active_react_sender(payload);
        },
      }),
    );

    this.engine = this.create_agent_engine(
      options.initial_messages,
      options.initial_turn_count,
    );
  }

  private create_agent_engine(
    initial_messages?: readonly ModelMessage[],
    initial_turn_count?: number,
  ): AgentEngine {
    let initial_api_key = "unconfigured";
    let initial_base_url = "https://localhost";
    let initial_model = this.current_model;

    if (this.current_model !== "dummy") {
      try {
        const resolved = resolve_model_and_auth(
          this.current_model,
          this.provider_config,
        );
        initial_model = resolved.model_id;
        initial_api_key = resolved.api_key;
        initial_base_url = resolved.base_url;
      } catch {
        // Deferred until turn execution or !model update.
      }
    }

    return new AgentEngine(
      {
        threadId: main_thread_id,
        workingDirectory: this.home_dir,
        model: initial_model,
        apiKey: initial_api_key,
        baseUrl: initial_base_url,
        tools: this.tools,
        reasoning: this.current_effort,
        maxSteps: this.max_steps,
        persist: true,
        checkpoint: false,
        home: resolve_thread_home_dir(this.home_dir),
        threadStore: this.threads,
        instructions: this.base_instructions,
        hooks: {
          onAuthorizeTool: async () => ({ decision: "allow" }),
          onBeforeTurn: async () => {
            const snapshot = await read_all_memories(this.home_dir);
            return {
              injectedInstructions: format_memory_instructions(
                snapshot.soul,
                snapshot.user,
                snapshot.memory,
                this.user_limit,
                this.memory_limit,
              ),
            };
          },
          onError: (context) => {
            logger.error(
              `Engine error (${context.origin}, turn ${context.turnIndex})`,
              context.error,
            );
          },
        },
      },
      initial_messages,
      initial_turn_count,
    );
  }

  get is_busy(): boolean {
    return this.running;
  }

  get model(): string {
    return this.current_model;
  }

  get effort(): AgentReasoningLevel {
    return this.current_effort;
  }

  get history_db(): history_store | undefined {
    return this.history;
  }

  get settings_db(): settings_store | undefined {
    return this.settings;
  }

  get_home_dir(): string {
    return this.home_dir;
  }

  async set_model(model: string): Promise<resolved_provider_check> {
    const resolved = resolve_model_and_auth(model, this.provider_config);
    this.current_model = resolved.model_id;
    await this.settings?.update({ model: resolved.model_id });
    return {
      model: resolved.model_id,
      provider: resolved.provider,
      base_url: resolved.base_url,
    };
  }

  async set_effort(effort: AgentReasoningLevel): Promise<void> {
    this.current_effort = effort;
    await this.settings?.update({ effort });
  }

  async reset_chat(): Promise<void> {
    if (this.running) {
      throw new Error("Cannot reset chat while agent loop is running.");
    }
    await this.threads.deleteThread(main_thread_id);
    await this.threads.createThread({
      id: main_thread_id,
      workingDirectory: this.home_dir,
      model: this.current_model,
      reasoning: this.current_effort,
    });
    this.engine = this.create_agent_engine([], 0);
  }

  async get_context_info(): Promise<ned_context_info> {
    const thread_meta = await this.threads.getThread(main_thread_id);
    let user_messages = 0;
    let assistant_messages = 0;
    let tool_calls = 0;

    for (const msg of this.engine.messages) {
      if (msg.role === "user") {
        user_messages++;
      } else if (msg.role === "assistant") {
        assistant_messages++;
        if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part.type === "tool-call") {
              tool_calls++;
            }
          }
        }
      }
    }

    const usage: StepTokenUsage = thread_meta?.usage ?? {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    };

    return {
      model: this.current_model,
      effort: this.current_effort,
      user_messages,
      assistant_messages,
      tool_calls,
      total_messages: this.engine.messages.length,
      usage,
    };
  }

  get_status(): ned_engine_status {
    return {
      model: this.current_model,
      effort: this.current_effort,
      is_busy: this.running,
      turn_count: this.engine.currentTurn,
      history_count: this.history?.count() ?? 0,
      home_dir: this.home_dir,
    };
  }

  abort(reason?: string): void {
    this.engine.abort(reason);
  }

  close(): void {
    this.history?.close();
  }

  async run_turn(
    user_prompt: string,
    callbacks_or_on_message?:
      | ((text: string) => Promise<string | void> | string | void)
      | ned_turn_callbacks,
  ): Promise<ned_turn_result> {
    if (this.running) {
      throw new Error("Agent loop is already running.");
    }

    const callbacks: ned_turn_callbacks =
      typeof callbacks_or_on_message === "function"
        ? { on_message: callbacks_or_on_message }
        : (callbacks_or_on_message ?? {});

    const resolved = resolve_model_and_auth(
      this.current_model,
      this.provider_config,
    );

    this.running = true;
    this.active_artifact_sender = callbacks.on_artifact;
    this.active_react_sender = callbacks.on_react;
    let assistant_text = "";
    let pending_text = "";
    let finish_reason: TurnFinishReason = "error";
    let usage: StepTokenUsage | undefined;
    let had_fatal_error = false;
    const turn_entries: history_entry_input[] = [
      {
        role: "user",
        content: user_prompt,
        discord_message_id: callbacks.user_discord_message_id ?? null,
      },
    ];

    const flush_pending = async (): Promise<void> => {
      if (!pending_text.trim()) {
        pending_text = "";
        return;
      }
      const chunk = pending_text;
      pending_text = "";
      let discord_message_id: string | null = null;
      if (callbacks.on_message) {
        const sent_id = await callbacks.on_message(chunk);
        if (typeof sent_id === "string" && sent_id.trim()) {
          discord_message_id = sent_id.trim();
        }
      }
      turn_entries.push({
        role: "assistant",
        content: chunk,
        discord_message_id,
      });
    };

    try {
      for await (const event of this.engine.runTurn({
        userPrompt: user_prompt,
        model: resolved.model_id,
        apiKey: resolved.api_key,
        baseUrl: resolved.base_url,
        reasoning: this.current_effort,
      })) {
        if (event.type === "tokenDelta") {
          assistant_text += event.text;
          pending_text += event.text;
          continue;
        }

        await flush_pending();

        if (event.type === "toolCallProposed") {
          turn_entries.push({
            role: "tool_call",
            content: JSON.stringify({
              call_id: event.callId,
              tool: event.toolName,
              parameters: event.parameters,
            }),
          });
        } else if (event.type === "toolExecutionFinished") {
          turn_entries.push({
            role: "tool_result",
            content: JSON.stringify({
              call_id: event.callId,
              tool: event.toolName,
              is_error: event.isError,
              result: event.result,
            }),
          });
        } else if (event.type === "error" && event.isFatal) {
          had_fatal_error = true;
        } else if (event.type === "turnFinished") {
          finish_reason = event.finishReason;
          usage = event.totalUsage;
        }
      }

      await flush_pending();

      const turn_completed =
        finish_reason !== "error" &&
        finish_reason !== "interrupted" &&
        finish_reason !== "vetoed";

      let saved_to_history = false;
      if (
        this.history &&
        turn_completed &&
        !had_fatal_error &&
        turn_entries.length > 1
      ) {
        this.history.append_entries(turn_entries);
        saved_to_history = true;
      }

      return {
        text: assistant_text,
        finish_reason,
        usage,
        saved_to_history,
      };
    } finally {
      this.active_artifact_sender = undefined;
      this.active_react_sender = undefined;
      this.running = false;
    }
  }
}

export async function create_ned_engine(
  options: ned_engine_options = {},
): Promise<ned_engine> {
  const home_dir = options.home_dir ?? default_home_dir;
  await ensure_memory_files(home_dir);

  const store =
    options.history_store ?? (await create_history_store({ home_dir }));
  const settings =
    options.settings_store ?? (await create_settings_store({ home_dir }));
  const threads =
    options.thread_store ??
    new FileThreadStore({ home: resolve_thread_home_dir(home_dir) });

  const persisted = settings.get_settings();
  let existing = await threads.getThread(main_thread_id);
  if (!existing) {
    existing = await threads.createThread({
      id: main_thread_id,
      workingDirectory: home_dir,
      model: options.model ?? persisted.model,
      reasoning: options.effort ?? persisted.effort,
    });
  }

  const transcript = await threads.getTranscript(main_thread_id);
  const initial_messages = projectModelMessages(transcript);

  return new ned_engine({
    ...options,
    home_dir,
    history_store: store,
    settings_store: settings,
    thread_store: threads,
    initial_messages,
    initial_turn_count: existing.turnCount,
  });
}
