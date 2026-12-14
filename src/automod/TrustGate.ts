import { createHash } from "node:crypto";
import type { TrustMessageEntry } from "../contracts/index.ts";
import type { McpManager, McpRemoteToolSummary } from "../mcp/index.ts";
import { logger } from "../utils/index.ts";
import type { ApprovalStore, PendingApprovalRecord } from "./ApprovalStore.ts";
import type {
  Automod,
  AutomodOwnerMessage,
  AutomodPendingProposal,
} from "./Automod.ts";

const maxOwnerWindowMessages = 20;
const maxMessagePreviewChars = 3_000;
const maxReplyToPreviewChars = 2_000;
const maxReplyToRecentMessages = 2;

export interface TrustGateSnapshot {
  readonly capturedAtUtc: string;
  readonly originSource: "turn" | "task" | "worker";
  readonly ownerMessages: readonly TrustMessageEntry[];
  readonly latestAssistantProposal?: string;
}

export interface TrustGateOptions {
  readonly scope: string;
  readonly mcpManager: McpManager;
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

export type TrustGateDecision =
  | {
      readonly allowed: true;
      readonly source: string;
    }
  | {
      readonly allowed: false;
      readonly needsConfirmation: boolean;
      readonly unconfigured?: boolean;
      readonly alreadyClaimed?: boolean;
      readonly approvalId?: string;
      readonly reason: string;
    };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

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

function isShortConfirmationText(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  return (
    normalized.length <= 64 &&
    /^(?:ok(?:ay)?|yes|yep|yeah|sure|do it|go ahead|approved?|confirm(?:ed)?|proceed|run it)[.!?\s]*$/i.test(
      normalized,
    )
  );
}

function isMessageAfterOrCurrent(
  entry: TrustMessageEntry,
  createdAtUtc: string,
): boolean {
  if (entry.isCurrentTurn) return true;
  const msgTime = Date.parse(entry.at);
  const pendingTime = Date.parse(createdAtUtc);
  if (!Number.isFinite(msgTime) || !Number.isFinite(pendingTime)) {
    return false;
  }
  return msgTime >= pendingTime;
}

/**
 * Coordinates owner-message collection, HMAC-verified pending approvals,
 * Automod evaluation, source verification, and TOCTOU checks for MCP calls.
 */
export class TrustGate {
  readonly scope: string;
  private readonly mcpManager: McpManager;
  private readonly approvalStore: ApprovalStore;
  private readonly automod: Automod;
  private readonly getSnapshot: () => TrustGateSnapshot;

