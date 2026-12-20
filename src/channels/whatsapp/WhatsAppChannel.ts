import { rm } from "node:fs/promises";
import type { Boom } from "@hapi/boom";
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  type proto,
  type WAMessage,
} from "@whiskeysockets/baileys";
import pino from "pino";
import { resolveHomeDir } from "../../constants/index.ts";
import type {
  ChannelAdapter,
  ChannelHost,
  ChannelLimits,
  CommandReply,
  InboundAttachment,
  InboundReplyContext,
  TurnOutput,
} from "../../contracts/index.ts";
import { logger } from "../../utils/index.ts";
import { createSingleFileWhatsAppAuthState } from "./WhatsAppAuthState.ts";
import {
  defaultWhatsAppMaxFileBytes,
  resolveWhatsAppAuthFilePath,
  type WhatsAppConfig,
} from "./WhatsAppConfig.ts";
import {
  OutboundWhatsAppTurnQueue,
  WhatsAppMessageSender,
  type WhatsAppTarget,
} from "./WhatsAppMessageSender.ts";

const maxTrackedSentIds = 200;

function formatCommandReplyText(reply: CommandReply): string {
  if (!reply.card) {
    return reply.text;
  }
  const lines: string[] = [];
  if (reply.card.title) {
    lines.push(`*${reply.card.title}*`);
  }
  if (reply.card.description) {
    lines.push(reply.card.description);
  }
  if (reply.card.fields && reply.card.fields.length > 0) {
    for (const field of reply.card.fields) {
      lines.push(`\n*${field.name}*\n${field.value}`);
    }
  }
  if (reply.card.footer) {
    lines.push(`\n_${reply.card.footer}_`);
  }
  return lines.join("\n").trim();
}

function extractTextFromProtoMessage(
  message: proto.IMessage | null | undefined,
): string {
  if (!message) return "";
  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.documentMessage?.caption ||
    message.videoMessage?.caption ||
    ""
  ).trim();
}

function extractJidNumber(jid: string | null | undefined): string {
  if (!jid) return "";
  const local = jid.split("@")[0] ?? "";
  return local.split(":")[0]?.replace(/[^\d]/g, "") ?? "";
}

export class WhatsAppChannel implements ChannelAdapter {
  readonly id = "whatsapp";
  readonly limits: ChannelLimits = {
    maxFileBytes: defaultWhatsAppMaxFileBytes,
  };

  private readonly config: WhatsAppConfig;
  private readonly authFilePath: string;
  private readonly sender: WhatsAppMessageSender;
  private readonly sentMessageIds = new Set<string>();
  private host: ChannelHost | undefined;
  private sock: ReturnType<typeof makeWASocket> | undefined;
  private ownerJid: string;
  private stopping = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private pairingRequested = false;

  constructor(
    config: WhatsAppConfig,
    authFilePath: string,
    sender: WhatsAppMessageSender = new WhatsAppMessageSender(),
  ) {
    this.config = config;
    this.authFilePath = authFilePath;
    this.sender = sender;
    this.ownerJid = `${config.owner_id}@s.whatsapp.net`;
  }

  private trackSentId(id: string | null | undefined): void {
    if (!id) return;
    this.sentMessageIds.add(id);
    if (this.sentMessageIds.size > maxTrackedSentIds) {
      const oldest = this.sentMessageIds.values().next().value;
      if (oldest) this.sentMessageIds.delete(oldest);
    }
  }

  private createTarget(jid: string): WhatsAppTarget {
    return {
      sendText: async (text) => {
        if (!this.sock) {
          throw new Error("WhatsApp socket is not connected.");
        }
        const sent = await this.sock.sendMessage(jid, { text });
        this.trackSentId(sent?.key.id);
        return sent?.key.id ?? undefined;
      },
      sendDocument: async (file) => {
        if (!this.sock) {
          throw new Error("WhatsApp socket is not connected.");
        }
        const bytes = Buffer.from(await Bun.file(file.filePath).bytes());
        const mime = Bun.file(file.filePath).type || "application/octet-stream";
        const sent = await this.sock.sendMessage(jid, {
          document: bytes,
          mimetype: mime,
          fileName: file.filename,
          ...(file.caption ? { caption: file.caption } : {}),
        });
        this.trackSentId(sent?.key.id);
        return sent?.key.id ?? undefined;
      },
    };
  }

