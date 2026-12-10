/** Opaque reference to a message sent by a TurnOutput. Meaning belongs to the channel. */
export interface SentMessageRef {
  readonly ref: string;
  readonly text: string;
}

export interface OutboundFile {
  /** Absolute path on local disk. Never a Buffer: files are streamed by the channel. */
  readonly filePath: string;
  readonly filename: string;
  readonly bytes: number;
  readonly caption?: string;
}

/**
 * Where a turn's output goes. Created by a channel per inbound message,
 * or by ChannelManager for proactive output (scheduled tasks, greeting).
 * Implementations must serialize their own sends (ordering is part of the contract).
 */
export interface TurnOutput {
  sendText(text: string): Promise<readonly SentMessageRef[]>;
  sendFile(file: OutboundFile): Promise<SentMessageRef | undefined>;
}
