import type { Server, ServerWebSocket } from "bun";
import type {
  ChannelAdapter,
  ChannelHistoryRole,
  ChannelHost,
  ChannelLimits,
  InboundAttachment,
  TurnOutput,
} from "../../contracts/index.ts";
import { logger } from "../../utils/index.ts";
import {
  ApiAuthGate,
  baseSecurityHeaders,
  containsNullByte,
} from "./ApiAuth.ts";
import { type ApiConfig, resolveApiToken } from "./ApiConfig.ts";
import { ApiFileStore, ApiHttpError } from "./ApiFileStore.ts";
import { apiInboundFrameSchema, type ApiOutboundFrame } from "./ApiProtocol.ts";

interface ApiSocketData {
  readonly sessionId: string;
}

const maxWsPayloadBytes = 256 * 1024;
const wsIdleTimeoutSec = 30;
const maxBufferedOutboundFrames = 256;
const clientMessageIdTtlMs = 5 * 60 * 1000;
const maxRecentClientMessageIds = 100;
const maxHistorySearchQueryChars = 500;
const allHistoryRoles: readonly ChannelHistoryRole[] = [
  "user",
  "assistant",
  "tool_call",
  "tool_result",
];
const conversationHistoryRoles: readonly ChannelHistoryRole[] = [
  "user",
  "assistant",
];
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseBoundedIntParam(
  raw: string | null,
  name: string,
  min: number,
  max: number,
):
  | { readonly ok: true; readonly value?: number }
  | { readonly ok: false; readonly error: string } {
  if (raw === null) return { ok: true };
  if (!/^\d+$/.test(raw)) {
    return { ok: false, error: `Invalid '${name}' query parameter.` };
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return {
      ok: false,
      error: `'${name}' must be an integer between ${min} and ${max}.`,
    };
  }
  return { ok: true, value: parsed };
}

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  return Response.json(body, {
    status,
    headers: {
      ...baseSecurityHeaders,
      ...(extraHeaders ?? {}),
    },
  });
}

export class ApiChannel implements ChannelAdapter {
  readonly id = "api";
  readonly limits: ChannelLimits;

  private readonly config: ApiConfig;
  private readonly auth: ApiAuthGate;
  private readonly fileStore: ApiFileStore;
  private host: ChannelHost | undefined;
  private server: Server<ApiSocketData> | undefined;
  private activeSocket: ServerWebSocket<ApiSocketData> | undefined;
  private wsBackpressured = false;
  private outboundBuffer: string[] = [];
  private presenceBusy = false;
  private readonly recentClientMessageIds = new Map<string, number>();

  constructor(config: ApiConfig, token: string) {
    this.config = config;
    this.limits = { maxFileBytes: config.max_file_bytes };
    this.auth = new ApiAuthGate(config, token);
    this.fileStore = new ApiFileStore(config.max_file_bytes);
  }

  get boundPort(): number | undefined {
    return this.server?.port;
  }

  async start(host: ChannelHost): Promise<void> {
    this.host = host;

    this.server = Bun.serve<ApiSocketData>({
      hostname: this.config.host,
      port: this.config.port,
      fetch: async (req, server) => await this.handleHttp(req, server),
      websocket: {
        maxPayloadLength: maxWsPayloadBytes,
        idleTimeout: wsIdleTimeoutSec,
        sendPings: true,
        open: (ws) => this.handleWsOpen(ws),
        message: (ws, raw) => {
          void this.handleWsMessage(ws, raw).catch((err) => {
            logger.error(
              "Unhandled error in API WebSocket message handler",
              err,
              {
                subsystem: "channels",
              },
            );
          });
        },
        drain: (ws) => this.handleWsDrain(ws),
        close: (ws) => this.handleWsClose(ws),
      },
    });

    logger.info(
      `API channel listening on ${this.config.host}:${this.server.port}`,
      { subsystem: "channels" },
    );
  }

  async stop(): Promise<void> {
    if (this.activeSocket) {
      try {
        this.activeSocket.close(1001, "Server shutting down");
      } catch {
        // Ignore close errors during shutdown.
      }
      this.activeSocket = undefined;
    }
    this.outboundBuffer = [];
    this.wsBackpressured = false;

    if (this.server) {
      this.server.stop(true);
      this.server = undefined;
    }
    await this.fileStore.dispose();
  }

