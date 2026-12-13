import {
  AgentEngine,
  type AgentReasoningLevel,
  FileThreadStore,
  projectModelMessages,
  type ToolRegistry,
  type TurnFinishReason,
} from "@amaranthic/hernex";
import {
  defaultMaxActiveWorkers,
  defaultWorkerMaxSteps,
} from "../constants/index.ts";
import type {
  WorkerControl,
  WorkerRecord,
  WorkerReportSink,
  WorkerStatus,
} from "../contracts/index.ts";
import {
  buildWorkerSystemPrompt,
  formatInjectedContextXml,
  formatWorkerEventXml,
  formatWorkerPreTurnContext,
  formatWorkerWakePrompt,
  type WorkerEventPayload,
} from "../prompts/index.ts";
import { listSkillSummaries } from "../tools/index.ts";
import { logger, maybeCompactThread } from "../utils/index.ts";
import type { WorkerStore } from "./WorkerStore.ts";

export interface ResolvedWorkerProvider {
  readonly modelId: string;
  readonly contextModel?: string;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly reasoning: AgentReasoningLevel;
}

export type OrchestratorPhase =
  | "idle"
  | "model_streaming_or_thinking"
  | "tool_executing"
  | "finishing"
  | "shutting_down";

export interface WorkerOrchestratorBridge {
  getPhase(): OrchestratorPhase;
  hasActiveOutput(): boolean;
  submitBackgroundContext(input: {
    readonly messageRef: string;
    readonly text: string;
    readonly dedupKey: string;
  }): boolean;
  runWorkerWakeTurn(prompt: string): Promise<void>;
  onIdle(listener: () => void): () => void;
}

export interface WorkerManagerOptions {
  readonly homeDir: string;
  readonly store: WorkerStore;
  readonly threadStore?: FileThreadStore;
  readonly maxActiveWorkers?: number;
  readonly defaultMaxSteps?: number;
  readonly resolveProvider: () => ResolvedWorkerProvider;
  readonly createWorkerTools: (sink: WorkerReportSink) => ToolRegistry;
}

interface ActiveWorkerRun {
  readonly workerId: string;
  engine: AgentEngine | undefined;
  readonly abortController: AbortController;
  readonly pendingMessages: Array<{
    readonly messageRef: string;
    readonly text: string;
    readonly receivedAtUtc: string;
  }>;
  currentPhase: "initializing" | "streaming" | "tool_executing";
  waitingQuestion: string | undefined;
  stopRequested: boolean;
  lastStepTokens: number | undefined;
  readonly promise: Promise<void>;
}

