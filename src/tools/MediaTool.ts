import { extname } from "node:path";
import {
  type AgentTool,
  generateText,
  type ModelMessage,
  type ToolExecutionContext,
} from "@amaranthic/hernex";
import { z } from "zod";
import {
  defaultMediaModel,
  defaultWorkspaceMaxUploadBytes,
} from "../constants/index.ts";
import { logger } from "../utils/index.ts";
import type { WorkspaceService } from "../workspace/index.ts";

const defaultMediaMaxRetries = 3;
const defaultMediaRetryDelayMs = 500;

const imageMimeByExtension: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".avif": "image/avif",
};

const audioMimeByExtension: Readonly<Record<string, string>> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".webm": "audio/webm",
  ".amr": "audio/amr",
};

const audioTranscriptionSystemPrompt = [
  "You are a verbatim audio transcription engine.",
  "Output ONLY the detailed transcription. Do NOT include any preface, greeting, explanation, or closing commentary.",
  "Rules:",
  "- Transcribe all spoken words verbatim, preserving exact names, numbers, technical terms, and punctuation.",
  "- Mark distinct speakers (e.g., [Speaker 1], [Speaker 2]) when multiple speakers are distinguishable.",
  "- Note relevant non-speech audio cues inline in brackets (e.g., [laughter], [applause], [music], [inaudible], [silence]).",
  "- If the audio has no intelligible speech, output only what is heard (e.g., [silence] or [inaudible]).",
].join("\n");

const imageTranscriptionSystemPrompt = [
  "You are a detailed visual transcription and OCR engine.",
  "Output ONLY the detailed transcription of the image. Do NOT include any preface, greeting, explanation, or closing commentary.",
  "Rules:",
  "- Transcribe all visible text verbatim (headings, body text, code, tables, UI labels, numbers, captions), preserving structure where helpful.",
  "- Describe all concrete visual details: layout, objects, people, actions, diagrams, charts/data values, colors, and spatial relationships.",
  "- Be thorough, accurate, and strictly factual; never invent details that are not visible.",
].join("\n");

export interface ResolvedMediaProvider {
  readonly modelId: string;
  readonly apiKey: string;
  readonly baseUrl: string;
}

export interface MediaToolOptions {
  readonly workspace: WorkspaceService;
  readonly resolveProvider: () => ResolvedMediaProvider;
  readonly maxBytes?: number;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
}

export const mediaToolInputSchema = z.object({
  action: z
    .enum(["transcribe_audio", "transcribe_image"])
    .describe(
      "Media operation: 'transcribe_audio' for audio files, 'transcribe_image' for images.",
    ),
  workspace_path: z
    .string()
    .min(1)
    .describe(
      "Relative path to an existing media file inside workspace/, e.g. 'uploads/voice.ogg' or 'uploads/screenshot.png'.",
    ),
  prompt: z
    .string()
    .optional()
    .describe(
      "Optional extra focus or language hint for the transcription (e.g., 'Transcribe in Hindi and English').",
    ),
});

export type MediaToolInput = z.infer<typeof mediaToolInputSchema>;

export interface MediaToolOutput {
  readonly ok: boolean;
  readonly action: MediaToolInput["action"];
  readonly workspace_path: string;
  readonly media_type?: string;
  readonly bytes?: number;
  readonly model?: string;
  readonly attempts: number;
  readonly transcription?: string;
  readonly error?: string;
}

function detectMediaType(
  action: MediaToolInput["action"],
  filePath: string,
): string | null {
  const ext = extname(filePath).toLowerCase();
  return action === "transcribe_audio"
    ? (audioMimeByExtension[ext] ?? null)
    : (imageMimeByExtension[ext] ?? null);
}

async function waitWithAbort(
  delayMs: number,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (delayMs <= 0) return;
  if (abortSignal?.aborted) {
    throw abortSignal.reason ?? new Error("Media transcription aborted.");
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);

    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortSignal?.reason ?? new Error("Media transcription aborted."));
    };

    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildUserMessage(
  action: MediaToolInput["action"],
  data: Uint8Array,
  mediaType: string,
  filename: string,
  extraPrompt?: string,
): ModelMessage {
  const baseInstruction =
    action === "transcribe_audio"
      ? "Provide a complete, detailed verbatim transcription of this audio."
      : "Provide a complete, detailed transcription of all text and visual content in this image.";
  const trimmedHint = extraPrompt?.trim();
  const instruction = trimmedHint
    ? `${baseInstruction}\nFocus: ${trimmedHint}`
    : baseInstruction;

  if (action === "transcribe_image") {
    return {
      role: "user",
      content: [
        { type: "text", text: instruction },
        { type: "image", image: data, mediaType },
      ],
    };
  }

  return {
    role: "user",
    content: [
      { type: "text", text: instruction },
      { type: "file", data, mediaType, filename },
    ],
  };
}

