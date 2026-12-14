import { createHash, timingSafeEqual } from "node:crypto";
import type { ApiConfig } from "./ApiConfig.ts";

const authFailureWindowMs = 60_000;
const maxAuthFailuresPerWindow = 10;
const maxTrackedRateLimitKeys = 256;

const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "::"]);

export const baseSecurityHeaders: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "frame-ancestors 'none'",
};

export function containsNullByte(value: unknown): boolean {
  if (typeof value === "string") {
    return value.includes("\u0000");
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsNullByte(item));
  }
  if (value && typeof value === "object") {
    for (const [key, val] of Object.entries(value)) {
      if (key.includes("\u0000") || containsNullByte(val)) {
        return true;
      }
    }
  }
  return false;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function isHostMatch(
  hostHeader: string,
  allowedEntry: string,
  boundPort: number,
): boolean {
  const entry = allowedEntry.toLowerCase();
  if (hostHeader === entry) return true;
  // Allow host-only entries (without explicit port) to match with the bound port.
  if (entry.startsWith("[")) {
    const closingIdx = entry.indexOf("]");
    if (closingIdx !== -1 && closingIdx === entry.length - 1) {
      return hostHeader === `${entry}:${boundPort}`;
    }
    return false;
  }
  if (!entry.includes(":")) {
    return hostHeader === `${entry}:${boundPort}`;
  }
  return false;
}

export type AuthCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 429;
      readonly error: string;
      readonly retryAfterSec?: number;
    };

export class ApiAuthGate {
  private readonly config: ApiConfig;
  private readonly expectedDigest: Buffer;
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly authFailures = new Map<string, number[]>();

  constructor(config: ApiConfig, token: string) {
    this.config = config;
    this.expectedDigest = sha256Digest(token);
    this.allowedOrigins = new Set(
      config.allowed_origins.map((origin) => origin.toLowerCase()),
    );
  }

  authenticateRequest(
    req: Request,
    boundPort: number,
    clientKey: string,
  ): AuthCheckResult {
    if (containsNullByte(req.url)) {
      return { ok: false, status: 400, error: "Invalid request URL." };
    }

    if (!this.validateHost(req, boundPort)) {
      return { ok: false, status: 403, error: "Host header not allowed." };
    }

    if (!this.validateOriginAndFetchSite(req)) {
      return { ok: false, status: 403, error: "Origin not allowed." };
    }

    const rateCheck = this.checkRateLimit(clientKey);
    if (!rateCheck.allowed) {
      return {
        ok: false,
        status: 429,
        error: "Too many failed authentication attempts.",
        retryAfterSec: rateCheck.retryAfterSec,
      };
    }

    if (!this.verifyBearer(req)) {
      this.recordFailure(clientKey);
      return { ok: false, status: 401, error: "Unauthorized." };
    }

    this.authFailures.delete(clientKey);
    return { ok: true };
  }

  private validateHost(req: Request, boundPort: number): boolean {
    const rawHost = req.headers.get("host")?.trim().toLowerCase();
    if (!rawHost || containsNullByte(rawHost)) {
      return false;
    }

    if (this.config.allowed_hosts.length > 0) {
      return this.config.allowed_hosts.some((entry) =>
        isHostMatch(rawHost, entry, boundPort),
      );
    }

    const configuredHost = this.config.host.toLowerCase();
    if (loopbackHosts.has(configuredHost)) {
      return (
        isHostMatch(rawHost, "127.0.0.1", boundPort) ||
        isHostMatch(rawHost, "localhost", boundPort) ||
        isHostMatch(rawHost, "[::1]", boundPort)
      );
    }

    if (configuredHost === "0.0.0.0") {
      return (
        isHostMatch(rawHost, "127.0.0.1", boundPort) ||
        isHostMatch(rawHost, "localhost", boundPort)
      );
    }

    return isHostMatch(rawHost, configuredHost, boundPort);
  }

  private validateOriginAndFetchSite(req: Request): boolean {
    const fetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
    if (fetchSite === "cross-site") {
      return false;
    }

    const origin = req.headers.get("origin")?.trim().toLowerCase();
    if (!origin) {
      return true;
    }
    return this.allowedOrigins.has(origin);
  }

  private verifyBearer(req: Request): boolean {
    const header = req.headers.get("authorization");
    if (!header) return false;
    const match = /^bearer\s+(\S+)$/i.exec(header.trim());
    if (!match?.[1]) return false;
    const providedDigest = sha256Digest(match[1]);
    return timingSafeEqual(providedDigest, this.expectedDigest);
  }

  private checkRateLimit(clientKey: string): {
    readonly allowed: boolean;
    readonly retryAfterSec?: number;
  } {
    const now = Date.now();
    const recent = this.pruneKey(clientKey, now);
    if (recent.length >= maxAuthFailuresPerWindow) {
      const oldest = recent[0] ?? now;
      const retryAfterSec = Math.max(
        1,
        Math.ceil((oldest + authFailureWindowMs - now) / 1000),
      );
      return { allowed: false, retryAfterSec };
    }
    return { allowed: true };
  }

  private recordFailure(clientKey: string): void {
    const now = Date.now();
    const recent = this.pruneKey(clientKey, now);
    recent.push(now);
    if (
      !this.authFailures.has(clientKey) &&
      this.authFailures.size >= maxTrackedRateLimitKeys
    ) {
      const oldestKey = this.authFailures.keys().next().value;
      if (oldestKey !== undefined) {
        this.authFailures.delete(oldestKey);
      }
    }
    this.authFailures.set(clientKey, recent);
  }

  private pruneKey(clientKey: string, now: number): number[] {
    const existing = this.authFailures.get(clientKey);
    if (!existing) return [];
    const cutoff = now - authFailureWindowMs;
    const recent = existing.filter((ts) => ts > cutoff);
    if (recent.length === 0) {
      this.authFailures.delete(clientKey);
    } else {
      this.authFailures.set(clientKey, recent);
    }
    return recent;
  }
}
