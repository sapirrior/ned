import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { logger } from "../utils/index.ts";

const approvalSchemaVersion = 1;
const approvalTtlMs = 30 * 60 * 1000;
const maxPendingApprovals = 20;
const maxConsumedRefs = 200;
const maxProposalTextChars = 2_000;
const maxToolDescriptionChars = 1_500;

export interface PendingApprovalRecord {
  readonly id: string;
  readonly scope: string;
  readonly server_id: string;
  readonly tool_name: string;
  readonly arguments_json: string;
  readonly arguments_hash: string;
  readonly tool_description: string;
  readonly proposal_text: string;
  readonly created_at_utc: string;
  readonly expires_at_utc: string;
}

export interface ConsumedApprovalRef {
  readonly key: string;
  readonly consumed_at_utc: string;
}

interface ApprovalPayload {
  readonly schema_version: 1;
  readonly pending: readonly PendingApprovalRecord[];
  readonly consumed: readonly ConsumedApprovalRef[];
}

const pendingApprovalSchema = z
  .object({
    id: z.string().trim().min(1),
    scope: z.string().trim().min(1),
    server_id: z.string().trim().min(1),
    tool_name: z.string().trim().min(1),
    arguments_json: z.string(),
    arguments_hash: z.string().trim().min(1),
    tool_description: z.string(),
    proposal_text: z.string(),
    created_at_utc: z.string().datetime(),
    expires_at_utc: z.string().datetime(),
  })
  .strict();

const consumedRefSchema = z
  .object({
    key: z.string().trim().min(1),
    consumed_at_utc: z.string().datetime(),
  })
  .strict();

const approvalFileSchema = z
  .object({
    schema_version: z.literal(approvalSchemaVersion),
    pending: z.array(pendingApprovalSchema),
    consumed: z.array(consumedRefSchema),
    mac: z.string().regex(/^[0-9a-f]{64}$/i),
  })
  .strict();

export function resolveApprovalsPath(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/approvals.json`;
}

export function resolveApprovalKeyPath(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/.approval_key`;
}

function emptyPayload(): ApprovalPayload {
  return {
    schema_version: approvalSchemaVersion,
    pending: [],
    consumed: [],
  };
}

function computeMac(keyHex: string, payload: ApprovalPayload): string {
  const canonical = JSON.stringify({
    schema_version: payload.schema_version,
    pending: payload.pending,
    consumed: payload.consumed,
  });
  return createHmac("sha256", Buffer.from(keyHex, "hex"))
    .update(canonical)
    .digest("hex");
}

function verifyMac(
  keyHex: string,
  payload: ApprovalPayload,
  macHex: string,
): boolean {
  const expectedHex = computeMac(keyHex, payload);
  const expected = Buffer.from(expectedHex, "hex");
  const actual = Buffer.from(macHex, "hex");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

async function atomicWriteFile(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});

  const tmpPath = `${filePath}.tmp-${randomUUID()}`;
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => {});
    await rename(tmpPath, filePath);
    await chmod(filePath, 0o600).catch(() => {});
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function pruneExpired(
  pending: readonly PendingApprovalRecord[],
  nowMs: number,
): { readonly active: PendingApprovalRecord[]; readonly changed: boolean } {
  const active = pending.filter(
    (entry) => Date.parse(entry.expires_at_utc) > nowMs,
  );
  return {
    active,
    changed: active.length !== pending.length,
  };
}

export interface SavePendingApprovalInput {
  readonly scope: string;
  readonly serverId: string;
  readonly toolName: string;
  readonly argumentsJson: string;
  readonly argumentsHash: string;
  readonly toolDescription: string;
  readonly proposalText: string;
}

export interface ClaimApprovalInput {
  readonly scope: string;
  readonly approvalId?: string;
  readonly serverId: string;
  readonly toolName: string;
  readonly argumentsHash: string;
  readonly confirmerKey: string;
}

