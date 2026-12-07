import { create_discord_bot } from "./discord/index.ts";
import { create_ned_engine } from "./engine/index.ts";
import { logger } from "./logger/index.ts";

async function main(): Promise<void> {
  const engine = await create_ned_engine();
  const bot = create_discord_bot({ engine });

  const shutdown = async (signal: string): Promise<void> => {
    logger.log(`Received ${signal}, shutting down...`);
    await bot.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  await bot.start();
}

main().catch((err) => {
  logger.error("Fatal startup error", err);
  process.exit(1);
});
