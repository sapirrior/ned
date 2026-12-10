import { parseCommandText, runCommand } from "../commands/index.ts";
import type {
  ChannelHost,
  ChannelLimits,
  CommandReply,
  InboundMessage,
  InboundOutcome,
  ParsedCommand,
  TurnOutput,
} from "../contracts/index.ts";
import type { TurnCoordinator } from "../engine/index.ts";
import { logger } from "../utils/index.ts";
import {
  formatOwnerMessageWithUploads,
  type UploadService,
} from "../workspace/index.ts";

export interface NedChannelHostOptions {
  readonly coordinator: TurnCoordinator;
  readonly uploads?: UploadService;
}

export class NedChannelHost implements ChannelHost {
  private readonly coordinator: TurnCoordinator;
  private readonly uploads: UploadService | undefined;

  constructor(options: NedChannelHostOptions) {
    this.coordinator = options.coordinator;
    this.uploads = options.uploads;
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
    if (message.attachments.length > 0 && this.uploads) {
      const ingestion = await this.uploads.ingest(message.attachments);
      if (ingestion.saved.length === 0 && !message.text.trim()) {
        const reasons = ingestion.failed
          .map((f) => `${f.originalName}: ${f.reason}`)
          .join("; ");
        await output
          .sendText(`Failed to ingest attachment(s): ${reasons}`)
          .catch(() => {});
        return { action: "rejected", reason: "attachment_ingestion_failed" };
      }

      prompt = formatOwnerMessageWithUploads({
        messageRef: message.messageRef,
        text: message.text,
        saved: ingestion.saved,
        failed: ingestion.failed,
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
}
