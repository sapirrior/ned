import { createApplication } from "./app/index.ts";
import { logger } from "./logger/index.ts";

async function main(): Promise<void> {
  const app = createApplication();

  const shutdown = (signal: string): void => {
    void app
      .stop(`Received ${signal}, shutting down...`)
      .then(() => {
        process.exitCode = 0;
      })
      .catch((err) => {
        logger.error("Error during shutdown", err);
        process.exitCode = 1;
      });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  process.on("unhandledRejection", (reason) => {
    logger.error("Unhandled promise rejection", reason);
  });

  process.on("uncaughtException", (err) => {
    logger.error("Uncaught exception, shutting down", err);
    void app.stop("Uncaught exception").finally(() => {
      process.exitCode = 1;
    });
  });

  await app.start();
}

main().catch((err) => {
  logger.error("Fatal startup error", err);
  process.exitCode = 1;
});
