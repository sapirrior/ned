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
  defaultEffort,
  defaultMemoryCharLimit,
  defaultModel,
  defaultUserCharLimit,
  resolveHomeDir,
} from "../constants/index.ts";
import {
  createHistoryStore,
  type HistoryEntryInput,
  type HistoryStore,
} from "../history/index.ts";
import { logger } from "../logger/index.ts";
import { createSettingsStore, type SettingsStore } from "../settings/index.ts";
import {
  type ArtifactPayload,
  type ArtifactSender,
  createArtifactTool,
  createHistoryTool,
  createMemoryTool,
  createReactTool,
  ensureMemoryFiles,
  type ReactPayload,
  type ReactSender,
  readAllMemories,
} from "../tools/index.ts";
import { type ProviderConfigMap, resolveModelAndAuth } from "./ProviderAuth.ts";

export interface NedEngineOptions {
  readonly homeDir?: string;
  readonly model?: string;
  readonly effort?: AgentReasoningLevel;
  readonly memoryLimit?: number;
  readonly userLimit?: number;
  readonly maxSteps?: number;
  readonly providerConfig?: ProviderConfigMap;
  readonly baseInstructions?: string;
  readonly historyStore?: HistoryStore;
  readonly settingsStore?: SettingsStore;
  readonly threadStore?: FileThreadStore;
  readonly initialMessages?: readonly ModelMessage[];
  readonly initialTurnCount?: number;
}

export interface NedEngineStatus {
  readonly model: string;
  readonly effort: AgentReasoningLevel;
  readonly isBusy: boolean;
  readonly turnCount: number;
  readonly historyCount: number;
  readonly homeDir: string;
}

export interface ResolvedProviderCheck {
  readonly model: string;
  readonly provider: string;
  readonly baseUrl: string;
}

export interface NedTurnResult {
  readonly text: string;
  readonly finishReason: TurnFinishReason;
  readonly usage: StepTokenUsage | undefined;
  readonly savedToHistory: boolean;
}

export interface NedTurnCallbacks {
  readonly userDiscordMessageId?: string;
  readonly onMessage?: (text: string) => Promise<string | void> | string | void;
  readonly onArtifact?: ArtifactSender;
  readonly onReact?: ReactSender;
}

export interface NedContextInfo {
  readonly model: string;
  readonly effort: AgentReasoningLevel;
  readonly userMessages: number;
  readonly assistantMessages: number;
  readonly toolCalls: number;
  readonly totalMessages: number;
  readonly usage: StepTokenUsage;
}

export interface TurnDispatcher {
  readonly isBusy: boolean;
  readonly model: string;
  readonly effort: AgentReasoningLevel;
  getHomeDir(): string;
  getStatus(): NedEngineStatus;
  getContextInfo(): Promise<NedContextInfo>;
  setModel(model: string): Promise<ResolvedProviderCheck>;
  setEffort(effort: AgentReasoningLevel): Promise<void>;
  resetChat(): Promise<void>;
  abort(reason?: string): void;
  runTurn(
    userPrompt: string,
    callbacksOrOnMessage?:
      | ((text: string) => Promise<string | void> | string | void)
      | NedTurnCallbacks,
  ): Promise<NedTurnResult>;
}

export const mainThreadId = "main";

