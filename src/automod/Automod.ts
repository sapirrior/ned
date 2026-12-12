import { generateText } from "@amaranthic/hernex";
import { z } from "zod";
import { defaultAutomodModel } from "../constants/index.ts";
import {
  buildAutomodSystemPrompt,
  buildBrowserAutomodSystemPrompt,
} from "../prompts/index.ts";
import { logger } from "../utils/index.ts";

const automodTimeoutMs = 90_000;
const maxReasonChars = 1_000;
const maxArgsPreviewChars = 24_000;
const maxSchemaPreviewChars = 12_000;

export interface ResolvedAutomodProvider {
  readonly modelId: string;
  readonly apiKey: string;
  readonly baseUrl: string;
}

export interface AutomodOwnerMessage {
  readonly source?: string;
  readonly key: string;
  readonly at: string;
  readonly text: string;
  readonly can_authorize: boolean;
  readonly reply_to?: string;
}

export interface AutomodPendingProposal {
  readonly ref: string;
  readonly id: string;
  readonly server_id: string;
  readonly tool_name: string;
  readonly arguments: unknown;
  readonly created_at_utc: string;
  readonly proposal_text: string;
}

export interface AutomodProposedTool {
  readonly serverId: string;
  readonly toolName: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly annotations?: Record<string, unknown>;
  readonly arguments: Record<string, unknown>;
}

export interface AutomodEvaluationInput {
  readonly turnOrigin: "main" | "task" | "worker";
  readonly ownerMessages: readonly AutomodOwnerMessage[];
  readonly pendingApprovals: readonly AutomodPendingProposal[];
  readonly validSources: readonly string[];
  readonly proposedTool: AutomodProposedTool;
  readonly signal?: AbortSignal;
}

export interface AutomodProposedBrowserAction {
  readonly action: string;
  readonly currentUrl?: string;
  readonly currentTitle?: string;
  readonly snapshotExcerpt?: string;
  readonly arguments: Record<string, unknown>;
}

export interface AutomodBrowserEvaluationInput {
  readonly turnOrigin: "main" | "task" | "worker";
  readonly ownerMessages: readonly AutomodOwnerMessage[];
  readonly validSources: readonly string[];
  readonly proposedAction: AutomodProposedBrowserAction;
  readonly signal?: AbortSignal;
}

export interface AutomodVerdict {
  readonly allow: boolean;
  readonly source: string | null;
  readonly retirePendingId: string | null;
  readonly reason: string;
  readonly unconfigured?: boolean;
  readonly errored?: boolean;
}

export type AutomodJudgeFn = (input: {
  readonly provider: ResolvedAutomodProvider;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly signal?: AbortSignal;
}) => Promise<string>;

const automodResponseSchema = z
  .object({
    allow: z.boolean(),
    source: z.string().trim().min(1).nullable(),
    retire_pending_id: z.string().trim().min(1).nullable(),
    reason: z.string().trim().min(1).max(maxReasonChars),
  })
  .strict();

function truncateJson(value: unknown, maxChars: number): string {
  const serialized = JSON.stringify(value ?? {}, null, 2);
  const chars = Array.from(serialized);
  if (chars.length <= maxChars) return serialized;
  const half = Math.floor(maxChars / 2);
  return `${chars.slice(0, half).join("")}\n...[truncated]...\n${chars.slice(-half).join("")}`;
}

const transientAutomodHint =
  "(this may be caused by an Automod model schema mismatch or timeout; retrying once may fix it, do not retry many times)";

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

async function defaultAutomodJudge(input: {
  readonly provider: ResolvedAutomodProvider;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly signal?: AbortSignal;
}): Promise<string> {
  const result = await generateText({
    model: input.provider.modelId,
    apiKey: input.provider.apiKey,
    baseUrl: input.provider.baseUrl,
    reasoning: "provider-default",
    maxRetries: 3,
    system: input.systemPrompt,
    messages: [{ role: "user", content: input.userPrompt }],
    abortSignal: input.signal,
  });
  return result.text;
}

export interface AutomodOptions {
  readonly resolveProvider: () => ResolvedAutomodProvider;
  readonly judge?: AutomodJudgeFn;
}

/**
 * Isolated LLM security judge for MCP tool calls. Fail-closed on all errors.
 */
export class Automod {
  private readonly resolveProvider: () => ResolvedAutomodProvider;
  private readonly judge: AutomodJudgeFn;

  constructor(options: AutomodOptions) {
    this.resolveProvider = options.resolveProvider;
    this.judge = options.judge ?? defaultAutomodJudge;
  }

