import { createHash, randomUUID } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { lookup as dnsLookupDefault } from "node:dns/promises";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as ipaddr from "ipaddr.js";
import { logger, redactSecrets } from "./Logger.ts";

export const obscuraVersion = "v0.2.9";

const browserIdleTimeoutMs = 2 * 60 * 1_000;
const browserActionTimeoutMs = 30_000;
const browserDownloadTimeoutMs = 120_000;
const maxDownloadBytes = 100 * 1024 * 1024;
const staleInstallLockMs = 10 * 60 * 1_000;

interface ObscuraAssetSpec {
  readonly assetName: string;
  readonly archiveType: "tar.gz" | "zip";
  readonly binaryFileName: string;
  readonly sha256: string;
}

const obscuraReleaseAssets: Readonly<Record<string, ObscuraAssetSpec>> = {
  "linux-x64": {
    assetName: "obscura-x86_64-linux-stealth.tar.gz",
    archiveType: "tar.gz",
    binaryFileName: "obscura",
    sha256: "4404ed0ca6f96152a1f57aae2dc3dd41e138da16ac5182d03cdec97a2de28d2f",
  },
  "linux-arm64": {
    assetName: "obscura-aarch64-linux-stealth.tar.gz",
    archiveType: "tar.gz",
    binaryFileName: "obscura",
    sha256: "9095f97a6d6c6dfed88a95bc8ee2eb91d2a7d002dbe9f25d64d511a7cc7657ea",
  },
  "darwin-x64": {
    assetName: "obscura-x86_64-macos-stealth.tar.gz",
    archiveType: "tar.gz",
    binaryFileName: "obscura",
    sha256: "5631003d84d03a572804bb7e2396d141b1512d09c2571ed83ad8368cf8a9fa34",
  },
  "darwin-arm64": {
    assetName: "obscura-aarch64-macos-stealth.tar.gz",
    archiveType: "tar.gz",
    binaryFileName: "obscura",
    sha256: "6b45f77a990d68713b5bbc3b36e0e2624cd5b67db8e3f7374b63983e58be0f75",
  },
  "win32-x64": {
    assetName: "obscura-x86_64-windows-stealth.zip",
    archiveType: "zip",
    binaryFileName: "obscura.exe",
    sha256: "be01f311fa7cd534d1d3eee4233868f856d3d24238d9f44f4a5c6a0a09b61646",
  },
};

export interface BrowserInstallMetadata {
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  readonly asset_name: string;
  readonly archive_sha256: string;
  readonly binary_sha256: string;
  readonly binary_size_bytes: number;
  readonly binary_path: string;
  readonly installed_at_utc: string;
}

export interface BrowserPageState {
  readonly active: boolean;
  readonly url?: string;
  readonly title?: string;
  readonly lastSnapshot?: string;
}

export interface BrowserActionOutput {
  readonly text: string;
  readonly currentUrl?: string;
  readonly currentTitle?: string;
}

export interface BrowserScreenshotOutput {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly currentUrl?: string;
  readonly currentTitle?: string;
}

export type BrowserDnsLookupFn = (
  hostname: string,
  options: { readonly all: true; readonly verbatim: true },
) => Promise<readonly LookupAddress[]>;

