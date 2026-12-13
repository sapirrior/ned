import {
  type AgentReasoningLevel,
  CURRENT_TRANSCRIPT_VERSION,
  type FileThreadStore,
  generateText,
  type ModelMessage,
  type NewTranscriptEntry,
  type ThreadMetadata,
  type TranscriptEntry,
} from "@amaranthic/hernex";
import { defaultFallbackContextTokens } from "../constants/index.ts";
import { buildCompactorPrompt } from "../prompts/index.ts";
import { findModelContextLimit } from "./ContextFinder.ts";
import { logger } from "./Logger.ts";

const defaultMaxRetries = 3;
const defaultInitialRetryDelayMs = 500;
const defaultSinglePassMaxChars = 60_000;
const defaultChunkMaxChars = 40_000;

export interface CompactMessagesInput {
  readonly model: string;
  readonly contextModel?: string;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly messages: readonly ModelMessage[];
  readonly abortSignal?: AbortSignal;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
  readonly singlePassMaxChars?: number;
  readonly chunkMaxChars?: number;
}

export interface CompactionResult {
  readonly ok: boolean;
  readonly summary: string | null;
  readonly error: string | null;
  readonly attempts: number;
}

function serializeMessageContent(content: ModelMessage["content"]): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return JSON.stringify(content);
  }

  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") {
      parts.push(part.text);
    } else if (part.type === "reasoning" && typeof part.text === "string") {
      continue;
    } else if (part.type === "tool-call") {
      parts.push(
        `[tool-call ${part.toolName}]: ${JSON.stringify(part.input ?? {})}`,
      );
    } else if (part.type === "tool-result") {
      parts.push(
        `[tool-result ${part.toolName}]: ${JSON.stringify(part.output ?? null)}`,
      );
    } else {
      parts.push(`[${part.type}]`);
    }
  }
  return parts.join("\n");
}

function formatMessageBlocks(messages: readonly ModelMessage[]): string[] {
  const blocks: string[] = [];
  for (const message of messages) {
    const body = serializeMessageContent(message.content).trim();
    if (!body) continue;
    blocks.push(`[${message.role.toUpperCase()}]\n${body}`);
  }
  return blocks;
}

export function formatMessagesForCompaction(
  messages: readonly ModelMessage[],
): string {
  return formatMessageBlocks(messages).join("\n\n");
}

function sliceOversizedBlock(text: string, maxChars: number): string[] {
  const slices: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(offset + maxChars, text.length);
    if (end < text.length && end > offset + 1) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end--;
      }
    }
    slices.push(text.slice(offset, end));
    offset = end;
  }
  return slices;
}

function splitBlocksIntoChunks(
  blocks: readonly string[],
  singlePassMaxChars: number,
  chunkMaxChars: number,
): string[] {
  const fullText = blocks.join("\n\n");
  if (!fullText) return [];
  if (fullText.length <= singlePassMaxChars) {
    return [fullText];
  }

  const normalizedBlocks: string[] = [];
  for (const block of blocks) {
    if (block.length <= chunkMaxChars) {
      normalizedBlocks.push(block);
    } else {
      normalizedBlocks.push(...sliceOversizedBlock(block, chunkMaxChars));
    }
  }

  const chunks: string[] = [];
  let current = "";
  for (const block of normalizedBlocks) {
    if (!current) {
      current = block;
      continue;
    }
    if (current.length + 2 + block.length <= chunkMaxChars) {
      current = `${current}\n\n${block}`;
    } else {
      chunks.push(current);
      current = block;
    }
  }
  if (current) {
    chunks.push(current);
  }
  return chunks;
}

async function waitWithAbort(
  delayMs: number,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (delayMs <= 0) return;
  if (abortSignal?.aborted) {
    throw abortSignal.reason ?? new Error("Compaction aborted.");
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);

    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortSignal?.reason ?? new Error("Compaction aborted."));
    };

    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function runPromptWithRetries(
  input: CompactMessagesInput,
  system: string,
  prompt: string,
  maxAttempts: number,
  baseDelayMs: number,
): Promise<CompactionResult> {
  let lastError = "Unknown compaction error.";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (input.abortSignal?.aborted) {
      return {
        ok: false,
        summary: null,
        error: "Compaction aborted.",
        attempts: attempt - 1,
      };
    }

    try {
      const result = await generateText({
        model: input.model,
        apiKey: input.apiKey,
        baseUrl: input.baseUrl,
        system,
        prompt,
        maxRetries: 0,
        ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
      });

      const summary = result.text.trim();
      if (!summary) {
        throw new Error("Compactor returned an empty summary.");
      }

      return {
        ok: true,
        summary,
        error: null,
        attempts: attempt,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      logger.warn(
        `Compaction attempt ${attempt}/${maxAttempts} failed: ${lastError}`,
        { subsystem: "engine" },
      );

      if (input.abortSignal?.aborted) {
        return {
          ok: false,
          summary: null,
          error: lastError,
          attempts: attempt,
        };
      }

      if (attempt < maxAttempts) {
        try {
          await waitWithAbort(
            baseDelayMs * 2 ** (attempt - 1),
            input.abortSignal,
          );
        } catch (abortErr) {
          return {
            ok: false,
            summary: null,
            error:
              abortErr instanceof Error ? abortErr.message : String(abortErr),
            attempts: attempt,
          };
        }
      }
    }
  }

  return {
    ok: false,
    summary: null,
    error: lastError,
    attempts: maxAttempts,
  };
}

