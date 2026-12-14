# Configuring & Hosting Ned

This guide explains how to set up **Ned** on your own machine, VPS, or cloud host, how environment variables and `settings.json` work, and how to back up or move your data.

> **Supported channels:** Ned's core runtime is channel-agnostic, with **Discord (DMs)** and an optional **local-first HTTP + WebSocket API (`api`)** built in.

---

## 1. What You Need Before Starting

1. **Bun** installed on your server (Ned is built for Bun, tested with `1.4.4+`).
   ```bash
   curl -fsSL https://bun.sh/install | bash
   ```
2. **A Discord Bot Token** (`NED_DISCORD_TOKEN`) from the [Discord Developer Portal](https://discord.com/developers/applications).
   - Enable **Direct Messages** for your bot. (Ned does **not** need privileged Guild, Presence, or Message Content intents for DMs.)
3. **Your Discord User ID** (`NED_MASTER_DISCORD_ID`) — turn on _Developer Mode_ in Discord settings, right-click your profile, and click **Copy User ID**.
4. **At least one AI Provider API Key** (for the model you plan to use), such as:
   - `OPENAI_API_KEY`
   - `ANTHROPIC_API_KEY`
   - `GEMINI_API_KEY` (or `GOOGLE_GENERATIVE_AI_API_KEY` / `GOOGLE_API_KEY`)
   - `OPENROUTER_API_KEY`
   - `DEEPSEEK_API_KEY`, `GROQ_API_KEY`, `XAI_API_KEY`, `MISTRAL_API_KEY`, `COHERE_API_KEY`, `TOGETHER_API_KEY`, `NVIDIA_API_KEY`, etc.
   - Or generic fallback `NED_API_KEY`.

---

## 2. Quick Setup (Local or VPS)

Clone the repository and install dependencies using the frozen lockfile:

```bash
git clone <your-ned-repo-url> ned
cd ned
bun install --frozen-lockfile
```

Set your required environment variables (in your shell, `.env`, or process manager):

```bash
export NED_DISCORD_TOKEN="your-discord-bot-token"
export NED_MASTER_DISCORD_ID="123456789012345678"
export GEMINI_API_KEY="your-api-key"          # or OPENAI_API_KEY, ANTHROPIC_API_KEY, etc.
export NED_MODEL="google/gemini-2.5-flash"    # optional on first boot (defaults to "dummy")
```

Start Ned:

```bash
bun run start
```

Or build a single bundle and run it:

```bash
bun run build
bun dist/index.js
```

> **Tip:** Both `bun run start` and `bun dist/index.js` resolve `<NED_HOME>` the same way (`.ned/` in your current working directory, or whatever `NED_HOME_DIR` points to).

---

## 3. Running Ned 24/7 on a VPS (systemd Example)

On a Linux VPS, `systemd` keeps Ned running in the background and restarts it automatically if it crashes or the server reboots.

1. Create an environment file (e.g. `/etc/ned/ned.env`) with restricted permissions (`chmod 600 /etc/ned/ned.env`):
   ```ini
   NED_DISCORD_TOKEN=your-discord-bot-token
   NED_HOME_DIR=/var/lib/ned
   GEMINI_API_KEY=your-api-key
   # Only needed on first boot until settings.json is created:
   NED_MASTER_DISCORD_ID=123456789012345678
   NED_MODEL=google/gemini-2.5-flash
   ```
2. Create `/etc/systemd/system/ned.service`:
   ```ini
   [Unit]
   Description=Ned Personal Discord AI Agent
   After=network-online.target
   Wants=network-online.target

   [Service]
   Type=simple
   User=ned
   WorkingDirectory=/opt/ned
   EnvironmentFile=/etc/ned/ned.env
   ExecStart=/home/ned/.bun/bin/bun run start
   Restart=on-failure
   RestartSec=5
   KillSignal=SIGINT
   TimeoutStopSec=15

   [Install]
   WantedBy=multi-user.target
   ```
3. Enable and start it:
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now ned
   sudo journalctl -u ned -f
   ```

Ned handles `SIGINT` and `SIGTERM` gracefully: it stops the task scheduler, stops active background workers, aborts any active turn (waiting briefly for cleanup), disconnects from Discord, and closes SQLite cleanly.

---

## 4. Environment Variables vs. `settings.json`

Ned cleanly separates **secrets**, **first-run bootstrap**, and **ongoing settings**:

### Runtime Environment Variables (always read from OS env)

- `NED_DISCORD_TOKEN` — your Discord bot token (Discord channel).
- `NED_API_TOKEN` — Bearer token (minimum 32 characters) required when the API channel is enabled.
- Provider API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `NED_API_KEY`, etc.).
- `NED_HOME_DIR` — optional path to Ned's data directory (defaults to `./.ned`).

Secrets are **never** written into `settings.json`, `history.db`, `tasks.json`, or console logs.

### One-Time Bootstrap Variables (used only when `settings.json` or a channel slice does not exist yet)

On your very first boot, if `<NED_HOME>/settings.json` doesn't exist, Ned reads these env vars to generate `settings.json`:

- `NED_MODEL` (-> `model`, default `"dummy"`)
- `NED_MEDIA_MODEL` (-> `media_model`, default `"dummy_multimodel"`)
- `NED_AUTOMOD_MODEL` (-> `automod_model`, default `"dummy_automod"`)
- `NED_EFFORT` (-> `effort`, default `"medium"`)
- `NED_MEMORY_CHAR_LIMIT` (-> `memory_char_limit`, default `2200`)
- `NED_USER_CHAR_LIMIT` (-> `user_char_limit`, default `1400`)
- `COMPATIBLE_BASE_URL` (-> `compatible_base_url`, optional custom OpenAI-compatible endpoint)

Discord channel bootstrap variables (persisted under `channels.discord` when `channels.discord` is not yet in `settings.json`):

- `NED_MASTER_DISCORD_ID` (required to enable the Discord channel -> `channels.discord.owner_id`)
- `NED_COMMAND_PREFIX` (-> `channels.discord.command_prefix`, default `"!"`)

API channel bootstrap variables (persisted under `channels.api` when `channels.api` is not yet in `settings.json`, triggered when `NED_API_ENABLED=true` or `NED_API_TOKEN` is set):

- `NED_API_HOST` (-> `channels.api.host`, default `"127.0.0.1"`)
- `NED_API_PORT` (-> `channels.api.port`, default `8787`)
- `NED_API_ALLOWED_HOSTS` (-> `channels.api.allowed_hosts`, comma-separated hostnames for reverse-proxy / hosted domains)
- `NED_API_ALLOWED_ORIGINS` (-> `channels.api.allowed_origins`, comma-separated browser origins)
- `NED_COMMAND_PREFIX` (-> `channels.api.command_prefix`, default `"!"`)

**Important:** Once `settings.json` exists, non-secret env vars **do not override** it on restart. To change settings later, either use chat commands (`!model`, `!mediamodel`, `!automodmodel`, `!effort`) or edit `settings.json` directly and restart Ned.

---

## 5. `settings.json` Reference

Located at `<NED_HOME>/settings.json` (permissions `0600`):

```json
{
  "schema_version": 1,
  "model": "google/gemini-2.5-flash",
  "media_model": "dummy_multimodel",
  "automod_model": "dummy_automod",
  "browser_use": false,
  "effort": "medium",
  "channels": {
    "discord": {
      "owner_id": "123456789012345678",
      "command_prefix": "!"
    }
  },
  "memory_char_limit": 2200,
  "user_char_limit": 1400,
  "pending_message_char_limit": 2000,
  "pending_context_max_items": 10,
  "pending_context_max_chars": 10000,
  "max_tasks": 10,
  "task_poll_interval_ms": 15000,
  "task_minimum_interval_minutes": 30,
  "max_workers": 20,
  "max_active_workers": 10,
  "worker_max_steps": 30,
  "workspace_max_upload_bytes": 26214400,
  "workspace_max_read_bytes": 262144,
  "workspace_max_write_bytes": 10485760
}
```

### Optional Read-Only Browser (`browser_use`)

By default, `"browser_use"` is `false`, so the `browser` tool is completely hidden and unavailable to Ned. Set `"browser_use": true` in `<NED_HOME>/settings.json` (and ensure `automod_model` is configured) if you want Ned to visit JavaScript-heavy pages, do research, or run public shopping/item searches. It is strictly read-only and Automod blocks logins, persisted cookies, payments, and state mutations—see [Ned Browser Use](ned-browser-use.md).

### Custom OpenAI-Compatible Endpoint

If you use a local LLM server (like `llama.cpp`, `vLLM`, or `Ollama` OpenAI-compatible mode) or a custom proxy (such as LiteLLM), set `compatible_base_url` in `settings.json` (defaults to `http://localhost:8080/v1` if omitted):

```json
"compatible_base_url": "http://localhost:8080/v1"
```

Then switch to it in Discord with `!model compatible/your-model-name` (and make sure `COMPATIBLE_API_KEY` or `NED_API_KEY` is set in your env). By default, `compatible` models assume a `200k` context window; you can override this per model with a trailing `[context]` tag between `8k` and `1m` (e.g., `!model compatible/your-model-name[128k]`). Invalid or out-of-range tags are ignored. All other built-in providers always use their official endpoints.

---

## 6. `<NED_HOME>` Directory Layout & Backups

Everything Ned stores lives in one folder (`./.ned` by default, or `NED_HOME_DIR`):

```text
<NED_HOME>/
  settings.json       # Validated configuration (no secrets)
  model_catalog.json  # Cached models.dev context limits (refreshed every 24h)
  tasks.json          # Scheduled one-time and recurring tasks
  workers.json        # Background worker registry and status metadata
  mcp_config.json     # Optional Streamable HTTP MCP server configs (use $ENV_VAR for tokens)
  approvals.json      # HMAC-signed pending MCP approvals & consumed confirmation refs
  history.db          # SQLite + FTS5 searchable message history
  thread/             # Hernex main conversation transcript
  worker-threads/     # Isolated Hernex transcripts for background workers
  memories/
    SOUL.md           # Ned's personality / instructions
    USER.md           # Owner profile notes
    MEMORY.md         # Long-term memory notes
  workspace/          # Sandboxed area for Ned's file tools
    uploads/          # Files you send to Ned in Discord DMs
  skills/             # User-added skill folders (<skill-folder>/SKILL.md)
```

> **Important — What NOT to Edit by Hand:**
> Inside `<NED_HOME>`, **only `settings.json`**, `mcp_config.json`, files inside `workspace/`, and skill folders inside `skills/` should be edited manually. **Do not** manually modify, rename, or delete `approvals.json`, `.approval_key`, `thread/`, `worker-threads/`, `workers.json`, or `history.db` — tampering with `approvals.json` resets all pending approvals, thread directories are managed by Hernex, and `history.db` is an active SQLite database.

### Backing Up or Moving to Another VPS

- **From Discord:** Run `!archive` in your DM. Ned will send you a `ned-home-<timestamp>.tar.gz` file containing your entire `<NED_HOME>` folder.
- **From the server:** Stop Ned, copy `<NED_HOME>` to the new server, set your `NED_DISCORD_TOKEN` and AI API key env vars on the new host, and start Ned.

---

## 7. Web Search (`webSearch`) Environment Variables

Ned's `webSearch` tool (available to both main Ned and background workers) works **out of the box with zero configuration** on local machines and hosted VPS servers using keyless search backends (`exa`, `tavily`, `firecrawl`, `parallel`, `tinyfish`) with automatic cooldowns and failover.

If you want to use your own search API key or self-hosted SearXNG instance, set any of these optional OS environment variables (`settings.json` is not touched):

| Env Var                  | Provider         | Notes                                                                                                                        |
| :----------------------- | :--------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| `NED_SEARXNG_URL`        | SearXNG          | Base HTTP(S) URL of your SearXNG instance (JSON format enabled)                                                              |
| `BRAVE_SEARCH_API_KEY`   | Brave Search     | Also accepts `BRAVE_API_KEY`                                                                                                 |
| `SERPER_API_KEY`         | Serper (Google)  | `https://google.serper.dev/search`                                                                                           |
| `TAVILY_API_KEY`         | Tavily           | Uses keyed mode instead of keyless                                                                                           |
| `EXA_API_KEY`            | Exa              | Uses keyed mode instead of keyless                                                                                           |
| `FIRECRAWL_API_KEY`      | Firecrawl        | Uses keyed mode instead of keyless                                                                                           |
| `PARALLEL_API_KEY`       | Parallel         | Uses keyed mode instead of keyless                                                                                           |
| `TINYFISH_API_KEY`       | TinyFish         | Uses keyed mode with MCP session initialization                                                                              |
| `NED_WEBSEARCH_PROVIDER` | Routing override | Optional (`auto` by default, or pin one: `searxng`, `brave`, `serper`, `tavily`, `exa`, `firecrawl`, `parallel`, `tinyfish`) |

In `auto` mode, explicitly configured/keyed providers are always tried first (`searxng` -> `brave` -> `serper` -> `tavily` -> `exa` -> `firecrawl` -> `parallel` -> `tinyfish`), falling back automatically to the keyless pool if needed.

---

## 8. MCP Servers (`mcp_config.json`)

To connect Ned to external remote MCP servers, create `<NED_HOME>/mcp_config.json`. Both `url` and `headers` support `$VAR`, `${VAR}` environment variable expansion (and `$$` for a literal `$`) so secrets stay out of config files.

### Example `mcp_config.json`

```json
{
  "mcpServers": {
    "github": {
      "type": "streamable-http",
      "url": "https://api.githubcopilot.com/mcp/",
      "description": "GitHub repositories, issues, and pull requests",
      "headers": {
        "Authorization": "Bearer ${GITHUB_MCP_TOKEN}"
      },
      "enabled": true,
      "timeout_ms": 30000
    },
    "docs_http": {
      "type": "http",
      "url": "https://example.com/mcp",
      "description": "Disabled example server",
      "enabled": false
    }
  }
}
```

### Schema Reference

Top-level object (strict): `{ "mcpServers": { "<serverId>": { ... } } }`.

| Field         | Type                            | Default             | Description                                                   |
| :------------ | :------------------------------ | :------------------ | :------------------------------------------------------------ |
| `type`        | `"streamable-http"` \| `"http"` | `"streamable-http"` | Transport type                                                |
| `url`         | `string` (required)             | —                   | Non-empty MCP endpoint URL (supports `$VAR` / `${VAR}`)       |
| `description` | `string` (max 500)              | `""`                | Short description shown when Ned lists MCP servers            |
| `headers`     | `Record<string, string>`        | `{}`                | Optional HTTP headers (supports `$VAR` / `${VAR}` for tokens) |
| `enabled`     | `boolean`                       | `true`              | Set to `false` to keep a server configured without loading it |
| `timeout_ms`  | `integer` (`500`–`300000`)      | —                   | Optional per-request timeout in milliseconds                  |

---

## 9. API & WebSocket Channel (`channels.api`)

Ned includes an optional HTTP + WebSocket channel (`id: "api"`) powered by `Bun.serve` for desktop apps, CLIs, or external bridges. It can run standalone (without Discord) or alongside Discord.

- **Auth:** Every HTTP request and `GET /ws` upgrade requires `Authorization: Bearer <NED_API_TOKEN>` (`NED_API_TOKEN` must be at least 32 characters in the environment and is never stored in `settings.json`).
- **Single-session lock:** Only one active WebSocket connection is allowed at a time; a second simultaneous connection receives `409 Conflict`.
- **Endpoints:**
  - `GET /health` — returns `{ ok, channel_id, idle, accepts_input, client_connected }`.
  - `GET /ws` — single-session WebSocket (`ping`/`pong`, `message`, `command`, `ack`, `turn_text`, `turn_file`, `turn_finished`, `command_reply`, `presence`, `error`).
  - `POST /uploads` — streams an attachment into temporary staging (`max_file_bytes` cap) and returns `{ upload_id, name, mime_type, size_bytes }`.
  - `GET /files/:fileId` — streams outbound files (with `Range` support).
- **Hosting & Security:** Defaults to `127.0.0.1:8787` with `Host` (DNS-rebinding) and `Origin` / `Sec-Fetch-Site` (CSWSH) checks. When hosting behind a reverse proxy (Caddy/Nginx/Tailscale), add your domain to `channels.api.allowed_hosts` (or `NED_API_ALLOWED_HOSTS`) and always terminate TLS (`https://` / `wss://`) before exposing outside localhost.