  setPresenceState(busy: boolean): void {
    this.presenceBusy = busy;
    this.sendFrame({ type: "presence", busy });
  }

  openOwnerOutput(): TurnOutput | undefined {
    if (!this.activeSocket || this.activeSocket.readyState !== 1) {
      return undefined;
    }
    return this.createTurnOutput(`proactive-${crypto.randomUUID()}`);
  }

  private async handleHttp(
    req: Request,
    server: Server<ApiSocketData>,
  ): Promise<Response> {
    const clientKey = server.requestIP(req)?.address ?? "local";
    const boundPort = server.port ?? this.config.port;
    const authResult = this.auth.authenticateRequest(req, boundPort, clientKey);

    if (!authResult.ok) {
      return jsonResponse(
        { error: authResult.error },
        authResult.status,
        authResult.retryAfterSec
          ? { "Retry-After": String(authResult.retryAfterSec) }
          : undefined,
      );
    }

    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/health") {
      return jsonResponse(
        {
          ok: true,
          channel_id: this.id,
          idle: this.host?.isIdle() ?? true,
          accepts_input: this.host?.acceptsOwnerInput() ?? false,
          client_connected: Boolean(
            this.activeSocket && this.activeSocket.readyState === 1,
          ),
        },
        200,
      );
    }

    if (req.method === "GET" && url.pathname === "/status") {
      return this.handleStatusRequest();
    }

    if (req.method === "GET" && url.pathname === "/history") {
      return this.handleHistoryRequest(url);
    }