export async function compactMessages(
  input: CompactMessagesInput,
): Promise<CompactionResult> {
  const blocks = formatMessageBlocks(input.messages);
  if (blocks.length === 0) {
    return {
      ok: false,
      summary: null,
      error: "No messages to compact.",
      attempts: 0,
    };
  }

  const singlePassMaxChars = Math.max(
    1,
    input.singlePassMaxChars ?? defaultSinglePassMaxChars,
  );
  const chunkMaxChars = Math.max(
    1,
    input.chunkMaxChars ?? defaultChunkMaxChars,
  );
  const chunks = splitBlocksIntoChunks(
    blocks,
    singlePassMaxChars,
    chunkMaxChars,
  );

  const maxAttempts = Math.max(1, input.maxRetries ?? defaultMaxRetries);
  const baseDelayMs = Math.max(
    0,
    input.retryDelayMs ?? defaultInitialRetryDelayMs,
  );
  const system = buildCompactorPrompt();

  let runningSummary: string | null = null;
  let totalAttempts = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const prompt =
      chunks.length === 1
        ? `Compact the following conversation history into a structured handoff summary:\n\n${chunk}`
        : i === 0
          ? `Compact chunk 1/${chunks.length} of the conversation history into a structured handoff summary:\n\n${chunk}`
          : `Merge <previous-summary> with chunk ${i + 1}/${chunks.length} of newer conversation history into one updated structured handoff summary:\n\n<previous-summary>\n${runningSummary}\n</previous-summary>\n\n<transcript-chunk>\n${chunk}\n</transcript-chunk>`;

    const stepResult = await runPromptWithRetries(
      input,
      system,
      prompt,
      maxAttempts,
      baseDelayMs,
    );
    totalAttempts += stepResult.attempts;

    if (!stepResult.ok || !stepResult.summary) {
      return {
        ok: false,
        summary: null,
        error: stepResult.error,
        attempts: totalAttempts,
      };
    }

    runningSummary = stepResult.summary;
  }

  return {
    ok: true,
    summary: runningSummary,
    error: null,
    attempts: totalAttempts,
  };
}

const defaultCompactThresholdRatio = 0.75;

export interface MaybeCompactThreadOptions {
  readonly homeDir: string;
  readonly threadStore: FileThreadStore;
  readonly threadId: string;
  readonly messages: readonly ModelMessage[];
  readonly lastStepTokens: number | undefined;
  readonly model: string;
  readonly contextModel?: string;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly reasoning: AgentReasoningLevel;
  readonly userPrompt: string;
  readonly thresholdRatio?: number;
  readonly abortSignal?: AbortSignal;
}

export interface CompactThreadOutcome {
  readonly compacted: boolean;
  readonly seedMessages?: readonly ModelMessage[];
}

export function estimateMessagesTokens(
  messages: readonly ModelMessage[],
  extraText = "",
): number {
  let totalChars = extraText.length;
  for (const msg of messages) {
    totalChars += JSON.stringify(msg).length;
  }
  return Math.ceil(totalChars / 4);
}

async function writeCompactedSeedTranscript(
  threadStore: FileThreadStore,
  threadId: string,
  homeDir: string,
  model: string,
  reasoning: AgentReasoningLevel,
  seedUserPrompt: string,
  seedMessages: readonly ModelMessage[],
): Promise<void> {
  await threadStore.createThread({
    id: threadId,
    workingDirectory: homeDir,
    model,
    reasoning,
  });

  const baseTimestamp = Date.now();
  await threadStore.appendTranscript(threadId, {
    version: CURRENT_TRANSCRIPT_VERSION,
    type: "turnStarted",
    turnIndex: 0,
    userPrompt: seedUserPrompt,
    timestamp: baseTimestamp,
  });
  for (let i = 0; i < seedMessages.length; i++) {
    await threadStore.appendTranscript(threadId, {
      version: CURRENT_TRANSCRIPT_VERSION,
      type: "modelMessage",
      turnIndex: 0,
      message: seedMessages[i]!,
      timestamp: baseTimestamp + 1 + i,
    });
  }
  await threadStore.appendTranscript(threadId, {
    version: CURRENT_TRANSCRIPT_VERSION,
    type: "turnFinished",
    turnIndex: 0,
    finishReason: "completed",
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    timestamp: baseTimestamp + seedMessages.length + 1,
  });
}