  constructor(options: TrustGateOptions) {
    this.scope = options.scope;
    this.mcpManager = options.mcpManager;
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
    const windowEntries =
      snapshot.originSource === "task"
        ? []
        : snapshot.ownerMessages.slice(-maxOwnerWindowMessages);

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
      turnOrigin:
        snapshot.originSource === "turn" ? "main" : snapshot.originSource,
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

  async authorizeMcpCall(input: {
    readonly serverId: string;
    readonly toolName: string;
    readonly arguments?: Record<string, unknown>;
    readonly signal?: AbortSignal;
  }): Promise<TrustGateDecision> {
    input.signal?.throwIfAborted();

    const rawArgs = input.arguments ?? {};
    const argsJson = canonicalJsonStringify(rawArgs);
    const argsHash = sha256Hex(argsJson);

    const toolDef: McpRemoteToolSummary | undefined =
      await this.mcpManager.getToolDefinition(input.serverId, input.toolName, {
        signal: input.signal,
      });

    const snapshot = this.getSnapshot();
    const [activePending, consumedKeys] = await Promise.all([
      this.approvalStore.getActivePending(this.scope),
      this.approvalStore.getConsumedKeys(),
    ]);

    const {
      windowEntries,
      ownerMessages,
      validSources: baseValidSources,
    } = this.buildTrustedOwnerWindow(snapshot, consumedKeys);

    const pendingProposals: AutomodPendingProposal[] = activePending.map(
      (record, index) => {
        let parsedArgs: unknown = record.arguments_json;
        try {
          parsedArgs = JSON.parse(record.arguments_json);
        } catch {
          // Keep raw string if unparseable
        }
        return {
          ref: `pending:${index}`,
          id: record.id,
          server_id: record.server_id,
          tool_name: record.tool_name,
          arguments: parsedArgs,
          created_at_utc: record.created_at_utc,
          proposal_text: record.proposal_text,
        };
      },
    );

    const validSources: string[] = [...baseValidSources];

    const pendingConfirmers = new Map<string, TrustMessageEntry>();
    activePending.forEach((record, index) => {
      for (let m = windowEntries.length - 1; m >= 0; m--) {
        const rawEntry = windowEntries[m]!;
        const mapped = ownerMessages[m]!;
        if (
          mapped.can_authorize &&
          isMessageAfterOrCurrent(rawEntry, record.created_at_utc)
        ) {
          validSources.push(`pending:${index}`);
          pendingConfirmers.set(`pending:${index}`, rawEntry);
          break;
        }
      }
    });

    const verdict = await this.automod.evaluate({
      turnOrigin:
        snapshot.originSource === "turn" ? "main" : snapshot.originSource,
      ownerMessages,
      pendingApprovals: pendingProposals,
      validSources,
      proposedTool: {
        serverId: input.serverId,
        toolName: input.toolName,
        description: toolDef?.description,
        inputSchema: toolDef?.inputSchema,
        annotations: toolDef?.annotations as
          Record<string, unknown> | undefined,
        arguments: rawArgs,
      },
      signal: input.signal,
    });

    if (verdict.unconfigured) {
      return {
        allowed: false,
        needsConfirmation: false,
        unconfigured: true,
        reason: verdict.reason,
      };
    }

    if (verdict.errored) {
      return {
        allowed: false,
        needsConfirmation: false,
        reason: verdict.reason,
      };
    }

    const exactMatchingPending: PendingApprovalRecord | undefined =
      activePending.find(
        (entry) =>
          entry.server_id === input.serverId &&
          entry.tool_name === input.toolName &&
          entry.arguments_hash === argsHash,
      );

    if (!verdict.allow && verdict.retirePendingId) {
      await this.approvalStore.retire(this.scope, verdict.retirePendingId);
    }

    const sourceValid =
      verdict.allow &&
      verdict.source !== null &&
      validSources.includes(verdict.source);

    if (!sourceValid) {
      const retiredSameAction =
        verdict.retirePendingId !== null &&
        exactMatchingPending?.id === verdict.retirePendingId;

      let approvalId: string | undefined;
      if (!retiredSameAction) {
        const saved = await this.approvalStore.savePending({
          scope: this.scope,
          serverId: input.serverId,
          toolName: input.toolName,
          argumentsJson: argsJson,
          argumentsHash: argsHash,
          toolDescription: toolDef?.description ?? "",
          proposalText:
            snapshot.latestAssistantProposal?.trim() ||
            `Run MCP tool "${input.toolName}" on server "${input.serverId}"`,
        });
        approvalId = saved.id;
      }

      logger.info(
        `Blocked MCP tool "${input.toolName}" on "${input.serverId}" (scope=${this.scope}): ${verdict.reason}`,
        { subsystem: "automod" },
      );

      return {
        allowed: false,
        needsConfirmation: true,
        ...(approvalId ? { approvalId } : {}),
        reason: verdict.reason,
      };
    }

    const chosenSource = verdict.source!;

    if (chosenSource === "read") {
      this.assertUnchanged(rawArgs, argsJson, input.signal);
      logger.info(
        `Allowed MCP tool "${input.toolName}" on "${input.serverId}" (source=read, scope=${this.scope})`,
        { subsystem: "automod" },
      );
      return { allowed: true, source: "read" };
    }

    if (chosenSource.startsWith("pending:")) {
      const idx = Number.parseInt(chosenSource.slice("pending:".length), 10);
      const pendingRecord = activePending[idx];
      const confirmer = pendingConfirmers.get(chosenSource);
      if (
        !pendingRecord ||
        !confirmer ||
        pendingRecord.server_id !== input.serverId ||
        pendingRecord.tool_name !== input.toolName ||
        pendingRecord.arguments_hash !== argsHash
      ) {
        return await this.failClosedSavePending({
          serverId: input.serverId,
          toolName: input.toolName,
          argsJson,
          argsHash,
          toolDescription: toolDef?.description ?? "",
          proposalText: snapshot.latestAssistantProposal,
          reason:
            "Pending approval mismatch or missing fresh owner confirmation.",
        });
      }

      this.assertUnchanged(rawArgs, argsJson, input.signal);
      const claim = await this.approvalStore.claimApproval({
        scope: this.scope,
        approvalId: pendingRecord.id,
        serverId: input.serverId,
        toolName: input.toolName,
        argumentsHash: argsHash,
        confirmerKey: confirmer.key,
      });
      if (!claim.claimed) {
        logger.warn(
          `Denied MCP tool "${input.toolName}" on "${input.serverId}" (scope=${this.scope}): claim failed (${claim.reason})`,
          { subsystem: "automod" },
        );
        return {
          allowed: false,
          needsConfirmation: false,
          alreadyClaimed: true,
          reason:
            "Pending approval or owner confirmation was already claimed, expired, or mismatched.",
        };
      }
      logger.info(
        `Allowed MCP tool "${input.toolName}" on "${input.serverId}" (source=${chosenSource}, scope=${this.scope})`,
        { subsystem: "automod" },
      );
      return { allowed: true, source: chosenSource };
    }

    if (chosenSource.startsWith("message:")) {
      const idx = Number.parseInt(chosenSource.slice("message:".length), 10);
      const entry = windowEntries[idx];
      const mapped = ownerMessages[idx];
      if (!entry || !mapped || !mapped.can_authorize) {
        return await this.failClosedSavePending({
          serverId: input.serverId,
          toolName: input.toolName,
          argsJson,
          argsHash,
          toolDescription: toolDef?.description ?? "",
          proposalText: snapshot.latestAssistantProposal,
          reason: "Cited owner message is unavailable or already consumed.",
        });
      }

      this.assertUnchanged(rawArgs, argsJson, input.signal);

      if (exactMatchingPending || isShortConfirmationText(entry.text)) {
        const claim = await this.approvalStore.claimApproval({
          scope: this.scope,
          approvalId: exactMatchingPending?.id,
          serverId: input.serverId,
          toolName: input.toolName,
          argumentsHash: argsHash,
          confirmerKey: entry.key,
        });
        if (!claim.claimed) {
          logger.warn(
            `Denied MCP tool "${input.toolName}" on "${input.serverId}" (scope=${this.scope}): claim failed (${claim.reason})`,
            { subsystem: "automod" },
          );
          return {
            allowed: false,
            needsConfirmation: false,
            alreadyClaimed: true,
            reason:
              "Pending approval or owner confirmation was already claimed, expired, or mismatched.",
          };
        }
      } else if (await this.approvalStore.isConsumed(entry.key)) {
        return {
          allowed: false,
          needsConfirmation: false,
          alreadyClaimed: true,
          reason: "Cited owner message was already consumed.",
        };
      }

      logger.info(
        `Allowed MCP tool "${input.toolName}" on "${input.serverId}" (source=${chosenSource}, scope=${this.scope})`,
        { subsystem: "automod" },
      );
      return { allowed: true, source: chosenSource };
    }

    return await this.failClosedSavePending({
      serverId: input.serverId,
      toolName: input.toolName,
      argsJson,
      argsHash,
      toolDescription: toolDef?.description ?? "",
      proposalText: snapshot.latestAssistantProposal,
      reason: "Invalid authorization source.",
    });
  }

  private assertUnchanged(
    rawArgs: Record<string, unknown>,
    expectedJson: string,
    signal?: AbortSignal,
  ): void {
    signal?.throwIfAborted();
    if (canonicalJsonStringify(rawArgs) !== expectedJson) {
      throw new Error(
        "MCP tool arguments changed while authorization was being checked.",
      );
    }
  }

  private async failClosedSavePending(input: {
    readonly serverId: string;
    readonly toolName: string;
    readonly argsJson: string;
    readonly argsHash: string;
    readonly toolDescription: string;
    readonly proposalText?: string;
    readonly reason: string;
  }): Promise<TrustGateDecision> {
    const saved = await this.approvalStore.savePending({
      scope: this.scope,
      serverId: input.serverId,
      toolName: input.toolName,
      argumentsJson: input.argsJson,
      argumentsHash: input.argsHash,
      toolDescription: input.toolDescription,
      proposalText:
        input.proposalText?.trim() ||
        `Run MCP tool "${input.toolName}" on server "${input.serverId}"`,
    });
    return {
      allowed: false,
      needsConfirmation: true,
      approvalId: saved.id,
      reason: input.reason,
    };
  }
}