    if (req.method === "POST" && url.pathname === "/uploads") {
      try {
        const staged = await this.fileStore.stageUpload(req, url);
        return jsonResponse(staged, 201);
      } catch (err) {
        if (err instanceof ApiHttpError) {
          return jsonResponse({ error: err.message }, err.status);
        }
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: message }, 400);
      }
    }

    if (req.method === "GET" && url.pathname.startsWith("/files/")) {
      const fileId = url.pathname.slice("/files/".length);
      if (!uuidPattern.test(fileId)) {
        return jsonResponse({ error: "Invalid file ID." }, 400);
      }
      return await this.fileStore.serveOutboundFile(req, fileId);
    }

    if (req.method === "GET" && url.pathname === "/ws") {
      if (this.activeSocket && this.activeSocket.readyState === 1) {
        return jsonResponse(
          { error: "Another API client session is already connected." },
          409,
        );
      }
      const upgraded = server.upgrade(req, {
        data: { sessionId: crypto.randomUUID() },
      });
      if (!upgraded) {
        return jsonResponse({ error: "WebSocket upgrade failed." }, 400);
      }
      return new Response(null, { status: 101 });
    }

    return jsonResponse({ error: "Not found." }, 404);
  }

  private handleStatusRequest(): Response {
    const clientConnected = Boolean(
      this.activeSocket && this.activeSocket.readyState === 1,
    );
    const snapshot = this.host?.getStatus?.();
    if (!snapshot) {
      return jsonResponse(
        {
          ok: true,
          channel_id: this.id,
          idle: this.host?.isIdle() ?? true,
          accepts_input: this.host?.acceptsOwnerInput() ?? false,
          client_connected: clientConnected,
        },
        200,
      );
    }

    return jsonResponse(
      {
        ok: true,
        channel_id: this.id,
        idle: snapshot.idle,
        accepts_input: snapshot.acceptsInput,
        client_connected: clientConnected,
        model: snapshot.model,
        media_model: snapshot.mediaModel ?? null,
        automod_model: snapshot.automodModel ?? null,
        effort: snapshot.effort,
        turn_count: snapshot.turnCount,
        history_count: snapshot.historyCount,
        active_tasks: snapshot.activeTasks,
        max_tasks: snapshot.maxTasks,
        active_workers: snapshot.activeWorkers,
        enabled_channels: snapshot.enabledChannels ?? [this.id],
        last_active_channel: snapshot.lastActiveChannel ?? null,
      },
      200,
    );
  }

  private handleHistoryRequest(url: URL): Response {
    if (!this.host?.getHistory) {
      return jsonResponse({ error: "History store is unavailable." }, 503);
    }

    const limitParam = parseBoundedIntParam(
      url.searchParams.get("limit"),
      "limit",
      1,
      100,
    );
    if (!limitParam.ok) {
      return jsonResponse({ error: limitParam.error }, 400);
    }

    const beforeParam = parseBoundedIntParam(
      url.searchParams.get("before_id"),
      "before_id",
      1,
      Number.MAX_SAFE_INTEGER,
    );
    if (!beforeParam.ok) {
      return jsonResponse({ error: beforeParam.error }, 400);
    }

    const afterParam = parseBoundedIntParam(
      url.searchParams.get("after_id"),
      "after_id",
      0,
      Number.MAX_SAFE_INTEGER,
    );
    if (!afterParam.ok) {
      return jsonResponse({ error: afterParam.error }, 400);
    }

    const rawIncludeTools = url.searchParams.get("include_tools");
    if (
      rawIncludeTools !== null &&
      rawIncludeTools !== "true" &&
      rawIncludeTools !== "false"
    ) {
      return jsonResponse(
        { error: "Invalid 'include_tools' query parameter." },
        400,
      );
    }
    const includeTools = rawIncludeTools === "true";

    const rawQuery = url.searchParams.get("q");
    if (rawQuery !== null) {
      if (containsNullByte(rawQuery)) {
        return jsonResponse({ error: "Null bytes are not allowed." }, 400);
      }
      if (rawQuery.trim().length === 0) {
        return jsonResponse(
          { error: "Query parameter 'q' cannot be empty." },
          400,
        );
      }
      if (rawQuery.length > maxHistorySearchQueryChars) {
        return jsonResponse(
          {
            error: `'q' exceeds maximum length of ${maxHistorySearchQueryChars} characters.`,
          },
          400,
        );
      }
    }

    if (
      (beforeParam.value !== undefined && afterParam.value !== undefined) ||
      (rawQuery !== null &&
        (beforeParam.value !== undefined || afterParam.value !== undefined))
    ) {
      return jsonResponse(
        {
          error:
            "Parameters 'before_id', 'after_id', and 'q' are mutually exclusive.",
        },
        400,
      );
    }

    const result = this.host.getHistory({
      roles: includeTools ? allHistoryRoles : conversationHistoryRoles,
      limit: limitParam.value,
      beforeId: beforeParam.value,
      afterId: afterParam.value,
      query: rawQuery ?? undefined,
    });

    if (!result) {
      return jsonResponse({ error: "History store is unavailable." }, 503);
    }

    return jsonResponse(
      {
        messages: result.messages,
        has_more: result.hasMore,
      },
      200,
    );
  }

  private handleWsOpen(ws: ServerWebSocket<ApiSocketData>): void {
    if (
      this.activeSocket &&
      this.activeSocket !== ws &&
      this.activeSocket.readyState === 1
    ) {
      ws.close(1008, "Another API client session is already connected");
      return;
    }

    this.activeSocket = ws;
    this.wsBackpressured = false;
    this.outboundBuffer = [];

    this.sendFrame({
      type: "hello",
      channel_id: "api",
      session_id: ws.data.sessionId,
      idle: this.host?.isIdle() ?? true,
      accepts_input: this.host?.acceptsOwnerInput() ?? false,
      command_prefix: this.config.command_prefix,
      max_file_bytes: this.config.max_file_bytes,
    });
    this.sendFrame({ type: "presence", busy: this.presenceBusy });
  }

  private handleWsDrain(ws: ServerWebSocket<ApiSocketData>): void {
    if (ws !== this.activeSocket) return;
    this.wsBackpressured = false;
    while (this.outboundBuffer.length > 0) {
      const next = this.outboundBuffer[0]!;
      const rc = ws.send(next);
      if (rc === 0) {
        this.outboundBuffer = [];
        return;
      }
      this.outboundBuffer.shift();
      if (rc === -1) {
        this.wsBackpressured = true;
        return;
      }
    }
  }

  private handleWsClose(ws: ServerWebSocket<ApiSocketData>): void {
    if (ws === this.activeSocket) {
      this.activeSocket = undefined;
      this.outboundBuffer = [];
      this.wsBackpressured = false;
    }
  }

  private async handleWsMessage(
    ws: ServerWebSocket<ApiSocketData>,
    raw: string | Buffer,
  ): Promise<void> {
    if (ws !== this.activeSocket || !this.host) return;

    const text =
      typeof raw === "string" ? raw : new TextDecoder("utf-8").decode(raw);
    if (containsNullByte(text)) {
      this.sendFrame({
        type: "error",
        code: "invalid_payload",
        message: "Null bytes are not allowed.",
      });
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      this.sendFrame({
        type: "error",
        code: "invalid_json",
        message: "WebSocket frame must be valid JSON.",
      });
      return;
    }

    const parsed = apiInboundFrameSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.sendFrame({
        type: "error",
        code: "invalid_frame",
        message: parsed.error.issues[0]?.message ?? "Invalid frame schema.",
      });
      return;
    }

    const frame = parsed.data;
    if (frame.type === "ping") {
      this.sendFrame({ type: "pong", ...(frame.id ? { id: frame.id } : {}) });
      return;
    }

    if (frame.type === "command") {
      await this.handleCommandFrame(frame);
      return;
    }

    await this.handleMessageFrame(frame);
  }

  private async handleCommandFrame(frame: {
    readonly id?: string;
    readonly text: string;
  }): Promise<void> {
    if (!this.host) return;
    const parsedCommand = this.host.parseCommand(
      frame.text,
      this.config.command_prefix,
    );
    if (!parsedCommand) {
      this.sendFrame({
        type: "error",
        ...(frame.id ? { id: frame.id } : {}),
        code: "invalid_command",
        message: `Command must start with '${this.config.command_prefix}'.`,
      });
      return;
    }

    const reply = await this.host.runCommand(parsedCommand, this.limits);
    if (!reply) {
      this.sendFrame({
        type: "ack",
        ...(frame.id ? { id: frame.id } : {}),
        action: "ignored",
        reason: "busy",
      });
      return;
    }

    let fileInfo:
      | {
          readonly file_id: string;
          readonly filename: string;
          readonly bytes: number;
          readonly download_url: string;
        }
      | undefined;

    if (reply.file) {
      const fileId = this.fileStore.registerOutboundFile(reply.file);
      fileInfo = {
        file_id: fileId,
        filename: reply.file.filename,
        bytes: reply.file.bytes,
        download_url: `/files/${fileId}`,
      };
    }

    this.sendFrame({
      type: "command_reply",
      ...(frame.id ? { id: frame.id } : {}),
      text: reply.text,
      ...(reply.card ? { card: reply.card } : {}),
      ...(fileInfo ? { file: fileInfo } : {}),
    });
  }

  private async handleMessageFrame(frame: {
    readonly id?: string;
    readonly client_message_id?: string;
    readonly text: string;
    readonly attachment_ids?: readonly string[];
    readonly reply_to?: {
      readonly message_ref?: string;
      readonly author?: "owner" | "assistant";
      readonly text: string;
    };
  }): Promise<void> {
    if (!this.host) return;

    if (
      frame.client_message_id &&
      this.isDuplicateClientMessage(frame.client_message_id)
    ) {
      this.sendFrame({
        type: "ack",
        ...(frame.id ? { id: frame.id } : {}),
        client_message_id: frame.client_message_id,
        action: "ignored",
        duplicate: true,
        reason: "duplicate",
      });
      return;
    }

    let attachments: InboundAttachment[] = [];
    if (frame.attachment_ids && frame.attachment_ids.length > 0) {
      try {
        attachments = this.fileStore.consumeUploads(frame.attachment_ids);
      } catch (err) {
        this.sendFrame({
          type: "error",
          ...(frame.id ? { id: frame.id } : {}),
          code: "invalid_attachment",
          message: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }

    if (!frame.text.trim() && attachments.length === 0) {
      this.sendFrame({
        type: "error",
        ...(frame.id ? { id: frame.id } : {}),
        code: "empty_message",
        message: "Message must contain text or at least one attachment.",
      });
      return;
    }

    if (!this.host.acceptsOwnerInput()) {
      this.sendFrame({
        type: "ack",
        ...(frame.id ? { id: frame.id } : {}),
        ...(frame.client_message_id
          ? { client_message_id: frame.client_message_id }
          : {}),
        action: "ignored",
        reason: "busy",
      });
      return;
    }

    if (frame.client_message_id) {
      this.recordClientMessage(frame.client_message_id);
    }

    const turnId = `api-${crypto.randomUUID()}`;
    const messageRef = frame.client_message_id ?? turnId;
    this.sendFrame({
      type: "ack",
      ...(frame.id ? { id: frame.id } : {}),
      ...(frame.client_message_id
        ? { client_message_id: frame.client_message_id }
        : {}),
      turn_id: turnId,
      action: "started",
    });

    // Run turn asynchronously so ping and !stop commands remain responsive on the same socket.
    void this.host
      .submitOwnerMessage(
        {
          messageRef,
          text: frame.text,
          attachments,
          ...(frame.reply_to
            ? {
                replyTo: {
                  ...(frame.reply_to.message_ref
                    ? { messageRef: frame.reply_to.message_ref }
                    : {}),
                  ...(frame.reply_to.author
                    ? { author: frame.reply_to.author }
                    : {}),
                  text: frame.reply_to.text,
                },
              }
            : {}),
        },
        this.createTurnOutput(turnId),
      )
      .then((outcome) => {
        this.sendFrame({
          type: "turn_finished",
          turn_id: turnId,
          action: outcome.action,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        });
      })
      .catch((err) => {
        const reason = err instanceof Error ? err.message : String(err);
        logger.error("API turn failed", err, { subsystem: "channels" });
        this.sendFrame({
          type: "turn_finished",
          turn_id: turnId,
          action: "rejected",
          reason,
        });
      });
  }

  private createTurnOutput(turnId: string): TurnOutput {
    let queue: Promise<unknown> = Promise.resolve();
    const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = queue.then(fn, fn);
      queue = next.catch(() => {});
      return next;
    };

    return {
      sendText: async (text) =>
        await enqueue(async () => {
          if (
            !text.trim() ||
            !this.activeSocket ||
            this.activeSocket.readyState !== 1
          ) {
            return [];
          }
          const ref = `msg-${crypto.randomUUID()}`;
          this.sendFrame({
            type: "turn_text",
            turn_id: turnId,
            ref,
            text,
          });
          return [{ ref, text }];
        }),
      sendFile: async (file) =>
        await enqueue(async () => {
          if (!this.activeSocket || this.activeSocket.readyState !== 1) {
            return undefined;
          }
          const fileId = this.fileStore.registerOutboundFile(file);
          const ref = `file-${fileId}`;
          this.sendFrame({
            type: "turn_file",
            turn_id: turnId,
            ref,
            file_id: fileId,
            filename: file.filename,
            bytes: file.bytes,
            ...(file.caption ? { caption: file.caption } : {}),
            download_url: `/files/${fileId}`,
          });
          return { ref, text: file.caption ?? "" };
        }),
    };
  }

  private sendFrame(frame: ApiOutboundFrame): void {
    const ws = this.activeSocket;
    if (!ws || ws.readyState !== 1) return;

    const payload = JSON.stringify(frame);
    if (this.wsBackpressured) {
      if (this.outboundBuffer.length >= maxBufferedOutboundFrames) {
        this.outboundBuffer.shift();
      }
      this.outboundBuffer.push(payload);
      return;
    }

    const rc = ws.send(payload);
    if (rc === -1) {
      this.wsBackpressured = true;
    }
  }

  private isDuplicateClientMessage(clientMessageId: string): boolean {
    this.pruneRecentClientMessages();
    return this.recentClientMessageIds.has(clientMessageId);
  }

  private recordClientMessage(clientMessageId: string): void {
    this.pruneRecentClientMessages();
    if (
      !this.recentClientMessageIds.has(clientMessageId) &&
      this.recentClientMessageIds.size >= maxRecentClientMessageIds
    ) {
      const oldestKey = this.recentClientMessageIds.keys().next().value;
      if (oldestKey !== undefined) {
        this.recentClientMessageIds.delete(oldestKey);
      }
    }
    this.recentClientMessageIds.set(
      clientMessageId,
      Date.now() + clientMessageIdTtlMs,
    );
  }

  private pruneRecentClientMessages(): void {
    const now = Date.now();
    for (const [id, expiresAt] of this.recentClientMessageIds) {
      if (expiresAt <= now) {
        this.recentClientMessageIds.delete(id);
      }
    }
  }
}

export function createAdapter(
  config: ApiConfig,
  env: Readonly<Record<string, string | undefined>>,
): ChannelAdapter {
  return new ApiChannel(config, resolveApiToken(env));
}
