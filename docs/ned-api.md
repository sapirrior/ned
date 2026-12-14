# Ned API & WebSocket Channel (`channels.api`)

Ned includes an optional, native `Bun.serve` HTTP + WebSocket channel (`id: "api"`) so desktop apps, CLIs, scripts, or external bridges can talk to Ned over a single local or reverse-proxied port.

It implements Ned's standard `ChannelAdapter` contract:

- Runs **standalone** (without Discord) or **side-by-side with Discord**.
- Works with Ned's **last-used channel routing**: proactive turns (scheduled tasks, worker reports) route to `api` whenever you last messaged from it, and automatically fall back to Discord if the WebSocket client is disconnected.

---

## 1. Configuration & Startup

### Environment Variables

| Variable                  | Required | Default       | Description                                                                                               |
| :------------------------ | :------- | :------------ | :-------------------------------------------------------------------------------------------------------- |
| `NED_API_TOKEN`           | **Yes**  | —             | Bearer token (minimum **32 characters**). Always read from env and **never** written to `settings.json`.  |
| `NED_API_ENABLED`         | No       | `false`       | Set `"true"` to bootstrap `channels.api` on first run (also auto-bootstrapped if `NED_API_TOKEN` is set). |
| `NED_API_HOST`            | No       | `"127.0.0.1"` | Bind address (`127.0.0.1` recommended for local or reverse-proxied setups).                               |
| `NED_API_PORT`            | No       | `8787`        | TCP port (`1`–`65535`).                                                                                   |
| `NED_COMMAND_PREFIX`      | No       | `"!"`         | Prefix for chat commands (`1`–`8` chars).                                                                 |
| `NED_API_ALLOWED_HOSTS`   | No       | `""`          | Comma-separated `Host` allowlist (needed when hosting behind a domain/reverse proxy).                     |
| `NED_API_ALLOWED_ORIGINS` | No       | `""`          | Comma-separated `Origin` allowlist (needed only if browser/WebView clients send an `Origin` header).      |

### `settings.json` Schema (`channels.api`)

Non-secret settings are persisted under `channels.api` in `<NED_HOME>/settings.json`:

```json
{
  "channels": {
    "api": {
      "host": "127.0.0.1",
      "port": 8787,
      "command_prefix": "!",
      "allowed_hosts": [],
      "allowed_origins": [],
      "max_file_bytes": 26214400
    }
  }
}
```

- `max_file_bytes` defaults to `25 MiB` (`26,214,400` bytes) and may be configured up to `100 MiB` (`104,857,600`). Note that inbound attachments ingested into `workspace/uploads/` are also bounded by `settings.workspace_max_upload_bytes`.

---

## 2. Security Model

Every HTTP request and WebSocket upgrade goes through `ApiAuthGate`:

1. **Bearer Token Auth (`401 Unauthorized`):**
   - Requires `Authorization: Bearer <NED_API_TOKEN>` on **all** HTTP endpoints and on `GET /ws` upgrade.
   - Verified in constant time (SHA-256 digests compared via `crypto.timingSafeEqual`).
   - Query-string tokens/tickets are **not** supported.
2. **DNS Rebinding Protection (`403 Forbidden`):**
   - Validates the HTTP `Host` header.
   - When `allowed_hosts` is empty and `host` is loopback (`127.0.0.1`, `localhost`, `::1`), only `127.0.0.1:<port>`, `localhost:<port>`, and `[::1]:<port>` are accepted.
   - When `allowed_hosts` is non-empty, `Host` must match one of the configured entries (with or without `:<port>`).
3. **CSWSH / CSRF Protection (`403 Forbidden`):**
   - Requests with `Sec-Fetch-Site: cross-site` are rejected.
   - Requests without an `Origin` header (native desktop apps, `curl`, Bun/Node/Python clients) are allowed when authenticated.
   - Requests that include an `Origin` header must match `allowed_origins` exactly.
4. **Rate Limiting (`429 Too Many Requests`):**
   - More than `10` failed auth attempts from an IP within `60` seconds returns `429` with a `Retry-After` header.
