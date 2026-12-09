import {
  AgentEngine,
  type AgentReasoningLevel,
  CURRENT_TRANSCRIPT_VERSION,
  FileThreadStore,
  type ModelMessage,
  type StepTokenUsage,
  type ToolRegistry,
  type TurnFinishReason,
  projectModelMessages,
} from "@amaranthic/hernex";
import {
  defaultEffort,
  defaultMaxTasks,
  defaultMemoryCharLimit,
  defaultModel,
  defaultUserCharLimit,
  defaultWorkspaceMaxReadBytes,
  defaultWorkspaceMaxUploadBytes,
  defaultWorkspaceMaxWriteBytes,
  resolveHomeDir,
} from "../constants/index.ts";
import {
  createHistoryStore,
  type HistoryEntryInput,
  type HistorySource,
  type HistoryStore,
} from "../history/index.ts";
import {
  compactMessages,
  findModelContextLimit,
  logger,
} from "../utils/index.ts";
import { buildSystemPrompt, formatPreTurnContext } from "../prompts/index.ts";
import {
  createSettingsStore,
  type NedSettings,
  type SettingsStore,
} from "../settings/index.ts";
import type { TaskRecord, TaskStore } from "../tasks/index.ts";
import {
  type ArtifactSender,
  ensureMemoryFiles,
  type ReactSender,
  readAllMemories,
  type StatusController,
} from "../tools/index.ts";
import { WorkspaceService } from "../workspace/index.ts";
import { createNedToolRegistry } from "./NedToolRegistry.ts";
import type { PendingContextItem } from "./PendingContextInbox.ts";
import {
  type ProviderConfigMap,
  type ResolvedProvider,
  resolveModelAndAuth,
} from "./ProviderAuth.ts";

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
  readonly taskStore?: TaskStore;
  readonly workspaceService?: WorkspaceService;
  readonly getStatusController?: () => StatusController | undefined;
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

export interface PostToolContextDrain {
  readonly items: readonly PendingContextItem[];
  readonly additionalContext: string;
}

export interface SentMessageChunk {
  readonly id: string;
  readonly text: string;
}

export interface NedTurnCallbacks {
  readonly userDiscordMessageId?: string;
  readonly historySource?: HistorySource;
  readonly onMessage?: (
    text: string,
  ) =>
    | Promise<readonly SentMessageChunk[] | string | void>
    | readonly SentMessageChunk[]
    | string
    | void;
  readonly onArtifact?: ArtifactSender;
  readonly onReact?: ReactSender;
  readonly onToolStarted?: (callId: string) => void;
  readonly onToolFinished?: (callId: string) => void;
  readonly onDrainPostToolContext?: () => PostToolContextDrain | undefined;
}

export interface NedContextInfo {
  readonly model: string;
  readonly effort: AgentReasoningLevel;
  readonly turnCount: number;
  readonly isBusy: boolean;
  readonly userMessages: number;
  readonly assistantMessages: number;
  readonly toolCalls: number;
  readonly totalMessages: number;
  readonly historyCount: number;
  readonly activeTasks: number;
  readonly maxTasks: number;
  readonly soulChars: number;
  readonly userChars: number;
  readonly userLimit: number;
  readonly memoryChars: number;
  readonly memoryLimit: number;
  readonly homeDir: string;
  readonly maxArchiveBytes: number;
  readonly contextLimit: number | null;
  readonly estimatedContextTokens: number;
  readonly usage: StepTokenUsage;
}

export interface NedSystemInfo {
  readonly homeDir: string;
  readonly model: string;
  readonly effort: AgentReasoningLevel;
  readonly settings: NedSettings | null;
  readonly historyCount: number;
  readonly activeTasks: number;
  readonly maxTasks: number;
  readonly platform: string;
  readonly arch: string;
  readonly bunVersion: string;
  readonly pid: number;
  readonly uptimeSeconds: number;
  readonly rssBytes: number;
}

export interface NedTasksInfo {
  readonly tasks: readonly TaskRecord[];
  readonly maxTasks: number;
}

export interface TurnDispatcher {
  readonly isBusy: boolean;
  readonly model: string;
  readonly effort: AgentReasoningLevel;
  getHomeDir(): string;
  getStatus(): NedEngineStatus;
  getContextInfo(): Promise<NedContextInfo>;
  getSystemInfo(): NedSystemInfo;
  getTasksInfo(): NedTasksInfo;
  setModel(model: string): Promise<ResolvedProviderCheck>;
  setEffort(effort: AgentReasoningLevel): Promise<void>;
  resetChat(): Promise<void>;
  abort(reason?: string): void;
  runTurn(
    userPrompt: string,
    callbacksOrOnMessage?:
      | ((
          text: string,
        ) =>
          | Promise<readonly SentMessageChunk[] | string | void>
          | readonly SentMessageChunk[]
          | string
          | void)
      | NedTurnCallbacks,
  ): Promise<NedTurnResult>;
}

