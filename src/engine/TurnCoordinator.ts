import type { AgentReasoningLevel } from "@amaranthic/hernex";
import type { NedWorkersInfo, TurnOutput } from "../contracts/index.ts";
import type { HistorySource } from "../history/index.ts";
import { logger } from "../utils/index.ts";
import { formatInjectedContextXml } from "../prompts/index.ts";
import type {
  NedContextInfo,
  NedEngineStatus,
  NedSystemInfo,
  NedTasksInfo,
  NedTurnOptions,
  NedTurnResult,
  ResolvedProviderCheck,
  TurnDispatcher,
} from "./NedEngine.ts";
import {
  PendingContextInbox,
  type PendingContextItem,
} from "./PendingContextInbox.ts";

export type TurnTrigger = "owner_message" | "scheduled_task" | "worker_event";

export type TurnPhase =
  | "idle"
  | "model_streaming_or_thinking"
  | "tool_executing"
  | "finishing"
  | "shutting_down";

export interface TurnCoordinatorOptions {
  readonly engine: TurnDispatcher;
  readonly maxMessageChars?: number;
  readonly maxPendingItems?: number;
  readonly maxPendingChars?: number;
}

export interface SubmitContextOutcome {
  readonly action: "started" | "injected" | "ignored" | "rejected";
  readonly reason?: string;
  readonly result?: NedTurnResult;
}

export class TurnCoordinator implements TurnDispatcher {
  private readonly engine: TurnDispatcher;
  private readonly inbox: PendingContextInbox;
  private readonly idleListeners = new Set<() => void>();
  private readonly busyListeners = new Set<(busy: boolean) => void>();
  private currentPhase: TurnPhase = "idle";
  private currentTrigger: TurnTrigger | null = null;
  private currentTurnId: string | null = null;
  private currentToolCallId: string | null = null;
  private activeRunPromise: Promise<NedTurnResult> | null = null;
  private ownerInterruptSeq = 0;
  private pendingOwnerInterrupts = 0;
  private shuttingDown = false;

  constructor(options: TurnCoordinatorOptions) {
    this.engine = options.engine;
    this.inbox = new PendingContextInbox({
      maxMessageChars: options.maxMessageChars,
      maxItems: options.maxPendingItems,
      maxTotalChars: options.maxPendingChars,
    });
  }

  get isBusy(): boolean {
    return this.currentPhase !== "idle";
  }

  get phase(): TurnPhase {
    return this.currentPhase;
  }

  get trigger(): TurnTrigger | null {
    return this.currentTrigger;
  }

  get activeTurnId(): string | null {
    return this.currentTurnId;
  }

  get activeToolCallId(): string | null {
    return this.currentToolCallId;
  }

  get model(): string {
    return this.engine.model;
  }

  get mediaModel(): string {
    return this.engine.mediaModel;
  }

  get automodModel(): string {
    return this.engine.automodModel ?? "";
  }

  get effort(): AgentReasoningLevel {
    return this.engine.effort;
  }

  getHomeDir(): string {
    return this.engine.getHomeDir();
  }

  getStatus(): NedEngineStatus {
    return this.engine.getStatus();
  }

  getContextInfo(): Promise<NedContextInfo> {
    return this.engine.getContextInfo();
  }

  getSystemInfo(): NedSystemInfo {
    return this.engine.getSystemInfo();
  }

  getTasksInfo(): NedTasksInfo {
    return this.engine.getTasksInfo();
  }

  getWorkersInfo(): NedWorkersInfo {
    return this.engine.getWorkersInfo();
  }

  async stopWorkers(): Promise<number> {
    if (!this.engine.stopWorkers) return 0;
    return await this.engine.stopWorkers();
  }

  onIdle(listener: () => void): () => void {
    this.idleListeners.add(listener);
    return () => {
      this.idleListeners.delete(listener);
    };
  }

  onBusyChange(listener: (busy: boolean) => void): () => void {
    this.busyListeners.add(listener);
    return () => {
      this.busyListeners.delete(listener);
    };
  }

  private notifyBusyChange(busy: boolean): void {
    for (const listener of [...this.busyListeners]) {
      try {
        listener(busy);
      } catch (err) {
        logger.error("TurnCoordinator onBusyChange listener failed", err, {
          subsystem: "engine",
        });
      }
    }
  }

  submitBackgroundContext(input: {
    readonly messageRef: string;
    readonly text: string;
    readonly dedupKey: string;
  }): boolean {
    if (this.shuttingDown || this.currentPhase !== "tool_executing") {
      return false;
    }
    const submitted = this.inbox.submit({
      messageRef: input.messageRef,
      text: input.text,
      dedupKey: input.dedupKey,
      source: "worker_event",
    });
    return submitted.accepted;
  }

  async setModel(model: string): Promise<ResolvedProviderCheck> {
    if (this.isBusy) {
      throw new Error("Cannot change model while a turn is running.");
    }
    return await this.engine.setModel(model);
  }

  async setMediaModel(model: string): Promise<ResolvedProviderCheck> {
    if (this.isBusy) {
      throw new Error("Cannot change media model while a turn is running.");
    }
    return await this.engine.setMediaModel(model);
  }

