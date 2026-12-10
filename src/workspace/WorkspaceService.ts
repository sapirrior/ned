import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  defaultWorkspaceMaxReadBytes,
  defaultWorkspaceMaxUploadBytes,
  defaultWorkspaceMaxWriteBytes,
} from "../constants/index.ts";

export interface WorkspaceServiceOptions {
  readonly homeDir: string;
  readonly maxReadBytes?: number;
  readonly maxWriteBytes?: number;
  readonly maxListEntries?: number;
}

export interface WorkspaceEntry {
  readonly name: string;
  readonly path: string;
  readonly type: "file" | "directory" | "symlink";
  readonly sizeBytes?: number;
}

export interface WorkspaceListResult {
  readonly path: string;
  readonly entries: readonly WorkspaceEntry[];
  readonly truncated: boolean;
}

export interface WorkspaceReadResult {
  readonly path: string;
  readonly content: string;
  readonly bytesRead: number;
  readonly totalBytes: number;
  readonly truncated: boolean;
}

export interface WorkspaceBinaryReadResult {
  readonly path: string;
  readonly data: Uint8Array;
  readonly bytes: number;
}

export interface WorkspaceWriteResult {
  readonly path: string;
  readonly bytes: number;
}

export function resolveWorkspaceRoot(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return resolve(base, "workspace");
}

export function resolveUploadsDir(homeDir: string): string {
  return join(resolveWorkspaceRoot(homeDir), "uploads");
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function validateRelativeInput(rawPath: string, allowEmpty: boolean): string {
  if (rawPath.includes("\0")) {
    throw new Error("Path contains NUL byte.");
  }

  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === ".") {
    if (allowEmpty) return "";
    throw new Error("Path must not be empty.");
  }

  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[A-Za-z]:/.test(trimmed) ||
    isAbsolute(trimmed)
  ) {
    throw new Error("Absolute, drive-letter, and UNC paths are not allowed.");
  }

  const segments = trimmed.split(/[/\\]+/).filter((s) => s.length > 0);
  for (const segment of segments) {
    if (segment === "..") {
      throw new Error("Path traversal ('..') is not allowed.");
    }
  }

  return segments.join("/");
}

export class WorkspaceService {
  readonly rootDir: string;
  readonly uploadsDir: string;
  private readonly maxReadBytes: number;
  private readonly maxWriteBytes: number;
  private readonly maxListEntries: number;
  private realRootCache: string | undefined;
  private readonly pathLocks = new Map<string, Promise<void>>();

  constructor(options: WorkspaceServiceOptions) {
    this.rootDir = resolveWorkspaceRoot(options.homeDir);
    this.uploadsDir = join(this.rootDir, "uploads");
    this.maxReadBytes = options.maxReadBytes ?? defaultWorkspaceMaxReadBytes;
    this.maxWriteBytes = options.maxWriteBytes ?? defaultWorkspaceMaxWriteBytes;
    this.maxListEntries = options.maxListEntries ?? 200;
  }

  async ensureInitialized(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    await chmod(this.rootDir, 0o700).catch(() => {});
    await mkdir(this.uploadsDir, { recursive: true, mode: 0o700 });
    await chmod(this.uploadsDir, 0o700).catch(() => {});
    this.realRootCache = await realpath(this.rootDir);
  }

  private async getRealRoot(): Promise<string> {
    if (!this.realRootCache) {
      await this.ensureInitialized();
    }
    return this.realRootCache!;
  }