async function restoreThreadSnapshot(
  threadStore: FileThreadStore,
  threadId: string,
  homeDir: string,
  originalMeta: ThreadMetadata | undefined,
  originalTranscript: readonly TranscriptEntry[],
): Promise<void> {
  await threadStore.deleteThread(threadId).catch(() => {});
  if (!originalMeta) return;

  await threadStore.createThread({
    id: threadId,
    workingDirectory: originalMeta.workingDirectory || homeDir,
    model: originalMeta.model ?? undefined,
    reasoning: originalMeta.reasoning ?? undefined,
    title: originalMeta.title ?? undefined,
    tags: originalMeta.tags,
  });

  for (const entry of originalTranscript) {
    const { sequence: _sequence, ...rest } = entry;
    await threadStore.appendTranscript(threadId, rest as NewTranscriptEntry);
  }
}

export async function maybeCompactThread(
  options: MaybeCompactThreadOptions,
): Promise<CompactThreadOutcome> {
  if (options.messages.length === 0 || options.abortSignal?.aborted) {
    return { compacted: false };
  }

  try {
    const resolvedLimit = await findModelContextLimit(
      options.contextModel ?? options.model,
      {
        homeDir: options.homeDir,
        abortSignal: options.abortSignal,
      },
    );
    if (options.abortSignal?.aborted) {
      return { compacted: false };
    }
    const contextLimit = resolvedLimit ?? defaultFallbackContextTokens;

    const estimatedTokens =
      options.lastStepTokens !== undefined
        ? options.lastStepTokens + Math.ceil(options.userPrompt.length / 4)
        : estimateMessagesTokens(options.messages, options.userPrompt);

    const ratio = options.thresholdRatio ?? defaultCompactThresholdRatio;
    const thresholdTokens = Math.floor(contextLimit * ratio);
    if (estimatedTokens < thresholdTokens) {
      return { compacted: false };
    }

    logger.info(
      `Auto-compacting thread "${options.threadId}" (estimatedTokens=${estimatedTokens}, contextLimit=${contextLimit}, threshold=${thresholdTokens})`,
      { subsystem: "engine" },
    );

    const result = await compactMessages({
      model: options.model,
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      messages: options.messages,
      abortSignal: options.abortSignal,
    });

    if (options.abortSignal?.aborted || !result.ok || !result.summary) {
      logger.warn(
        `Auto-compaction skipped for "${options.threadId}": ${result.error ?? "empty summary"}`,
        { subsystem: "engine" },
      );
      return { compacted: false };
    }

    const seedUserPrompt = `<compacted-context>\n${result.summary}\n</compacted-context>`;
    const seedMessages: ModelMessage[] = [
      {
        role: "user",
        content: seedUserPrompt,
      },
      {
        role: "assistant",
        content:
          "Understood. I have the compacted conversation context and am ready to continue.",
      },
    ];

    if (options.abortSignal?.aborted) {
      return { compacted: false };
    }

    // Phase 1: Stage and verify the compacted thread under a temporary ID before touching threadId.
    const stagingId = `compact-${crypto.randomUUID()}`;
    try {
      await writeCompactedSeedTranscript(
        options.threadStore,
        stagingId,
        options.homeDir,
        options.model,
        options.reasoning,
        seedUserPrompt,
        seedMessages,
      );
      const stagedMessages = await options.threadStore.getMessages(stagingId);
      if (stagedMessages.length !== seedMessages.length) {
        throw new Error(
          `Staged compaction verification failed: expected ${seedMessages.length} messages, got ${stagedMessages.length}`,
        );
      }
    } finally {
      await options.threadStore.deleteThread(stagingId).catch(() => {});
    }

    if (options.abortSignal?.aborted) {
      return { compacted: false };
    }

    // Phase 2: Snapshot original thread, then replace with rollback on any commit failure.
    const originalMeta = await options.threadStore.getThread(options.threadId);
    const originalTranscript = await options.threadStore.getTranscript(
      options.threadId,
    );

    try {
      await options.threadStore.deleteThread(options.threadId);
      await writeCompactedSeedTranscript(
        options.threadStore,
        options.threadId,
        options.homeDir,
        options.model,
        options.reasoning,
        seedUserPrompt,
        seedMessages,
      );
    } catch (commitErr) {
      logger.error(
        `Compaction commit failed for "${options.threadId}"; restoring original thread`,
        commitErr,
        { subsystem: "engine" },
      );
      await restoreThreadSnapshot(
        options.threadStore,
        options.threadId,
        options.homeDir,
        originalMeta,
        originalTranscript,
      ).catch((restoreErr) => {
        logger.error(
          `Failed to restore thread "${options.threadId}" after compaction failure`,
          restoreErr,
          { subsystem: "engine" },
        );
      });
      return { compacted: false };
    }

    logger.info(
      `Auto-compaction completed for "${options.threadId}" (summaryChars=${result.summary.length}, attempts=${result.attempts})`,
      { subsystem: "engine" },
    );

    return {
      compacted: true,
      seedMessages,
    };
  } catch (err) {
    logger.warn(
      `Auto-compaction failed for "${options.threadId}", continuing without compacting: ${err instanceof Error ? err.message : String(err)}`,
      { subsystem: "engine" },
    );
    return { compacted: false };
  }
}
