import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { defaultMaxWorkers, resolveHomeDir } from "../constants/index.ts";
import type { WorkerRecord, WorkerStatus } from "../contracts/index.ts";

const utcIsoRegex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const threadIdRegex = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function isValidUtcIso(raw: string): boolean {
  const trimmed = raw.trim();
  if (!utcIsoRegex.test(trimmed)) return false;
  return Number.isFinite(Date.parse(trimmed));
}

const strictUtcStringSchema = z
  .string()
  .trim()
  .refine(isValidUtcIso, "Must be a valid ISO-8601 UTC timestamp ending in Z");

export const workerStatusSchema = z.enum([
  "running",
  "waiting",
  "completed",
  "failed",
  "stopped",
  "interrupted",
]);

export const workerRecordSchema = z
  .object({
    id: z.string().trim().regex(threadIdRegex),
    thread_id: z.string().trim().regex(threadIdRegex),
    title: z.string().trim().min(1).max(120),
    prompt: z.string().trim().min(1).max(8000),
    status: workerStatusSchema,
    created_at_utc: strictUtcStringSchema,
    updated_at_utc: strictUtcStringSchema,
    completed_at_utc: strictUtcStringSchema.optional(),
    turn_count: z.number().int().nonnegative().default(0),
    last_error: z.string().trim().min(1).max(1000).optional(),
  })
  .strict();

export const workersFileSchema = z
  .object({
    workers: z.array(workerRecordSchema),
  })
  .strict();

export interface WorkerStoreOptions {
  readonly homeDir?: string;
  readonly filePath?: string;
  readonly maxWorkers?: number;
}

export interface CreateWorkerInput {
  readonly title: string;
  readonly prompt: string;
  readonly status?: WorkerStatus;
}

export interface UpdateWorkerInput {
  readonly id: string;
  readonly status?: WorkerStatus;
  readonly completed_at_utc?: string | null;
  readonly turn_count?: number;
  readonly last_error?: string | null;
}

