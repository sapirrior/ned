import { chmod, rename, rm } from "node:fs/promises";
import { extname } from "node:path";
import { defaultWorkspaceMaxUploadBytes } from "../constants/index.ts";
import type { InboundAttachment } from "../contracts/index.ts";
import { escapeXmlText } from "../prompts/index.ts";
import type { WorkspaceService } from "./WorkspaceService.ts";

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
}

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

export class UploadService {
  private readonly workspace: WorkspaceService;
  private readonly maxUploadBytes: number;
  private readonly maxAttachmentsPerMessage: number;
  private readonly fetchTimeoutMs: number;

  constructor(options: UploadServiceOptions) {
    this.workspace = options.workspace;
    this.maxUploadBytes =
      options.maxUploadBytes ?? defaultWorkspaceMaxUploadBytes;
    this.maxAttachmentsPerMessage = options.maxAttachmentsPerMessage ?? 10;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 15_000;
  }

  async ingest(
    attachments: readonly InboundAttachment[],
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
    attachment: InboundAttachment,
  ): Promise<SavedUploadRecord> {
    if (attachment.sizeBytes > this.maxUploadBytes) {
      throw new Error(
        `Attachment exceeds size limit (${attachment.sizeBytes}/${this.maxUploadBytes} bytes).`,
      );
    }

    const response = await attachment.open(
      AbortSignal.timeout(this.fetchTimeoutMs),
    );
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
      mimeType: attachment.mimeType?.trim() || "application/octet-stream",
      sizeBytes: receivedBytes,
    };
  }

  async saveTextUpload(
    stem: string,
    ext: string,
    content: string,
  ): Promise<SavedUploadRecord> {
    const bytes = new TextEncoder().encode(content);
    return await this.writeContainedUpload(
      stem,
      ext || ".txt",
      bytes,
      "text/plain",
    );
  }

  async saveBinaryUpload(
    stem: string,
    ext: string,
    bytes: Uint8Array,
    mimeType = "application/octet-stream",
  ): Promise<SavedUploadRecord> {
    if (bytes.byteLength > this.maxUploadBytes) {
      throw new Error(
        `Upload payload exceeded limit (${this.maxUploadBytes} bytes).`,
      );
    }
    return await this.writeContainedUpload(stem, ext, bytes, mimeType);
  }

  private async writeContainedUpload(
    stem: string,
    ext: string,
    bytes: Uint8Array,
    mimeType: string,
  ): Promise<SavedUploadRecord> {
    await this.workspace.ensureInitialized();
    const { stem: cleanStem, ext: cleanExt } = sanitizeUploadFilename(
      `${stem}${ext.startsWith(".") ? ext : `.${ext}`}`,
    );
    const filename = `${cleanStem}${cleanExt || ".bin"}`;
    const relPath = `uploads/${filename}`;
    const { absolutePath } = await this.workspace.resolveContainedPath(relPath);
    const tempPath = `${absolutePath}.tmp-${crypto.randomUUID()}`;

    try {
      await Bun.write(tempPath, bytes);
      await chmod(tempPath, 0o600).catch(() => {});
      await rename(tempPath, absolutePath);
    } catch (err) {
      await rm(tempPath, { force: true }).catch(() => {});
      throw err;
    }

    return {
      path: relPath,
      originalName: filename,
      mimeType,
      sizeBytes: bytes.byteLength,
    };
  }
}

export interface FormattedReplyContext {
  readonly messageRef?: string;
  readonly author?: string;
  readonly text: string;
  readonly workspacePath?: string;
}

export function formatOwnerMessageWithUploads(options: {
  readonly messageRef: string;
  readonly text: string;
  readonly saved: readonly SavedUploadRecord[];
  readonly failed: readonly FailedUploadRecord[];
  readonly replyTo?: FormattedReplyContext;
}): string {
  const trimmedText = options.text.trim();
  const lines: string[] = [
    `<owner_message message_ref="${escapeXmlText(options.messageRef)}">`,
  ];

  if (options.replyTo && options.replyTo.text.trim()) {
    const attrs: string[] = [];
    if (options.replyTo.author?.trim()) {
      attrs.push(`author="${escapeXmlText(options.replyTo.author.trim())}"`);
    }
    if (options.replyTo.messageRef?.trim()) {
      attrs.push(
        `message_ref="${escapeXmlText(options.replyTo.messageRef.trim())}"`,
      );
    }
    if (options.replyTo.workspacePath?.trim()) {
      attrs.push(
        `workspace_path="${escapeXmlText(options.replyTo.workspacePath.trim())}"`,
      );
    }
    const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
    lines.push(
      `  <replied_to${attrStr}>${escapeXmlText(options.replyTo.text.trim())}</replied_to>`,
    );
  }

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
