# Ned Browser Use (`browser`, Optional)

Ned includes an **optional**, strictly **read-only** headless browser powered by a pinned [Obscura](https://github.com/h4ckf0r0day/obscura) (`v0.2.9`, `-stealth`) engine.

- **Disabled by default (`"browser_use": false`):** Unless you explicitly set `"browser_use": true` in `<NED_HOME>/settings.json`, the `browser` tool is invisible and unavailable to Ned.
- **What it is for:** Visiting JavaScript-heavy pages, client-side docs, research, and public shopping/item searches or filters when `webFetch` is not enough.
- **What it is NOT for (blocked by Automod):** Logins, accounts, passwords, OTPs, persisted cookies, checkouts/payments, or any state-mutating actions.

---

## 1. Architecture & Security Layers

```mermaid
flowchart LR
  owner["Owner Turn (Main Agent)"]:::pink --> tool["BrowserTool\n(Password-ref guard)"]:::dark
  tool -- "navigate / click / fill / select / press_key" --> gate["TrustGate + Automod\n(Hard-deny logins & mutations)"]:::pink
  tool -- "snapshot / markdown / scroll / wait" --> mgr["BrowserManager\n(src/utils/Browser.ts)"]:::dark
  gate -- "allowed" --> mgr
  mgr -- "ipaddr.js + DNS unicast check" --> child["obscura mcp --stealth\n(Private stdio, RAM-only)"]:::pink
  timer["2-min Idle / terminate_session"] -. "SIGKILL + wipe RAM" .-> child
  classDef pink fill:#fd97ae,stroke:#191919,color:#191919
  classDef dark fill:#191919,stroke:#fd97ae,color:#ffffff
```

| Layer              | Enforcement                                     | Purpose                                                                                     |
| :----------------- | :---------------------------------------------- | :------------------------------------------------------------------------------------------ |
| **Scope**          | Main agent only (`NedToolRegistry`)             | Background workers never receive `browser`                                                  |
| **Binary Pinning** | Hardcoded `v0.2.9` `-stealth` + SHA-256         | Never downloads unpinned releases; singleflight lock + `<NED_HOME>/bin/browser.json`        |
| **`bin/` Hygiene** | `pruneBinDirectory()` + `!archive` skip         | Deletes stray files in `<NED_HOME>/bin/` and excludes `bin/` from backups                   |
| **Transport**      | Private `stdio` pipes (`obscura mcp --stealth`) | Zero open TCP ports; stripped child `env` (no API keys or tokens)                           |
| **Storage & Tabs** | No `--storage-dir`, popup auto-close            | Cookies/storage stay in RAM only; extra tabs closed automatically                           |
| **SSRF Guard**     | `ipaddr.js` + DNS lookup + `obscura-ssrf`       | Blocks `localhost`, RFC1918, `169.254.169.254`, CGNAT, ULA, `file://`, and URL creds        |
| **Automod Gate**   | `TrustGate.authorizeBrowserAction()`            | Allows public reading/search/filters; **hard-denies** logins, OTPs, payments, and mutations |
| **Lifecycle**      | 2-minute idle timer + `terminate_session`       | Kills child process on idle, explicit close, or app shutdown                                |

---

## 2. `webSearch` vs. `webFetch` vs. `browser`

| Tool            | Best For                                                                              | Speed & Cost                                                        |
| :-------------- | :------------------------------------------------------------------------------------ | :------------------------------------------------------------------ |
| **`webSearch`** | Finding URLs, checking recent news, comparing multiple sources                        | Fast (no browser process)                                           |
| **`webFetch`**  | Reading static webpages, raw Markdown, JSON, or articles at a known URL               | Fast (single HTTP fetch)                                            |
| **`browser`**   | JS-rendered SPAs, client-side docs, lazy-loaded scrolling, public search bars/filters | Launches ephemeral Obscura process (~70 MB binary cached in `bin/`) |

---

## 3. Visible-Viewport Reading & Long Outputs

- **Visible-viewport `markdown`:** By default, `browser(action="markdown")` reads **only the currently visible viewport** (reporting `Viewport: sy..sy+vh / scrollHeight px`), so Ned can `scroll` (`down`, `up`, `top`, `bottom`) and read section by section instead of dumping huge pages at once. Pass `full_page: true` only when full-page Markdown is needed.
- **Interactive `@eN` refs:** `snapshot` returns compact element references (`@e1`, `@e2`, ...) for public search boxes, filters, tabs, and accordions. Refs reset on navigation or DOM re-renders.
- **Screenshots (`action: "screenshot"`):** Captures a viewport, element (`selector`), or full-page (`full_page: true`) PNG directly into `workspace/uploads/browser-tool-screenshot-<uuid>.png` (never returning base64 into chat context) so Ned can inspect it via `media(action="transcribe_image", workspace_path=...)` or send it via `artifact`.
- **Long-output overflow (`uploads/tool-result-<uuid>.txt`):** Any `browser` response exceeding **24,000 characters** is redacted for secrets and spilled by `NedToolRegistry` to `workspace/uploads/tool-result-<uuid>.txt`, returning a 4,000-character preview plus `full_output_path` so Ned can inspect it via `workspace(action="read", path=..., offset=0, limit=200)`.

---

## 4. Honest Caveats

- **Requires `automod_model`:** Just like `mcp`, gated browser actions (`start_session` with URL, `navigate`, `click`, `fill`, `select`, `press_key`) fail closed when `automod_model` is still `dummy_automod`.
- **No logins or persisted cookies:** Ned intentionally blocks login forms, passwords, OTPs, and cookies persisted to disk. Use your own browser for authenticated tasks.
- **Zero manual binary setup:** On first browser use, Ned downloads the pinned `v0.2.9` binary (~68–74 MB depending on OS/arch) into `<NED_HOME>/bin/obscura`, verifies its SHA-256 digest, and never re-downloads unless missing or mismatched.
