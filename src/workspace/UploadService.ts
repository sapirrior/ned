import { chmod, rename, rm } from "node:fs/promises";
import { extname } from "node:path";
import { defaultWorkspaceMaxUploadBytes } from "../constants/index.ts";
import { escapeXmlText } from "../prompts/index.ts";
import type { WorkspaceService } from "./WorkspaceService.ts";

export interface IncomingAttachment {
  readonly id?: string;
  readonly name: string;
  readonly url: string;
  readonly contentType?: string | null;
  readonly size: number;
}

export interface SavedUploadRecord {
  readonly path: string;
  readonly originalName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface FailedUploadRecord {
  readonly originalName: string;
  readonly reason: string;
}

export interface UploadIngestionResult {
  readonly saved: readonly SavedUploadRecord[];
  readonly failed: readonly FailedUploadRecord[];
}

export interface UploadServiceOptions {
  readonly workspace: WorkspaceService;
  readonly maxUploadBytes?: number;
  readonly maxAttachmentsPerMessage?: number;
  readonly fetchTimeoutMs?: number;
  readonly allowedHosts?: ReadonlySet<string>;
  readonly fetchFn?: typeof fetch;
}

const defaultAllowedDiscordHosts = new Set([
  "cdn.discordapp.com",
  "media.discordapp.net",
]);

export function sanitizeUploadFilename(rawName: string): {
  readonly stem: string;
  readonly ext: string;
} {
  const base = rawName
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    ?.replace(/[\x00-\x1f<>:"|?*]/g, "_")
    .trim();

  if (!base || base === "." || base === "..") {
    return { stem: "upload", ext: "" };
  }

  const rawExt = extname(base);
  const safeExt =
    rawExt && /^\.[A-Za-z0-9]{1,16}$/.test(rawExt) ? rawExt.toLowerCase() : "";
  const rawStem = safeExt ? base.slice(0, -rawExt.length) : base;
  const cleanedStem =
    rawStem
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "upload";

  if (cleanedStem === "." || cleanedStem === "..") {
    return { stem: "upload", ext: safeExt };
  }

  return { stem: cleanedStem, ext: safeExt };
}

export function validateDiscordAttachmentUrl(
  rawUrl: string,
  allowedHosts: ReadonlySet<string> = defaultAllowedDiscordHosts,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid attachment URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Attachment URL must use HTTPS.");
  }
  if (!allowedHosts.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Disallowed attachment host: ${parsed.hostname}`);
  }
  return parsed;
}

export class UploadService {
  private readonly workspace: WorkspaceService;
  private readonly maxUploadBytes: number;
  private readonly maxAttachmentsPerMessage: number;
  private readonly fetchTimeoutMs: number;
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly fetchFn: typeof fetch;

  constructor(options: UploadServiceOptions) {
    this.workspace = options.workspace;
    this.maxUploadBytes =
      options.maxUploadBytes ?? defaultWorkspaceMaxUploadBytes;
    this.maxAttachmentsPerMessage = options.maxAttachmentsPerMessage ?? 10;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 15_000;
    this.allowedHosts = options.allowedHosts ?? defaultAllowedDiscordHosts;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async ingestAttachments(
    attachments: readonly IncomingAttachment[],
  ): Promise<UploadIngestionResult> {
    await this.workspace.ensureInitialized();

    const saved: SavedUploadRecord[] = [];
    const failed: FailedUploadRecord[] = [];

    const permitted = attachments.slice(0, this.maxAttachmentsPerMessage);
    if (attachments.length > this.maxAttachmentsPerMessage) {
      for (const extra of attachments.slice(this.maxAttachmentsPerMessage)) {
        failed.push({
          originalName: extra.name || "attachment",
          reason: `Exceeded max attachments per message (${this.maxAttachmentsPerMessage}).`,
        });
      }
    }

    for (const attachment of permitted) {
      try {
        const record = await this.downloadSingleAttachment(attachment);
        saved.push(record);
      } catch (err) {
        failed.push({
          originalName: attachment.name || "attachment",
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { saved, failed };
  }

  private async downloadSingleAttachment(
    attachment: IncomingAttachment,
  ): Promise<SavedUploadRecord> {
    if (attachment.size > this.maxUploadBytes) {
      throw new Error(
        `Attachment exceeds size limit (${attachment.size}/${this.maxUploadBytes} bytes).`,
      );
    }

    const response = await this.fetchWithValidatedRedirects(attachment.url);
    if (!response.ok) {
      throw new Error(`Download failed with HTTP ${response.status}.`);
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader) {
      const declared = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declared) && declared > this.maxUploadBytes) {
        throw new Error(
          `Response content-length exceeds limit (${declared}/${this.maxUploadBytes} bytes).`,
        );
      }
    }

    const { stem, ext } = sanitizeUploadFilename(attachment.name);
    const uniqueSuffix = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    const filename = `${stem}-${uniqueSuffix}${ext}`;
    const relPath = `uploads/${filename}`;
    const { absolutePath } = await this.workspace.resolveContainedPath(relPath);

    const tempPath = `${absolutePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    let receivedBytes = 0;

    try {
      if (response.body) {
        const reader = response.body.getReader();
        const sink = Bun.file(tempPath).writer();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              receivedBytes += value.byteLength;
              if (receivedBytes > this.maxUploadBytes) {
                await reader
                  .cancel("Upload byte limit exceeded")
                  .catch(() => {});
                throw new Error(
                  `Streamed download exceeded limit (${this.maxUploadBytes} bytes).`,
                );
              }
              sink.write(value);
            }
          }
          await sink.end();
        } catch (err) {
          await Promise.resolve(sink.end()).catch(() => {});
          throw err;
        }
      } else {
        const buf = new Uint8Array(await response.arrayBuffer());
        receivedBytes = buf.byteLength;
        if (receivedBytes > this.maxUploadBytes) {
          throw new Error(
            `Downloaded payload exceeded limit (${this.maxUploadBytes} bytes).`,
          );
        }
        await Bun.write(tempPath, buf);
      }

      await chmod(tempPath, 0o600).catch(() => {});
      await rename(tempPath, absolutePath);
    } catch (err) {
      await rm(tempPath, { force: true }).catch(() => {});
      throw err;
    }

    return {
      path: relPath,
      originalName: attachment.name || filename,
      mimeType: attachment.contentType?.trim() || "application/octet-stream",
      sizeBytes: receivedBytes,
    };
  }