export function resolveThreadHomeDir(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/thread`;
}

const defaultBaseInstructions = [
  "You are Ned, a personal AI assistant communicating directly with your owner via Discord DMs.",
  "You have access to webSearch, webFetch, memory (for USER.md and MEMORY.md), history (read/search-only over past messages), artifact (create and immediately send files to the user), and react (add emoji reactions to messages).",
  "You do not have shell execution or filesystem access outside your memory files.",
  "Keep replies clear, concise, and helpful.",
].join("\n");

function formatMemoryInstructions(
  soul: string,
  user: string,
  memory: string,
  userLimit: number,
  memoryLimit: number,
): string {
  const sections: string[] = [`Current UTC time: ${new Date().toISOString()}`];

  if (soul.trim()) {
    sections.push(`<soul>\n${soul.trim()}\n</soul>`);
  }

  sections.push(
    `<user_profile chars="${user.length}/${userLimit}">\n${user.trim() || "(empty)"}\n</user_profile>`,
  );

  sections.push(
    `<memory chars="${memory.length}/${memoryLimit}">\n${memory.trim() || "(empty)"}\n</memory>`,
  );

  return sections.join("\n\n");
}

export class NedEngine implements TurnDispatcher {
  private engine: AgentEngine;
  private readonly homeDir: string;
  private readonly memoryLimit: number;
  private readonly userLimit: number;
  private readonly maxSteps: number | undefined;
  private readonly baseInstructions: string;
  private readonly providerConfig: ProviderConfigMap | undefined;
  private readonly history: HistoryStore | undefined;
  private readonly settings: SettingsStore | undefined;
  private readonly threads: FileThreadStore;
  private readonly tools: ToolRegistry;
  private currentModel: string;
  private currentEffort: AgentReasoningLevel;
  private running = false;
  private activeArtifactSender: ArtifactSender | undefined;
  private activeReactSender: ReactSender | undefined;

  constructor(options: NedEngineOptions = {}) {
    this.homeDir = options.homeDir ?? resolveHomeDir();
    this.settings = options.settingsStore;
    const persisted = this.settings?.getSettings();
    this.memoryLimit =
      options.memoryLimit ??
      persisted?.memory_char_limit ??
      defaultMemoryCharLimit;
    this.userLimit =
      options.userLimit ?? persisted?.user_char_limit ?? defaultUserCharLimit;
    this.maxSteps = options.maxSteps;
    this.baseInstructions = options.baseInstructions ?? defaultBaseInstructions;
    this.providerConfig = options.providerConfig;
    this.history = options.historyStore;
    this.threads =
      options.threadStore ??
      new FileThreadStore({ home: resolveThreadHomeDir(this.homeDir) });

    this.currentModel = options.model ?? persisted?.model ?? defaultModel;
    this.currentEffort = options.effort ?? persisted?.effort ?? defaultEffort;

    this.tools = new ToolRegistry({ includeDefaults: false });
    this.tools.register(createWebSearchTool());
    this.tools.register(createWebFetchTool());
    this.tools.register(
      createMemoryTool({
        homeDir: this.homeDir,
        memoryLimit: this.memoryLimit,
        userLimit: this.userLimit,
      }),
    );
    if (this.history) {
      this.tools.register(createHistoryTool(this.history));
    }
    this.tools.register(
      createArtifactTool({
        onSend: async (artifact: ArtifactPayload) => {
          if (!this.activeArtifactSender) {
            throw new Error("No active artifact sender for this turn.");
          }
          await this.activeArtifactSender(artifact);
        },
      }),
    );
    this.tools.register(
      createReactTool({
        onReact: async (payload: ReactPayload) => {
          if (!this.activeReactSender) {
            return {
              ok: false,
              emoji: payload.emoji,
              error: "No active reaction handler for this turn.",
            };
          }
          return await this.activeReactSender(payload);
        },
      }),
    );

    this.engine = this.createAgentEngine(
      options.initialMessages,
      options.initialTurnCount,
    );
  }

  private createAgentEngine(
    initialMessages?: readonly ModelMessage[],
    initialTurnCount?: number,
  ): AgentEngine {
    let initialApiKey = "unconfigured";
    let initialBaseUrl = "https://localhost";
    let initialModel = this.currentModel;

    if (this.currentModel !== "dummy") {
      try {
        const resolved = resolveModelAndAuth(this.currentModel, {
          providerConfig: this.providerConfig,
          providerSettings: this.settings?.getSettings().providers,
        });
        initialModel = resolved.modelId;
        initialApiKey = resolved.apiKey;
        initialBaseUrl = resolved.baseUrl;
      } catch {
        // Deferred until turn execution or !model update.
      }
    }

    return new AgentEngine(
      {
        threadId: mainThreadId,
        workingDirectory: this.homeDir,
        model: initialModel,
        apiKey: initialApiKey,
        baseUrl: initialBaseUrl,
        tools: this.tools,
        reasoning: this.currentEffort,
        maxSteps: this.maxSteps,
        persist: true,
        checkpoint: false,
        home: resolveThreadHomeDir(this.homeDir),
        threadStore: this.threads,
        instructions: this.baseInstructions,
        hooks: {
          onAuthorizeTool: async () => ({ decision: "allow" }),
          onBeforeTurn: async () => {
            const snapshot = await readAllMemories(this.homeDir);
            return {
              injectedInstructions: formatMemoryInstructions(
                snapshot.soul,
                snapshot.user,
                snapshot.memory,
                this.userLimit,
                this.memoryLimit,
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
      initialMessages,
      initialTurnCount,
    );
  }

  get isBusy(): boolean {
    return this.running;
  }

  get model(): string {
    return this.currentModel;
  }

  get effort(): AgentReasoningLevel {
    return this.currentEffort;
  }

  get historyDb(): HistoryStore | undefined {
    return this.history;
  }

  get settingsDb(): SettingsStore | undefined {
    return this.settings;
  }

  getHomeDir(): string {
    return this.homeDir;
  }

  async setModel(model: string): Promise<ResolvedProviderCheck> {
    const resolved = resolveModelAndAuth(model, {
      providerConfig: this.providerConfig,
      providerSettings: this.settings?.getSettings().providers,
    });
    this.currentModel = resolved.modelId;
    await this.settings?.update({ model: resolved.modelId });
    return {
      model: resolved.modelId,
      provider: resolved.provider,
      baseUrl: resolved.baseUrl,
    };
  }

  async setEffort(effort: AgentReasoningLevel): Promise<void> {
    this.currentEffort = effort;
    await this.settings?.update({ effort });
  }

  async resetChat(): Promise<void> {
    if (this.running) {
      throw new Error("Cannot reset chat while agent loop is running.");
    }
    await this.threads.deleteThread(mainThreadId);
    await this.threads.createThread({
      id: mainThreadId,
      workingDirectory: this.homeDir,
      model: this.currentModel,
      reasoning: this.currentEffort,
    });
    this.engine = this.createAgentEngine([], 0);
  }

  async getContextInfo(): Promise<NedContextInfo> {
    const threadMeta = await this.threads.getThread(mainThreadId);
    let userMessages = 0;
    let assistantMessages = 0;
    let toolCalls = 0;

    for (const msg of this.engine.messages) {
      if (msg.role === "user") {
        userMessages++;
      } else if (msg.role === "assistant") {
        assistantMessages++;
        if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part.type === "tool-call") {
              toolCalls++;
            }
          }
        }
      }
    }

    const usage: StepTokenUsage = threadMeta?.usage ?? {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    };

    return {
      model: this.currentModel,
      effort: this.currentEffort,
      userMessages,
      assistantMessages,
      toolCalls,
      totalMessages: this.engine.messages.length,
      usage,
    };
  }

  getStatus(): NedEngineStatus {
    return {
      model: this.currentModel,
      effort: this.currentEffort,
      isBusy: this.running,
      turnCount: this.engine.currentTurn,
      historyCount: this.history?.count() ?? 0,
      homeDir: this.homeDir,
    };
  }

  abort(reason?: string): void {
    this.engine.abort(reason);
  }

  close(): void {
    this.history?.close();
  }

  async runTurn(
    userPrompt: string,
    callbacksOrOnMessage?:
      | ((text: string) => Promise<string | void> | string | void)
      | NedTurnCallbacks,
  ): Promise<NedTurnResult> {
    if (this.running) {
      throw new Error("Agent loop is already running.");
    }

    const callbacks: NedTurnCallbacks =
      typeof callbacksOrOnMessage === "function"
        ? { onMessage: callbacksOrOnMessage }
        : (callbacksOrOnMessage ?? {});

    const resolved = resolveModelAndAuth(this.currentModel, {
      providerConfig: this.providerConfig,
      providerSettings: this.settings?.getSettings().providers,
    });

    this.running = true;
    this.activeArtifactSender = callbacks.onArtifact;
    this.activeReactSender = callbacks.onReact;
    let assistantText = "";
    let pendingText = "";
    let finishReason: TurnFinishReason = "error";
    let usage: StepTokenUsage | undefined;
    let hadFatalError = false;
    const turnEntries: HistoryEntryInput[] = [
      {
        role: "user",
        content: userPrompt,
        discordMessageId: callbacks.userDiscordMessageId ?? null,
      },
    ];

    const flushPending = async (): Promise<void> => {
      if (!pendingText.trim()) {
        pendingText = "";
        return;
      }
      const chunk = pendingText;
      pendingText = "";
      let discordMessageId: string | null = null;
      if (callbacks.onMessage) {
        const sentId = await callbacks.onMessage(chunk);
        if (typeof sentId === "string" && sentId.trim()) {
          discordMessageId = sentId.trim();
        }
      }
      turnEntries.push({
        role: "assistant",
        content: chunk,
        discordMessageId,
      });
    };

    try {
      for await (const event of this.engine.runTurn({
        userPrompt,
        model: resolved.modelId,
        apiKey: resolved.apiKey,
        baseUrl: resolved.baseUrl,
        reasoning: this.currentEffort,
      })) {
        if (event.type === "tokenDelta") {
          assistantText += event.text;
          pendingText += event.text;
          continue;
        }

        await flushPending();

        if (event.type === "toolCallProposed") {
          turnEntries.push({
            role: "tool_call",
            content: JSON.stringify({
              call_id: event.callId,
              tool: event.toolName,
              parameters: event.parameters,
            }),
          });
        } else if (event.type === "toolExecutionFinished") {
          turnEntries.push({
            role: "tool_result",
            content: JSON.stringify({
              call_id: event.callId,
              tool: event.toolName,
              is_error: event.isError,
              result: event.result,
            }),
          });
        } else if (event.type === "error" && event.isFatal) {
          hadFatalError = true;
        } else if (event.type === "turnFinished") {
          finishReason = event.finishReason;
          usage = event.totalUsage;
        }
      }

      await flushPending();

      const turnCompleted =
        finishReason !== "error" &&
        finishReason !== "interrupted" &&
        finishReason !== "vetoed";

      let savedToHistory = false;
      if (
        this.history &&
        turnCompleted &&
        !hadFatalError &&
        turnEntries.length > 1
      ) {
        this.history.appendEntries(turnEntries);
        savedToHistory = true;
      }

      return {
        text: assistantText,
        finishReason,
        usage,
        savedToHistory,
      };
    } finally {
      this.activeArtifactSender = undefined;
      this.activeReactSender = undefined;
      this.running = false;
    }
  }
}

export async function createNedEngine(
  options: NedEngineOptions = {},
): Promise<NedEngine> {
  const homeDir = options.homeDir ?? resolveHomeDir();
  await ensureMemoryFiles(homeDir);

  const store = options.historyStore ?? (await createHistoryStore({ homeDir }));
  const settings =
    options.settingsStore ?? (await createSettingsStore({ homeDir }));
  const threads =
    options.threadStore ??
    new FileThreadStore({ home: resolveThreadHomeDir(homeDir) });

  const persisted = settings.getSettings();
  let existing = await threads.getThread(mainThreadId);
  if (!existing) {
    existing = await threads.createThread({
      id: mainThreadId,
      workingDirectory: homeDir,
      model: options.model ?? persisted.model,
      reasoning: options.effort ?? persisted.effort,
    });
  }

  const transcript = await threads.getTranscript(mainThreadId);
  const initialMessages = projectModelMessages(transcript);

  return new NedEngine({
    ...options,
    homeDir,
    historyStore: store,
    settingsStore: settings,
    threadStore: threads,
    initialMessages,
    initialTurnCount: existing.turnCount,
  });
}