  async setAutomodModel(model: string): Promise<ResolvedProviderCheck> {
    if (this.isBusy) {
      throw new Error("Cannot change automod model while a turn is running.");
    }
    if (!this.engine.setAutomodModel) {
      throw new Error("Automod model configuration is unavailable.");
    }
    return await this.engine.setAutomodModel(model);
  }

  async setEffort(effort: AgentReasoningLevel): Promise<void> {
    if (this.isBusy) {
      throw new Error("Cannot change effort while a turn is running.");
    }
    await this.engine.setEffort(effort);
  }

  async resetChat(): Promise<void> {
    if (this.isBusy) {
      throw new Error("Cannot reset chat while a turn is running.");
    }
    await this.engine.resetChat();
  }

  abort(reason?: string): void {
    this.engine.abort(reason);
  }

  markShuttingDown(reason = "Application shutting down."): void {
    this.shuttingDown = true;
    if (this.currentPhase === "idle") {
      this.currentPhase = "shutting_down";
    }
    this.inbox.clear();
    this.engine.abort(reason);
  }

  canAcceptOwnerInput(): boolean {
    return !this.shuttingDown && this.currentPhase !== "shutting_down";
  }

  async runTurn(
    userPrompt: string,
    options: NedTurnOptions,
    trigger: TurnTrigger = "owner_message",
    historySource: HistorySource = "turn",
  ): Promise<NedTurnResult> {
    if (this.shuttingDown || this.currentPhase === "shutting_down") {
      throw new Error("Application is shutting down.");
    }
    if (this.currentPhase !== "idle") {
      throw new Error("Agent loop is already running.");
    }

    // Acquire turn lock synchronously before any await.
    this.currentPhase = "model_streaming_or_thinking";
    this.currentTrigger = trigger;
    this.currentTurnId = crypto.randomUUID();
    this.currentToolCallId = null;
    this.notifyBusyChange(true);

    const wiredOptions: NedTurnOptions = {
      ...options,
      historySource,
      onToolStarted: (callId) => {
        if (!this.shuttingDown) {
          this.currentPhase = "tool_executing";
          this.currentToolCallId = callId;
          this.inbox.openWindow(callId);
        }
        options.onToolStarted?.(callId);
      },
      onDrainPostToolContext: () => {
        const items = this.inbox.drainAndClose();
        if (items.length === 0) {
          return undefined;
        }
        return {
          items,
          additionalContext: formatInjectedContextXml(items),
        };
      },
      onToolFinished: (callId) => {
        if (this.inbox.isWindowOpen && this.inbox.currentCallId === callId) {
          this.inbox.clear();
        }
        this.currentToolCallId = null;
        if (!this.shuttingDown && this.currentPhase === "tool_executing") {
          this.currentPhase = "model_streaming_or_thinking";
        }
        options.onToolFinished?.(callId);
      },
    };

    let settled = false;
    const runPromise = (async () => {
      try {
        const result = await this.engine.runTurn(userPrompt, wiredOptions);
        this.currentPhase = this.shuttingDown ? "shutting_down" : "finishing";
        return result;
      } finally {
        settled = true;
        this.activeRunPromise = null;
        this.inbox.clear();
        this.currentToolCallId = null;
        this.currentTrigger = null;
        this.currentTurnId = null;
        this.currentPhase = this.shuttingDown ? "shutting_down" : "idle";
        if (!this.shuttingDown && this.pendingOwnerInterrupts === 0) {
          this.notifyBusyChange(false);
          for (const listener of [...this.idleListeners]) {
            try {
              listener();
            } catch (err) {
              logger.error("TurnCoordinator onIdle listener failed", err, {
                subsystem: "engine",
              });
            }
          }
        }
      }
    })();

    if (!settled) {
      this.activeRunPromise = runPromise;
    }
    return await runPromise;
  }

  async submitOwnerMessage(options: {
    readonly prompt: string;
    readonly messageRef: string;
    readonly output: TurnOutput;
  }): Promise<SubmitContextOutcome> {
    if (this.shuttingDown || this.currentPhase === "shutting_down") {
      return { action: "ignored", reason: "shutting_down" };
    }

    if (this.currentPhase !== "idle") {
      const seq = ++this.ownerInterruptSeq;
      this.pendingOwnerInterrupts += 1;
      try {
        while (
          this.phase !== "idle" &&
          !this.shuttingDown &&
          this.activeRunPromise
        ) {
          this.engine.abort("Interrupted by new owner message.");
          await this.activeRunPromise.catch(() => {});
        }
        if (this.shuttingDown || this.phase === "shutting_down") {
          return { action: "ignored", reason: "shutting_down" };
        }
        if (seq !== this.ownerInterruptSeq) {
          return { action: "ignored", reason: "superseded" };
        }
      } finally {
        this.pendingOwnerInterrupts -= 1;
      }
    }

    const result = await this.runTurn(
      options.prompt,
      {
        output: options.output,
        messageRef: options.messageRef,
      },
      "owner_message",
      "turn",
    );
    return { action: "started", result };
  }
}

export type { PendingContextItem };
