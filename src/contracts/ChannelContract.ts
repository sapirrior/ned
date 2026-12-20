import type { OutboundFile, TurnOutput } from "./TurnContract.ts";

export interface PlatformMarkdownSpec {
  readonly platform: string;
  readonly max_message_chars: number;
  readonly supported_tokens: readonly {
    readonly name: string;
    readonly syntax: string;
    readonly notes?: string;
  }[];
  readonly unsupported_tokens: readonly string[];
  readonly tips: readonly string[];
}

export interface ChannelLimits {
  /** Largest file this channel can deliver. Used to refuse oversize exports before building them. */
  readonly maxFileBytes: number;
}

export interface InboundAttachment {
  readonly name: string;
  readonly mimeType?: string;
  readonly sizeBytes: number;
  /**
   * Channel-owned transport: authentication, host allowlists, redirect policy.
   * Must return a streaming Response. Core enforces size caps while streaming to disk.
   */
  open(signal: AbortSignal): Promise<Response>;
}

export interface InboundReplyContext {
  readonly messageRef?: string;
  readonly author?: string;
  readonly text: string;
}

/** Already authenticated as the owner by the adapter. Core never re-checks identity. */
export interface InboundMessage {
  /** Opaque, unique per message. Used only for dedup and history. */
  readonly messageRef: string;
  readonly text: string;
  readonly attachments: readonly InboundAttachment[];
  readonly replyTo?: InboundReplyContext;
  readonly platform?: string;
}

export interface InboundOutcome {
  readonly action: "started" | "injected" | "ignored" | "rejected";
  readonly reason?: string;
}

export interface ParsedCommand {
  readonly name: string;
  readonly arg: string;
}

export interface ReplyCardField {
  readonly name: string;
  readonly value: string;
  readonly inline?: boolean;
}

/** Neutral rich reply. Adapters render it natively or fall back to `CommandReply.text`. */
export interface ReplyCard {
  readonly title: string;
  readonly description?: string;
  readonly fields: readonly ReplyCardField[];
  readonly footer?: string;
}

export interface CommandReply {
  /** Always present: plain-text fallback. */
  readonly text: string;
  readonly card?: ReplyCard;
  /** A file on disk. If `deleteAfterSend`, the adapter removes it once sent or failed. */
  readonly file?: OutboundFile & { readonly deleteAfterSend?: boolean };
}

export type ChannelHistoryRole =
  "user" | "assistant" | "tool_call" | "tool_result";

export type ChannelHistorySource = "turn" | "tool_context";

export interface ChannelHistoryMessage {
  readonly id: number;
  readonly role: ChannelHistoryRole;
  readonly content: string;
  readonly message_ref: string | null;
  readonly source: ChannelHistorySource;
  readonly created_at: string;
}

export interface ChannelHistoryQuery {
  readonly roles?: readonly ChannelHistoryRole[];
  readonly beforeId?: number;
  readonly afterId?: number;
  readonly query?: string;
  readonly limit?: number;
}

export interface ChannelHistoryResult {
  readonly messages: readonly ChannelHistoryMessage[];
  readonly hasMore: boolean;
}

export interface ChannelStatusSnapshot {
  readonly idle: boolean;
  readonly acceptsInput: boolean;
  readonly model: string;
  readonly automodModel?: string;
  readonly effort: string;
  readonly turnCount: number;
  readonly memoryCount: number;
  readonly enabledChannels?: readonly string[];
  readonly lastActiveChannel?: string | null;
}

/** What the core exposes to a channel adapter. */
export interface ChannelHost {
  isIdle(): boolean;
  acceptsOwnerInput(): boolean;
  submitOwnerMessage(
    message: InboundMessage,
    output: TurnOutput,
  ): Promise<InboundOutcome>;
  parseCommand(text: string, prefix: string): ParsedCommand | undefined;
  /** `undefined` means "ignored" (for example, engine busy). */
  runCommand(
    command: ParsedCommand,
    limits: ChannelLimits,
  ): Promise<CommandReply | undefined>;
  getHistory?(options: ChannelHistoryQuery): ChannelHistoryResult | undefined;
  getStatus?(): ChannelStatusSnapshot;
}

/** What a channel implements. */
export interface ChannelAdapter {
  readonly id: string;
  readonly limits: ChannelLimits;
  /** Resolves once the channel can deliver proactive output (connected and ready). */
  start(host: ChannelHost): Promise<void>;
  stop(): Promise<void>;
  /** Output toward the owner for turns not triggered by an inbound message. `undefined` if not deliverable right now. */
  openOwnerOutput(): TurnOutput | undefined;
  /** Optional presence/activity hint when the orchestrator transitions between idle and busy. */
  setPresenceState?(busy: boolean): void;
}