5. **Input & Header Hardening:**
   - Null bytes (`\u0000`) in URLs, filenames, or WebSocket JSON payloads are rejected (`400`).
   - All HTTP responses include `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and `Content-Security-Policy: frame-ancestors 'none'`.
6. **Single Active WebSocket Session (`409 Conflict`):**
   - Only **one** WebSocket client may be connected at a time. Any second `/ws` upgrade attempt while a session is open is rejected with `409 Conflict`.
   - `sendPings: true` and `idleTimeout: 30` seconds automatically clean up dead/crashed connections.

---

## 3. HTTP Endpoints

### `GET /health`

Check server readiness, engine state, and whether a WebSocket client is currently connected.

**Response (`200 OK`):**

```json
{
  "ok": true,
  "channel_id": "api",
  "idle": true,
  "accepts_input": true,
  "client_connected": false
}
```

### `GET /status`

Retrieve a lightweight runtime status snapshot for desktop/client UI indicators (active model, effort, engine busy state, tasks, workers, and enabled channels).

**Response (`200 OK`):**

```json
{
  "ok": true,
  "channel_id": "api",
  "idle": true,
  "accepts_input": true,
  "client_connected": true,
  "model": "openai/gpt-5",
  "media_model": "openai/gpt-4o-mini",
  "automod_model": "openai/gpt-4o-mini",
  "effort": "medium",
  "turn_count": 4,
  "history_count": 12,
  "active_tasks": 1,
  "max_tasks": 20,
  "active_workers": 0,
  "enabled_channels": ["discord", "api"],
  "last_active_channel": "api"
}
```

### `GET /history`

Read persisted conversation history from Ned's SQLite `HistoryStore` (cursor-paginated or FTS5-searched, always returned in ascending `id` chronological order).

- **Query parameters:**
  - `limit`: optional integer `1..100` (default `50`)
  - `before_id`: optional integer `>= 1` (load older messages before this message ID)
  - `after_id`: optional integer `>= 0` (catch up on newer messages after this message ID)
  - `q`: optional non-empty search string up to `500` characters (uses SQLite FTS5)
  - `include_tools`: optional `"true"` or `"false"` (default `"false"`, returning only `user` and `assistant` messages)
  - Note: `before_id`, `after_id`, and `q` are mutually exclusive (`400` if combined).

**Response (`200 OK`):**

```json
{
  "messages": [
    {
      "id": 1,
      "role": "user",
      "content": "Hello Ned",
      "message_ref": "api:...",
      "source": "turn",
      "created_at": "2026-12-14T07:45:00.000Z"
    }
  ],
  "has_more": false
}
```

### `POST /uploads`

Stage an attachment before referencing its `upload_id` in a WebSocket `message` frame.

- **Headers:**
  - `Authorization: Bearer <NED_API_TOKEN>`
  - `X-Filename: report.pdf` (optional; also accepts `?filename=report.pdf`, sanitized via `basename`, defaults to `upload.bin`)
  - `Content-Type: application/pdf` (optional; defaults to `application/octet-stream`)
- **Body:** Raw binary payload (non-empty, streamed up to `max_file_bytes`).
- **Limits:** At most `20` unconsumed staged uploads may exist at once (`10 minute` TTL). Staging uses a private `0700` temp directory with `0600` files, and temp files are removed once consumed or expired.

**Response (`201 Created`):**

```json
{
  "upload_id": "6f7b9e1e-2f4c-4a3a-9c5b-7c1b2b9d1234",
  "name": "report.pdf",
  "mime_type": "application/pdf",
  "size_bytes": 12480
}
```

- Errors: `400` (empty body / invalid filename), `413` (`max_file_bytes` exceeded), `429` (too many pending staged uploads).

### `GET /files/:fileId`

Download an outbound file announced via `turn_file` or `command_reply.file`.

- **Headers:** `Authorization: Bearer <NED_API_TOKEN>`, optional `Range: bytes=<start>-<end>`.
- **Response (`200 OK` or `206 Partial Content`):**
  - Streams zero-copy via `Bun.file()`.
  - Includes `Content-Disposition: attachment; filename*=UTF-8''...`, `Accept-Ranges: bytes`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cache-Control: private, no-store`, and `X-Content-Type-Options: nosniff`.
  - Ephemeral command files marked `deleteAfterSend` (such as `!archive` backups) are deleted automatically once a full `200` download completes (or after the `15 minute` TTL).
- Errors: `400` (non-UUID `fileId`), `404` (missing or expired), `416` (invalid `Range`).

---

## 4. WebSocket Protocol (`/ws`)

Connect with `Authorization: Bearer <NED_API_TOKEN>`:

- URL: `ws://127.0.0.1:8787/ws` (or `wss://your-domain/ws` behind TLS)
- Max inbound frame size: `256 KiB` (`262,144` bytes)

### Server → Client on Connect

Immediately upon connection, the server sends `hello` followed by current `presence`:

```json
{
  "type": "hello",
  "channel_id": "api",
  "session_id": "2c8d3f22-4a8e-4d77-8d6c-81f6e3341000",
  "idle": true,
  "accepts_input": true,
  "command_prefix": "!",
  "max_file_bytes": 26214400
}
```

```json
{
  "type": "presence",
  "busy": false
}
```

### Client → Server Frames

#### 1. `ping`

```json
{ "type": "ping", "id": "p-1" }
```

Server replies with:

```json
{ "type": "pong", "id": "p-1" }
```

#### 2. `message`

Submit an owner prompt (optionally with staged `attachment_ids` and `reply_to` context):

```json
{
  "type": "message",
  "id": "req-1",
  "client_message_id": "9f21f93d-11d8-4a38-8d24-6d4c3b4c5e6f",
  "text": "Summarize this file.",
  "attachment_ids": ["6f7b9e1e-2f4c-4a3a-9c5b-7c1b2b9d1234"],
  "reply_to": {
    "message_ref": "msg-123",
    "author": "assistant",
    "text": "Earlier assistant message..."
  }
}
```

