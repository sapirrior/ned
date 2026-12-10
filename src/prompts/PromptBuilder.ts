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
    sections.push(`<persona>\n${snapshot.soul.trim()}\n</persona>`);
  }

  sections.push(
    `<owner_profile chars="${snapshot.user.length}/${limits.userLimit}">\n${snapshot.user.trim() || "(empty)"}\n</owner_profile>`,
  );

  sections.push(
    `<working_notes chars="${snapshot.memory.length}/${limits.memoryLimit}">\n${snapshot.memory.trim() || "(empty)"}\n</working_notes>`,
  );

  return sections.join("\n\n");
}

export function formatInjectedContextXml(
  items: readonly PendingContextItem[],
): string {
  if (items.length === 0) return "";
  return items
    .map((item) => {
      if (item.source === "worker_event") {
        return `<context source="worker_event">\n${item.text}\n</context>`;
      }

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
