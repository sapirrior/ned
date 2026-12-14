import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { InboundAttachment, OutboundFile } from "../../contracts/index.ts";
import { baseSecurityHeaders, containsNullByte } from "./ApiAuth.ts";

const stagedUploadTtlMs = 10 * 60 * 1000;
const maxStagedUploads = 20;
const outboundFileTtlMs = 15 * 60 * 1000;
const maxOutboundFiles = 50;

export class ApiHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiHttpError";
    this.status = status;
  }
}

interface StagedUploadEntry {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly tempPath: string;
  readonly expiresAt: number;
}

interface OutboundFileEntry {
  readonly id: string;
  readonly filePath: string;
  readonly filename: string;
  readonly bytes: number;
  readonly deleteAfterSend: boolean;
  readonly expiresAt: number;
}

function sanitizeHeaderFilename(raw: string | null | undefined): string {
  const base = basename((raw ?? "").trim()).replace(/[\r\n\x00-\x1f]/g, "");
  if (!base || base === "." || base === "..") {
    return "upload.bin";
  }
  return base.slice(0, 180);
}

function createCleanupStream(
  filePath: string,
  onDone: () => Promise<void>,
): ReadableStream<Uint8Array> {
  const reader = Bun.file(filePath).stream().getReader();
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await onDone().catch(() => {});
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          await cleanup();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
        await cleanup();
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
      await cleanup();
    },
  });
}

function parseByteRange(
  rangeHeader: string,
  totalSize: number,
): { readonly start: number; readonly end: number } | "invalid" {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return "invalid";

  if (!rawStart && rawEnd) {
    const suffix = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, totalSize - suffix);
    return { start, end: Math.max(start, totalSize - 1) };
  }

  const start = Number.parseInt(rawStart!, 10);
  const end = rawEnd ? Number.parseInt(rawEnd, 10) : totalSize - 1;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return "invalid";
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

export class ApiFileStore {
  private readonly maxFileBytes: number;
  private stagingDir: string | undefined;
  private stagingDirPromise: Promise<string> | undefined;
  private readonly staged = new Map<string, StagedUploadEntry>();
  private readonly outbound = new Map<string, OutboundFileEntry>();
  private disposed = false;

  constructor(maxFileBytes: number) {
    this.maxFileBytes = maxFileBytes;
  }

  private async ensureStagingDir(): Promise<string> {
    if (this.disposed) {
      throw new ApiHttpError(503, "API channel is shutting down.");
    }
    if (this.stagingDir) return this.stagingDir;
    if (!this.stagingDirPromise) {
      this.stagingDirPromise = mkdtemp(join(tmpdir(), "ned-api-uploads-")).then(
        async (dir) => {
          await chmod(dir, 0o700).catch(() => {});
          this.stagingDir = dir;
          return dir;
        },
      );
    }
    return await this.stagingDirPromise;
  }