export type BrowserFetchFn = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface BrowserMcpClient {
  callTool(
    params: {
      readonly name: string;
      readonly arguments?: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ): Promise<{
    readonly isError?: boolean;
    readonly text: string;
    readonly image?: {
      readonly data: string;
      readonly mimeType: string;
    };
  }>;
  close(): Promise<void>;
}

export type BrowserClientFactory = (input: {
  readonly binaryPath: string;
  readonly isolatedHomeDir: string;
}) => Promise<BrowserMcpClient>;

export interface BrowserManagerOptions {
  readonly homeDir: string;
  readonly platform?: string;
  readonly arch?: string;
  readonly idleTimeoutMs?: number;
  readonly actionTimeoutMs?: number;
  readonly downloadTimeoutMs?: number;
  readonly fetchImpl?: BrowserFetchFn;
  readonly dnsLookup?: BrowserDnsLookupFn;
  readonly clientFactory?: BrowserClientFactory;
}

const allowedInternalMcpTools = new Set<string>([
  "browser_navigate",
  "browser_back",
  "browser_forward",
  "browser_reload",
  "browser_snapshot",
  "browser_markdown",
  "browser_links",
  "browser_search",
  "browser_click",
  "browser_fill",
  "browser_select_option",
  "browser_press_key",
  "browser_scroll",
  "browser_wait_for",
  "browser_wait_for_text",
  "browser_screenshot",
  "browser_tab_list",
  "browser_tab_close",
]);

export function resolveBrowserBinDir(homeDir: string): string {
  return join(homeDir.replace(/\/+$/, ""), "bin");
}

export function resolveBrowserMetadataPath(homeDir: string): string {
  return join(resolveBrowserBinDir(homeDir), "browser.json");
}

export function resolveBrowserBinaryPath(
  homeDir: string,
  platform: string = process.platform,
): string {
  const fileName = platform === "win32" ? "obscura.exe" : "obscura";
  return join(resolveBrowserBinDir(homeDir), fileName);
}

export function getPinnedObscuraAsset(
  platform: string = process.platform,
  arch: string = process.arch,
): ObscuraAssetSpec {
  const key = `${platform}-${arch}`;
  const spec = obscuraReleaseAssets[key];
  if (!spec) {
    throw new Error(
      `Unsupported platform/architecture for pinned Obscura (${obscuraVersion}): ${key}.`,
    );
  }
  return spec;
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isUnicastIp(rawIp: string): boolean {
  const cleaned = rawIp.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (!ipaddr.isValid(cleaned)) return false;
  let parsed = ipaddr.parse(cleaned);
  if (
    parsed.kind() === "ipv6" &&
    (parsed as ipaddr.IPv6).isIPv4MappedAddress()
  ) {
    parsed = (parsed as ipaddr.IPv6).toIPv4Address();
  }
  return parsed.range() === "unicast";
}

export async function validateBrowserUrl(
  rawUrl: string,
  dnsLookup: BrowserDnsLookupFn = (hostname, opts) =>
    dnsLookupDefault(hostname, opts),
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid browser URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Blocked URL scheme "${parsed.protocol}": only http: and https: are allowed.`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error("Blocked URL containing embedded credentials.");
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost")
  ) {
    throw new Error(`Blocked local or private host: ${parsed.hostname}`);
  }

  if (ipaddr.isValid(hostname)) {
    if (!isUnicastIp(hostname)) {
      throw new Error(`Blocked non-public IP address: ${hostname}`);
    }
    return parsed;
  }

  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${hostname}.`);
  }

  for (const record of records) {
    if (!isUnicastIp(record.address)) {
      throw new Error(
        `Blocked host "${hostname}": resolves to non-public IP address.`,
      );
    }
  }

  return parsed;
}

const visibleViewportScript = `(() => {
  const vh = window.innerHeight || 900;
  const sy = Math.round(window.scrollY || 0);
  const sh = Math.round((document.documentElement && document.documentElement.scrollHeight) || (document.body && document.body.scrollHeight) || vh);
  const root = document.body || document.documentElement;
  if (!root) return "URL: " + location.href + "\\nTitle: " + document.title + "\\nViewport: " + sy + ".." + (sy + vh) + " / " + sh + " px\\n(empty)";

  const skipTags = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG", "TEMPLATE"]);
  const blockTags = new Set(["H1","H2","H3","H4","H5","H6","P","LI","TR","BLOCKQUOTE","PRE","DT","DD","CAPTION"]);
  const lines = [];
  const seen = new Set();

  function isVisible(el) {
    if (!el || skipTags.has(el.tagName)) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) return false;
    return r.bottom > 0 && r.top < vh;
  }

  function formatNode(el) {
    const tag = el.tagName;
    if (tag === "A") {
      const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
      const href = el.getAttribute("href");
      if (text && href) return "[" + text + "](" + el.href + ")";
    }
    const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    if (!text) return "";
    if (/^H[1-6]$/.test(tag)) {
      return "#".repeat(Number(tag[1])) + " " + text;
    }
    if (tag === "LI") return "- " + text;
    return text;
  }

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let node = walker.nextNode();
  while (node) {
    if (blockTags.has(node.tagName) && isVisible(node)) {
      const line = formatNode(node);
      if (line && !seen.has(line)) {
        seen.add(line);
        lines.push(line);
      }
    }
    node = walker.nextNode();
  }

  if (lines.length === 0 && isVisible(root)) {
    const fallback = (root.innerText || "").trim();
    if (fallback) lines.push(fallback);
  }

  return [
    "URL: " + location.href,
    "Title: " + (document.title || "(untitled)"),
    "Viewport: " + sy + ".." + (sy + vh) + " / " + sh + " px",
    "",
    lines.join("\\n")
  ].join("\\n");
})()`;