- **`client_message_id`** (optional, max 128 chars): Deduplicated in memory for `5 minutes` (up to `100` recent IDs). Re-sending the same `client_message_id` returns:
  ```json
  {
    "type": "ack",
    "id": "req-1",
    "client_message_id": "9f21f93d-11d8-4a38-8d24-6d4c3b4c5e6f",
    "action": "ignored",
    "duplicate": true,
    "reason": "duplicate"
  }
  ```
- Note: `attachment_ids` are validated atomically **all-or-nothing** and consumed on use.

#### 3. `command`

Run any Ned command (`!status`, `!tasks`, `!workers`, `!clear`, `!stop`, `!stopworkers`, `!archive`, `!help`, etc.). Commands like `!stop` and `!stopworkers` execute immediately even while a turn is running:

```json
{
  "type": "command",
  "id": "cmd-1",
  "text": "!status"
}
```

### Server → Client Frames (Turns & Commands)

- **`ack`** (turn accepted or ignored):
  ```json
  {
    "type": "ack",
    "id": "req-1",
    "client_message_id": "9f21f93d-11d8-4a38-8d24-6d4c3b4c5e6f",
    "turn_id": "api-1e9a4d5c-...",
    "action": "started"
  }
  ```
- **`presence`** (engine busy/idle changes):
  ```json
  { "type": "presence", "busy": true }
  ```
- **`turn_text`** (completed assistant text chunk):
  ```json
  {
    "type": "turn_text",
    "turn_id": "api-1e9a4d5c-...",
    "ref": "msg-a1b2c3d4-...",
    "text": "Here is the summary..."
  }
  ```
- **`turn_file`** (outbound file/artifact sent by Ned):
  ```json
  {
    "type": "turn_file",
    "turn_id": "api-1e9a4d5c-...",
    "ref": "file-7c8d9e0f-...",
    "file_id": "7c8d9e0f-...",
    "filename": "report.md",
    "bytes": 4096,
    "caption": "Generated report",
    "download_url": "/files/7c8d9e0f-..."
  }
  ```
- **`turn_finished`** (turn completed):
  ```json
  {
    "type": "turn_finished",
    "turn_id": "api-1e9a4d5c-...",
    "action": "started"
  }
  ```
- **`command_reply`**:
  ```json
  {
    "type": "command_reply",
    "id": "cmd-1",
    "text": "Status summary...",
    "card": {
      "title": "Ned Status",
      "fields": [{ "name": "Phase", "value": "idle", "inline": true }]
    },
    "file": {
      "file_id": "3a4b5c6d-...",
      "filename": "ned-home-2026-12-14.tar.gz",
      "bytes": 1048576,
      "download_url": "/files/3a4b5c6d-..."
    }
  }
  ```
- **`error`**:
  ```json
  {
    "type": "error",
    "id": "req-1",
    "code": "invalid_frame",
    "message": "Invalid frame schema."
  }
  ```

---

## 5. Hosting Behind a Reverse Proxy (TLS / Caddy Example)

Never expose unencrypted `http://` / `ws://` over the public internet—your `NED_API_TOKEN` would be sent in cleartext. Keep Ned bound to `127.0.0.1:8787` on the server, add your domain to `NED_API_ALLOWED_HOSTS`, and terminate TLS with Caddy or Nginx (or connect over Tailscale/WireGuard):

```bash
export NED_API_ENABLED=true
export NED_API_TOKEN="$(openssl rand -hex 32)"
export NED_API_ALLOWED_HOSTS="ned.example.com"
```

Example `Caddyfile`:

```caddyfile
ned.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

---

## 6. Minimal Bun Client Example

```ts
const baseUrl = "http://127.0.0.1:8787";
const token = process.env.NED_API_TOKEN!;

// 1. Upload an optional attachment
const uploadRes = await fetch(`${baseUrl}/uploads`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${token}`,
    "X-Filename": "notes.txt",
    "Content-Type": "text/plain",
  },
  body: "Check these notes.",
});
const { upload_id } = (await uploadRes.json()) as { upload_id: string };

// 2. Connect single WebSocket session
const ws = new WebSocket(`ws://127.0.0.1:8787/ws`, {
  headers: { Authorization: `Bearer ${token}` },
} as unknown as string[]);

ws.addEventListener("message", async (event) => {
  const frame = JSON.parse(String(event.data));
  if (frame.type === "hello") {
    ws.send(
      JSON.stringify({
        type: "message",
        client_message_id: crypto.randomUUID(),
        text: "Summarize the uploaded notes.",
        attachment_ids: [upload_id],
      }),
    );
  } else if (frame.type === "turn_text") {
    console.log("Ned:", frame.text);
  } else if (frame.type === "turn_file") {
    const fileRes = await fetch(`${baseUrl}${frame.download_url}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    console.log(
      "Downloaded file bytes:",
      (await fileRes.arrayBuffer()).byteLength,
    );
  }
});
```
