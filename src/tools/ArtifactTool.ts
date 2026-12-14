import { lstat } from "node:fs/promises";
import { basename } from "node:path";
import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";
import { defaultWorkspaceMaxUploadBytes } from "../constants/index.ts";
import type { WorkspaceService } from "../workspace/index.ts";

export interface ArtifactPayload {
  readonly filePath: string;
  readonly workspacePath: string;
  readonly filename: string;
  readonly bytes: number;
  readonly caption?: string;
}

export interface ArtifactDeliveryResult {
  readonly messageId?: string;
}

export type ArtifactSender = (
  artifact: ArtifactPayload,
) => Promise<ArtifactDeliveryResult | void> | ArtifactDeliveryResult | void;

export interface ArtifactToolOptions {
  readonly workspace: WorkspaceService;
  readonly maxBytes?: number;
  readonly onSend?: ArtifactSender;
}

export const artifactToolInputSchema = z.object({
  workspace_path: z
    .string()
    .min(1)
    .describe(
      "Relative path to an existing file inside workspace/, e.g. 'reports/summary.md'.",
    ),
  caption: z
    .string()
    .optional()
    .describe("Optional short message to accompany the attachment."),
});

export type ArtifactToolInput = z.infer<typeof artifactToolInputSchema>;

export interface ArtifactToolOutput {
  readonly ok: boolean;
  readonly workspace_path: string;
  readonly filename: string;
  readonly bytes: number;
  readonly sent: boolean;
  readonly message_id?: string;
  readonly error?: string;
}

export function createArtifactTool(
  options: ArtifactToolOptions,
): AgentTool<typeof artifactToolInputSchema, ArtifactToolOutput> {
  const maxBytes = options.maxBytes ?? defaultWorkspaceMaxUploadBytes;

  return {
    name: "artifact",
    description:
      "Send an existing workspace file to the owner as an attachment (does not create files—write or edit the file with workspace first, then pass its relative workspace_path). " +
      `Supports an optional short caption. Rejects missing files, directories, outside/symlink paths, and files over ${maxBytes} bytes.`,
    inputSchema: artifactToolInputSchema,

    async execute(
      parameters: ArtifactToolInput,
      _context: ToolExecutionContext,
    ): Promise<ArtifactToolOutput> {
      const rawPath = parameters.workspace_path;

      let normalizedRel = rawPath.trim();
      let absolutePath: string;
      try {
        const resolved = await options.workspace.resolveContainedPath(rawPath);
        normalizedRel = resolved.normalizedRel;
        absolutePath = resolved.absolutePath;
      } catch (err) {
        return {
          ok: false,
          workspace_path: normalizedRel,
          filename: basename(normalizedRel) || "artifact",
          bytes: 0,
          sent: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      const filename = basename(normalizedRel);

      let stats;
      try {
        stats = await lstat(absolutePath);
      } catch {
        return {
          ok: false,
          workspace_path: normalizedRel,
          filename,
          bytes: 0,
          sent: false,
          error: `File not found in workspace: ${normalizedRel}`,
        };
      }

      if (stats.isDirectory()) {
        return {
          ok: false,
          workspace_path: normalizedRel,
          filename,
          bytes: 0,
          sent: false,
          error: `Cannot share a directory: ${normalizedRel}`,
        };
      }

      if (!stats.isFile()) {
        return {
          ok: false,
          workspace_path: normalizedRel,
          filename,
          bytes: 0,
          sent: false,
          error: `Target is not a regular file: ${normalizedRel}`,
        };
      }

      const bytes = stats.size;
      if (bytes > maxBytes) {
        return {
          ok: false,
          workspace_path: normalizedRel,
          filename,
          bytes,
          sent: false,
          error: `File exceeds attachment limit (${bytes}/${maxBytes} bytes).`,
        };
      }

      if (!options.onSend) {
        return {
          ok: false,
          workspace_path: normalizedRel,
          filename,
          bytes,
          sent: false,
          error: "No artifact delivery handler is attached.",
        };
      }

      try {
        const delivery = await options.onSend({
          filePath: absolutePath,
          workspacePath: normalizedRel,
          filename,
          bytes,
          caption: parameters.caption?.trim() || undefined,
        });

        return {
          ok: true,
          workspace_path: normalizedRel,
          filename,
          bytes,
          sent: true,
          message_id: delivery?.messageId,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          workspace_path: normalizedRel,
          filename,
          bytes,
          sent: false,
          error: `Failed to send attachment (${msg}). The file remains in workspace at '${normalizedRel}' and can be shared again.`,
        };
      }
    },
  };
}