function extractMcpText(result: {
  readonly content?: readonly {
    readonly type?: string;
    readonly text?: string;
  }[];
}): string {
  const parts: string[] = [];
  for (const item of result.content ?? []) {
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n").trim();
}

function extractMcpImage(result: {
  readonly content?: readonly {
    readonly type?: string;
    readonly data?: string;
    readonly mimeType?: string;
  }[];
}): { readonly data: string; readonly mimeType: string } | undefined {
  for (const item of result.content ?? []) {
    if (item.type === "image" && typeof item.data === "string" && item.data) {
      return {
        data: item.data,
        mimeType:
          typeof item.mimeType === "string" && item.mimeType
            ? item.mimeType
            : "image/png",
      };
    }
  }
  return undefined;
}

function parseSnapshotMetadata(text: string): {
  readonly url?: string;
  readonly title?: string;
} {
  const urlMatch = text.match(/^(?:URL|Url):\s*(https?:\/\/\S+)/m);
  const titleMatch = text.match(/^Title:\s*(.+)$/m);
  return {
    ...(urlMatch?.[1] ? { url: urlMatch[1].trim() } : {}),
    ...(titleMatch?.[1] ? { title: titleMatch[1].trim() } : {}),
  };
}

function parseTabIds(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      return parsed
        .map((item) => {
          if (typeof item === "string" || typeof item === "number") {
            return String(item);
          }
          if (item && typeof item === "object") {
            const record = item as Record<string, unknown>;
            const id = record.id ?? record.tab_id ?? record.targetId;
            return id !== undefined ? String(id) : "";
          }
          return "";
        })
        .filter((id) => id.length > 0);
    }
  } catch {
    // Fall back to line-based tab parsing.
  }

  const ids: string[] = [];
  for (const line of trimmed.split("\n")) {
    const match = line.match(
      /\b(?:tab[_\s-]*id|id)\s*[:=]\s*["']?([a-zA-Z0-9_-]+)/i,
    );
    if (match?.[1]) {
      ids.push(match[1]);
    }
  }
  return ids;
}

async function createDefaultBrowserClient(input: {
  readonly binaryPath: string;
  readonly isolatedHomeDir: string;
}): Promise<BrowserMcpClient> {
  const transport = new StdioClientTransport({
    command: input.binaryPath,
    args: [
      "--v8-flags=--no-optimize-for-size --max-semi-space-size=8 --max-old-space-size=192",
      "mcp",
      "--stealth",
    ],
    env: {
      HOME: input.isolatedHomeDir,
      LANG: "en_US.UTF-8",
      RUST_LOG: "warn",
      OBSCURA_NAV_TIMEOUT_MS: "20000",
      OBSCURA_NAV_CHAIN_LIMIT: "5",
      OBSCURA_SCRIPT_DEADLINE_MS: "15000",
      OBSCURA_MODULE_BUDGET_MS: "2000",
    },
    stderr: "pipe",
  });

  const stderrStream = transport.stderr;
  if (stderrStream) {
    stderrStream.on("data", (chunk: Buffer | string) => {
      const line = redactSecrets(String(chunk)).trim();
      if (line) {
        logger.debug(`obscura stderr: ${line}`, { subsystem: "browser" });
      }
    });
  }

  const client = new Client(
    { name: "ned-browser", version: "1.0.0" },
    { capabilities: {} },
  );

  await client.connect(transport);

  return {
    callTool: async (params, signal) => {
      const result = await client.callTool(
        {
          name: params.name,
          arguments: params.arguments ?? {},
        },
        undefined,
        signal ? { signal } : undefined,
      );
      const typedContent = result as {
        readonly content?: readonly {
          readonly type?: string;
          readonly text?: string;
          readonly data?: string;
          readonly mimeType?: string;
        }[];
      };
      const image = extractMcpImage(typedContent);
      return {
        isError: Boolean(result.isError),
        text: extractMcpText(typedContent),
        ...(image ? { image } : {}),
      };
    },
    close: async () => {
      await Promise.race([
        client.close().catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 500)),
      ]);
      await transport.close().catch(() => {});
    },
  };
}

