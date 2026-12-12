import type { PendingContextItem } from "../engine/index.ts";
import type { MemorySnapshot, SkillSummary } from "../tools/index.ts";

const maxSkillCatalogueChars = 1600;
const maxSkillDescChars = 160;

export function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function truncateSkillDescription(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxSkillDescChars) return collapsed;
  return `${collapsed.slice(0, maxSkillDescChars - 3).trimEnd()}...`;
}

export function formatSkillCatalogue(skills: readonly SkillSummary[]): string {
  if (skills.length === 0) return "";

  const lines: string[] = [];
  let usedChars = 0;

  for (let i = 0; i < skills.length; i++) {
    const skill = skills[i]!;
    const desc = truncateSkillDescription(
      skill.description || skill.name || skill.id,
    );
    const line = `- ${escapeXmlText(skill.id)} (${skill.source}): ${escapeXmlText(desc)}`;
    const extra = lines.length === 0 ? line.length : line.length + 1;

    if (lines.length > 0 && usedChars + extra > maxSkillCatalogueChars) {
      const remaining = skills.length - i;
      lines.push(
        `... and ${remaining} more skill(s). Use \`skill\` (\`list_skills\` or \`search_skills\`) to find the rest.`,
      );
      break;
    }

    lines.push(line);
    usedChars += extra;
  }

  return `<available_skills>\n${lines.join("\n")}\n</available_skills>`;
}

export function formatPreTurnContext(
  snapshot: MemorySnapshot,
  limits: { readonly userLimit: number; readonly memoryLimit: number },
  skills: readonly SkillSummary[] = [],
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

  const catalogue = formatSkillCatalogue(skills);
  if (catalogue) {
    sections.push(catalogue);
  }

  return sections.join("\n\n");
}

export function formatWorkerPreTurnContext(
  skills: readonly SkillSummary[] = [],
  now: Date = new Date(),
): string {
  const sections: string[] = [`Current UTC time: ${now.toISOString()}`];
  const catalogue = formatSkillCatalogue(skills);
  if (catalogue) {
    sections.push(catalogue);
  }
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
