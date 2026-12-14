import { createHash } from "node:crypto";
import {
  AgentEngine,
  type AgentReasoningLevel,
  FileThreadStore,
  type ModelMessage,
  type StepTokenUsage,
  type ToolRegistry,
  type TurnFinishReason,
  projectModelMessages,
} from "@amaranthic/hernex";
import {
  ApprovalStore,
  Automod,
  type ResolvedAutomodProvider,
  TrustGate,
  type TrustGateSnapshot,
} from "../automod/index.ts";
import {
  defaultAutomodModel,
  defaultEffort,
  defaultMaxActiveWorkers,
  defaultMaxTasks,
  defaultMaxWorkers,
  defaultMediaModel,
  defaultMemoryCharLimit,
  defaultModel,
  defaultUserCharLimit,
  defaultWorkspaceMaxReadBytes,
  defaultWorkspaceMaxUploadBytes,
  defaultWorkspaceMaxWriteBytes,
  resolveHomeDir,
} from "../constants/index.ts";
import type {
  NedWorkersInfo,
  TrustMessageEntry,
  TurnOutput,
  WorkerControl,
} from "../contracts/index.ts";
import {
  createHistoryStore,
  type HistoryEntryInput,
  type HistorySource,
  type HistoryStore,
} from "../history/index.ts";
import { McpManager } from "../mcp/index.ts";
import {
  BrowserManager,
  createBrowserManager,
  estimateMessagesTokens,
  findModelContextLimit,
  logger,
  maybeCompactThread,
  type WebSearchAccess,
} from "../utils/index.ts";
import { buildSystemPrompt, formatPreTurnContext } from "../prompts/index.ts";
import {
  createSettingsStore,
  type NedSettings,
  type SettingsStore,
} from "../settings/index.ts";
import type { TaskRecord, TaskStore } from "../tasks/index.ts";
import {
  ensureMemoryFiles,
  ensureUserSkillsDir,
  listSkillSummaries,
  readAllMemories,
  type ResolvedMediaProvider,
} from "../tools/index.ts";
import { WorkspaceService } from "../workspace/index.ts";
import {
  createNedToolRegistry,
  type NedToolProvider,
} from "./NedToolRegistry.ts";
import type { PendingContextItem } from "./PendingContextInbox.ts";
import {
  type ProviderConfigMap,
  type ResolvedProvider,
  resolveModelAndAuth,
} from "./ProviderAuth.ts";

export interface NedEngineOptions {
  readonly homeDir?: string;
  readonly model?: string;
  readonly mediaModel?: string;
  readonly automodModel?: string;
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
  readonly workerControl?: WorkerControl;
  readonly workspaceService?: WorkspaceService;
  readonly mcpManager?: McpManager;
  readonly browserManager?: BrowserManager;
  readonly approvalStore?: ApprovalStore;
  readonly automod?: Automod;
  readonly webSearchAccess?: WebSearchAccess;
  readonly extraToolProviders?: readonly NedToolProvider[];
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
  readonly finishReason: TurnFinishReason;
  readonly usage: StepTokenUsage | undefined;
  readonly savedToHistory: boolean;
}

export interface PostToolContextDrain {
  readonly items: readonly PendingContextItem[];
  readonly additionalContext: string;
}

export interface NedTurnOptions {
  readonly output: TurnOutput;
  readonly messageRef?: string;
  readonly historySource?: HistorySource;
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
  readonly mediaModel: string;
  readonly automodModel?: string;
  readonly effort: AgentReasoningLevel;
  getHomeDir(): string;
  getStatus(): NedEngineStatus;
  getContextInfo(): Promise<NedContextInfo>;
  getSystemInfo(): NedSystemInfo;
  getTasksInfo(): NedTasksInfo;
  getWorkersInfo(): NedWorkersInfo;
  stopWorkers?(): Promise<number>;
  setModel(model: string): Promise<ResolvedProviderCheck>;
  setMediaModel(model: string): Promise<ResolvedProviderCheck>;
  setAutomodModel?(model: string): Promise<ResolvedProviderCheck>;
  setEffort(effort: AgentReasoningLevel): Promise<void>;
  resetChat(): Promise<void>;
  abort(reason?: string): void;
  runTurn(userPrompt: string, options: NedTurnOptions): Promise<NedTurnResult>;
}

