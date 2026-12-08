import { createApplication } from "./app/index.ts";
import { logger } from "./logger/index.ts";

async function main(): Promise<void> {
  const app = createApplication();
  let signalReceived = false;

  const shutdown = (signal: string): void => {
    if (signalReceived) {
      logger.warn(`Received second ${signal}, forcing immediate exit.`, {
        subsystem: "app",
      });
      process.exit(130);
    }
    signalReceived = true;

    const hardTimeout = setTimeout(() => {
      logger.warn("Shutdown timed out, forcing process exit.", {
        subsystem: "app",
      });
      process.exit(typeof process.exitCode === "number" ? process.exitCode : 1);
    }, 8000);
    hardTimeout.unref();

    void app
      .stop(`Received ${signal}, shutting down...`)
      .then(() => {
        process.exitCode = 0;
        // Allow natural drain; exit if stray runtime/socket handles remain.
        setTimeout(() => {
          process.exit(0);
        }, 500).unref();
      })
      .catch((err) => {
        logger.error("Error during shutdown", err, { subsystem: "app" });
        process.exitCode = 1;
        setTimeout(() => {
          process.exit(1);
        }, 500).unref();
      });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  process.on("unhandledRejection", (reason) => {
    logger.error("Unhandled promise rejection", reason, { subsystem: "app" });
  });

  process.on("uncaughtException", (err) => {
    logger.error("Uncaught exception, shutting down", err, {
      subsystem: "app",
    });
    void app.stop("Uncaught exception").finally(() => {
      process.exit(1);
    });
  });

  await app.start();
}

main().catch((err) => {
  logger.error("Fatal startup error", err, { subsystem: "app" });
  process.exit(1);
});
