export interface ParsedCron {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  readonly dayRestricted: boolean;
  readonly weekdayRestricted: boolean;
}

const weekdayShortMap: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

export function assertValidTimeZone(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("time_zone must not be empty.");
  }
  try {
    getFormatter(trimmed);
    return trimmed;
  } catch {
    throw new Error(`Invalid IANA time_zone "${raw}".`);
  }
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  normalizeValue: (value: number) => number = (v) => v,
): { readonly values: ReadonlySet<number>; readonly restricted: boolean } {
  const trimmed = field.trim();
  if (!trimmed) {
    throw new Error("Empty cron field.");
  }

  const values = new Set<number>();
  const parts = trimmed.split(",");
  const restricted = trimmed !== "*";

  for (const part of parts) {
    const [rangePart, stepPart, ...extra] = part.split("/");
    if (extra.length > 0 || !rangePart) {
      throw new Error(`Invalid cron segment "${part}".`);
    }

    const step = stepPart !== undefined ? Number.parseInt(stepPart, 10) : 1;
    if (
      stepPart !== undefined &&
      (!/^\d+$/.test(stepPart) || !Number.isFinite(step) || step <= 0)
    ) {
      throw new Error(`Invalid cron step "${part}".`);
    }

    let start: number;
    let end: number;

    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [rawStart, rawEnd, ...rest] = rangePart.split("-");
      if (
        rest.length > 0 ||
        !rawStart ||
        !rawEnd ||
        !/^\d+$/.test(rawStart) ||
        !/^\d+$/.test(rawEnd)
      ) {
        throw new Error(`Invalid cron range "${part}".`);
      }
      start = Number.parseInt(rawStart, 10);
      end = Number.parseInt(rawEnd, 10);
    } else {
      if (!/^\d+$/.test(rangePart)) {
        throw new Error(`Invalid cron value "${part}".`);
      }
      start = Number.parseInt(rangePart, 10);
      end = stepPart !== undefined ? max : start;
    }

    if (start < min || end > max || start > end) {
      throw new Error(`Cron value "${part}" out of bounds (${min}-${max}).`);
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeValue(v));
    }
  }

  return { values, restricted };
}

export function parseCronExpression(raw: string): ParsedCron {
  const fields = raw.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid cron "${raw}". Expected 5 fields: minute hour day month weekday.`,
    );
  }

  const minute = parseCronField(fields[0]!, 0, 59);
  const hour = parseCronField(fields[1]!, 0, 23);
  const day = parseCronField(fields[2]!, 1, 31);
  const month = parseCronField(fields[3]!, 1, 12);
  const weekday = parseCronField(fields[4]!, 0, 7, (v) => (v === 7 ? 0 : v));

  return {
    minutes: minute.values,
    hours: hour.values,
    days: day.values,
    months: month.values,
    weekdays: weekday.values,
    dayRestricted: day.restricted,
    weekdayRestricted: weekday.restricted,
  };
}

function getZonedComponents(ms: number, timeZone: string) {
  const parts = getFormatter(timeZone).formatToParts(new Date(ms));
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let weekday = 0;

  for (const part of parts) {
    if (part.type === "month") month = Number.parseInt(part.value, 10);
    else if (part.type === "day") day = Number.parseInt(part.value, 10);
    else if (part.type === "hour") hour = Number.parseInt(part.value, 10) % 24;
    else if (part.type === "minute") minute = Number.parseInt(part.value, 10);
    else if (part.type === "weekday")
      weekday = weekdayShortMap[part.value] ?? 0;
  }

  return { month, day, hour, minute, weekday };
}

export function computeNextCronUtc(
  cron: string,
  timeZone: string,
  afterMs: number = Date.now(),
): string {
  const parsed = parseCronExpression(cron);
  const validTz = assertValidTimeZone(timeZone);

  let candidateMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const maxEndMs = candidateMs + 366 * 24 * 60 * 60_000;

  while (candidateMs <= maxEndMs) {
    const z = getZonedComponents(candidateMs, validTz);

    const monthMatch = parsed.months.has(z.month);
    const dayMatch = parsed.days.has(z.day);
    const weekdayMatch = parsed.weekdays.has(z.weekday);
    const dateMatch =
      parsed.dayRestricted && parsed.weekdayRestricted
        ? dayMatch || weekdayMatch
        : dayMatch && weekdayMatch;

    if (!monthMatch || !dateMatch) {
      // Jump toward the next hour boundary safely across DST transitions.
      const minsToNextHour = Math.max(1, 60 - z.minute);
      candidateMs += minsToNextHour * 60_000;
      continue;
    }

    if (!parsed.hours.has(z.hour)) {
      const minsToNextHour = Math.max(1, 60 - z.minute);
      candidateMs += minsToNextHour * 60_000;
      continue;
    }

    if (!parsed.minutes.has(z.minute)) {
      candidateMs += 60_000;
      continue;
    }

    return new Date(candidateMs).toISOString();
  }

  throw new Error(
    `Cron expression "${cron}" in "${validTz}" has no occurrence within 366 days.`,
  );
}

export function validateCronMinimumInterval(
  cron: string,
  timeZone: string,
  minimumIntervalMinutes: number,
  nowMs: number = Date.now(),
): string {
  const firstIso = computeNextCronUtc(cron, timeZone, nowMs);
  const firstMs = Date.parse(firstIso);
  const secondIso = computeNextCronUtc(cron, timeZone, firstMs);
  const secondMs = Date.parse(secondIso);

  if (secondMs - firstMs < minimumIntervalMinutes * 60_000) {
    throw new Error(
      `Cron schedule "${cron}" runs more frequently than the minimum ${minimumIntervalMinutes} minute interval.`,
    );
  }

  return firstIso;
}