export const mainThreadId = "main";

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
  private readonly workerControl: WorkerControl | undefined;
  private readonly threads: FileThreadStore;
  private readonly workspace: WorkspaceService;
  private readonly mcpManager: McpManager;
  private readonly browserManager: BrowserManager;
  private readonly approvalStore: ApprovalStore;
  private readonly automod: Automod;
  private readonly trustGate: TrustGate;
  private readonly tools: ToolRegistry;
  private currentModel: string;
  private currentMediaModel: string;
  private currentAutomodModel: string;
  private currentEffort: AgentReasoningLevel;
  private lastStepTokens: number | undefined;
  private running = false;
  private activeTurnPromise: Promise<unknown> | undefined;
  private activeOutput: TurnOutput | undefined;
  private activePostToolDrainer:
    (() => PostToolContextDrain | undefined) | undefined;
  private pendingInjectedHistoryItems: readonly PendingContextItem[] = [];
  private activeTurnOrigin: "turn" | "task" | "worker" = "turn";
  private activeTurnUserPrompt: string | undefined;
  private activeTurnMessageRef: string | undefined;
  private activeTurnStartedAtUtc: string | undefined;
  private activeLatestAssistantText: string | undefined;
  private activeAbortReason: string | null = null;
  private activeTurnAbortController: AbortController | null = null;
  private closed = false;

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
    this.workerControl = options.workerControl;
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
    this.currentMediaModel =
      options.mediaModel ?? persisted?.media_model ?? defaultMediaModel;
    this.currentAutomodModel =
      options.automodModel ?? persisted?.automod_model ?? defaultAutomodModel;
    this.currentEffort = options.effort ?? persisted?.effort ?? defaultEffort;

    this.mcpManager =
      options.mcpManager ?? new McpManager({ homeDir: this.homeDir });
    this.browserManager =
      options.browserManager ?? createBrowserManager({ homeDir: this.homeDir });
    this.approvalStore =
      options.approvalStore ?? new ApprovalStore(this.homeDir);
    this.automod =
      options.automod ??
      new Automod({
        resolveProvider: () => this.resolveAutomodProvider(),
      });
    this.trustGate = new TrustGate({
      scope: mainThreadId,
      mcpManager: this.mcpManager,
      approvalStore: this.approvalStore,
      automod: this.automod,
      getSnapshot: () => this.getTrustGateSnapshot(),
    });

    this.tools = createNedToolRegistry(
      {
        homeDir: this.homeDir,
        memoryLimit: this.memoryLimit,
        userLimit: this.userLimit,
        maxReadBytes: persisted?.workspace_max_read_bytes,
        maxUploadBytes: persisted?.workspace_max_upload_bytes,
        minimumTaskIntervalMinutes: persisted?.task_minimum_interval_minutes,
        historyStore: this.history,
        taskStore: options.taskStore,
        workerControl: options.workerControl,
        mcpManager: this.mcpManager,
        browserEnabled: persisted?.browser_use ?? false,
        browserManager: this.browserManager,
        trustGate: this.trustGate,
        webSearchAccess: options.webSearchAccess,
        workspaceService: this.workspace,
        resolveMediaProvider: () => this.resolveMediaProvider(),
        getActiveOutput: () => this.activeOutput,
      },
      options.extraToolProviders,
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
            const [snapshot, skills] = await Promise.all([
              readAllMemories(this.homeDir),
              listSkillSummaries({ homeDir: this.homeDir }).catch(() => []),
            ]);
            return {
              injectedInstructions: formatPreTurnContext(
                snapshot,
                {
                  userLimit: this.userLimit,
                  memoryLimit: this.memoryLimit,
                },
                skills,
              ),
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
            if (this.isExpectedAbort(context.error)) {
              logger.info(
                `Engine turn interrupted (${context.origin}, turn ${context.turnIndex}): ${this.activeAbortReason ?? (context.error instanceof Error ? context.error.message : String(context.error))}`,
                { subsystem: "engine" },
              );
              return;
            }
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

  get mediaModel(): string {
    return this.currentMediaModel;
  }

  get automodModel(): string {
    return this.currentAutomodModel;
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
    this.currentModel = resolved.configuredModelId;
    await this.settings?.update({ model: resolved.configuredModelId });
    return {
      model: resolved.configuredModelId,
      provider: resolved.provider,
      baseUrl: resolved.baseUrl,
    };
  }

  async setMediaModel(model: string): Promise<ResolvedProviderCheck> {
    const resolved = resolveModelAndAuth(model, {
      providerConfig: this.providerConfig,
      compatibleBaseUrl: this.settings?.getSettings().compatible_base_url,
    });
    this.currentMediaModel = resolved.modelId;
    await this.settings?.update({ media_model: resolved.modelId });
    return {
      model: resolved.modelId,
      provider: resolved.provider,
      baseUrl: resolved.baseUrl,
    };
  }

  private resolveMediaProvider(): ResolvedMediaProvider {
    if (this.currentMediaModel === defaultMediaModel) {
      return {
        modelId: defaultMediaModel,
        apiKey: "",
        baseUrl: "",
      };
    }
    const resolved = resolveModelAndAuth(this.currentMediaModel, {
      providerConfig: this.providerConfig,
      compatibleBaseUrl: this.settings?.getSettings().compatible_base_url,
    });
    return {
      modelId: resolved.modelId,
      apiKey: resolved.apiKey,
      baseUrl: resolved.baseUrl,
    };
  }

  async setAutomodModel(model: string): Promise<ResolvedProviderCheck> {
    const resolved = resolveModelAndAuth(model, {
      providerConfig: this.providerConfig,
      compatibleBaseUrl: this.settings?.getSettings().compatible_base_url,
    });
    this.currentAutomodModel = resolved.modelId;
    await this.settings?.update({ automod_model: resolved.modelId });
    return {
      model: resolved.modelId,
      provider: resolved.provider,
      baseUrl: resolved.baseUrl,
    };
  }

  private resolveAutomodProvider(): ResolvedAutomodProvider {
    if (this.currentAutomodModel === defaultAutomodModel) {
      return {
        modelId: defaultAutomodModel,
        apiKey: "",
        baseUrl: "",
      };
    }
    const resolved = resolveModelAndAuth(this.currentAutomodModel, {
      providerConfig: this.providerConfig,
      compatibleBaseUrl: this.settings?.getSettings().compatible_base_url,
    });
    return {
      modelId: resolved.modelId,
      apiKey: resolved.apiKey,
      baseUrl: resolved.baseUrl,
    };
  }

  getTrustGateSnapshot(): TrustGateSnapshot {
    const ownerMessages: TrustMessageEntry[] = [];
    let lastAssistantText: string | undefined;

    const authMinId = this.history?.getAuthResetMinId() ?? 0;
    const rows = (this.history?.readRange({ limit: 80 }) ?? []).filter(
      (row) => row.id > authMinId,
    );
    for (const row of rows) {
      if (row.role === "assistant" && row.content.trim()) {
        lastAssistantText = row.content;
        continue;
      }
      if (
        row.role === "user" &&
        (row.source === "turn" || row.source === "tool_context") &&
        row.content.trim()
      ) {
        const key = row.message_ref
          ? `ref:${row.message_ref}`
          : `hist:${row.id}`;
        ownerMessages.push({
          key,
          at: row.created_at,
          text: row.content,
          ...(lastAssistantText ? { replyTo: lastAssistantText } : {}),
          isCurrentTurn: false,
        });
      }
    }

    if (this.running) {
      if (
        this.activeTurnOrigin === "turn" &&
        this.activeTurnUserPrompt?.trim()
      ) {
        const at = this.activeTurnStartedAtUtc ?? new Date().toISOString();
        const key = this.activeTurnMessageRef
          ? `ref:${this.activeTurnMessageRef}`
          : `live:${createHash("sha256").update(`${at}\n${this.activeTurnUserPrompt}`).digest("hex").slice(0, 16)}`;
        ownerMessages.push({
          key,
          at,
          text: this.activeTurnUserPrompt,
          ...(lastAssistantText ? { replyTo: lastAssistantText } : {}),
          isCurrentTurn: true,
        });
      }

      for (const item of this.pendingInjectedHistoryItems) {
        if (item.source === "owner_message" && item.text.trim()) {
          const replyTo = this.activeLatestAssistantText ?? lastAssistantText;
          ownerMessages.push({
            key: `ref:${item.messageRef}`,
            at: item.receivedAtUtc,
            text: item.text,
            ...(replyTo ? { replyTo } : {}),
            isCurrentTurn: true,
          });
        }
      }
    }

    const dedupedByKey = new Map<string, TrustMessageEntry>();
    for (const entry of ownerMessages) {
      dedupedByKey.delete(entry.key);
      dedupedByKey.set(entry.key, entry);
    }

    return {
      capturedAtUtc: new Date().toISOString(),
      originSource: this.running ? this.activeTurnOrigin : "turn",
      ownerMessages: Array.from(dedupedByKey.values()).slice(-20),
      ...((this.activeLatestAssistantText ?? lastAssistantText)
        ? {
            latestAssistantProposal:
              this.activeLatestAssistantText ?? lastAssistantText,
          }
        : {}),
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
    await this.approvalStore.clearScope(mainThreadId);
    this.history?.markAuthResetBoundary();
    await this.threads.createThread({
      id: mainThreadId,
      workingDirectory: this.homeDir,
      model: this.currentModel,
      reasoning: this.currentEffort,
    });
    this.engine = this.createAgentEngine([], 0);
    this.lastStepTokens = undefined;
  }

  private getCurrentContextTokens(extraText = ""): number {
    if (this.lastStepTokens !== undefined) {
      return this.lastStepTokens + Math.ceil(extraText.length / 4);
    }
    return estimateMessagesTokens(this.engine.messages, extraText);
  }

  private async maybeAutoCompact(
    userPrompt: string,
    resolved: ResolvedProvider,
    abortSignal: AbortSignal,
  ): Promise<void> {
    const outcome = await maybeCompactThread({
      homeDir: this.homeDir,
      threadStore: this.threads,
      threadId: mainThreadId,
      messages: this.engine.messages,
      lastStepTokens: this.lastStepTokens,
      model: resolved.modelId,
      contextModel: resolved.configuredModelId,
      apiKey: resolved.apiKey,
      baseUrl: resolved.baseUrl,
      reasoning: this.currentEffort,
      userPrompt,
      abortSignal,
    });
    if (!abortSignal.aborted && outcome.compacted && outcome.seedMessages) {
      this.engine = this.createAgentEngine(outcome.seedMessages, 1);
      this.lastStepTokens = undefined;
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

  getWorkersInfo(): NedWorkersInfo {
    const persisted = this.settings?.getSettings();
    return {
      workers: this.workerControl?.list() ?? [],
      maxWorkers:
        this.workerControl?.maxWorkers ??
        persisted?.max_workers ??
        defaultMaxWorkers,
      maxActiveWorkers:
        this.workerControl?.maxActiveWorkers ??
        persisted?.max_active_workers ??
        defaultMaxActiveWorkers,
    };
  }

  async stopWorkers(): Promise<number> {
    if (!this.workerControl) return 0;
    const running = this.workerControl
      .list()
      .filter((worker) => worker.status === "running");
    if (running.length === 0) return 0;
    await Promise.allSettled(
      running.map((worker) => this.workerControl!.stop(worker.id)),
    );
    return running.length;
  }

  private isExpectedAbort(err: unknown): boolean {
    return (
      this.activeAbortReason !== null ||
      (err instanceof Error && err.name === "AbortError")
    );
  }

  abort(reason?: string): void {
    if (this.running) {
      this.activeAbortReason = reason ?? "Turn aborted.";
    }
    this.activeTurnAbortController?.abort(reason);
    this.engine.abort(reason);
  }

  async waitForIdle(timeoutMs = 5000): Promise<boolean> {
    if (!this.running || !this.activeTurnPromise) return true;
    const pending = this.activeTurnPromise.then(
      () => true,
      () => true,
    );
    if (timeoutMs <= 0) {
      return await pending;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    void this.browserManager.terminateSession("Ned engine closing.");
    this.history?.close();
  }

  async runTurn(
    userPrompt: string,
    options: NedTurnOptions,
  ): Promise<NedTurnResult> {
    if (this.running) {
      throw new Error("Agent loop is already running.");
    }

    const resolved = resolveModelAndAuth(this.currentModel, {
      providerConfig: this.providerConfig,
      compatibleBaseUrl: this.settings?.getSettings().compatible_base_url,
    });

    const turnAbortController = new AbortController();
    this.running = true;
    this.activeAbortReason = null;
    this.activeTurnAbortController = turnAbortController;
    this.activeOutput = options.output;
    this.activePostToolDrainer = options.onDrainPostToolContext;
    this.pendingInjectedHistoryItems = [];
    this.activeTurnOrigin =
      options.historySource === "task"
        ? "task"
        : options.historySource === "worker"
          ? "worker"
          : "turn";
    this.activeTurnUserPrompt = userPrompt;
    this.activeTurnMessageRef = options.messageRef;
    this.activeTurnStartedAtUtc = new Date().toISOString();
    this.activeLatestAssistantText = undefined;
    const executeTurn = (async (): Promise<NedTurnResult> => {
      let pendingText = "";
      let finishReason: TurnFinishReason = "error";
      let usage: StepTokenUsage | undefined;
      let hadFatalError = false;
      const turnEntries: HistoryEntryInput[] = [
        {
          role: "user",
          content: userPrompt,
          messageRef: options.messageRef ?? null,
          source: options.historySource ?? "turn",
        },
      ];

      const flushPending = async (): Promise<void> => {
        if (!pendingText.trim()) {
          pendingText = "";
          return;
        }
        const chunk = pendingText;
        pendingText = "";
        if (chunk.trim()) {
          this.activeLatestAssistantText = chunk.trim();
        }
        const sent = await options.output.sendText(chunk);
        if (sent.length > 0) {
          for (const item of sent) {
            turnEntries.push({
              role: "assistant",
              content: item.text,
              messageRef: item.ref,
            });
          }
          return;
        }
        turnEntries.push({
          role: "assistant",
          content: chunk,
          messageRef: null,
        });
      };

      try {
        await this.maybeAutoCompact(
          userPrompt,
          resolved,
          turnAbortController.signal,
        );

        if (turnAbortController.signal.aborted) {
          finishReason = "interrupted";
          logger.info(
            `Turn aborted before engine loop: ${this.activeAbortReason ?? "Turn aborted."}`,
            { subsystem: "engine" },
          );
          return {
            finishReason,
            usage: undefined,
            savedToHistory: false,
          };
        }

        for await (const event of this.engine.runTurn({
          userPrompt,
          model: resolved.modelId,
          apiKey: resolved.apiKey,
          baseUrl: resolved.baseUrl,
          reasoning: this.currentEffort,
        })) {
          if (event.type === "tokenDelta") {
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
            options.onToolStarted?.(event.callId);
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
                  content: item.text,
                  messageRef: item.messageRef,
                  source:
                    item.source === "worker_event" ? "worker" : "tool_context",
                });
              }
              this.pendingInjectedHistoryItems = [];
            }
            options.onToolFinished?.(event.callId);
          } else if (event.type === "stepFinished" && event.usage) {
            const stepTokens =
              event.usage.promptTokens + event.usage.completionTokens ||
              event.usage.totalTokens;
            if (stepTokens > 0) {
              this.lastStepTokens = stepTokens;
            }
          } else if (event.type === "error" && event.isFatal) {
            if (this.isExpectedAbort(event.error)) {
              logger.info(
                `Engine turn aborted (${event.origin}): ${this.activeAbortReason ?? (event.error instanceof Error ? event.error.message : String(event.error))}`,
                { subsystem: "engine" },
              );
            } else {
              logger.error(
                `Fatal engine event (${event.origin})`,
                event.error,
                {
                  subsystem: "engine",
                },
              );
              hadFatalError = true;
            }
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
          !this.closed &&
          turnCompleted &&
          !hadFatalError &&
          turnEntries.length > 1
        ) {
          this.history.appendEntries(turnEntries);
          savedToHistory = true;
        }

        return {
          finishReason,
          usage,
          savedToHistory,
        };
      } finally {
        this.activeOutput = undefined;
        this.activePostToolDrainer = undefined;
        this.pendingInjectedHistoryItems = [];
        this.activeTurnOrigin = "turn";
        this.activeTurnUserPrompt = undefined;
        this.activeTurnMessageRef = undefined;
        this.activeTurnStartedAtUtc = undefined;
        this.activeLatestAssistantText = undefined;
        this.activeTurnPromise = undefined;
        this.activeAbortReason = null;
        this.activeTurnAbortController = null;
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
  await ensureUserSkillsDir(homeDir);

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
