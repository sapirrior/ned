import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { defaultMaxTasks } from "../constants/index.ts";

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

export const taskRecordSchema = z
  .object({
    id: z.string().trim().min(1),
    time_utc: z
      .string()
      .trim()
      .refine((v) => {
        try {
          parseStrictUtcIso(v);
          return true;
        } catch {
          return false;
        }
      }, "time_utc must be a valid ISO-8601 UTC timestamp ending in Z"),
    once: z.boolean(),
    prompt: z.string().trim().min(1).max(2000),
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
  readonly time_utc: string;
  readonly once: boolean;
  readonly prompt: string;
}

export interface UpdateTaskInput {
  readonly id: string;
  readonly time_utc?: string;
  readonly once?: boolean;
  readonly prompt?: string;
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
    const dueMs = parseStrictUtcIso(input.time_utc);
    if (dueMs <= nowMs) {
      throw new Error("time_utc must be in the future.");
    }
    const normalizedTime = new Date(dueMs).toISOString();
    const trimmedPrompt = input.prompt.trim();
    if (!trimmedPrompt) {
      throw new Error("Task prompt must not be empty.");
    }
    if (trimmedPrompt.length > 2000) {
      throw new Error("Task prompt exceeds 2000 characters.");
    }

    return await this.runSerialized(async () => {
      const existing = this.tasks.find(
        (t) =>
          t.prompt === trimmedPrompt &&
          t.time_utc === normalizedTime &&
          t.once === input.once,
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
        time_utc: normalizedTime,
        once: input.once,
        prompt: trimmedPrompt,
      });

      const nextTasks = [...this.tasks, record];
      await writeTasksAtomically(this.filePath, nextTasks);
      this.tasks = nextTasks;
      return { task: record, created: true };
    });
  }

  async update(input: UpdateTaskInput): Promise<TaskRecord> {
    return await this.runSerialized(async () => {
      const idx = this.tasks.findIndex((t) => t.id === input.id);
      if (idx === -1) {
        throw new Error(`Task not found: ${input.id}`);
      }
      const prev = this.tasks[idx]!;
      const nextTime =
        input.time_utc !== undefined
          ? new Date(parseStrictUtcIso(input.time_utc)).toISOString()
          : prev.time_utc;
      const nextPrompt =
        input.prompt !== undefined ? input.prompt.trim() : prev.prompt;

      const updated = taskRecordSchema.parse({
        id: prev.id,
        time_utc: nextTime,
        once: input.once ?? prev.once,
        prompt: nextPrompt,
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
