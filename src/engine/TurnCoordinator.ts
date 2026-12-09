import type { AgentReasoningLevel } from "@amaranthic/hernex";
import type { HistorySource } from "../history/index.ts";
import { logger } from "../utils/index.ts";
import { formatInjectedContextXml } from "../prompts/index.ts";
import type {
  NedContextInfo,
  NedEngineStatus,
  NedSystemInfo,
  NedTasksInfo,
  NedTurnCallbacks,
  NedTurnResult,
  ResolvedProviderCheck,
  SentMessageChunk,
  TurnDispatcher,
} from "./NedEngine.ts";
import {
  PendingContextInbox,
  type PendingContextItem,
} from "./PendingContextInbox.ts";

export type TurnTrigger = "owner_message" | "owner_reaction" | "scheduled_task";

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
  private currentPhase: TurnPhase = "idle";
  private currentTrigger: TurnTrigger | null = null;
  private currentTurnId: string | null = null;
  private currentToolCallId: string | null = null;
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

  async setModel(model: string): Promise<ResolvedProviderCheck> {
    if (this.isBusy) {
      throw new Error("Cannot change model while a turn is running.");
    }
    return await this.engine.setModel(model);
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

    const baseCallbacks: NedTurnCallbacks =
      typeof callbacksOrOnMessage === "function"
        ? { onMessage: callbacksOrOnMessage }
        : (callbacksOrOnMessage ?? {});

    const wiredCallbacks: NedTurnCallbacks = {
      ...baseCallbacks,
      historySource,
      onToolStarted: (callId) => {
        if (!this.shuttingDown) {
          this.currentPhase = "tool_executing";
          this.currentToolCallId = callId;
          this.inbox.openWindow(callId);
        }
        baseCallbacks.onToolStarted?.(callId);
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
        baseCallbacks.onToolFinished?.(callId);
      },
    };

    try {
      const result = await this.engine.runTurn(userPrompt, wiredCallbacks);
      this.currentPhase = this.shuttingDown ? "shutting_down" : "finishing";
      return result;
    } finally {
      this.inbox.clear();
      this.currentToolCallId = null;
      this.currentTrigger = null;
      this.currentTurnId = null;
      this.currentPhase = this.shuttingDown ? "shutting_down" : "idle";
    }
  }

  async submitOwnerMessage(options: {
    readonly prompt: string;
    readonly messageId: string;
    readonly callbacks: NedTurnCallbacks;
  }): Promise<SubmitContextOutcome> {
    if (this.shuttingDown || this.currentPhase === "shutting_down") {
      return { action: "ignored", reason: "shutting_down" };
    }

    if (this.currentPhase === "idle") {
      const result = await this.runTurn(
        options.prompt,
        {
          ...options.callbacks,
          userDiscordMessageId: options.messageId,
        },
        "owner_message",
        "turn",
      );
      return { action: "started", result };
    }

    if (this.currentPhase === "tool_executing") {
      const submitted = this.inbox.submit({
        kind: "owner_message",
        messageId: options.messageId,
        text: options.prompt,
      });
      if (submitted.accepted) {
        return { action: "injected" };
      }
      logger.warn(
        `Rejected active-turn owner message (${options.messageId}): ${submitted.reason}`,
      );
      return { action: "rejected", reason: submitted.reason };
    }

    return { action: "ignored", reason: `busy_${this.currentPhase}` };
  }

  async submitOwnerReaction(options: {
    readonly prompt: string;
    readonly preview: string;
    readonly messageId: string;
    readonly emoji: string;
    readonly ownerId: string;
    readonly callbacks: NedTurnCallbacks;
  }): Promise<SubmitContextOutcome> {
    if (this.shuttingDown || this.currentPhase === "shutting_down") {
      return { action: "ignored", reason: "shutting_down" };
    }

    const dedupKey = `reaction_add:${options.ownerId}:${options.messageId}:${options.emoji}`;

    if (this.currentPhase === "idle") {
      const result = await this.runTurn(
        options.prompt,
        options.callbacks,
        "owner_reaction",
        "turn",
      );
      return { action: "started", result };
    }

    if (this.currentPhase === "tool_executing") {
      const submitted = this.inbox.submit({
        kind: "owner_reaction",
        messageId: options.messageId,
        emoji: options.emoji,
        text: options.preview,
        dedupKey,
      });
      if (submitted.accepted) {
        return { action: "injected" };
      }
      logger.warn(
        `Rejected active-turn owner reaction (${options.messageId}): ${submitted.reason}`,
      );
      return { action: "rejected", reason: submitted.reason };
    }

    return { action: "ignored", reason: `busy_${this.currentPhase}` };
  }
}

export type { PendingContextItem };