  private async fetchWithValidatedRedirects(rawUrl: string): Promise<Response> {
    let currentUrl = validateDiscordAttachmentUrl(rawUrl, this.allowedHosts);
    const maxRedirects = 3;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);
      let response: Response;
      try {
        response = await this.fetchFn(currentUrl.toString(), {
          redirect: "manual",
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          throw new Error(
            `Redirect response (${response.status}) missing Location.`,
          );
        }
        const resolved = new URL(location, currentUrl);
        currentUrl = validateDiscordAttachmentUrl(
          resolved.toString(),
          this.allowedHosts,
        );
        continue;
      }

      return response;
    }

    throw new Error("Too many redirects while downloading attachment.");
  }
}

export function formatOwnerMessageWithUploads(options: {
  readonly messageId: string;
  readonly text: string;
  readonly saved: readonly SavedUploadRecord[];
  readonly failed: readonly FailedUploadRecord[];
}): string {
  const trimmedText = options.text.trim();
  const lines: string[] = [
    `<owner_message source="discord_dm" message_id="${escapeXmlText(options.messageId)}">`,
  ];

  if (trimmedText) {
    lines.push(`  <text>${escapeXmlText(trimmedText)}</text>`);
  } else {
    lines.push(
      `  <text>The owner uploaded ${options.saved.length} file(s) without accompanying text. Inspect the uploaded file(s) in the workspace in light of any available context.</text>`,
    );
  }

  if (options.saved.length > 0) {
    lines.push("  <uploads>");
    for (const item of options.saved) {
      lines.push(
        `    <upload path="${escapeXmlText(item.path)}" original_name="${escapeXmlText(item.originalName)}" mime_type="${escapeXmlText(item.mimeType)}" size_bytes="${item.sizeBytes}" />`,
      );
    }
    lines.push("  </uploads>");
  }

  if (options.failed.length > 0) {
    lines.push("  <upload_errors>");
    for (const err of options.failed) {
      lines.push(
        `    <upload_error original_name="${escapeXmlText(err.originalName)}" reason="${escapeXmlText(err.reason)}" />`,
      );
    }
    lines.push("  </upload_errors>");
  }

  lines.push("</owner_message>");
  return lines.join("\n");
}
