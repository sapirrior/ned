import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, win32 } from "node:path";

export interface ContainedPathResult {
  readonly normalizedRel: string;
  readonly absolutePath: string;
  readonly realRoot: string;
}

export interface ResolveContainedPathOptions {
  readonly allowEmpty?: boolean;
  readonly allowFinalSymlink?: boolean;
  readonly allowMissing?: boolean;
  readonly realRoot?: string;
}

export function isPathInsideRoot(
  realRoot: string,
  candidatePath: string,
): boolean {
  const rel = relative(realRoot, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function validateRelativeSubpath(
  rawPath: string,
  allowEmpty = true,
): string {
  if (rawPath.includes("\0")) {
    throw new Error("Path contains a NUL byte.");
  }

  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === ".") {
    if (allowEmpty) return "";
    throw new Error("Path must not be empty.");
  }

  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    throw new Error(`Absolute or UNC path is not allowed: ${rawPath}`);
  }
  if (/^[A-Za-z]:/.test(trimmed)) {
    throw new Error(`Drive-qualified path is not allowed: ${rawPath}`);
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    isAbsolute(trimmed) ||
    win32.isAbsolute(trimmed)
  ) {
    throw new Error(`Absolute path is not allowed: ${rawPath}`);
  }

  const segments = trimmed
    .split(/[/\\]+/)
    .filter((seg) => seg.length > 0 && seg !== ".");

  if (segments.some((seg) => seg === "..")) {
    throw new Error(`Path traversal ('..') is not allowed: ${rawPath}`);
  }

  return segments.join("/");
}

export async function isSymlinkContained(
  realRoot: string,
  candidatePath: string,
): Promise<boolean> {
  try {
    const targetReal = await realpath(candidatePath);
    return isPathInsideRoot(realRoot, targetReal);
  } catch {
    return false;
  }
}

export async function resolveContainedPath(
  rootDir: string,
  rawPath = "",
  options: ResolveContainedPathOptions = {},
): Promise<ContainedPathResult> {
  const realRoot = options.realRoot ?? (await realpath(resolve(rootDir)));
  const normalizedRel = validateRelativeSubpath(
    rawPath,
    options.allowEmpty ?? true,
  );
  if (!normalizedRel) {
    return {
      normalizedRel: "",
      absolutePath: realRoot,
      realRoot,
    };
  }

  const segments = normalizedRel.split("/");
  let current = realRoot;

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const next = join(current, segment);
    if (!isPathInsideRoot(realRoot, next)) {
      throw new Error(`Path escapes root directory: ${normalizedRel}`);
    }

    const isFinal = i === segments.length - 1;
    try {
      const stats = await lstat(next);
      if (stats.isSymbolicLink()) {
        if (isFinal && options.allowFinalSymlink) {
          return { normalizedRel, absolutePath: next, realRoot };
        }
        const targetReal = await realpath(next);
        if (!isPathInsideRoot(realRoot, targetReal)) {
          throw new Error(`Symlink escapes root directory: ${normalizedRel}`);
        }
        current = targetReal;
      } else {
        current = next;
      }
    } catch (err) {
      if (
        options.allowMissing &&
        (err as NodeJS.ErrnoException)?.code === "ENOENT"
      ) {
        const remaining = segments.slice(i);
        const candidate = join(current, ...remaining);
        if (!isPathInsideRoot(realRoot, candidate)) {
          throw new Error(`Path escapes root directory: ${normalizedRel}`);
        }
        return { normalizedRel, absolutePath: candidate, realRoot };
      }
      throw err;
    }
  }

  return {
    normalizedRel,
    absolutePath: current,
    realRoot,
  };
}
