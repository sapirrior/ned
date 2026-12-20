import type { TrustMessageEntry } from "../contracts/index.ts";
import { logger } from "../utils/index.ts";
import type { ApprovalStore } from "./ApprovalStore.ts";
import type { Automod, AutomodOwnerMessage } from "./Automod.ts";

const maxOwnerWindowMessages = 20;
const maxMessagePreviewChars = 3_000;
const maxReplyToPreviewChars = 2_000;
const maxReplyToRecentMessages = 2;

export interface TrustGateSnapshot {
  readonly capturedAtUtc: string;
  readonly originSource: "turn";
  readonly ownerMessages: readonly TrustMessageEntry[];
}

export interface TrustGateOptions {
  readonly scope: string;
  readonly approvalStore: ApprovalStore;
  readonly automod: Automod;
  readonly getSnapshot: () => TrustGateSnapshot;
}

export type BrowserTrustDecision =
  | {
      readonly allowed: true;
      readonly source: string;
    }
  | {
      readonly allowed: false;
      readonly unconfigured?: boolean;
      readonly reason: string;
    };

function canonicalJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      item === undefined ? null : canonicalJsonValue(item),
    );
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const child = (value as Record<string, unknown>)[key];
    if (child !== undefined) {
      sorted[key] = canonicalJsonValue(child);
    }
  }
  return sorted;
}

/**
 * Serializes JSON values with sorted object keys so semantically identical
 * tool arguments hash identically regardless of property insertion order.
 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalJsonValue(value));
}

function excerptText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  const half = Math.floor(maxChars / 2);
  return `${chars.slice(0, half).join("")}\n...\n${chars.slice(-half).join("")}`;
}

/**
 * Coordinates owner-message collection, Automod evaluation, source verification,
 * and TOCTOU checks for gated browser actions.
 */
export class TrustGate {
  readonly scope: string;
  private readonly approvalStore: ApprovalStore;
  private readonly automod: Automod;
  private readonly getSnapshot: () => TrustGateSnapshot;

  constructor(options: TrustGateOptions) {
    this.scope = options.scope;
    this.approvalStore = options.approvalStore;
    this.automod = options.automod;
    this.getSnapshot = options.getSnapshot;
  }

  private buildTrustedOwnerWindow(
    snapshot: TrustGateSnapshot,
    consumedKeys: ReadonlySet<string>,
  ): {
    readonly windowEntries: readonly TrustMessageEntry[];
    readonly ownerMessages: readonly AutomodOwnerMessage[];
    readonly validSources: string[];
  } {
    const windowEntries = snapshot.ownerMessages.slice(-maxOwnerWindowMessages);

    const replyToStartIndex = Math.max(
      0,
      windowEntries.length - maxReplyToRecentMessages,
    );
    const ownerMessages: AutomodOwnerMessage[] = windowEntries.map(
      (entry, index) => {
        const canAuthorize =
          !consumedKeys.has(entry.key) && entry.text.trim().length > 0;
        const includeReplyTo =
          index >= replyToStartIndex && Boolean(entry.replyTo?.trim());
        return {
          ...(canAuthorize ? { source: `message:${index}` } : {}),
          key: entry.key,
          at: entry.at,
          text: excerptText(entry.text, maxMessagePreviewChars),
          can_authorize: canAuthorize,
          ...(includeReplyTo
            ? { reply_to: excerptText(entry.replyTo!, maxReplyToPreviewChars) }
            : {}),
        };
      },
    );

    const validSources: string[] = ["read"];
    for (const msg of ownerMessages) {
      if (msg.can_authorize && msg.source) {
        validSources.push(msg.source);
      }
    }

    return { windowEntries, ownerMessages, validSources };
  }

  async authorizeBrowserAction(input: {
    readonly action: string;
    readonly currentUrl?: string;
    readonly currentTitle?: string;
    readonly snapshotExcerpt?: string;
    readonly arguments: Record<string, unknown>;
    readonly signal?: AbortSignal;
  }): Promise<BrowserTrustDecision> {
    input.signal?.throwIfAborted();

    const rawArgs = input.arguments;
    const argsJson = canonicalJsonStringify(rawArgs);
    const snapshot = this.getSnapshot();
    const consumedKeys = await this.approvalStore.getConsumedKeys();
    const { ownerMessages, validSources } = this.buildTrustedOwnerWindow(
      snapshot,
      consumedKeys,
    );

    const verdict = await this.automod.evaluateBrowserAction({
      turnOrigin: "main",
      ownerMessages,
      validSources,
      proposedAction: {
        action: input.action,
        currentUrl: input.currentUrl,
        currentTitle: input.currentTitle,
        snapshotExcerpt: input.snapshotExcerpt,
        arguments: rawArgs,
      },
      signal: input.signal,
    });

    if (verdict.unconfigured) {
      return {
        allowed: false,
        unconfigured: true,
        reason: verdict.reason,
      };
    }

    if (verdict.errored) {
      return {
        allowed: false,
        reason: verdict.reason,
      };
    }

    const sourceValid =
      verdict.allow &&
      verdict.source !== null &&
      validSources.includes(verdict.source);

    if (!sourceValid) {
      logger.info(
        `Blocked browser action "${input.action}" (scope=${this.scope}): ${verdict.reason}`,
        { subsystem: "automod" },
      );
      return {
        allowed: false,
        reason: verdict.reason,
      };
    }

    this.assertUnchanged(rawArgs, argsJson, input.signal);
    logger.info(
      `Allowed browser action "${input.action}" (source=${verdict.source}, scope=${this.scope})`,
      { subsystem: "automod" },
    );
    return { allowed: true, source: verdict.source! };
  }

  private assertUnchanged(
    rawArgs: Record<string, unknown>,
    expectedJson: string,
    signal?: AbortSignal,
  ): void {
    signal?.throwIfAborted();
    if (canonicalJsonStringify(rawArgs) !== expectedJson) {
      throw new Error(
        "Browser action arguments changed while authorization was being checked.",
      );
    }
  }
}
