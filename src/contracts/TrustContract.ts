export interface TrustMessageEntry {
  readonly key: string;
  readonly at: string;
  readonly text: string;
  readonly replyTo?: string;
  readonly isCurrentTurn?: boolean;
}
