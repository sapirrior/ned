import type { WorkerTrustSnapshot } from "./TrustContract.ts";

export type WorkerStatus =
  "running" | "waiting" | "completed" | "failed" | "stopped" | "interrupted";

export interface WorkerRecord {
  readonly id: string;
  readonly thread_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly status: WorkerStatus;
  readonly created_at_utc: string;
  readonly updated_at_utc: string;
  readonly completed_at_utc?: string;
  readonly turn_count: number;
  readonly last_error?: string;
}

export interface WorkerControl {
  readonly maxWorkers: number;
  readonly maxActiveWorkers: number;
  spawn(input: {
    readonly title: string;
    readonly prompt: string;
    readonly maxSteps?: number;
    readonly trustSnapshot?: WorkerTrustSnapshot;
  }): Promise<WorkerRecord>;
  list(): readonly WorkerRecord[];
  getStatus(id: string): Promise<{
    readonly worker: WorkerRecord;
    readonly latestMessage?: string;
  } | null>;
  sendMessage(input: {
    readonly id: string;
    readonly prompt: string;
    readonly trustSnapshot?: WorkerTrustSnapshot;
  }): Promise<{
    readonly ok: boolean;
    readonly worker?: WorkerRecord;
    readonly action?: "resumed" | "injected";
    readonly error?: string;
  }>;
  stop(id: string): Promise<{
    readonly ok: boolean;
    readonly worker?: WorkerRecord;
    readonly error?: string;
  }>;
  delete(id: string): Promise<{
    readonly ok: boolean;
    readonly deleted?: WorkerRecord;
    readonly error?: string;
  }>;
}

export interface WorkerReportSink {
  ask(message: string): Promise<void>;
  update(message: string): Promise<void>;
}

export interface NedWorkersInfo {
  readonly workers: readonly WorkerRecord[];
  readonly maxWorkers: number;
  readonly maxActiveWorkers: number;
}