  async start(host: ChannelHost): Promise<void> {
    this.host = host;
    this.stopping = false;
    await this.connect();
  }

  private async connect(): Promise<void> {
    if (this.stopping) return;

    const { state, saveCreds } = await createSingleFileWhatsAppAuthState(
      this.authFilePath,
    );
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      browser: ["Ubuntu", "Chrome", "22.0.0.0"],
    });
    this.sock = sock;

    sock.ev.on("creds.update", () => {
      void saveCreds().catch((err) => {
        logger.error("Failed to persist .whatsapp_auth", err, {
          subsystem: "channels",
        });
      });
    });

    if (!sock.authState.creds.registered && !this.pairingRequested) {
      this.pairingRequested = true;
      setTimeout(() => {
        if (this.stopping || this.sock !== sock) return;
        void sock
          .requestPairingCode(this.config.owner_id)
          .then((code) => {
            logger.info(
              `WhatsApp pairing code for ${this.config.owner_id}: ${code} (WhatsApp -> Linked Devices -> Link with phone number instead)`,
              { subsystem: "channels" },
            );
          })
          .catch((err) => {
            this.pairingRequested = false;
            logger.error("Failed to request WhatsApp pairing code", err, {
              subsystem: "channels",
            });
          });
      }, 2500).unref?.();
    }

    sock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect } = update;
      if (connection === "open") {
        logger.info("Connected to WhatsApp", {
          subsystem: "channels",
          ownerId: this.config.owner_id,
        });
        return;
      }

      if (connection === "close") {
        const statusCode = (lastDisconnect?.error as Boom | undefined)?.output
          ?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        if (this.stopping) return;

        if (loggedOut) {
          logger.warn(
            `WhatsApp session logged out. Delete "${this.authFilePath}" and restart to re-pair.`,
            { subsystem: "channels" },
          );
          return;
        }

        logger.warn(
          `WhatsApp connection closed (code=${statusCode ?? "unknown"}), reconnecting in 3s...`,
          { subsystem: "channels" },
        );
        this.reconnectTimer = setTimeout(() => {
          void this.connect().catch((err) => {
            logger.error("WhatsApp reconnect failed", err, {
              subsystem: "channels",
            });
          });
        }, 3000);
        this.reconnectTimer.unref?.();
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const msg of messages) {
        await this.onMessage(msg).catch((err) => {
          logger.error("Unhandled error in WhatsApp message handler", err, {
            subsystem: "channels",
          });
        });
      }
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.sock) {
      this.sock.end(undefined);
      this.sock = undefined;
    }
  }

  openOwnerOutput(): TurnOutput | undefined {
    if (!this.sock) return undefined;
    return new OutboundWhatsAppTurnQueue(
      this.createTarget(this.ownerJid),
      this.sender,
    );
  }

  setPresenceState(busy: boolean): void {
    if (!this.sock) return;
    void this.sock
      .sendPresenceUpdate(busy ? "composing" : "paused", this.ownerJid)
      .catch(() => {});
  }

  private extractAttachments(msg: WAMessage): readonly InboundAttachment[] {
    const content = msg.message;
    if (!content) return [];

    const attachments: InboundAttachment[] = [];

    const pushMedia = (
      name: string,
      mimeType: string | null | undefined,
      sizeBytes: number,
    ): void => {
      attachments.push({
        name,
        mimeType: mimeType ?? undefined,
        sizeBytes,
        open: async () => {
          const buffer = await downloadMediaMessage(
            msg,
            "buffer",
            {},
            {
              logger: pino({ level: "silent" }),
              reuploadRequest: (m) => this.sock!.updateMediaMessage(m),
            },
          );
          return new Response(new Uint8Array(buffer), {
            status: 200,
            headers: mimeType ? { "Content-Type": mimeType } : undefined,
          });
        },
      });
    };

    if (content.documentMessage) {
      const doc = content.documentMessage;
      pushMedia(
        doc.fileName || `document-${msg.key.id ?? "file"}`,
        doc.mimetype,
        Number(doc.fileLength ?? 0),
      );
    }
    if (content.imageMessage) {
      const img = content.imageMessage;
      pushMedia(
        `image-${msg.key.id ?? "img"}.jpg`,
        img.mimetype ?? "image/jpeg",
        Number(img.fileLength ?? 0),
      );
    }
    if (content.audioMessage) {
      const audio = content.audioMessage;
      pushMedia(
        `audio-${msg.key.id ?? "audio"}.ogg`,
        audio.mimetype ?? "audio/ogg",
        Number(audio.fileLength ?? 0),
      );
    }
    if (content.videoMessage) {
      const video = content.videoMessage;
      pushMedia(
        `video-${msg.key.id ?? "video"}.mp4`,
        video.mimetype ?? "video/mp4",
        Number(video.fileLength ?? 0),
      );
    }

    return attachments;
  }

  private extractReplyContext(msg: WAMessage): InboundReplyContext | undefined {
    const ctxInfo =
      msg.message?.extendedTextMessage?.contextInfo ??
      msg.message?.imageMessage?.contextInfo ??
      msg.message?.documentMessage?.contextInfo ??
      msg.message?.videoMessage?.contextInfo;
    const quoted = ctxInfo?.quotedMessage;
    if (!quoted) return undefined;

    const text = extractTextFromProtoMessage(quoted);
    if (!text) return undefined;

    const quotedId = ctxInfo?.stanzaId ?? "quoted";
    const isBot = this.sentMessageIds.has(quotedId);

    return {
      messageRef: `wa:${quotedId}`,
      author: isBot ? "assistant" : "owner",
      text,
    };
  }

  private async onMessage(msg: WAMessage): Promise<void> {
    if (!this.host || !msg.message) return;
    if (msg.key.id && this.sentMessageIds.has(msg.key.id)) return;

    const remoteJid = msg.key.remoteJid ?? "";
    if (!remoteJid || remoteJid.endsWith("@g.us") || remoteJid === "status@broadcast") {
      return;
    }

    const remoteNumber = extractJidNumber(remoteJid);
    const altNumber = extractJidNumber(msg.key.remoteJidAlt);
    if (
      remoteNumber !== this.config.owner_id &&
      altNumber !== this.config.owner_id
    ) {
      return;
    }

    this.ownerJid = remoteJid;

    const text = extractTextFromProtoMessage(msg.message);
    const attachments = this.extractAttachments(msg);
    if (!text && attachments.length === 0) return;

    const parsed = this.host.parseCommand(text, this.config.command_prefix);
    if (parsed) {
      const reply = await this.host.runCommand(parsed, this.limits);
      if (!reply) return;

      const target = this.createTarget(remoteJid);
      if (reply.file) {
        try {
          await target.sendDocument({
            filePath: reply.file.filePath,
            filename: reply.file.filename,
            bytes: reply.file.bytes,
            caption: reply.text,
          });
        } finally {
          if (reply.file.deleteAfterSend) {
            await rm(reply.file.filePath, { force: true }).catch(() => {});
          }
        }
        return;
      }

      await target.sendText(formatCommandReplyText(reply));
      return;
    }

    const replyTo = this.extractReplyContext(msg);
    const output = new OutboundWhatsAppTurnQueue(
      this.createTarget(remoteJid),
      this.sender,
    );

    await this.host.submitOwnerMessage(
      {
        messageRef: `wa:${msg.key.id ?? crypto.randomUUID()}`,
        text,
        attachments,
        ...(replyTo ? { replyTo } : {}),
      },
      output,
    );
  }
}

export function createAdapter(
  config: WhatsAppConfig,
  env: Readonly<Record<string, string | undefined>>,
): ChannelAdapter {
  const homeDir = resolveHomeDir(env.NED_HOME_DIR);
  const authFilePath = resolveWhatsAppAuthFilePath(homeDir);
  return new WhatsAppChannel(config, authFilePath);
}