export function resolveWorkersPath(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/workers.json`;
}

async function ensureParentDir(filePath: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
}

async function writeWorkersAtomically(
  filePath: string,
  workers: readonly WorkerRecord[],
): Promise<void> {
  await ensureParentDir(filePath);
  const tempPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const serialized = `${JSON.stringify({ workers }, null, 2)}\n`;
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

export class WorkerStore {
  private readonly filePath: string;
  private readonly maxWorkers: number;
  private workers: WorkerRecord[];
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    filePath: string,
    initialWorkers: readonly WorkerRecord[],
    maxWorkers = defaultMaxWorkers,
  ) {
    this.filePath = filePath;
    this.workers = [...initialWorkers];
    this.maxWorkers = maxWorkers;
  }

  get limit(): number {
    return this.maxWorkers;
  }

  list(): readonly WorkerRecord[] {
    return [...this.workers].sort((a, b) =>
      b.updated_at_utc.localeCompare(a.updated_at_utc),
    );
  }

  get(id: string): WorkerRecord | undefined {
    const trimmed = id.trim();
    return this.workers.find((worker) => worker.id === trimmed);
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

  private nextWorkerId(): string {
    for (let attempt = 0; attempt < 16; attempt++) {
      const candidate = `w-${crypto.randomUUID().slice(0, 8)}`;
      if (!this.workers.some((w) => w.id === candidate)) {
        return candidate;
      }
    }
    return `w-${crypto.randomUUID()}`;
  }

  async create(
    input: CreateWorkerInput,
    nowMs: number = Date.now(),
  ): Promise<WorkerRecord> {
    const title = input.title.trim();
    const prompt = input.prompt.trim();
    if (!title) {
      throw new Error("Worker title must not be empty.");
    }
    if (title.length > 120) {
      throw new Error("Worker title exceeds 120 characters.");
    }
    if (!prompt) {
      throw new Error("Worker prompt must not be empty.");
    }
    if (prompt.length > 8000) {
      throw new Error("Worker prompt exceeds 8000 characters.");
    }

    return await this.runSerialized(async () => {
      if (this.workers.length >= this.maxWorkers) {
        throw new Error(
          `Maximum worker limit reached (${this.maxWorkers}). Delete finished workers before spawning more.`,
        );
      }

      const id = this.nextWorkerId();
      const nowIso = new Date(nowMs).toISOString();
      const record = workerRecordSchema.parse({
        id,
        thread_id: id,
        title,
        prompt,
        status: input.status ?? "running",
        created_at_utc: nowIso,
        updated_at_utc: nowIso,
        turn_count: 0,
      });

      const nextWorkers = [...this.workers, record];
      await writeWorkersAtomically(this.filePath, nextWorkers);
      this.workers = nextWorkers;
      return record;
    });
  }

  async update(
    input: UpdateWorkerInput,
    nowMs: number = Date.now(),
  ): Promise<WorkerRecord | null> {
    return await this.runSerialized(async () => {
      const index = this.workers.findIndex(
        (worker) => worker.id === input.id.trim(),
      );
      if (index === -1) {
        return null;
      }

      const existing = this.workers[index]!;
      const nextRaw = {
        ...existing,
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.turn_count !== undefined
          ? { turn_count: input.turn_count }
          : {}),
        updated_at_utc: new Date(nowMs).toISOString(),
        ...(input.completed_at_utc === null
          ? { completed_at_utc: undefined }
          : input.completed_at_utc !== undefined
            ? { completed_at_utc: input.completed_at_utc }
            : {}),
        ...(input.last_error === null
          ? { last_error: undefined }
          : input.last_error !== undefined
            ? {
                last_error: input.last_error.trim().slice(0, 1000) || undefined,
              }
            : {}),
      };

      const updated = workerRecordSchema.parse(nextRaw);
      const nextWorkers = [...this.workers];
      nextWorkers[index] = updated;
      await writeWorkersAtomically(this.filePath, nextWorkers);
      this.workers = nextWorkers;
      return updated;
    });
  }

  async delete(id: string): Promise<WorkerRecord | null> {
    return await this.runSerialized(async () => {
      const index = this.workers.findIndex((worker) => worker.id === id.trim());
      if (index === -1) {
        return null;
      }
      const existing = this.workers[index]!;
      if (existing.status === "running") {
        throw new Error(
          `Cannot delete running worker "${existing.id}". Stop it first.`,
        );
      }

      const nextWorkers = this.workers.filter((_, idx) => idx !== index);
      await writeWorkersAtomically(this.filePath, nextWorkers);
      this.workers = nextWorkers;
      return existing;
    });
  }

  async markStrandedAsInterrupted(
    nowMs: number = Date.now(),
  ): Promise<readonly WorkerRecord[]> {
    return await this.runSerialized(async () => {
      const nowIso = new Date(nowMs).toISOString();
      const interrupted: WorkerRecord[] = [];
      let changed = false;

      const nextWorkers = this.workers.map((worker) => {
        if (worker.status !== "running") {
          return worker;
        }
        changed = true;
        const updated = workerRecordSchema.parse({
          ...worker,
          status: "interrupted",
          updated_at_utc: nowIso,
          last_error: "Interrupted by process restart.",
        });
        interrupted.push(updated);
        return updated;
      });

      if (!changed) {
        return [];
      }

      await writeWorkersAtomically(this.filePath, nextWorkers);
      this.workers = nextWorkers;
      return interrupted;
    });
  }
}

export async function createWorkerStore(
  options: WorkerStoreOptions = {},
): Promise<WorkerStore> {
  const homeDir = options.homeDir ?? resolveHomeDir();
  const filePath = options.filePath ?? resolveWorkersPath(homeDir);
  const maxWorkers = options.maxWorkers ?? defaultMaxWorkers;

  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    await writeWorkersAtomically(filePath, []);
    return new WorkerStore(filePath, [], maxWorkers);
  }

  const rawText = await file.text();
  if (!rawText.trim()) {
    throw new Error(`Workers file at "${filePath}" is empty.`);
  }

  const parsedJson: unknown = JSON.parse(rawText);
  const validated = workersFileSchema.parse(parsedJson);
  return new WorkerStore(filePath, validated.workers, maxWorkers);
}