export const mainThreadId = "main";
const autoCompactThresholdRatio = 0.75;

export function resolveThreadHomeDir(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/thread`;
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
  private readonly taskStore: TaskStore | undefined;
  private readonly threads: FileThreadStore;
  private readonly workspace: WorkspaceService;
  private readonly tools: ToolRegistry;
  private currentModel: string;
  private currentEffort: AgentReasoningLevel;
  private lastStepTokens: number | undefined;
  private running = false;
  private activeTurnPromise: Promise<unknown> | undefined;
  private activeArtifactSender: ArtifactSender | undefined;
  private activeReactSender: ReactSender | undefined;
  private activePostToolDrainer:
    (() => PostToolContextDrain | undefined) | undefined;
  private pendingInjectedHistoryItems: readonly PendingContextItem[] = [];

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
    this.baseInstructions = options.baseInstructions ?? buildSystemPrompt();
    this.providerConfig = options.providerConfig;
    this.history = options.historyStore;
    this.taskStore = options.taskStore;
    this.threads =
      options.threadStore ??
      new FileThreadStore({ home: resolveThreadHomeDir(this.homeDir) });
    this.workspace =
      options.workspaceService ??
      new WorkspaceService({
        homeDir: this.homeDir,
        maxReadBytes:
          persisted?.workspace_max_read_bytes ?? defaultWorkspaceMaxReadBytes,
        maxWriteBytes:
          persisted?.workspace_max_write_bytes ?? defaultWorkspaceMaxWriteBytes,
      });

    this.currentModel = options.model ?? persisted?.model ?? defaultModel;
    this.currentEffort = options.effort ?? persisted?.effort ?? defaultEffort;

    this.tools = createNedToolRegistry({
      homeDir: this.homeDir,
      memoryLimit: this.memoryLimit,
      userLimit: this.userLimit,
      maxUploadBytes: persisted?.workspace_max_upload_bytes,
      minimumTaskIntervalMinutes: persisted?.task_minimum_interval_minutes,
      historyStore: this.history,
      taskStore: options.taskStore,
      workspaceService: this.workspace,
      getArtifactSender: () => this.activeArtifactSender,
      getReactSender: () => this.activeReactSender,
      getStatusController: options.getStatusController,
    });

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
          compatibleBaseUrl: this.settings?.getSettings().compatible_base_url,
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
              injectedInstructions: formatPreTurnContext(snapshot, {
                userLimit: this.userLimit,
                memoryLimit: this.memoryLimit,
              }),
            };
          },
          onPostTool: async () => {
            const drained = this.activePostToolDrainer?.();
            if (!drained || drained.items.length === 0) {
              return undefined;
            }
            this.pendingInjectedHistoryItems = drained.items;
            return {
              additionalContext: drained.additionalContext,
            };
          },
          onError: (context) => {
            logger.error(
              `Engine error (${context.origin}, turn ${context.turnIndex})`,
              context.error,
              { subsystem: "engine" },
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
      compatibleBaseUrl: this.settings?.getSettings().compatible_base_url,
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
    this.lastStepTokens = undefined;
  }

  private estimateMessagesTokens(
    messages: readonly ModelMessage[],
    extraText = "",
  ): number {
    let totalChars = extraText.length;
    for (const msg of messages) {
      totalChars += JSON.stringify(msg).length;
    }
    return Math.ceil(totalChars / 4);
  }

  private getCurrentContextTokens(extraText = ""): number {
    if (this.lastStepTokens !== undefined) {
      return this.lastStepTokens + Math.ceil(extraText.length / 4);
    }
    return this.estimateMessagesTokens(this.engine.messages, extraText);
  }

  private async maybeAutoCompact(
    userPrompt: string,
    resolved: ResolvedProvider,
  ): Promise<void> {
    if (this.engine.messages.length === 0) return;

    try {
      const contextLimit = await findModelContextLimit(resolved.modelId, {
        homeDir: this.homeDir,
      });
      if (!contextLimit) return;

      const estimatedTokens = this.getCurrentContextTokens(userPrompt);
      const thresholdTokens = Math.floor(
        contextLimit * autoCompactThresholdRatio,
      );
      if (estimatedTokens < thresholdTokens) return;

      logger.info(
        `Auto-compacting main thread (estimatedTokens=${estimatedTokens}, contextLimit=${contextLimit}, threshold=${thresholdTokens})`,
        { subsystem: "engine" },
      );

      const result = await compactMessages({
        model: resolved.modelId,
        apiKey: resolved.apiKey,
        baseUrl: resolved.baseUrl,
        messages: this.engine.messages,
      });

      if (!result.ok || !result.summary) {
        logger.warn(
          `Auto-compaction skipped: ${result.error ?? "empty summary"}`,
          { subsystem: "engine" },
        );
        return;
      }

      const seedUserPrompt = `<compacted-context>\n${result.summary}\n</compacted-context>`;
      const seedMessages: ModelMessage[] = [
        {
          role: "user",
          content: seedUserPrompt,
        },
        {
          role: "assistant",
          content:
            "Understood. I have the compacted conversation context and am ready to continue.",
        },
      ];

      await this.threads.deleteThread(mainThreadId);
      await this.threads.createThread({
        id: mainThreadId,
        workingDirectory: this.homeDir,
        model: this.currentModel,
        reasoning: this.currentEffort,
      });

      const baseTimestamp = Date.now();
      await this.threads.appendTranscript(mainThreadId, {
        version: CURRENT_TRANSCRIPT_VERSION,
        type: "turnStarted",
        turnIndex: 0,
        userPrompt: seedUserPrompt,
        timestamp: baseTimestamp,
      });
      for (let i = 0; i < seedMessages.length; i++) {
        await this.threads.appendTranscript(mainThreadId, {
          version: CURRENT_TRANSCRIPT_VERSION,
          type: "modelMessage",
          turnIndex: 0,
          message: seedMessages[i]!,
          timestamp: baseTimestamp + 1 + i,
        });
      }
      await this.threads.appendTranscript(mainThreadId, {
        version: CURRENT_TRANSCRIPT_VERSION,
        type: "turnFinished",
        turnIndex: 0,
        finishReason: "completed",
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        timestamp: baseTimestamp + seedMessages.length + 1,
      });

      this.engine = this.createAgentEngine(seedMessages, 1);
      this.lastStepTokens = undefined;

      logger.info(
        `Auto-compaction completed (summaryChars=${result.summary.length}, attempts=${result.attempts})`,
        { subsystem: "engine" },
      );
    } catch (err) {
      logger.warn(
        `Auto-compaction failed, continuing without compacting: ${err instanceof Error ? err.message : String(err)}`,
        { subsystem: "engine" },
      );
    }
  }

  async getContextInfo(): Promise<NedContextInfo> {
    const [threadMeta, memories, contextLimit] = await Promise.all([
      this.threads.getThread(mainThreadId),
      readAllMemories(this.homeDir),
      findModelContextLimit(this.currentModel, { homeDir: this.homeDir }).catch(
        () => null,
      ),
    ]);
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

    const persisted = this.settings?.getSettings();

    return {
      model: this.currentModel,
      effort: this.currentEffort,
      turnCount: this.engine.currentTurn,
      isBusy: this.running,
      userMessages,
      assistantMessages,
      toolCalls,
      totalMessages: this.engine.messages.length,
      historyCount: this.history?.count() ?? 0,
      activeTasks: this.taskStore?.list().length ?? 0,
      maxTasks:
        this.taskStore?.limit ?? persisted?.max_tasks ?? defaultMaxTasks,
      soulChars: memories.soul.length,
      userChars: memories.user.length,
      userLimit: this.userLimit,
      memoryChars: memories.memory.length,
      memoryLimit: this.memoryLimit,
      homeDir: this.homeDir,
      maxArchiveBytes:
        persisted?.workspace_max_upload_bytes ?? defaultWorkspaceMaxUploadBytes,
      contextLimit,
      estimatedContextTokens: this.getCurrentContextTokens(),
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

  getSystemInfo(): NedSystemInfo {
    const persisted = this.settings?.getSettings() ?? null;
    return {
      homeDir: this.homeDir,
      model: this.currentModel,
      effort: this.currentEffort,
      settings: persisted,
      historyCount: this.history?.count() ?? 0,
      activeTasks: this.taskStore?.list().length ?? 0,
      maxTasks:
        this.taskStore?.limit ?? persisted?.max_tasks ?? defaultMaxTasks,
      platform: process.platform,
      arch: process.arch,
      bunVersion: Bun.version,
      pid: process.pid,
      uptimeSeconds: process.uptime(),
      rssBytes: process.memoryUsage().rss,
    };
  }

  getTasksInfo(): NedTasksInfo {
    const persisted = this.settings?.getSettings();
    return {
      tasks: this.taskStore?.list() ?? [],
      maxTasks:
        this.taskStore?.limit ?? persisted?.max_tasks ?? defaultMaxTasks,
    };
  }

  abort(reason?: string): void {
    this.engine.abort(reason);
  }

  async waitForIdle(timeoutMs = 5000): Promise<void> {
    if (!this.running || !this.activeTurnPromise) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.activeTurnPromise.then(
          () => {},
          () => {},
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  close(): void {
    this.history?.close();
  }

  async runTurn(
    userPrompt: string,
    callbacksOrOnMessage?:
      | ((
          text: string,
        ) =>
          | Promise<readonly SentMessageChunk[] | string | void>
          | readonly SentMessageChunk[]
          | string
          | void)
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
      compatibleBaseUrl: this.settings?.getSettings().compatible_base_url,
    });

    this.running = true;
    this.activeArtifactSender = callbacks.onArtifact;
    this.activeReactSender = callbacks.onReact;
    this.activePostToolDrainer = callbacks.onDrainPostToolContext;
    this.pendingInjectedHistoryItems = [];
    const executeTurn = (async (): Promise<NedTurnResult> => {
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
          source: callbacks.historySource ?? "turn",
        },
      ];

      const flushPending = async (): Promise<void> => {
        if (!pendingText.trim()) {
          pendingText = "";
          return;
        }
        const chunk = pendingText;
        pendingText = "";
        if (callbacks.onMessage) {
          const sent = await callbacks.onMessage(chunk);
          if (Array.isArray(sent) && sent.length > 0) {
            for (const item of sent) {
              turnEntries.push({
                role: "assistant",
                content: item.text,
                discordMessageId: item.id,
              });
            }
            return;
          }
          if (typeof sent === "string" && sent.trim()) {
            turnEntries.push({
              role: "assistant",
              content: chunk,
              discordMessageId: sent.trim(),
            });
            return;
          }
        }
        turnEntries.push({
          role: "assistant",
          content: chunk,
          discordMessageId: null,
        });
      };

      try {
        await this.maybeAutoCompact(userPrompt, resolved);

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
            logger.info(`Tool proposed: ${event.toolName}`, {
              subsystem: "tool",
              callId: event.callId,
            });
            turnEntries.push({
              role: "tool_call",
              content: JSON.stringify({
                call_id: event.callId,
                tool: event.toolName,
                parameters: event.parameters,
              }),
            });
          } else if (event.type === "toolExecutionStarted") {
            logger.info(`Tool started: ${event.toolName}`, {
              subsystem: "tool",
              callId: event.callId,
            });
            callbacks.onToolStarted?.(event.callId);
          } else if (event.type === "toolExecutionFinished") {
            logger.info(`Tool finished: ${event.toolName}`, {
              subsystem: "tool",
              callId: event.callId,
              durationMs: event.durationMs,
              isError: event.isError,
            });
            turnEntries.push({
              role: "tool_result",
              content: JSON.stringify({
                call_id: event.callId,
                tool: event.toolName,
                is_error: event.isError,
                result: event.result,
              }),
            });
            if (this.pendingInjectedHistoryItems.length > 0) {
              for (const item of this.pendingInjectedHistoryItems) {
                turnEntries.push({
                  role: "user",
                  content:
                    item.kind === "owner_reaction"
                      ? `[Reaction ${item.emoji ?? ""}] ${item.text}`
                      : item.text,
                  discordMessageId: item.messageId,
                  source: "tool_context",
                });
              }
              this.pendingInjectedHistoryItems = [];
            }
            callbacks.onToolFinished?.(event.callId);
          } else if (event.type === "stepFinished" && event.usage) {
            const stepTokens =
              event.usage.promptTokens + event.usage.completionTokens ||
              event.usage.totalTokens;
            if (stepTokens > 0) {
              this.lastStepTokens = stepTokens;
            }
          } else if (event.type === "error" && event.isFatal) {
            logger.error(`Fatal engine event (${event.origin})`, event.error, {
              subsystem: "engine",
            });
            hadFatalError = true;
          } else if (event.type === "turnFinished") {
            finishReason = event.finishReason;
            usage = event.totalUsage;
            logger.info(`Turn finished (${event.finishReason})`, {
              subsystem: "engine",
              totalTokens: event.totalUsage?.totalTokens,
            });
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
        this.activePostToolDrainer = undefined;
        this.pendingInjectedHistoryItems = [];
        this.activeTurnPromise = undefined;
        this.running = false;
      }
    })();
    this.activeTurnPromise = executeTurn;
    return await executeTurn;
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
  const persisted = settings.getSettings();
  const workspace =
    options.workspaceService ??
    new WorkspaceService({
      homeDir,
      maxReadBytes: persisted.workspace_max_read_bytes,
      maxWriteBytes: persisted.workspace_max_write_bytes,
    });
  await workspace.ensureInitialized();

  const threads =
    options.threadStore ??
    new FileThreadStore({ home: resolveThreadHomeDir(homeDir) });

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
    workspaceService: workspace,
    initialMessages,
    initialTurnCount: existing.turnCount,
  });
}
