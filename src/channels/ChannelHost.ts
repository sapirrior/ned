import { parseCommandText, runCommand } from "../commands/index.ts";
import type {
  ChannelHistoryQuery,
  ChannelHistoryResult,
  ChannelHost,
  ChannelLimits,
  ChannelStatusSnapshot,
  CommandReply,
  InboundMessage,
  InboundOutcome,
  ParsedCommand,
  TurnOutput,
} from "../contracts/index.ts";
import type { TurnCoordinator } from "../engine/index.ts";
import type { HistoryStore } from "../history/index.ts";
import { logger } from "../utils/index.ts";
import {
  type FailedUploadRecord,
  formatOwnerMessageWithUploads,
  type FormattedReplyContext,
  type SavedUploadRecord,
  type UploadService,
} from "../workspace/index.ts";

const maxInlineReplyChars = 1500;
const replyPreviewChars = 300;

export interface NedChannelHostOptions {
  readonly coordinator: TurnCoordinator;
  readonly uploads?: UploadService;
  readonly history?: HistoryStore;
}

export class NedChannelHost implements ChannelHost {
  private readonly coordinator: TurnCoordinator;
  private readonly uploads: UploadService | undefined;
  private readonly history: HistoryStore | undefined;

  constructor(options: NedChannelHostOptions) {
    this.coordinator = options.coordinator;
    this.uploads = options.uploads;
    this.history = options.history;
  }

  isIdle(): boolean {
    return this.coordinator.phase === "idle";
  }

  acceptsOwnerInput(): boolean {
    return this.coordinator.canAcceptOwnerInput();
  }

  async submitOwnerMessage(
    message: InboundMessage,
    output: TurnOutput,
  ): Promise<InboundOutcome> {
    if (!this.acceptsOwnerInput()) {
      return { action: "ignored", reason: "busy" };
    }

    let prompt = message.text;
    let saved: readonly SavedUploadRecord[] = [];
    let failed: readonly FailedUploadRecord[] = [];

    if (message.attachments.length > 0 && this.uploads) {
      const ingestion = await this.uploads.ingest(message.attachments);
      saved = ingestion.saved;
      failed = ingestion.failed;
      if (saved.length === 0 && !message.text.trim()) {
        const reasons = failed
          .map((f) => `${f.originalName}: ${f.reason}`)
          .join("; ");
        await output
          .sendText(`Failed to ingest attachment(s): ${reasons}`)
          .catch(() => {});
        return { action: "rejected", reason: "attachment_ingestion_failed" };
      }
    }

    let replyTo: FormattedReplyContext | undefined;
    const rawReplyText = message.replyTo?.text.trim();
    if (rawReplyText) {
      if (rawReplyText.length <= maxInlineReplyChars) {
        replyTo = {
          messageRef: message.replyTo?.messageRef,
          author: message.replyTo?.author,
          text: rawReplyText,
        };
      } else if (this.uploads) {
        const savedReply = await this.uploads.saveTextUpload(
          `msg-reply-${crypto.randomUUID()}`,
          ".txt",
          rawReplyText,
        );
        replyTo = {
          messageRef: message.replyTo?.messageRef,
          author: message.replyTo?.author,
          workspacePath: savedReply.path,
          text: `${rawReplyText.slice(0, replyPreviewChars)}...`,
        };
      } else {
        replyTo = {
          messageRef: message.replyTo?.messageRef,
          author: message.replyTo?.author,
          text: `${rawReplyText.slice(0, maxInlineReplyChars)}...`,
        };
      }
    }

    if (saved.length > 0 || failed.length > 0 || replyTo) {
      prompt = formatOwnerMessageWithUploads({
        messageRef: message.messageRef,
        text: message.text,
        saved,
        failed,
        replyTo,
      });
    }

    try {
      const outcome = await this.coordinator.submitOwnerMessage({
        prompt,
        messageRef: message.messageRef,
        output,
      });
      return {
        action: outcome.action,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("Turn execution failed", err, { subsystem: "channels" });
      await output.sendText(`Error: ${msg}`).catch(() => {});
      return { action: "rejected", reason: msg };
    }
  }

  parseCommand(text: string, prefix: string): ParsedCommand | undefined {
    return parseCommandText(text, prefix);
  }

  async runCommand(
    command: ParsedCommand,
    limits: ChannelLimits,
  ): Promise<CommandReply | undefined> {
    return await runCommand(command, this.coordinator, limits);
  }

  getHistory(options: ChannelHistoryQuery): ChannelHistoryResult | undefined {
    return this.history?.queryHistory(options);
  }

  getStatus(): ChannelStatusSnapshot {
    const status = this.coordinator.getStatus();
    const tasksInfo = this.coordinator.getTasksInfo();
    const workersInfo = this.coordinator.getWorkersInfo();
    const activeWorkers = workersInfo.workers.filter(
      (worker) => worker.status === "running" || worker.status === "waiting",
    ).length;

    return {
      idle: this.isIdle(),
      acceptsInput: this.acceptsOwnerInput(),
      model: status.model,
      mediaModel: this.coordinator.mediaModel,
      automodModel: this.coordinator.automodModel,
      effort: status.effort,
      turnCount: status.turnCount,
      historyCount: status.historyCount,
      activeTasks: tasksInfo.tasks.length,
      maxTasks: tasksInfo.maxTasks,
      activeWorkers,
    };
  }
}