export type ClaimApprovalFailureReason =
  | "pending_missing_or_expired"
  | "pending_mismatch"
  | "confirmer_already_consumed";

export type ClaimApprovalResult =
  | { readonly claimed: true }
  | {
      readonly claimed: false;
      readonly reason: ClaimApprovalFailureReason;
    };

/**
 * Persists pending approval proposals and consumed owner message refs in `<NED_HOME>/approvals.json`,
 * protected by an HMAC-SHA256 signature. Any tamper or integrity failure resets pending approvals.
 */
export class ApprovalStore {
  readonly filePath: string;
  readonly keyPath: string;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(homeDir: string) {
    this.filePath = resolveApprovalsPath(homeDir);
    this.keyPath = resolveApprovalKeyPath(homeDir);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async readExistingKey(): Promise<string | undefined> {
    try {
      const raw = (await readFile(this.keyPath, "utf8")).trim();
      return /^[0-9a-f]{64}$/i.test(raw) ? raw.toLowerCase() : undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      return undefined;
    }
  }

  private async ensureKey(): Promise<string> {
    const existing = await this.readExistingKey();
    if (existing) return existing;
    const generated = randomBytes(32).toString("hex");
    await atomicWriteFile(this.keyPath, `${generated}\n`);
    return generated;
  }

  private async savePayload(payload: ApprovalPayload): Promise<void> {
    const key = await this.ensureKey();
    const bounded: ApprovalPayload = {
      schema_version: approvalSchemaVersion,
      pending: payload.pending.slice(-maxPendingApprovals),
      consumed: payload.consumed.slice(-maxConsumedRefs),
    };
    const mac = computeMac(key, bounded);
    await atomicWriteFile(
      this.filePath,
      `${JSON.stringify({ ...bounded, mac }, null, 2)}\n`,
    );
  }

  private async loadVerified(): Promise<ApprovalPayload> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return emptyPayload();
      }
      logger.warn(
        "Failed to read approval store; resetting pending approvals.",
        {
          subsystem: "automod",
        },
      );
      const clean = emptyPayload();
      await this.savePayload(clean);
      return clean;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      logger.warn(
        "Approval store JSON is malformed; resetting pending approvals.",
        {
          subsystem: "automod",
        },
      );
      const clean = emptyPayload();
      await this.savePayload(clean);
      return clean;
    }

    const validated = approvalFileSchema.safeParse(parsedJson);
    if (!validated.success) {
      logger.warn(
        "Approval store failed schema check; resetting pending approvals.",
        {
          subsystem: "automod",
        },
      );
      const clean = emptyPayload();
      await this.savePayload(clean);
      return clean;
    }

    const key = await this.readExistingKey();
    const payload: ApprovalPayload = {
      schema_version: approvalSchemaVersion,
      pending: validated.data.pending,
      consumed: validated.data.consumed,
    };

    if (!key || !verifyMac(key, payload, validated.data.mac)) {
      logger.warn(
        "Approval store integrity check failed (HMAC mismatch); resetting pending approvals.",
        {
          subsystem: "automod",
        },
      );
      const clean = emptyPayload();
      await this.savePayload(clean);
      return clean;
    }

    const { active, changed } = pruneExpired(payload.pending, Date.now());
    if (changed) {
      const pruned: ApprovalPayload = { ...payload, pending: active };
      await this.savePayload(pruned);
      return pruned;
    }

    return payload;
  }

  async getActivePending(
    scope: string,
  ): Promise<readonly PendingApprovalRecord[]> {
    return this.enqueue(async () => {
      const payload = await this.loadVerified();
      return payload.pending.filter((entry) => entry.scope === scope);
    });
  }

  async isConsumed(key: string): Promise<boolean> {
    if (!key) return false;
    return this.enqueue(async () => {
      const payload = await this.loadVerified();
      return payload.consumed.some((entry) => entry.key === key);
    });
  }

  async getConsumedKeys(): Promise<ReadonlySet<string>> {
    return this.enqueue(async () => {
      const payload = await this.loadVerified();
      return new Set(payload.consumed.map((entry) => entry.key));
    });
  }

  async savePending(
    input: SavePendingApprovalInput,
  ): Promise<PendingApprovalRecord> {
    return this.enqueue(async () => {
      const payload = await this.loadVerified();
      const nowMs = Date.now();
      const createdAtUtc = new Date(nowMs).toISOString();
      const expiresAtUtc = new Date(nowMs + approvalTtlMs).toISOString();

      const existing = payload.pending.find(
        (entry) =>
          entry.scope === input.scope &&
          entry.server_id === input.serverId &&
          entry.tool_name === input.toolName &&
          entry.arguments_hash === input.argumentsHash,
      );

      const record: PendingApprovalRecord = {
        id: existing?.id ?? `apr_${randomUUID().slice(0, 12)}`,
        scope: input.scope,
        server_id: input.serverId,
        tool_name: input.toolName,
        arguments_json: input.argumentsJson,
        arguments_hash: input.argumentsHash,
        tool_description: input.toolDescription.slice(
          0,
          maxToolDescriptionChars,
        ),
        proposal_text: input.proposalText.slice(0, maxProposalTextChars),
        created_at_utc: createdAtUtc,
        expires_at_utc: expiresAtUtc,
      };

      const remaining = payload.pending.filter(
        (entry) => entry.id !== record.id,
      );
      remaining.push(record);

      await this.savePayload({
        ...payload,
        pending: remaining,
      });

      return record;
    });
  }

  async claimApproval(input: ClaimApprovalInput): Promise<ClaimApprovalResult> {
    return this.enqueue(async () => {
      const payload = await this.loadVerified();
      const nowUtc = new Date().toISOString();

      let matchedRecordId: string | undefined;
      if (input.approvalId !== undefined) {
        const record = payload.pending.find(
          (entry) =>
            entry.scope === input.scope && entry.id === input.approvalId,
        );
        if (!record) {
          return { claimed: false, reason: "pending_missing_or_expired" };
        }
        if (
          record.server_id !== input.serverId ||
          record.tool_name !== input.toolName ||
          record.arguments_hash !== input.argumentsHash
        ) {
          return { claimed: false, reason: "pending_mismatch" };
        }
        matchedRecordId = record.id;
      }

      const confirmerKey = input.confirmerKey.trim();
      if (
        !confirmerKey ||
        payload.consumed.some((entry) => entry.key === confirmerKey)
      ) {
        return { claimed: false, reason: "confirmer_already_consumed" };
      }

      const nextPending = matchedRecordId
        ? payload.pending.filter(
            (entry) =>
              !(entry.scope === input.scope && entry.id === matchedRecordId),
          )
        : [...payload.pending];

      const nextConsumed = [
        ...payload.consumed,
        {
          key: confirmerKey,
          consumed_at_utc: nowUtc,
        },
      ];

      await this.savePayload({
        ...payload,
        pending: nextPending,
        consumed: nextConsumed,
      });

      return { claimed: true };
    });
  }

  async retire(scope: string, approvalId: string): Promise<boolean> {
    return this.enqueue(async () => {
      const payload = await this.loadVerified();
      const nextPending = payload.pending.filter(
        (entry) => !(entry.scope === scope && entry.id === approvalId),
      );
      if (nextPending.length === payload.pending.length) {
        return false;
      }
      await this.savePayload({
        ...payload,
        pending: nextPending,
      });
      return true;
    });
  }

  async clearScope(scope: string): Promise<number> {
    return this.enqueue(async () => {
      const payload = await this.loadVerified();
      const nextPending = payload.pending.filter(
        (entry) => entry.scope !== scope,
      );
      const removed = payload.pending.length - nextPending.length;
      if (removed > 0) {
        await this.savePayload({
          ...payload,
          pending: nextPending,
        });
      }
      return removed;
    });
  }
}
