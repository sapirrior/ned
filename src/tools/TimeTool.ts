import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";

export const timeToolInputSchema = z.object({
  time_zone: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Optional IANA time zone name (e.g. 'UTC', 'America/New_York', 'Asia/Tokyo'). Defaults to 'UTC'.",
    ),
});

export type TimeToolInput = z.infer<typeof timeToolInputSchema>;

export interface TimeToolOutput {
  readonly ok: boolean;
  readonly utc_iso?: string;
  readonly epoch_ms?: number;
  readonly epoch_seconds?: number;
  readonly time_zone: string;
  readonly local_iso?: string;
  readonly local_formatted?: string;
  readonly error?: string;
}

function formatInTimeZone(
  date: Date,
  timeZone: string,
): { readonly localIso: string; readonly localFormatted: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "00";

  const localIso = `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
  const localFormatted = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).format(date);

  return { localIso, localFormatted };
}

export function createTimeTool(
  nowFn: () => Date = () => new Date(),
): AgentTool<typeof timeToolInputSchema, TimeToolOutput> {
  return {
    name: "time",
    description:
      "Return the current UTC time and optionally the local time in a given IANA time zone. " +
      "Always call this before interpreting relative dates or scheduling tasks.",
    inputSchema: timeToolInputSchema,

    async execute(
      parameters: TimeToolInput,
      _context: ToolExecutionContext,
    ): Promise<TimeToolOutput> {
      const timeZone = parameters.time_zone?.trim() || "UTC";
      const now = nowFn();
      const epochMs = now.getTime();

      try {
        const { localIso, localFormatted } = formatInTimeZone(now, timeZone);
        return {
          ok: true,
          utc_iso: now.toISOString(),
          epoch_ms: epochMs,
          epoch_seconds: Math.floor(epochMs / 1000),
          time_zone: timeZone,
          local_iso: localIso,
          local_formatted: localFormatted,
        };
      } catch {
        return {
          ok: false,
          time_zone: timeZone,
          error: `Invalid IANA time_zone "${timeZone}".`,
        };
      }
    },
  };
}
