import { EmbedBuilder } from "discord.js";
import type { ReplyCard } from "../../contracts/index.ts";

const maxEmbedDescriptionChars = 4000;

export function renderCard(card: ReplyCard, color: number): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setTitle(card.title)
    .setColor(color)
    .addFields(
      card.fields.map((field) => ({
        name: field.name,
        value: field.value,
        inline: field.inline ?? false,
      })),
    );

  if (card.description) {
    const desc =
      card.description.length > maxEmbedDescriptionChars
        ? `${card.description.slice(0, maxEmbedDescriptionChars - 3)}...`
        : card.description;
    embed.setDescription(desc);
  }

  if (card.footer) {
    embed.setFooter({ text: card.footer });
  }

  return embed;
}
