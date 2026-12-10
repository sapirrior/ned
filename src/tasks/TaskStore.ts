import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import {
  defaultMaxTasks,
  defaultTaskMinimumIntervalMinutes,
} from "../constants/index.ts";
import {
  assertValidTimeZone,
  parseCronExpression,
  validateCronMinimumInterval,
} from "./CronSchedule.ts";

const utcIsoRegex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function parseStrictUtcIso(raw: string): number {
  const trimmed = raw.trim();
  if (!utcIsoRegex.test(trimmed)) {
    throw new Error(
      `Invalid time_utc "${raw}". Expected strict ISO-8601 UTC timestamp ending in 'Z'.`,
    );
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(`Unparseable time_utc "${raw}".`);
  }
  return ms;
}

const strictUtcStringSchema = z
  .string()
  .trim()
  .refine((v) => {
    try {
      parseStrictUtcIso(v);
      return true;
    } catch {
      return false;
    }
  }, "Must be a valid ISO-8601 UTC timestamp ending in Z");

export const taskRecordSchema = z
  .object({
    id: z.string().trim().min(1),
    title: z.string().trim().min(1).max(120).optional(),
    enabled: z.boolean().default(true),
    time_utc: strictUtcStringSchema,
    once: z.boolean(),
    cron: z.string().trim().min(1).max(100).optional(),
    time_zone: z.string().trim().min(1).max(100).optional(),
    prompt: z.string().trim().min(1).max(2000),
    last_run_utc: strictUtcStringSchema.optional(),
    run_count: z.number().int().nonnegative().optional(),
    last_error: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const tasksFileSchema = z
  .object({
    tasks: z.array(taskRecordSchema),
  })
  .strict();

export type TaskRecord = z.infer<typeof taskRecordSchema>;

export interface TaskStoreOptions {
  readonly homeDir?: string;
  readonly filePath?: string;
  readonly maxTasks?: number;
}

export interface CreateTaskInput {
  readonly title?: string;
  readonly enabled?: boolean;
  readonly time_utc?: string;
  readonly once?: boolean;
  readonly cron?: string;
  readonly time_zone?: string;
  readonly prompt: string;
  readonly minimumIntervalMinutes?: number;
}

export interface UpdateTaskInput {
  readonly id: string;
  readonly title?: string | null;
  readonly enabled?: boolean;
  readonly time_utc?: string;
  readonly once?: boolean;
  readonly cron?: string | null;
  readonly time_zone?: string;
  readonly prompt?: string;
  readonly last_run_utc?: string;
  readonly run_count?: number;
  readonly last_error?: string | null;
  readonly minimumIntervalMinutes?: number;
}

export interface CreateTaskResult {
  readonly task: TaskRecord;
  readonly created: boolean;
}

export function resolveTasksPath(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/tasks.json`;
}

async function ensureParentDir(filePath: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
}

async function writeTasksAtomically(
  filePath: string,
  tasks: readonly TaskRecord[],
): Promise<void> {
  await ensureParentDir(filePath);
  const tempPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const serialized = `${JSON.stringify({ tasks }, null, 2)}\n`;
  try {
    await Bun.write(tempPath, serialized);
    await chmod(tempPath, 0o600).catch(() => {});
    await rename(tempPath, filePath);
    await chmod(filePath, 0o600).catch(() => {});
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

export class TaskStore {
  private readonly filePath: string;
  private readonly maxTasks: number;
  private tasks: TaskRecord[];
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    filePath: string,
    initialTasks: readonly TaskRecord[],
    maxTasks = defaultMaxTasks,
  ) {
    this.filePath = filePath;
    this.tasks = [...initialTasks];
    this.maxTasks = maxTasks;
  }

  get limit(): number {
    return this.maxTasks;
  }

  list(): readonly TaskRecord[] {
    return [...this.tasks];
  }

  private async runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    let result!: T;
    const next = this.writeQueue.then(async () => {
      result = await fn();
    });
    this.writeQueue = next.catch(() => {});
    await next;
    return result;
  }

  async create(
    input: CreateTaskInput,
    nowMs: number = Date.now(),
  ): Promise<CreateTaskResult> {
    const trimmedPrompt = input.prompt.trim();
    if (!trimmedPrompt) {
      throw new Error("Task prompt must not be empty.");
    }
    if (trimmedPrompt.length > 2000) {
      throw new Error("Task prompt exceeds 2000 characters.");
    }

    const trimmedTitle = input.title?.trim() || undefined;
    const enabled = input.enabled ?? true;
    const minInterval = Math.max(
      30,
      input.minimumIntervalMinutes ?? defaultTaskMinimumIntervalMinutes,
    );

    const cronExpr = input.cron?.trim() || undefined;
    let timeZone: string | undefined;
    let normalizedTime: string;
    let once: boolean;

    if (cronExpr) {
      parseCronExpression(cronExpr);
      timeZone = assertValidTimeZone(input.time_zone?.trim() || "UTC");
      const nextCronIso = validateCronMinimumInterval(
        cronExpr,
        timeZone,
        minInterval,
        nowMs,
      );
      if (input.time_utc !== undefined) {
        const dueMs = parseStrictUtcIso(input.time_utc);
        if (dueMs <= nowMs) {
          throw new Error("time_utc must be in the future.");
        }
        normalizedTime = new Date(dueMs).toISOString();
      } else {
        normalizedTime = nextCronIso;
      }
      once = false;
    } else {
      if (!input.time_utc || input.once === undefined) {
        throw new Error("time_utc and once are required when cron is not set.");
      }
      const dueMs = parseStrictUtcIso(input.time_utc);
      if (dueMs <= nowMs) {
        throw new Error("time_utc must be in the future.");
      }
      normalizedTime = new Date(dueMs).toISOString();
      once = input.once;
    }

    return await this.runSerialized(async () => {
      const existing = this.tasks.find(
        (t) =>
          t.prompt === trimmedPrompt &&
          t.time_utc === normalizedTime &&
          t.once === once &&
          t.cron === cronExpr &&
          t.time_zone === timeZone,
      );
      if (existing) {
        return { task: existing, created: false };
      }

      if (this.tasks.length >= this.maxTasks) {
        throw new Error(
          `Maximum active task limit reached (${this.maxTasks}). Delete an existing task first.`,
        );
      }

      let id = "";
      do {
        id = `task_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      } while (this.tasks.some((t) => t.id === id));

      const record = taskRecordSchema.parse({
        id,
        ...(trimmedTitle ? { title: trimmedTitle } : {}),
        enabled,
        time_utc: normalizedTime,
        once,
        ...(cronExpr ? { cron: cronExpr, time_zone: timeZone } : {}),
        prompt: trimmedPrompt,
      });

      const nextTasks = [...this.tasks, record];
      await writeTasksAtomically(this.filePath, nextTasks);
      this.tasks = nextTasks;
      return { task: record, created: true };
    });
  }

  async update(
    input: UpdateTaskInput,
    nowMs: number = Date.now(),
  ): Promise<TaskRecord> {
    return await this.runSerialized(async () => {
      const idx = this.tasks.findIndex((t) => t.id === input.id);
      if (idx === -1) {
        throw new Error(`Task not found: ${input.id}`);
      }
      const prev = this.tasks[idx]!;
      const minInterval = Math.max(
        30,
        input.minimumIntervalMinutes ?? defaultTaskMinimumIntervalMinutes,
      );

      const nextCron =
        input.cron === null
          ? undefined
          : input.cron !== undefined
            ? input.cron.trim() || undefined
            : prev.cron;
      const nextTimeZone = nextCron
        ? assertValidTimeZone(
            input.time_zone?.trim() || prev.time_zone || "UTC",
          )
        : undefined;

      let nextTime: string;
      let nextOnce: boolean;

      if (nextCron) {
        parseCronExpression(nextCron);
        const computedIso = validateCronMinimumInterval(
          nextCron,
          nextTimeZone!,
          minInterval,
          nowMs,
        );
        if (input.time_utc !== undefined) {
          nextTime = new Date(parseStrictUtcIso(input.time_utc)).toISOString();
        } else if (input.cron !== undefined || input.time_zone !== undefined) {
          nextTime = computedIso;
        } else {
          nextTime = prev.time_utc;
        }
        nextOnce = false;
      } else {
        nextTime =
          input.time_utc !== undefined
            ? new Date(parseStrictUtcIso(input.time_utc)).toISOString()
            : prev.time_utc;
        nextOnce = input.once ?? prev.once;
      }

      const nextTitle =
        input.title === null
          ? undefined
          : input.title !== undefined
            ? input.title.trim() || undefined
            : prev.title;
      const nextPrompt =
        input.prompt !== undefined ? input.prompt.trim() : prev.prompt;
      const nextLastError =
        input.last_error === null
          ? undefined
          : (input.last_error ?? prev.last_error);

      const updated = taskRecordSchema.parse({
        id: prev.id,
        ...(nextTitle ? { title: nextTitle } : {}),
        enabled: input.enabled ?? prev.enabled,
        time_utc: nextTime,
        once: nextOnce,
        ...(nextCron ? { cron: nextCron, time_zone: nextTimeZone } : {}),
        prompt: nextPrompt,
        ...(input.last_run_utc !== undefined
          ? { last_run_utc: input.last_run_utc }
          : prev.last_run_utc !== undefined
            ? { last_run_utc: prev.last_run_utc }
            : {}),
        ...(input.run_count !== undefined
          ? { run_count: input.run_count }
          : prev.run_count !== undefined
            ? { run_count: prev.run_count }
            : {}),
        ...(nextLastError ? { last_error: nextLastError } : {}),
      });

      const nextTasks = [...this.tasks];
      nextTasks[idx] = updated;
      await writeTasksAtomically(this.filePath, nextTasks);
      this.tasks = nextTasks;
      return updated;
    });
  }

  async delete(id: string): Promise<TaskRecord> {
    return await this.runSerialized(async () => {
      const idx = this.tasks.findIndex((t) => t.id === id);
      if (idx === -1) {
        throw new Error(`Task not found: ${id}`);
      }
      const removed = this.tasks[idx]!;
      const nextTasks = this.tasks.filter((t) => t.id !== id);
      await writeTasksAtomically(this.filePath, nextTasks);
      this.tasks = nextTasks;
      return removed;
    });
  }
}

export async function createTaskStore(
  options: TaskStoreOptions = {},
): Promise<TaskStore> {
  const filePath =
    options.filePath ??
    (options.homeDir ? resolveTasksPath(options.homeDir) : "");
  if (!filePath) {
    throw new Error("TaskStore requires homeDir or filePath.");
  }
  const maxTasks = options.maxTasks ?? defaultMaxTasks;

  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    await writeTasksAtomically(filePath, []);
    return new TaskStore(filePath, [], maxTasks);
  }

  let parsedJson: unknown;
  try {
    parsedJson = await file.json();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Malformed tasks.json at "${filePath}" (${msg}). Refusing to overwrite scheduled tasks.`,
    );
  }

  const parsed = tasksFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid tasks.json at "${filePath}": ${issues}`);
  }

  return new TaskStore(filePath, parsed.data.tasks, maxTasks);
}
