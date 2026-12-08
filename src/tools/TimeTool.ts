import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";

export const timeToolInputSchema = z.object({});

export type TimeToolInput = z.infer<typeof timeToolInputSchema>;

export interface TimeToolOutput {
  readonly ok: true;
  readonly utc_iso: string;
  readonly epoch_ms: number;
  readonly epoch_seconds: number;
  readonly timezone: "UTC";
}

export function createTimeTool(
  nowFn: () => Date = () => new Date(),
): AgentTool<typeof timeToolInputSchema, TimeToolOutput> {
  return {
    name: "time",
    description:
      "Return the current UTC time (ISO-8601 ending in 'Z' and Unix epoch). " +
      "Always call this before interpreting relative dates or scheduling tasks.",
    inputSchema: timeToolInputSchema,

    async execute(
      _parameters: TimeToolInput,
      _context: ToolExecutionContext,
    ): Promise<TimeToolOutput> {
      const now = nowFn();
      const epochMs = now.getTime();
      return {
        ok: true,
        utc_iso: now.toISOString(),
        epoch_ms: epochMs,
        epoch_seconds: Math.floor(epochMs / 1000),
        timezone: "UTC",
      };
    },
  };
}
