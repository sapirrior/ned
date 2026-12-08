import {
  defaultPendingContextMaxChars,
  defaultPendingContextMaxItems,
  defaultPendingMessageCharLimit,
} from "../constants/index.ts";

export type PendingContextKind = "owner_message" | "owner_reaction";

export interface PendingContextItem {
  readonly kind: PendingContextKind;
  readonly messageId: string;
  readonly text: string;
  readonly emoji?: string;
  readonly receivedAtUtc: string;
}

export interface PendingContextInboxOptions {
  readonly maxMessageChars?: number;
  readonly maxItems?: number;
  readonly maxTotalChars?: number;
  readonly dedupTtlMs?: number;
}

export interface SubmitPendingResult {
  readonly accepted: boolean;
  readonly reason?: string;
}

/**
 * Truncates a string to at most `maxCodeUnits` UTF-16 code units without
 * splitting a surrogate pair.
 */
export function truncateUtf16Safe(text: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0) return "";
  if (text.length <= maxCodeUnits) return text;
  let end = maxCodeUnits;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

export class PendingContextInbox {
  private readonly maxMessageChars: number;
  private readonly maxItems: number;
  private readonly maxTotalChars: number;
  private readonly dedupTtlMs: number;
  private activeCallId: string | null = null;
  private items: PendingContextItem[] = [];
  private totalChars = 0;
  private readonly seenKeys = new Map<string, number>();

  constructor(options: PendingContextInboxOptions = {}) {
    this.maxMessageChars =
      options.maxMessageChars ?? defaultPendingMessageCharLimit;
    this.maxItems = options.maxItems ?? defaultPendingContextMaxItems;
    this.maxTotalChars = options.maxTotalChars ?? defaultPendingContextMaxChars;
    this.dedupTtlMs = options.dedupTtlMs ?? 60_000;
  }

  get isWindowOpen(): boolean {
    return this.activeCallId !== null;
  }

  get currentCallId(): string | null {
    return this.activeCallId;
  }

  openWindow(callId: string): void {
    this.activeCallId = callId;
    this.items = [];
    this.totalChars = 0;
  }

  submit(
    item: Omit<PendingContextItem, "receivedAtUtc"> & {
      readonly receivedAtUtc?: string;
      readonly dedupKey?: string;
    },
  ): SubmitPendingResult {
    if (this.activeCallId === null) {
      return { accepted: false, reason: "no_active_tool_window" };
    }

    const trimmed = item.text.trim();
    if (!trimmed && item.kind === "owner_message") {
      return { accepted: false, reason: "empty_content" };
    }

    const nowMs = Date.now();
    this.pruneSeenKeys(nowMs);

    const dedupKey =
      item.dedupKey ??
      (item.kind === "owner_reaction"
        ? `reaction:${item.messageId}:${item.emoji ?? ""}`
        : `message:${item.messageId}`);

    if (this.seenKeys.has(dedupKey)) {
      return { accepted: false, reason: "duplicate" };
    }

    if (this.items.length >= this.maxItems) {
      return { accepted: false, reason: "max_items_reached" };
    }

    const truncated = truncateUtf16Safe(trimmed, this.maxMessageChars);
    if (this.totalChars + truncated.length > this.maxTotalChars) {
      return { accepted: false, reason: "max_chars_reached" };
    }

    this.seenKeys.set(dedupKey, nowMs);
    this.totalChars += truncated.length;
    this.items.push({
      kind: item.kind,
      messageId: item.messageId,
      text: truncated,
      emoji: item.emoji,
      receivedAtUtc: item.receivedAtUtc ?? new Date(nowMs).toISOString(),
    });

    return { accepted: true };
  }

  drainAndClose(): readonly PendingContextItem[] {
    const snapshot = this.items;
    this.items = [];
    this.totalChars = 0;
    this.activeCallId = null;
    return snapshot;
  }

  clear(): void {
    this.items = [];
    this.totalChars = 0;
    this.activeCallId = null;
  }

  private pruneSeenKeys(nowMs: number): void {
    if (this.seenKeys.size === 0) return;
    for (const [key, ts] of this.seenKeys) {
      if (nowMs - ts > this.dedupTtlMs) {
        this.seenKeys.delete(key);
      }
    }
    while (this.seenKeys.size > 200) {
      const oldestKey = this.seenKeys.keys().next().value;
      if (oldestKey === undefined) break;
      this.seenKeys.delete(oldestKey);
    }
  }
}