/**
 * Manages the pinned Obscura binary, browser.json install metadata,
 * strict SSRF guards, single-tab ephemeral stdio MCP session, and 2-minute idle cleanup.
 */
export class BrowserManager {
  private readonly homeDir: string;
  private readonly platform: string;
  private readonly arch: string;
  private readonly idleTimeoutMs: number;
  private readonly actionTimeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly fetchImpl: BrowserFetchFn;
  private readonly dnsLookup: BrowserDnsLookupFn;
  private readonly clientFactory: BrowserClientFactory;

  private installPromise: Promise<string> | null = null;
  private binaryVerifiedThisProcess = false;
  private activeClient: BrowserMcpClient | null = null;
  private activeIsolatedHomeDir: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private terminatePromise: Promise<void> | null = null;
  private operationQueue: Promise<void> = Promise.resolve();
  private pageState: BrowserPageState = { active: false };

  constructor(options: BrowserManagerOptions) {
    this.homeDir = options.homeDir;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.idleTimeoutMs = options.idleTimeoutMs ?? browserIdleTimeoutMs;
    this.actionTimeoutMs = options.actionTimeoutMs ?? browserActionTimeoutMs;
    this.downloadTimeoutMs =
      options.downloadTimeoutMs ?? browserDownloadTimeoutMs;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.dnsLookup =
      options.dnsLookup ??
      ((hostname, opts) => dnsLookupDefault(hostname, opts));
    this.clientFactory = options.clientFactory ?? createDefaultBrowserClient;
  }

  getPageState(): BrowserPageState {
    return this.pageState;
  }

  async ensureInstalled(): Promise<string> {
    if (this.installPromise) {
      return this.installPromise;
    }

    this.installPromise = this.ensureInstalledInternal().finally(() => {
      this.installPromise = null;
    });
    return this.installPromise;
  }

