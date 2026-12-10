import type { ParsedCommand } from "../contracts/index.ts";

export function parseCommandText(
  rawContent: string,
  prefix: string,
): ParsedCommand | undefined {
  const trimmed = rawContent.trim();
  if (!trimmed.startsWith(prefix)) {
    return undefined;
  }

  const body = trimmed.slice(prefix.length).trim();
  if (!body) {
    return { name: "", arg: "" };
  }

  const firstSpace = body.search(/\s/);
  const name = (
    firstSpace === -1 ? body : body.slice(0, firstSpace)
  ).toLowerCase();
  const arg = firstSpace === -1 ? "" : body.slice(firstSpace + 1).trim();
  return { name, arg };
}