  async stageUpload(
    req: Request,
    url: URL,
  ): Promise<{
    readonly upload_id: string;
    readonly name: string;
    readonly mime_type: string;
    readonly size_bytes: number;
  }> {
    this.pruneExpired();

    if (this.staged.size >= maxStagedUploads) {
      throw new ApiHttpError(
        429,
        "Too many staged uploads pending. Send or wait before uploading more.",
      );
    }

    const declaredLength = req.headers.get("content-length");
    if (declaredLength) {
      const parsedLength = Number.parseInt(declaredLength, 10);
      if (Number.isFinite(parsedLength) && parsedLength > this.maxFileBytes) {
        throw new ApiHttpError(
          413,
          `Upload exceeds max_file_bytes (${this.maxFileBytes} bytes).`,
        );
      }
    }

    const rawFilename =
      req.headers.get("x-filename") ?? url.searchParams.get("filename");
    if (rawFilename && containsNullByte(rawFilename)) {
      throw new ApiHttpError(400, "Invalid filename.");
    }
    const name = sanitizeHeaderFilename(rawFilename);
    const mimeType =
      req.headers.get("content-type")?.split(";")[0]?.trim() ||
      "application/octet-stream";

    const dir = await this.ensureStagingDir();
    const id = crypto.randomUUID();
    const tempPath = join(dir, id);
    let receivedBytes = 0;

    try {
      if (req.body) {
        const reader = req.body.getReader();
        const writer = Bun.file(tempPath).writer();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              receivedBytes += value.byteLength;
              if (receivedBytes > this.maxFileBytes) {
                await reader.cancel("Payload too large").catch(() => {});
                throw new ApiHttpError(
                  413,
                  `Upload exceeds max_file_bytes (${this.maxFileBytes} bytes).`,
                );
              }
              writer.write(value);
            }
          }
          await writer.end();
        } catch (err) {
          await Promise.resolve(writer.end()).catch(() => {});
          throw err;
        }
      } else {
        await Bun.write(tempPath, new Uint8Array(0));
      }

      if (receivedBytes === 0) {
        throw new ApiHttpError(400, "Upload body must not be empty.");
      }
      await chmod(tempPath, 0o600).catch(() => {});
    } catch (err) {
      await rm(tempPath, { force: true }).catch(() => {});
      throw err;
    }

    this.staged.set(id, {
      id,
      name,
      mimeType,
      sizeBytes: receivedBytes,
      tempPath,
      expiresAt: Date.now() + stagedUploadTtlMs,
    });

    return {
      upload_id: id,
      name,
      mime_type: mimeType,
      size_bytes: receivedBytes,
    };
  }

  consumeUploads(uploadIds: readonly string[]): InboundAttachment[] {
    this.pruneExpired();
    const entries: StagedUploadEntry[] = [];
    const seen = new Set<string>();

    for (const id of uploadIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const entry = this.staged.get(id);
      if (!entry) {
        throw new Error(`Unknown or expired attachment upload_id: ${id}`);
      }
      entries.push(entry);
    }

    for (const entry of entries) {
      this.staged.delete(entry.id);
    }

    return entries.map((entry) => ({
      name: entry.name,
      mimeType: entry.mimeType,
      sizeBytes: entry.sizeBytes,
      open: async (_signal) => {
        const stream = createCleanupStream(entry.tempPath, async () => {
          await rm(entry.tempPath, { force: true });
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": entry.mimeType,
            "Content-Length": String(entry.sizeBytes),
          },
        });
      },
    }));
  }

  registerOutboundFile(
    file: OutboundFile & { readonly deleteAfterSend?: boolean },
  ): string {
    this.pruneExpired();
    if (this.outbound.size >= maxOutboundFiles) {
      const oldestKey = this.outbound.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.outbound.get(oldestKey);
        this.outbound.delete(oldestKey);
        if (oldest?.deleteAfterSend) {
          void rm(oldest.filePath, { force: true }).catch(() => {});
        }
      }
    }

    const id = crypto.randomUUID();
    this.outbound.set(id, {
      id,
      filePath: file.filePath,
      filename: sanitizeHeaderFilename(file.filename),
      bytes: file.bytes,
      deleteAfterSend: Boolean(file.deleteAfterSend),
      expiresAt: Date.now() + outboundFileTtlMs,
    });
    return id;
  }

  async serveOutboundFile(req: Request, fileId: string): Promise<Response> {
    this.pruneExpired();
    const entry = this.outbound.get(fileId);
    if (!entry) {
      return Response.json(
        { error: "File not found or expired." },
        { status: 404, headers: baseSecurityHeaders },
      );
    }

    const file = Bun.file(entry.filePath);
    if (!(await file.exists())) {
      this.outbound.delete(fileId);
      return Response.json(
        { error: "File no longer exists." },
        { status: 404, headers: baseSecurityHeaders },
      );
    }

    const totalSize = file.size;
    const commonHeaders: Record<string, string> = {
      ...baseSecurityHeaders,
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(entry.filename)}`,
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, no-store",
      "Accept-Ranges": "bytes",
    };

    const rangeHeader = req.headers.get("range");
    if (rangeHeader) {
      const range = parseByteRange(rangeHeader, totalSize);
      if (range === "invalid") {
        return new Response(null, {
          status: 416,
          headers: {
            ...commonHeaders,
            "Content-Range": `bytes */${totalSize}`,
          },
        });
      }
      const slice = file.slice(range.start, range.end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          ...commonHeaders,
          "Content-Range": `bytes ${range.start}-${range.end}/${totalSize}`,
          "Content-Length": String(range.end - range.start + 1),
        },
      });
    }

    if (entry.deleteAfterSend) {
      const stream = createCleanupStream(entry.filePath, async () => {
        this.outbound.delete(fileId);
        await rm(entry.filePath, { force: true });
      });
      return new Response(stream, {
        status: 200,
        headers: {
          ...commonHeaders,
          "Content-Length": String(totalSize),
        },
      });
    }

    return new Response(file, {
      status: 200,
      headers: {
        ...commonHeaders,
        "Content-Length": String(totalSize),
      },
    });
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, entry] of this.staged) {
      if (entry.expiresAt <= now) {
        this.staged.delete(id);
        void rm(entry.tempPath, { force: true }).catch(() => {});
      }
    }
    for (const [id, entry] of this.outbound) {
      if (entry.expiresAt <= now) {
        this.outbound.delete(id);
        if (entry.deleteAfterSend) {
          void rm(entry.filePath, { force: true }).catch(() => {});
        }
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const entry of this.staged.values()) {
      await rm(entry.tempPath, { force: true }).catch(() => {});
    }
    this.staged.clear();

    for (const entry of this.outbound.values()) {
      if (entry.deleteAfterSend) {
        await rm(entry.filePath, { force: true }).catch(() => {});
      }
    }
    this.outbound.clear();

    if (this.stagingDir) {
      await rm(this.stagingDir, { recursive: true, force: true }).catch(
        () => {},
      );
      this.stagingDir = undefined;
    }
  }
}
