import type { PendingContextItem } from "../engine/index.ts";
import type { MemorySnapshot } from "../tools/index.ts";

export function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function formatPreTurnContext(
  snapshot: MemorySnapshot,
  limits: { readonly userLimit: number; readonly memoryLimit: number },
  now: Date = new Date(),
): string {
  const sections: string[] = [`Current UTC time: ${now.toISOString()}`];

  if (snapshot.soul.trim()) {
    sections.push(`<soul>\n${snapshot.soul.trim()}\n</soul>`);
  }

  sections.push(
    `<user_profile chars="${snapshot.user.length}/${limits.userLimit}">\n${snapshot.user.trim() || "(empty)"}\n</user_profile>`,
  );

  sections.push(
    `<memory chars="${snapshot.memory.length}/${limits.memoryLimit}">\n${snapshot.memory.trim() || "(empty)"}\n</memory>`,
  );

  return sections.join("\n\n");
}

export function formatInjectedContextXml(
  items: readonly PendingContextItem[],
): string {
  if (items.length === 0) return "";
  return items
    .map((item) => {
      const messageId = escapeXmlText(item.messageId);
      const receivedAt = escapeXmlText(item.receivedAtUtc);
      const body = escapeXmlText(item.text);

      if (item.kind === "owner_reaction") {
        const emoji = escapeXmlText(item.emoji ?? "");
        return [
          `<context source="discord_owner_reaction">`,
          `  <owner_reaction message_id="${messageId}" emoji="${emoji}" received_at_utc="${receivedAt}">`,
          `    ${body}`,
          `  </owner_reaction>`,
          `</context>`,
        ].join("\n");
      }

      return [
        `<context source="discord_owner_message">`,
        `  <owner_message message_id="${messageId}" received_at_utc="${receivedAt}">`,
        `    ${body}`,
        `  </owner_message>`,
        `</context>`,
      ].join("\n");
    })
    .join("\n\n");
}
