import { resolveHomeDir } from "../constants/index.ts";
import { createDiscordBot, type NedDiscordBot } from "../discord/index.ts";
import { createNedEngine, type NedEngine } from "../engine/index.ts";
import { logger } from "../logger/index.ts";

export interface ApplicationOptions {
  readonly homeDir?: string;
  readonly token?: string;
  readonly masterId?: string;
}

export class Application {
  private readonly homeDir: string;
  private readonly token?: string;
  private readonly masterId?: string;
  private engine: NedEngine | undefined;
  private bot: NedDiscordBot | undefined;
  private shutdownPromise: Promise<void> | undefined;
  private shuttingDown = false;

  constructor(options: ApplicationOptions = {}) {
    this.homeDir = resolveHomeDir(options.homeDir);
    this.token = options.token;
    this.masterId = options.masterId;
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  async start(): Promise<void> {
    this.engine = await createNedEngine({ homeDir: this.homeDir });
    this.bot = createDiscordBot({
      engine: this.engine,
      token: this.token,
      masterId: this.masterId,
    });
    await this.bot.start();
  }

  async stop(reason = "Application shutting down."): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shuttingDown = true;
    this.shutdownPromise = (async () => {
      logger.log(reason);

      if (this.engine) {
        this.engine.abort(reason);
      }

      if (this.bot) {
        await this.bot.stop().catch((err) => {
          logger.error("Failed to stop Discord bot cleanly", err);
        });
      }

      if (this.engine) {
        this.engine.close();
      }
    })();

    return this.shutdownPromise;
  }
}

export function createApplication(options?: ApplicationOptions): Application {
  return new Application(options);
}
