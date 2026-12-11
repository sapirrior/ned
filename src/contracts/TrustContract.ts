export interface TrustMessageEntry {
  readonly key: string;
  readonly at: string;
  readonly text: string;
  readonly replyTo?: string;
  readonly isCurrentTurn?: boolean;
}

export interface WorkerTrustSnapshot {
  readonly capturedAtUtc: string;
  readonly originSource: "turn" | "task" | "worker";
  readonly ownerMessages: readonly TrustMessageEntry[];
}