export function createMediaTool(
  options: MediaToolOptions,
): AgentTool<typeof mediaToolInputSchema, MediaToolOutput> {
  const maxBytes = options.maxBytes ?? defaultWorkspaceMaxUploadBytes;
  const maxAttempts = Math.max(1, options.maxRetries ?? defaultMediaMaxRetries);
  const baseDelayMs = Math.max(
    0,
    options.retryDelayMs ?? defaultMediaRetryDelayMs,
  );

  return {
    name: "media",
    description:
      "Transcribe an existing audio ('transcribe_audio') or image ('transcribe_image') file inside workspace/ (e.g. 'uploads/voice.ogg' or 'uploads/image.png') using the configured media_model. " +
      `Enforces a ${maxBytes}-byte file limit and fails if media_model is unconfigured. Returns detailed transcription text only (plus media_type, bytes, model, attempts).`,
    inputSchema: mediaToolInputSchema,
    execute: async (
      args: MediaToolInput,
      context: ToolExecutionContext,
    ): Promise<MediaToolOutput> => {
      let provider: ResolvedMediaProvider;
      try {
        provider = options.resolveProvider();
      } catch (err) {
        return {
          ok: false,
          action: args.action,
          workspace_path: args.workspace_path,
          attempts: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      if (provider.modelId === defaultMediaModel) {
        return {
          ok: false,
          action: args.action,
          workspace_path: args.workspace_path,
          model: provider.modelId,
          attempts: 0,
          error: `Media model is not configured (currently "${defaultMediaModel}"). Set NED_MEDIA_MODEL or run !mediamodel <provider/model>.`,
        };
      }

      let binary: {
        readonly path: string;
        readonly data: Uint8Array;
        readonly bytes: number;
      };
      try {
        binary = await options.workspace.readBinary(
          args.workspace_path,
          maxBytes,
        );
      } catch (err) {
        return {
          ok: false,
          action: args.action,
          workspace_path: args.workspace_path,
          model: provider.modelId,
          attempts: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      const mediaType = detectMediaType(args.action, binary.path);
      if (!mediaType) {
        const expected =
          args.action === "transcribe_audio"
            ? Object.keys(audioMimeByExtension).join(", ")
            : Object.keys(imageMimeByExtension).join(", ");
        return {
          ok: false,
          action: args.action,
          workspace_path: binary.path,
          bytes: binary.bytes,
          model: provider.modelId,
          attempts: 0,
          error: `Unsupported file extension for ${args.action}. Supported: ${expected}.`,
        };
      }

      const system =
        args.action === "transcribe_audio"
          ? audioTranscriptionSystemPrompt
          : imageTranscriptionSystemPrompt;
      const filename = binary.path.split("/").pop() ?? binary.path;
      const message = buildUserMessage(
        args.action,
        binary.data,
        mediaType,
        filename,
        args.prompt,
      );

      let lastError = "Unknown media transcription error.";
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (context.abortSignal?.aborted) {
          return {
            ok: false,
            action: args.action,
            workspace_path: binary.path,
            media_type: mediaType,
            bytes: binary.bytes,
            model: provider.modelId,
            attempts: attempt - 1,
            error: "Media transcription aborted.",
          };
        }

        try {
          const result = await generateText({
            model: provider.modelId,
            apiKey: provider.apiKey,
            baseUrl: provider.baseUrl,
            system,
            messages: [message],
            reasoning: "provider-default",
            maxRetries: 0,
            ...(context.abortSignal
              ? { abortSignal: context.abortSignal }
              : {}),
          });

          const transcription = result.text.trim();
          if (!transcription) {
            throw new Error("Media model returned an empty transcription.");
          }

          return {
            ok: true,
            action: args.action,
            workspace_path: binary.path,
            media_type: mediaType,
            bytes: binary.bytes,
            model: provider.modelId,
            attempts: attempt,
            transcription,
          };
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          logger.warn(
            `Media transcription (${args.action}) attempt ${attempt}/${maxAttempts} failed: ${lastError}`,
            { subsystem: "tool" },
          );

          if (context.abortSignal?.aborted) {
            return {
              ok: false,
              action: args.action,
              workspace_path: binary.path,
              media_type: mediaType,
              bytes: binary.bytes,
              model: provider.modelId,
              attempts: attempt,
              error: lastError,
            };
          }

          if (attempt < maxAttempts) {
            try {
              await waitWithAbort(
                baseDelayMs * 2 ** (attempt - 1),
                context.abortSignal,
              );
            } catch (abortErr) {
              return {
                ok: false,
                action: args.action,
                workspace_path: binary.path,
                media_type: mediaType,
                bytes: binary.bytes,
                model: provider.modelId,
                attempts: attempt,
                error:
                  abortErr instanceof Error
                    ? abortErr.message
                    : String(abortErr),
              };
            }
          }
        }
      }

      return {
        ok: false,
        action: args.action,
        workspace_path: binary.path,
        media_type: mediaType,
        bytes: binary.bytes,
        model: provider.modelId,
        attempts: maxAttempts,
        error: lastError,
      };
    },
  };
}
