import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";

export interface ArtifactPayload {
  readonly filename: string;
  readonly content: string;
  readonly caption?: string;
}

export type ArtifactSender = (
  artifact: ArtifactPayload,
) => Promise<void> | void;

export interface ArtifactToolOptions {
  readonly onSend?: ArtifactSender;
}

export const artifactToolInputSchema = z.object({
  filename: z
    .string()
    .min(1)
    .describe("File name with extension, e.g. report.md or data.json."),
  content: z.string().describe("Full text content of the file to send."),
  caption: z
    .string()
    .optional()
    .describe("Optional short message to accompany the file."),
});

export type ArtifactToolInput = z.infer<typeof artifactToolInputSchema>;

export interface ArtifactToolOutput {
  readonly ok: boolean;
  readonly filename: string;
  readonly bytes: number;
  readonly sent: boolean;
  readonly error?: string;
}

export function sanitizeArtifactFilename(raw: string): string {
  const base = raw
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    ?.replace(/[\x00-\x1f<>:"|?*]/g, "_")
    .trim();

  if (!base || base === "." || base === "..") {
    return "artifact.txt";
  }
  return base;
}

export function createArtifactTool(
  options: ArtifactToolOptions = {},
): AgentTool<typeof artifactToolInputSchema, ArtifactToolOutput> {
  return {
    name: "artifact",
    description:
      "Create a file in memory and immediately send it to the user as an attachment. " +
      "Use this for long documents, reports, code snippets, CSVs, JSON, or any downloadable file.",
    inputSchema: artifactToolInputSchema,

    async execute(
      parameters: ArtifactToolInput,
      _context: ToolExecutionContext,
    ): Promise<ArtifactToolOutput> {
      const filename = sanitizeArtifactFilename(parameters.filename);
      const bytes = Buffer.byteLength(parameters.content, "utf8");

      if (!options.onSend) {
        return {
          ok: false,
          filename,
          bytes,
          sent: false,
          error: "No artifact delivery handler is attached.",
        };
      }

      await options.onSend({
        filename,
        content: parameters.content,
        caption: parameters.caption?.trim() || undefined,
      });

      return {
        ok: true,
        filename,
        bytes,
        sent: true,
      };
    },
  };
}
