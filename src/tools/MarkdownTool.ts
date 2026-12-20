import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";
import type { PlatformMarkdownSpec } from "../contracts/index.ts";

export const markdownToolInputSchema = z.object({
  platform: z
    .string()
    .trim()
    .min(1)
    .describe("Target channel platform name from pre-turn context."),
});

export type MarkdownToolInput = z.infer<typeof markdownToolInputSchema>;

export interface MarkdownToolOutput {
  readonly ok: boolean;
  readonly platform: string;
  readonly available_platforms: readonly string[];
  readonly spec?: PlatformMarkdownSpec;
  readonly error?: string;
}

/**
 * Returns the supported and unsupported Markdown tokens for a target channel platform.
 */
export function createMarkdownTool(
  specs: Readonly<Record<string, PlatformMarkdownSpec>> = {},
): AgentTool<typeof markdownToolInputSchema, MarkdownToolOutput> {
  return {
    name: "markdown",
    description:
      "Look up valid and unsupported Markdown formatting tokens for a specific channel platform before formatting structured replies.",
    inputSchema: markdownToolInputSchema,

    async execute(
      parameters: MarkdownToolInput,
      _context: ToolExecutionContext,
    ): Promise<MarkdownToolOutput> {
      const normalized = parameters.platform.trim().toLowerCase();
      const spec = specs[normalized];
      const available = Object.keys(specs);

      if (!spec) {
        return {
          ok: false,
          platform: normalized,
          available_platforms: available,
          error:
            available.length > 0
              ? `Unknown platform "${parameters.platform}". Available platforms: ${available.join(", ")}.`
              : `Unknown platform "${parameters.platform}". No platform specs are registered.`,
        };
      }

      return {
        ok: true,
        platform: normalized,
        available_platforms: available,
        spec,
      };
    },
  };
}