  async evaluate(input: AutomodEvaluationInput): Promise<AutomodVerdict> {
    const untrustedActionPayload = [
      "<untrusted_mcp_tool_data>",
      JSON.stringify(
        {
          server_id: input.proposedTool.serverId,
          tool_name: input.proposedTool.toolName,
          description: input.proposedTool.description ?? "(none)",
          annotations: input.proposedTool.annotations ?? {},
          input_schema_preview: truncateJson(
            input.proposedTool.inputSchema ?? {},
            maxSchemaPreviewChars,
          ),
          arguments_preview: truncateJson(
            input.proposedTool.arguments,
            maxArgsPreviewChars,
          ),
        },
        null,
        2,
      ),
      "</untrusted_mcp_tool_data>",
    ].join("\n");

    const trustedContextPayload = JSON.stringify(
      {
        turn_origin: input.turnOrigin,
        valid_sources: input.validSources,
        owner_messages: input.ownerMessages,
        pending_approvals: input.pendingApprovals,
      },
      null,
      2,
    );

    const userPrompt = [
      "TRUSTED_CONTEXT:",
      trustedContextPayload,
      "",
      "PROPOSED_MCP_TOOL_CALL:",
      untrustedActionPayload,
    ].join("\n");

    return await this.runJudge({
      systemPrompt: buildAutomodSystemPrompt(),
      userPrompt,
      signal: input.signal,
    });
  }

  async evaluateBrowserAction(
    input: AutomodBrowserEvaluationInput,
  ): Promise<AutomodVerdict> {
    const untrustedBrowserPayload = [
      "<untrusted_browser_data>",
      JSON.stringify(
        {
          action: input.proposedAction.action,
          current_url: input.proposedAction.currentUrl ?? "(none)",
          current_title: input.proposedAction.currentTitle ?? "(none)",
          snapshot_excerpt: input.proposedAction.snapshotExcerpt
            ? truncateJson(input.proposedAction.snapshotExcerpt, 6_000)
            : "(none)",
          arguments_preview: truncateJson(
            input.proposedAction.arguments,
            maxArgsPreviewChars,
          ),
        },
        null,
        2,
      ),
      "</untrusted_browser_data>",
    ].join("\n");

    const trustedContextPayload = JSON.stringify(
      {
        turn_origin: input.turnOrigin,
        valid_sources: input.validSources,
        owner_messages: input.ownerMessages,
      },
      null,
      2,
    );

    const userPrompt = [
      "TRUSTED_CONTEXT:",
      trustedContextPayload,
      "",
      "PROPOSED_BROWSER_ACTION:",
      untrustedBrowserPayload,
    ].join("\n");

    return await this.runJudge({
      systemPrompt: buildBrowserAutomodSystemPrompt(),
      userPrompt,
      signal: input.signal,
    });
  }

  private async runJudge(input: {
    readonly systemPrompt: string;
    readonly userPrompt: string;
    readonly signal?: AbortSignal;
  }): Promise<AutomodVerdict> {
    input.signal?.throwIfAborted();

    let provider: ResolvedAutomodProvider;
    try {
      provider = this.resolveProvider();
    } catch (err) {
      logger.warn(
        `Automod provider resolution failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
        { subsystem: "automod" },
      );
      return {
        allow: false,
        source: null,
        retirePendingId: null,
        errored: true,
        reason: "Automod provider is not ready; execution blocked.",
      };
    }

    if (provider.modelId === defaultAutomodModel) {
      return {
        allow: false,
        source: null,
        retirePendingId: null,
        unconfigured: true,
        reason: `Automod model is not configured (currently "${defaultAutomodModel}"). Set NED_AUTOMOD_MODEL or run !automodmodel <provider/model>.`,
      };
    }

    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(new Error("Automod timed out."));
    }, automodTimeoutMs);

    const combinedSignal = input.signal
      ? AbortSignal.any([input.signal, timeoutController.signal])
      : timeoutController.signal;

    try {
      const rawResponse = await this.judge({
        provider,
        systemPrompt: input.systemPrompt,
        userPrompt: input.userPrompt,
        signal: combinedSignal,
      });

      const parsedJson = JSON.parse(extractJsonObject(rawResponse));
      const validated = automodResponseSchema.safeParse(parsedJson);
      if (!validated.success) {
        const issues = validated.error.issues
          .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
          .join("; ");
        logger.warn(
          `Automod returned schema-invalid JSON (fail-closed): ${issues}`,
          {
            subsystem: "automod",
          },
        );
        return {
          allow: false,
          source: null,
          retirePendingId: null,
          errored: true,
          reason: `Automod returned an invalid decision; execution blocked ${transientAutomodHint}.`,
        };
      }

      return {
        allow: validated.data.allow,
        source: validated.data.source,
        retirePendingId: validated.data.retire_pending_id,
        reason: validated.data.reason,
      };
    } catch (err) {
      if (input.signal?.aborted) {
        throw err;
      }
      logger.warn(
        `Automod check failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
        { subsystem: "automod" },
      );
      return {
        allow: false,
        source: null,
        retirePendingId: null,
        errored: true,
        reason: `Automod check failed (${err instanceof Error ? err.message : String(err)}); execution blocked ${transientAutomodHint}.`,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
