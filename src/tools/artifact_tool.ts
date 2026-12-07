import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";

export interface artifact_payload {
  readonly filename: string;
  readonly content: string;
  readonly caption?: string;
}

export type artifact_sender = (
  artifact: artifact_payload,
) => Promise<void> | void;

export interface artifact_tool_options {
  readonly on_send?: artifact_sender;
}

export const artifact_tool_input_schema = z.object({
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

export type artifact_tool_input = z.infer<typeof artifact_tool_input_schema>;

export interface artifact_tool_output {
  readonly ok: boolean;
  readonly filename: string;
  readonly bytes: number;
  readonly sent: boolean;
  readonly error?: string;
}

export function sanitize_artifact_filename(raw: string): string {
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

export function create_artifact_tool(
  options: artifact_tool_options = {},
): AgentTool<typeof artifact_tool_input_schema, artifact_tool_output> {
  return {
    name: "artifact",
    description:
      "Create a file in memory and immediately send it to the user as an attachment. " +
      "Use this for long documents, reports, code snippets, CSVs, JSON, or any downloadable file.",
    inputSchema: artifact_tool_input_schema,

    async execute(
      parameters: artifact_tool_input,
      _context: ToolExecutionContext,
    ): Promise<artifact_tool_output> {
      const filename = sanitize_artifact_filename(parameters.filename);
      const bytes = Buffer.byteLength(parameters.content, "utf8");

      if (!options.on_send) {
        return {
          ok: false,
          filename,
          bytes,
          sent: false,
          error: "No artifact delivery handler is attached.",
        };
      }

      await options.on_send({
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