  private async ensureInstalledInternal(): Promise<string> {
    const spec = getPinnedObscuraAsset(this.platform, this.arch);
    const binDir = resolveBrowserBinDir(this.homeDir);
    const binaryPath = resolveBrowserBinaryPath(this.homeDir, this.platform);
    const metadataPath = resolveBrowserMetadataPath(this.homeDir);

    const cached = await this.readValidMetadata(metadataPath, binaryPath, spec);
    if (cached) {
      if (!this.binaryVerifiedThisProcess) {
        const bytes = await readFile(binaryPath);
        if (sha256Bytes(bytes) === cached.binary_sha256) {
          this.binaryVerifiedThisProcess = true;
          await this.pruneBinDirectory(binDir, spec.binaryFileName);
          return binaryPath;
        }
        logger.warn(
          "Pinned Obscura binary checksum mismatch; re-installing cleanly.",
          { subsystem: "browser" },
        );
      } else {
        await this.pruneBinDirectory(binDir, spec.binaryFileName);
        return binaryPath;
      }
    }

    await mkdir(binDir, { recursive: true, mode: 0o700 });
    await chmod(binDir, 0o700).catch(() => {});

    const lockDir = join(binDir, ".browser-install.lock");
    await this.acquireInstallLock(lockDir);

    const stagingDir = join(binDir, `.tmp-install-${randomUUID()}`);
    try {
      // Re-check after acquiring lock in case another installer finished.
      const afterLock = await this.readValidMetadata(
        metadataPath,
        binaryPath,
        spec,
      );
      if (afterLock) {
        const bytes = await readFile(binaryPath);
        if (sha256Bytes(bytes) === afterLock.binary_sha256) {
          this.binaryVerifiedThisProcess = true;
          return binaryPath;
        }
      }

      await mkdir(stagingDir, { recursive: true, mode: 0o700 });
      const downloadUrl = `https://github.com/h4ckf0r0day/obscura/releases/download/${obscuraVersion}/${spec.assetName}`;
      logger.info(
        `Downloading pinned Obscura ${obscuraVersion} (${spec.assetName})`,
        { subsystem: "browser" },
      );

      const archiveBytes = await this.downloadArchiveBounded(downloadUrl);
      const actualArchiveSha = sha256Bytes(archiveBytes);
      if (actualArchiveSha !== spec.sha256) {
        throw new Error(
          `Obscura archive SHA-256 verification failed for ${spec.assetName}: expected ${spec.sha256}, got ${actualArchiveSha}.`,
        );
      }

      const binaryBytes = await this.extractPinnedBinary(
        archiveBytes,
        spec,
        stagingDir,
      );
      const binarySha = sha256Bytes(binaryBytes);

      const tmpBinaryPath = join(binDir, `.tmp-bin-${randomUUID()}`);
      await writeFile(tmpBinaryPath, binaryBytes, { mode: 0o700 });
      await chmod(tmpBinaryPath, 0o700);
      await rename(tmpBinaryPath, binaryPath);

      const metadata: BrowserInstallMetadata = {
        version: obscuraVersion,
        platform: this.platform,
        arch: this.arch,
        asset_name: spec.assetName,
        archive_sha256: spec.sha256,
        binary_sha256: binarySha,
        binary_size_bytes: binaryBytes.byteLength,
        binary_path: binaryPath,
        installed_at_utc: new Date().toISOString(),
      };

      const tmpMetaPath = join(binDir, `.tmp-meta-${randomUUID()}.json`);
      await writeFile(tmpMetaPath, `${JSON.stringify(metadata, null, 2)}\n`, {
        mode: 0o600,
      });
      await rename(tmpMetaPath, metadataPath);
      await this.pruneBinDirectory(binDir, spec.binaryFileName, true);

      this.binaryVerifiedThisProcess = true;
      return binaryPath;
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      await rm(lockDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async pruneBinDirectory(
    binDir: string,
    activeBinaryName: string,
    preserveLock = false,
  ): Promise<void> {
    if (!existsSync(binDir)) return;
    const allowed = new Set<string>([activeBinaryName, "browser.json"]);
    if (preserveLock) {
      allowed.add(".browser-install.lock");
    }
    const entries = await readdir(binDir);
    for (const entry of entries) {
      if (allowed.has(entry)) continue;
      await rm(join(binDir, entry), { recursive: true, force: true }).catch(
        () => {},
      );
    }
  }

  private async readValidMetadata(
    metadataPath: string,
    binaryPath: string,
    spec: ObscuraAssetSpec,
  ): Promise<BrowserInstallMetadata | null> {
    if (!existsSync(metadataPath) || !existsSync(binaryPath)) {
      return null;
    }
    try {
      const raw = await readFile(metadataPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<BrowserInstallMetadata>;
      if (
        parsed.version !== obscuraVersion ||
        parsed.platform !== this.platform ||
        parsed.arch !== this.arch ||
        parsed.asset_name !== spec.assetName ||
        parsed.archive_sha256 !== spec.sha256 ||
        parsed.binary_path !== binaryPath ||
        typeof parsed.binary_sha256 !== "string" ||
        typeof parsed.binary_size_bytes !== "number"
      ) {
        return null;
      }

      const binStat = await lstat(binaryPath);
      if (
        binStat.isSymbolicLink() ||
        !binStat.isFile() ||
        binStat.size !== parsed.binary_size_bytes
      ) {
        return null;
      }

      return parsed as BrowserInstallMetadata;
    } catch {
      return null;
    }
  }

  private async acquireInstallLock(lockDir: string): Promise<void> {
    const deadline = Date.now() + 30_000;
    while (true) {
      try {
        await mkdir(lockDir, { mode: 0o700 });
        return;
      } catch {
        try {
          const stats = await lstat(lockDir);
          if (Date.now() - stats.mtimeMs > staleInstallLockMs) {
            await rm(lockDir, { recursive: true, force: true }).catch(() => {});
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            "Timed out waiting for another Obscura browser installation to finish.",
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  private async downloadArchiveBounded(url: string): Promise<Uint8Array> {
    const response = await this.fetchImpl(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(this.downloadTimeoutMs),
    });

    if (!response.ok) {
      throw new Error(
        `Failed to download Obscura ${obscuraVersion}: HTTP ${response.status} ${response.statusText}`,
      );
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader) {
      const declaredBytes = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxDownloadBytes) {
        throw new Error(
          `Obscura archive exceeds max download cap (${declaredBytes} > ${maxDownloadBytes}).`,
        );
      }
    }

    const reader = response.body?.getReader();
    if (!reader) {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.byteLength > maxDownloadBytes) {
        throw new Error("Obscura archive exceeds max download cap.");
      }
      return buf;
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxDownloadBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("Obscura archive exceeds max download cap.");
      }
      chunks.push(value);
    }

    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined;
  }

  private async extractPinnedBinary(
    archiveBytes: Uint8Array,
    spec: ObscuraAssetSpec,
    stagingDir: string,
  ): Promise<Uint8Array> {
    if (spec.archiveType === "tar.gz") {
      const archive = new Bun.Archive(archiveBytes);
      const files = await archive.files();
      for (const [entryPath, file] of files.entries()) {
        if (entryPath.includes("..")) continue;
        if (basename(entryPath) === spec.binaryFileName) {
          return new Uint8Array(await file.arrayBuffer());
        }
      }
      throw new Error(
        `Archive ${spec.assetName} did not contain expected binary "${spec.binaryFileName}".`,
      );
    }

    const zipPath = join(stagingDir, "archive.zip");
    const unpackDir = join(stagingDir, "unpack");
    await writeFile(zipPath, archiveBytes, { mode: 0o600 });
    await mkdir(unpackDir, { recursive: true, mode: 0o700 });
    const proc = Bun.spawn(
      [
        "powershell",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${unpackDir.replace(/'/g, "''")}' -Force`,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      throw new Error(
        `Failed to extract Windows Obscura zip (exit=${exitCode}).`,
      );
    }
    const extractedPath = join(unpackDir, spec.binaryFileName);
    return new Uint8Array(await readFile(extractedPath));
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }
    this.idleTimer = setTimeout(() => {
      void this.terminateSession("Idle timeout (2 minutes) reached.");
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.operationQueue.then(fn, fn);
    this.operationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureSessionLocked(): Promise<BrowserMcpClient> {
    if (this.activeClient) {
      this.resetIdleTimer();
      return this.activeClient;
    }

    const binaryPath = await this.ensureInstalled();
    const isolatedHomeDir = await mkdtemp(join(tmpdir(), "ned-browser-home-"));
    const client = await this.clientFactory({
      binaryPath,
      isolatedHomeDir,
    });

    this.activeClient = client;
    this.activeIsolatedHomeDir = isolatedHomeDir;
    this.pageState = { active: true };
    this.resetIdleTimer();
    logger.info("Started ephemeral Obscura browser session", {
      subsystem: "browser",
    });
    return client;
  }

  async startSession(
    initialUrl?: string,
    signal?: AbortSignal,
  ): Promise<BrowserActionOutput> {
    return this.enqueue(async () => {
      signal?.throwIfAborted();
      if (initialUrl) {
        await validateBrowserUrl(initialUrl, this.dnsLookup);
      }
      await this.ensureSessionLocked();
      if (initialUrl) {
        return await this.runNavigationLocked(
          "browser_navigate",
          { url: initialUrl },
          signal,
        );
      }
      return {
        text: "Ephemeral read-only browser session started (in-memory only, single tab, 2-minute idle timeout).",
      };
    });
  }

  async readVisibleViewport(
    signal?: AbortSignal,
  ): Promise<BrowserActionOutput> {
    return this.enqueue(async () => {
      signal?.throwIfAborted();
      await this.ensureSessionLocked();
      return await this.runActionLocked(
        "browser_evaluate",
        { expression: visibleViewportScript },
        signal,
      );
    });
  }

  async captureScreenshot(
    options: {
      readonly fullPage?: boolean;
      readonly selector?: string;
    } = {},
    signal?: AbortSignal,
  ): Promise<BrowserScreenshotOutput> {
    return this.enqueue(async () => {
      signal?.throwIfAborted();
      const client = await this.ensureSessionLocked();
      this.resetIdleTimer();
      const callSignal = this.buildActionSignal(signal);
      const args: Record<string, unknown> = {};
      if (options.fullPage !== undefined) {
        args.full_page = options.fullPage;
      }
      if (options.selector) {
        args.selector = options.selector;
      }

      const result = await client.callTool(
        { name: "browser_screenshot", arguments: args },
        callSignal,
      );
      if (result.isError) {
        throw new Error(
          redactSecrets(result.text || "Browser screenshot failed."),
        );
      }
      if (!result.image?.data) {
        throw new Error(
          "Obscura browser_screenshot did not return image data.",
        );
      }

      const bytes = new Uint8Array(Buffer.from(result.image.data, "base64"));
      if (bytes.byteLength === 0) {
        throw new Error("Obscura browser_screenshot returned an empty image.");
      }

      this.resetIdleTimer();
      return {
        bytes,
        mimeType: result.image.mimeType || "image/png",
        currentUrl: this.pageState.url,
        currentTitle: this.pageState.title,
      };
    });
  }

  async callAllowedAction(
    toolName: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<BrowserActionOutput> {
    if (!allowedInternalMcpTools.has(toolName)) {
      throw new Error(
        `Browser action "${toolName}" is not permitted by Ned's read-only browser policy.`,
      );
    }

    return this.enqueue(async () => {
      signal?.throwIfAborted();
      if (toolName === "browser_navigate" && typeof args.url === "string") {
        await validateBrowserUrl(args.url, this.dnsLookup);
      }
      await this.ensureSessionLocked();
      return await this.runActionLocked(toolName, args, signal);
    });
  }

  private async runNavigationLocked(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BrowserActionOutput> {
    return await this.runActionLocked(toolName, args, signal);
  }

  private buildActionSignal(signal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(this.actionTimeoutMs);
    return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  }

  private async runActionLocked(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BrowserActionOutput> {
    const client = this.activeClient;
    if (!client) {
      throw new Error("Browser session is not active.");
    }

    this.resetIdleTimer();
    const combinedSignal = this.buildActionSignal(signal);

    const result = await client.callTool(
      { name: toolName, arguments: args },
      combinedSignal,
    );

    if (result.isError) {
      throw new Error(
        redactSecrets(result.text || `Browser action ${toolName} failed.`),
      );
    }

    // Enforce single-tab invariant after actions that may open popups/tabs.
    if (
      toolName === "browser_navigate" ||
      toolName === "browser_click" ||
      toolName === "browser_press_key"
    ) {
      await this.enforceSingleTabLocked(client, combinedSignal);
    }

    if (
      toolName === "browser_snapshot" ||
      toolName === "browser_navigate" ||
      toolName === "browser_evaluate"
    ) {
      const meta = parseSnapshotMetadata(result.text);
      if (meta.url) {
        await validateBrowserUrl(meta.url, this.dnsLookup);
      }
      this.pageState = {
        active: true,
        url: meta.url ?? this.pageState.url,
        title: meta.title ?? this.pageState.title,
        lastSnapshot:
          toolName === "browser_snapshot"
            ? result.text.slice(0, 6_000)
            : this.pageState.lastSnapshot,
      };
    }

    this.resetIdleTimer();
    return {
      text: redactSecrets(result.text),
      currentUrl: this.pageState.url,
      currentTitle: this.pageState.title,
    };
  }

  private async enforceSingleTabLocked(
    client: BrowserMcpClient,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const listed = await client.callTool(
        { name: "browser_tab_list", arguments: {} },
        signal,
      );
      if (listed.isError) return;
      const tabIds = parseTabIds(listed.text);
      if (tabIds.length <= 1) return;

      for (let i = 1; i < tabIds.length; i++) {
        await client
          .callTool(
            { name: "browser_tab_close", arguments: { tab_id: tabIds[i] } },
            signal,
          )
          .catch(() => {});
      }
    } catch {
      // Best-effort popup cleanup.
    }
  }

  async terminateSession(
    reason = "Browser session terminated.",
  ): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    if (this.terminatePromise) {
      await this.terminatePromise;
    }

    const client = this.activeClient;
    const isolatedHomeDir = this.activeIsolatedHomeDir;
    this.activeClient = null;
    this.activeIsolatedHomeDir = null;
    this.pageState = { active: false };

    if (!client && !isolatedHomeDir) {
      return;
    }

    const cleanup = (async () => {
      if (client) {
        logger.info(reason, { subsystem: "browser" });
        await client.close().catch(() => {});
      }
      if (isolatedHomeDir) {
        await rm(isolatedHomeDir, { recursive: true, force: true }).catch(
          () => {},
        );
      }
    })();

    this.terminatePromise = cleanup;
    try {
      await cleanup;
    } finally {
      if (this.terminatePromise === cleanup) {
        this.terminatePromise = null;
      }
    }
  }
}

export function createBrowserManager(
  options: BrowserManagerOptions,
): BrowserManager {
  return new BrowserManager(options);
}