export function resolveWorkerThreadHomeDir(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/worker-threads`;
}

export class WorkerManager implements WorkerControl {
  private readonly homeDir: string;
  private readonly store: WorkerStore;
  private readonly threadStore: FileThreadStore;
  readonly maxActiveWorkers: number;
  private readonly defaultMaxSteps: number;
  private readonly resolveProvider: () => ResolvedWorkerProvider;
  private readonly createWorkerTools: (sink: WorkerReportSink) => ToolRegistry;

  private readonly activeRunners = new Map<string, ActiveWorkerRun>();
  private readonly pendingSpawnTokens = new Set<symbol>();
  private readonly pendingLaunchTokens = new Map<string, symbol>();
  private readonly pendingEvents: WorkerEventPayload[] = [];
  private orchestrator: WorkerOrchestratorBridge | undefined;
  private unsubscribeIdle: (() => void) | undefined;
  private started = false;
  private shuttingDown = false;
  private flushing = false;

  constructor(options: WorkerManagerOptions) {
    this.homeDir = options.homeDir;
    this.store = options.store;
    this.threadStore =
      options.threadStore ??
      new FileThreadStore({
        home: resolveWorkerThreadHomeDir(options.homeDir),
      });
    this.maxActiveWorkers = options.maxActiveWorkers ?? defaultMaxActiveWorkers;
    this.defaultMaxSteps = options.defaultMaxSteps ?? defaultWorkerMaxSteps;
    this.resolveProvider = options.resolveProvider;
    this.createWorkerTools = options.createWorkerTools;
  }

  get maxWorkers(): number {
    return this.store.limit;
  }

  get activeCount(): number {
    return this.activeRunners.size;
  }

  bindOrchestrator(bridge: WorkerOrchestratorBridge): void {
    this.unsubscribeIdle?.();
    this.orchestrator = bridge;
    this.unsubscribeIdle = bridge.onIdle(() => {
      void this.flushEvents();
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.shuttingDown = false;
    const interrupted = await this.store.markStrandedAsInterrupted();
    if (interrupted.length > 0) {
      logger.warn(
        `Marked ${interrupted.length} stranded worker(s) as interrupted on startup.`,
        { subsystem: "workers" },
      );
    }
    this.started = true;
    logger.info("Worker manager started.", { subsystem: "workers" });
    void this.flushEvents();
  }

  async stopAll(
    reason = "Application shutting down.",
    timeoutMs = 5000,
  ): Promise<boolean> {
    this.shuttingDown = true;
    this.unsubscribeIdle?.();
    this.unsubscribeIdle = undefined;

    const active = [...this.activeRunners.values()];
    if (active.length === 0) {
      return true;
    }

    logger.info(`Stopping ${active.length} active worker(s): ${reason}`, {
      subsystem: "workers",
    });

    for (const run of active) {
      run.stopRequested = true;
      run.abortController.abort(reason);
      run.engine?.abort(reason);
    }

    const allSettled = Promise.allSettled(
      active.map((run) => run.promise),
    ).then(() => true);
    if (timeoutMs <= 0) {
      return await allSettled;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        allSettled,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  list(): readonly WorkerRecord[] {
    return this.store.list();
  }

  async getStatus(id: string): Promise<{
    readonly worker: WorkerRecord;
    readonly latestMessage?: string;
  } | null> {
    const worker = this.store.get(id);
    if (!worker) {
      return null;
    }

    let latestMessage: string | undefined;
    try {
      const transcript = await this.threadStore.getTranscript(worker.thread_id);
      const messages = projectModelMessages(transcript);
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]!;
        if (msg.role === "assistant") {
          const text =
            typeof msg.content === "string"
              ? msg.content
              : Array.isArray(msg.content)
                ? msg.content
                    .filter(
                      (p): p is { type: "text"; text: string } =>
                        p.type === "text" && typeof p.text === "string",
                    )
                    .map((p) => p.text)
                    .join("")
                : "";
          if (text.trim()) {
            latestMessage =
              text.trim().length > 1500
                ? `${text.trim().slice(0, 1497)}...`
                : text.trim();
            break;
          }
        }
      }
    } catch {
      // Thread may not exist yet or be unreadable; return metadata without preview.
    }

    return {
      worker,
      ...(latestMessage ? { latestMessage } : {}),
    };
  }

  private get activeOrReservedCount(): number {
    return (
      this.activeRunners.size +
      this.pendingSpawnTokens.size +
      this.pendingLaunchTokens.size
    );
  }

  async spawn(input: {
    readonly title: string;
    readonly prompt: string;
    readonly maxSteps?: number;
  }): Promise<WorkerRecord> {
    if (this.shuttingDown) {
      throw new Error("Worker manager is shutting down.");
    }
    if (this.activeOrReservedCount >= this.maxActiveWorkers) {
      throw new Error(
        `Maximum concurrent workers reached (${this.maxActiveWorkers}). Wait for one to finish or stop one first.`,
      );
    }

    // Validate provider credentials before reserving/creating the worker record.
    this.resolveProvider();

    const spawnToken = Symbol("spawn");
    this.pendingSpawnTokens.add(spawnToken);
    try {
      const record = await this.store.create({
        title: input.title,
        prompt: input.prompt,
        status: "running",
      });

      const maxSteps = input.maxSteps ?? this.defaultMaxSteps;
      this.launchWorkerTurn(record, record.prompt, maxSteps);
      return record;
    } finally {
      this.pendingSpawnTokens.delete(spawnToken);
    }
  }

  async sendMessage(input: {
    readonly id: string;
    readonly prompt: string;
  }): Promise<{
    readonly ok: boolean;
    readonly worker?: WorkerRecord;
    readonly action?: "resumed" | "injected";
    readonly error?: string;
  }> {
    if (this.shuttingDown) {
      return { ok: false, error: "Worker manager is shutting down." };
    }

    const existing = this.store.get(input.id);
    if (!existing) {
      return { ok: false, error: `Worker "${input.id}" was not found.` };
    }

    if (this.pendingLaunchTokens.has(existing.id)) {
      return {
        ok: false,
        worker: existing,
        error: `Worker "${existing.id}" is currently initializing. Wait for it to start or stop it first.`,
      };
    }

    const active = this.activeRunners.get(existing.id);
    if (active) {
      if (active.currentPhase === "tool_executing") {
        active.pendingMessages.push({
          messageRef: `orch:${Date.now()}`,
          text: input.prompt.trim(),
          receivedAtUtc: new Date().toISOString(),
        });
        return { ok: true, worker: existing, action: "injected" };
      }
      return {
        ok: false,
        worker: existing,
        error: `Worker "${existing.id}" is currently ${active.currentPhase === "initializing" ? "initializing" : "mid-step"}. Wait for it to finish or stop it first.`,
      };
    }

    if (this.activeOrReservedCount >= this.maxActiveWorkers) {
      return {
        ok: false,
        worker: existing,
        error: `Maximum concurrent workers reached (${this.maxActiveWorkers}).`,
      };
    }

    this.resolveProvider();

    const resumeToken = Symbol("resume");
    this.pendingLaunchTokens.set(existing.id, resumeToken);
    try {
      const updated = await this.store.update({
        id: existing.id,
        status: "running",
        completed_at_utc: null,
        last_error: null,
      });
      if (!updated) {
        return { ok: false, error: `Worker "${input.id}" no longer exists.` };
      }

      this.launchWorkerTurn(updated, input.prompt.trim(), this.defaultMaxSteps);
      return { ok: true, worker: updated, action: "resumed" };
    } finally {
      this.pendingLaunchTokens.delete(existing.id);
    }
  }

  async stop(id: string): Promise<{
    readonly ok: boolean;
    readonly worker?: WorkerRecord;
    readonly error?: string;
  }> {
    const existing = this.store.get(id);
    if (!existing) {
      return { ok: false, error: `Worker "${id}" was not found.` };
    }

    const active = this.activeRunners.get(existing.id);
    if (!active) {
      return { ok: true, worker: existing };
    }

    active.stopRequested = true;
    active.abortController.abort("Stopped by orchestrator.");
    active.engine?.abort("Stopped by orchestrator.");

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        active.promise.catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 3000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    const updated = this.store.get(existing.id) ?? existing;
    return { ok: true, worker: updated };
  }

  async stopRunningWorkers(): Promise<number> {
    const runningIds = [...this.activeRunners.keys()];
    if (runningIds.length === 0) return 0;
    await Promise.allSettled(runningIds.map((id) => this.stop(id)));
    return runningIds.length;
  }

  async delete(id: string): Promise<{
    readonly ok: boolean;
    readonly deleted?: WorkerRecord;
    readonly error?: string;
  }> {
    const trimmedId = id.trim();
    if (
      this.activeRunners.has(trimmedId) ||
      this.pendingLaunchTokens.has(trimmedId)
    ) {
      return {
        ok: false,
        error: `Cannot delete active or initializing worker "${trimmedId}". Stop it first and wait for it to settle.`,
      };
    }
    try {
      const deleted = await this.store.delete(trimmedId);
      if (!deleted) {
        return { ok: false, error: `Worker "${id}" was not found.` };
      }
      await this.threadStore.deleteThread(deleted.thread_id).catch((err) => {
        logger.warn(
          `Failed to delete worker thread "${deleted.thread_id}": ${err instanceof Error ? err.message : String(err)}`,
          { subsystem: "workers", workerId: deleted.id },
        );
      });
      return { ok: true, deleted };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private launchWorkerTurn(
    record: WorkerRecord,
    prompt: string,
    maxSteps: number,
  ): void {
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const runRef: ActiveWorkerRun = {
      workerId: record.id,
      engine: undefined,
      abortController: new AbortController(),
      pendingMessages: [],
      currentPhase: "initializing",
      waitingQuestion: undefined,
      stopRequested: false,
      lastStepTokens: undefined,
      promise: donePromise,
    };

    // Register synchronously so concurrency limits and stop/delete see initializing workers.
    this.activeRunners.set(record.id, runRef);

    const promise = this.executeWorkerTurn(
      record,
      prompt,
      maxSteps,
      runRef,
      resolveDone,
    );
    void promise.catch((err) => {
      logger.error("Unhandled worker execution error", err, {
        subsystem: "workers",
        workerId: record.id,
      });
    });
  }

  private async executeWorkerTurn(
    record: WorkerRecord,
    prompt: string,
    maxSteps: number,
    runRef: ActiveWorkerRun,
    resolveDone: () => void,
  ): Promise<void> {
    let engine: AgentEngine | undefined;
    let finishReason: TurnFinishReason = "error";
    let hadFatalError = false;
    let fatalErrorMessage: string | undefined;
    let currentText = "";
    let lastAssistantText = "";

    try {
      const provider = this.resolveProvider();

      let threadMeta = await this.threadStore.getThread(record.thread_id);
      if (!threadMeta) {
        if (
          runRef.stopRequested ||
          this.shuttingDown ||
          runRef.abortController.signal.aborted
        ) {
          return;
        }
        threadMeta = await this.threadStore.createThread({
          id: record.thread_id,
          workingDirectory: this.homeDir,
          model: provider.modelId,
          reasoning: provider.reasoning,
        });
      }

      const transcript = await this.threadStore.getTranscript(record.thread_id);
      let initialMessages = projectModelMessages(transcript);
      let initialTurnCount = threadMeta.turnCount;

      if (initialMessages.length > 0) {
        const compacted = await maybeCompactThread({
          homeDir: this.homeDir,
          threadStore: this.threadStore,
          threadId: record.thread_id,
          messages: initialMessages,
          lastStepTokens: undefined,
          model: provider.modelId,
          contextModel: provider.contextModel ?? provider.modelId,
          apiKey: provider.apiKey,
          baseUrl: provider.baseUrl,
          reasoning: provider.reasoning,
          userPrompt: prompt,
          abortSignal: runRef.abortController.signal,
        });
        if (
          !runRef.abortController.signal.aborted &&
          compacted.compacted &&
          compacted.seedMessages
        ) {
          initialMessages = [...compacted.seedMessages];
          initialTurnCount = 1;
        }
      }

      if (
        runRef.stopRequested ||
        this.shuttingDown ||
        runRef.abortController.signal.aborted
      ) {
        return;
      }

      const sink: WorkerReportSink = {
        ask: async (message: string) => {
          runRef.waitingQuestion = message;
          runRef.engine?.abort("Worker paused awaiting orchestrator reply.");
        },
        update: async (message: string) => {
          this.enqueueEvent({
            id: record.id,
            title: record.title,
            status: "running",
            message,
          });
        },
      };

      const tools = this.createWorkerTools(sink);
      engine = new AgentEngine(
        {
          threadId: record.thread_id,
          workingDirectory: this.homeDir,
          model: provider.modelId,
          apiKey: provider.apiKey,
          baseUrl: provider.baseUrl,
          tools,
          reasoning: provider.reasoning,
          maxSteps,
          persist: true,
          checkpoint: false,
          home: resolveWorkerThreadHomeDir(this.homeDir),
          threadStore: this.threadStore,
          instructions: buildWorkerSystemPrompt(),
          hooks: {
            onAuthorizeTool: async () => {
              if (runRef.stopRequested || this.shuttingDown) {
                return { decision: "deny", reason: "Worker stopped." };
              }
              return { decision: "allow" };
            },
            onBeforeTurn: async () => {
              const skills = await listSkillSummaries({
                homeDir: this.homeDir,
              }).catch(() => []);
              return {
                injectedInstructions: formatWorkerPreTurnContext(skills),
              };
            },
            onPostTool: async () => {
              if (runRef.pendingMessages.length === 0) {
                return undefined;
              }
              const drained = runRef.pendingMessages.splice(
                0,
                runRef.pendingMessages.length,
              );
              return {
                additionalContext: formatInjectedContextXml(drained),
              };
            },
            onError: (context) => {
              if (
                runRef.waitingQuestion ||
                runRef.stopRequested ||
                this.shuttingDown
              ) {
                logger.info(
                  `Worker turn interrupted (${context.origin}, turn ${context.turnIndex})`,
                  { subsystem: "workers", workerId: record.id },
                );
                return;
              }
              logger.error(
                `Worker engine error (${context.origin}, turn ${context.turnIndex})`,
                context.error,
                { subsystem: "workers", workerId: record.id },
              );
            },
          },
        },
        initialMessages,
        initialTurnCount,
      );

      runRef.engine = engine;
      runRef.currentPhase = "streaming";

      if (
        runRef.stopRequested ||
        this.shuttingDown ||
        runRef.abortController.signal.aborted
      ) {
        engine.abort("Stopped before worker turn started.");
        return;
      }

      logger.info(`Worker turn started: ${record.title}`, {
        subsystem: "workers",
        workerId: record.id,
        model: provider.modelId,
      });

      for await (const event of engine.runTurn({
        userPrompt: prompt,
        model: provider.modelId,
        apiKey: provider.apiKey,
        baseUrl: provider.baseUrl,
        reasoning: provider.reasoning,
      })) {
        if (event.type === "tokenDelta") {
          currentText += event.text;
          continue;
        }

        if (currentText.trim()) {
          lastAssistantText = currentText.trim();
        }
        currentText = "";

        if (event.type === "toolCallProposed") {
          logger.info(`Worker tool proposed: ${event.toolName}`, {
            subsystem: "workers",
            workerId: record.id,
            callId: event.callId,
          });
        } else if (event.type === "toolExecutionStarted") {
          runRef.currentPhase = "tool_executing";
          logger.info(`Worker tool started: ${event.toolName}`, {
            subsystem: "workers",
            workerId: record.id,
            callId: event.callId,
          });
        } else if (event.type === "toolExecutionFinished") {
          runRef.currentPhase = "streaming";
          logger.info(`Worker tool finished: ${event.toolName}`, {
            subsystem: "workers",
            workerId: record.id,
            callId: event.callId,
            durationMs: event.durationMs,
            isError: event.isError,
          });
        } else if (event.type === "stepFinished" && event.usage) {
          const stepTokens =
            event.usage.promptTokens + event.usage.completionTokens ||
            event.usage.totalTokens;
          if (stepTokens > 0) {
            runRef.lastStepTokens = stepTokens;
          }
        } else if (event.type === "error" && event.isFatal) {
          if (
            runRef.waitingQuestion ||
            runRef.stopRequested ||
            this.shuttingDown
          ) {
            logger.info(`Worker turn aborted (${event.origin})`, {
              subsystem: "workers",
              workerId: record.id,
            });
          } else {
            hadFatalError = true;
            fatalErrorMessage =
              event.error instanceof Error
                ? event.error.message
                : String(event.error);
            logger.error(`Fatal worker event (${event.origin})`, event.error, {
              subsystem: "workers",
              workerId: record.id,
            });
          }
        } else if (event.type === "turnFinished") {
          finishReason = event.finishReason;
          logger.info(`Worker turn finished (${event.finishReason})`, {
            subsystem: "workers",
            workerId: record.id,
            totalTokens: event.totalUsage?.totalTokens,
          });
        }
      }

      if (currentText.trim()) {
        lastAssistantText = currentText.trim();
      }
    } catch (err) {
      if (runRef.waitingQuestion || runRef.stopRequested || this.shuttingDown) {
        logger.info("Worker turn aborted cleanly", {
          subsystem: "workers",
          workerId: record.id,
        });
      } else {
        hadFatalError = true;
        fatalErrorMessage = err instanceof Error ? err.message : String(err);
        logger.error("Worker turn threw exception", err, {
          subsystem: "workers",
          workerId: record.id,
        });
      }
    } finally {
      this.activeRunners.delete(record.id);

      let finalStatus: WorkerStatus;
      if (runRef.waitingQuestion) {
        finalStatus = "waiting";
      } else if (this.shuttingDown) {
        finalStatus = "interrupted";
      } else if (runRef.stopRequested) {
        finalStatus = "stopped";
      } else if (finishReason === "interrupted") {
        finalStatus = "interrupted";
      } else if (hadFatalError || finishReason !== "completed") {
        finalStatus = "failed";
        if (!fatalErrorMessage && finishReason !== "error") {
          fatalErrorMessage = `Worker stopped before completion: ${finishReason}`;
        }
      } else {
        finalStatus = "completed";
      }

      const isTerminal =
        finalStatus === "completed" ||
        finalStatus === "failed" ||
        finalStatus === "stopped";
      const nowIso = new Date().toISOString();

      await this.store
        .update({
          id: record.id,
          status: finalStatus,
          turn_count: engine?.currentTurn ?? record.turn_count,
          completed_at_utc: isTerminal ? nowIso : null,
          last_error:
            finalStatus === "failed"
              ? (fatalErrorMessage ?? `Turn finished with ${finishReason}`)
              : finalStatus === "interrupted"
                ? "Worker turn was interrupted."
                : null,
        })
        .catch((err) => {
          logger.error("Failed to persist worker final status", err, {
            subsystem: "workers",
            workerId: record.id,
          });
        });

      resolveDone();

      if (!this.shuttingDown && !runRef.stopRequested) {
        if (finalStatus === "waiting" && runRef.waitingQuestion) {
          this.enqueueEvent({
            id: record.id,
            title: record.title,
            status: "waiting",
            question: runRef.waitingQuestion,
          });
        } else if (finalStatus === "completed") {
          this.enqueueEvent({
            id: record.id,
            title: record.title,
            status: "completed",
            summary:
              lastAssistantText ||
              "Worker completed without returning text output.",
          });
        } else if (finalStatus === "failed") {
          this.enqueueEvent({
            id: record.id,
            title: record.title,
            status: "failed",
            error: fatalErrorMessage ?? `Worker failed (${finishReason}).`,
          });
        }
      }
    }
  }

  private enqueueEvent(event: WorkerEventPayload): void {
    this.pendingEvents.push(event);
    void this.flushEvents();
  }

  async flushEvents(): Promise<void> {
    if (
      this.flushing ||
      this.shuttingDown ||
      !this.started ||
      !this.orchestrator
    ) {
      return;
    }

    this.flushing = true;
    try {
      while (this.pendingEvents.length > 0 && !this.shuttingDown) {
        const next = this.pendingEvents[0]!;
        const phase = this.orchestrator.getPhase();

        if (phase === "tool_executing") {
          const dedupSeed =
            next.question ?? next.message ?? next.summary ?? next.error ?? "";
          const accepted = this.orchestrator.submitBackgroundContext({
            messageRef: `worker:${next.id}:${Date.now()}`,
            text: formatWorkerEventXml(next),
            dedupKey: `worker:${next.id}:${next.status}:${dedupSeed.slice(0, 120)}`,
          });
          if (accepted) {
            this.pendingEvents.shift();
            continue;
          }
          break;
        }

        if (phase === "idle") {
          if (!this.orchestrator.hasActiveOutput()) {
            break;
          }
          this.pendingEvents.shift();
          try {
            await this.orchestrator.runWorkerWakeTurn(
              formatWorkerWakePrompt(next),
            );
          } catch (err) {
            this.pendingEvents.unshift(next);
            logger.warn(
              `Deferred worker event delivery (${next.id}): ${err instanceof Error ? err.message : String(err)}`,
              { subsystem: "workers", workerId: next.id },
            );
            break;
          }
          continue;
        }

        break;
      }
    } finally {
      this.flushing = false;
    }
  }
}
