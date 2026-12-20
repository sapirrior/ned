import type { PendingContextItem } from "../engine/index.ts";

export function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function formatPreTurnContext(
  now: Date = new Date(),
  platform?: string,
): string {
  const lines = [`Current UTC time: ${now.toISOString()}`];
  const normalizedPlatform = platform?.trim().toLowerCase();
  if (normalizedPlatform) {
    lines.push(`Active channel platform: ${normalizedPlatform}`);
  }
  return lines.join("\n");
}

export function formatInjectedContextXml(
  items: readonly PendingContextItem[],
): string {
  if (items.length === 0) return "";
  return items
    .map((item) => {
      const messageRef = escapeXmlText(item.messageRef);
      const receivedAt = escapeXmlText(item.receivedAtUtc);
      const body = escapeXmlText(item.text);

      return [
        `<context source="owner_message">`,
        `  <owner_message message_ref="${messageRef}" received_at_utc="${receivedAt}">`,
        `    ${body}`,
        `  </owner_message>`,
        `</context>`,
      ].join("\n");
    })
    .join("\n\n");
}