  private async withPathLock<T>(
    normalizedRelPath: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = normalizedRelPath || ".";
    const prev = this.pathLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = prev.then(() => current);
    this.pathLocks.set(key, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.pathLocks.get(key) === tail) {
        this.pathLocks.delete(key);
      }
    }
  }

  /**
   * Resolves a workspace-relative path and verifies every existing segment
   * against symlink escapes outside the canonical workspace root.
   */
  async resolveContainedPath(
    rawPath: string,
    options: {
      readonly allowEmpty?: boolean;
      readonly allowFinalSymlink?: boolean;
    } = {},
  ): Promise<{
    readonly normalizedRel: string;
    readonly absolutePath: string;
  }> {
    const realRoot = await this.getRealRoot();
    const normalizedRel = validateRelativeInput(
      rawPath,
      options.allowEmpty ?? false,
    );

    if (!normalizedRel) {
      return { normalizedRel: "", absolutePath: realRoot };
    }

    const segments = normalizedRel.split("/");
    let current = realRoot;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const next = join(current, seg);
      if (!isInsideRoot(realRoot, next)) {
        throw new Error("Resolved path escapes workspace root.");
      }

      const isFinal = i === segments.length - 1;
      try {
        const stats = await lstat(next);
        if (stats.isSymbolicLink()) {
          if (isFinal && options.allowFinalSymlink) {
            return { normalizedRel, absolutePath: next };
          }
          const targetReal = await realpath(next);
          if (!isInsideRoot(realRoot, targetReal)) {
            throw new Error("Symlink target escapes workspace root.");
          }
          current = targetReal;
        } else {
          current = next;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          const remaining = segments.slice(i);
          const candidate = join(current, ...remaining);
          if (!isInsideRoot(realRoot, candidate)) {
            throw new Error("Resolved path escapes workspace root.");
          }
          return { normalizedRel, absolutePath: candidate };
        }
        throw err;
      }
    }

    if (!isInsideRoot(realRoot, current)) {
      throw new Error("Resolved path escapes workspace root.");
    }
    return { normalizedRel, absolutePath: current };
  }

  async list(rawPath = ""): Promise<WorkspaceListResult> {
    const { normalizedRel, absolutePath } = await this.resolveContainedPath(
      rawPath,
      { allowEmpty: true },
    );
    const realRoot = await this.getRealRoot();
    const stats = await lstat(absolutePath);
    if (!stats.isDirectory()) {
      throw new Error(`Not a directory: ${normalizedRel || "."}`);
    }

    const dirents = await readdir(absolutePath, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    const entries: WorkspaceEntry[] = [];
    let truncated = false;

    for (const dirent of dirents) {
      if (entries.length >= this.maxListEntries) {
        truncated = true;
        break;
      }

      const childAbs = join(absolutePath, dirent.name);
      const childRel = normalizedRel
        ? `${normalizedRel}/${dirent.name}`
        : dirent.name;

      if (dirent.isSymbolicLink()) {
        // Do not follow symlinks outside workspace; report symlink safely if contained or skip external targets.
        let safeSymlink = false;
        try {
          const resolved = await realpath(childAbs);
          safeSymlink = isInsideRoot(realRoot, resolved);
        } catch {
          safeSymlink = false;
        }
        if (safeSymlink) {
          entries.push({ name: dirent.name, path: childRel, type: "symlink" });
        }
        continue;
      }

      if (dirent.isDirectory()) {
        entries.push({ name: dirent.name, path: childRel, type: "directory" });
      } else if (dirent.isFile()) {
        const childStat = await lstat(childAbs);
        entries.push({
          name: dirent.name,
          path: childRel,
          type: "file",
          sizeBytes: childStat.size,
        });
      }
    }

    return {
      path: normalizedRel || ".",
      entries,
      truncated,
    };
  }

  async read(rawPath: string): Promise<WorkspaceReadResult> {
    const { normalizedRel, absolutePath } =
      await this.resolveContainedPath(rawPath);
    const stats = await lstat(absolutePath);
    if (stats.isSymbolicLink()) {
      const realRoot = await this.getRealRoot();
      const targetReal = await realpath(absolutePath);
      if (!isInsideRoot(realRoot, targetReal)) {
        throw new Error("Symlink target escapes workspace root.");
      }
    }
    if (stats.isDirectory()) {
      throw new Error(`Cannot read a directory: ${normalizedRel}`);
    }

    const totalBytes = stats.size;
    const truncated = totalBytes > this.maxReadBytes;
    const length = Math.min(totalBytes, this.maxReadBytes);
    if (length === 0) {
      return {
        path: normalizedRel,
        content: "",
        bytesRead: 0,
        totalBytes,
        truncated,
      };
    }

    const handle = await open(absolutePath, "r");
    try {
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buf, 0, length, 0);
      return {
        path: normalizedRel,
        content: buf.subarray(0, bytesRead).toString("utf8"),
        bytesRead,
        totalBytes,
        truncated,
      };
    } finally {
      await handle.close();
    }
  }

  async readBinary(
    rawPath: string,
    maxBytes = defaultWorkspaceMaxUploadBytes,
  ): Promise<WorkspaceBinaryReadResult> {
    const { normalizedRel, absolutePath } =
      await this.resolveContainedPath(rawPath);
    const stats = await lstat(absolutePath);
    if (stats.isSymbolicLink()) {
      const realRoot = await this.getRealRoot();
      const targetReal = await realpath(absolutePath);
      if (!isInsideRoot(realRoot, targetReal)) {
        throw new Error("Symlink target escapes workspace root.");
      }
    }
    if (stats.isDirectory()) {
      throw new Error(`Cannot read a directory: ${normalizedRel}`);
    }
    if (stats.size === 0) {
      throw new Error(`File is empty: ${normalizedRel}`);
    }
    if (stats.size > maxBytes) {
      throw new Error(
        `File exceeds maximum size (${stats.size} > ${maxBytes} bytes): ${normalizedRel}`,
      );
    }

    const handle = await open(absolutePath, "r");
    try {
      const buf = Buffer.allocUnsafe(stats.size);
      const { bytesRead } = await handle.read(buf, 0, stats.size, 0);
      return {
        path: normalizedRel,
        data: new Uint8Array(buf.subarray(0, bytesRead)),
        bytes: bytesRead,
      };
    } finally {
      await handle.close();
    }
  }

  async write(rawPath: string, content: string): Promise<WorkspaceWriteResult> {
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > this.maxWriteBytes) {
      throw new Error(
        `Write exceeds workspace limit (${bytes}/${this.maxWriteBytes} bytes).`,
      );
    }

    const normalizedForLock = validateRelativeInput(rawPath, false);
    return await this.withPathLock(normalizedForLock, async () => {
      const realRoot = await this.getRealRoot();
      const { normalizedRel, absolutePath } =
        await this.resolveContainedPath(normalizedForLock);

      const parentDir = dirname(absolutePath);
      await mkdir(parentDir, { recursive: true, mode: 0o700 });
      const realParent = await realpath(parentDir);
      if (!isInsideRoot(realRoot, realParent)) {
        throw new Error("Parent directory escapes workspace root.");
      }

      const finalTarget = join(realParent, normalizedRel.split("/").pop()!);
      if (!isInsideRoot(realRoot, finalTarget)) {
        throw new Error("Target path escapes workspace root.");
      }

      const tempPath = `${finalTarget}.tmp-${process.pid}-${crypto.randomUUID()}`;
      try {
        await Bun.write(tempPath, content);
        await chmod(tempPath, 0o600).catch(() => {});
        await rename(tempPath, finalTarget);
      } catch (err) {
        await rm(tempPath, { force: true }).catch(() => {});
        throw err;
      }

      return { path: normalizedRel, bytes };
    });
  }

  async edit(
    rawPath: string,
    oldText: string,
    newText: string,
  ): Promise<WorkspaceWriteResult> {
    if (!oldText) {
      throw new Error("edit requires non-empty old_text.");
    }

    const normalizedForLock = validateRelativeInput(rawPath, false);
    return await this.withPathLock(normalizedForLock, async () => {
      const { normalizedRel, absolutePath } =
        await this.resolveContainedPath(normalizedForLock);
      const stats = await lstat(absolutePath);
      if (stats.isDirectory()) {
        throw new Error(`Cannot edit a directory: ${normalizedRel}`);
      }

      const current = await readFile(absolutePath, "utf8");
      const firstIdx = current.indexOf(oldText);
      if (firstIdx === -1) {
        throw new Error("old_text was not found in target file.");
      }
      if (current.indexOf(oldText, firstIdx + oldText.length) !== -1) {
        throw new Error(
          "old_text matched multiple times; provide more context.",
        );
      }

      const next = current.replace(oldText, () => newText);
      const bytes = Buffer.byteLength(next, "utf8");
      if (bytes > this.maxWriteBytes) {
        throw new Error(
          `Edited content exceeds workspace limit (${bytes}/${this.maxWriteBytes} bytes).`,
        );
      }

      const tempPath = `${absolutePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
      try {
        await Bun.write(tempPath, next);
        await chmod(tempPath, 0o600).catch(() => {});
        await rename(tempPath, absolutePath);
      } catch (err) {
        await rm(tempPath, { force: true }).catch(() => {});
        throw err;
      }

      return { path: normalizedRel, bytes };
    });
  }

  async mkdir(rawPath: string): Promise<{ readonly path: string }> {
    const normalizedForLock = validateRelativeInput(rawPath, false);
    return await this.withPathLock(normalizedForLock, async () => {
      const realRoot = await this.getRealRoot();
      const { normalizedRel, absolutePath } =
        await this.resolveContainedPath(normalizedForLock);
      await mkdir(absolutePath, { recursive: true, mode: 0o700 });
      const realCreated = await realpath(absolutePath);
      if (!isInsideRoot(realRoot, realCreated)) {
        throw new Error("Created directory escapes workspace root.");
      }
      return { path: normalizedRel };
    });
  }

  async delete(
    rawPath: string,
    recursive = false,
  ): Promise<{ readonly path: string }> {
    const normalizedForLock = validateRelativeInput(rawPath, false);
    return await this.withPathLock(normalizedForLock, async () => {
      const { normalizedRel, absolutePath } = await this.resolveContainedPath(
        normalizedForLock,
        { allowFinalSymlink: true },
      );

      if (normalizedRel === "uploads") {
        throw new Error("Cannot delete the protected uploads directory.");
      }

      const stats = await lstat(absolutePath);
      // Treat a symlink as a link only; never recursively delete its target.
      if (stats.isSymbolicLink() || stats.isFile()) {
        await unlink(absolutePath);
        return { path: normalizedRel };
      }

      if (stats.isDirectory()) {
        await rm(absolutePath, { recursive, force: false });
        return { path: normalizedRel };
      }

      throw new Error(`Unsupported file type at ${normalizedRel}`);
    });
  }
}
