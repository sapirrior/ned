import { randomUUID } from "node:crypto";
import type { AgentTool, ToolExecutionContext } from "@amaranthic/hernex";
import { z } from "zod";
import type { TrustGate } from "../automod/index.ts";
import type { BrowserActionOutput, BrowserManager } from "../utils/index.ts";
import { UploadService, type WorkspaceService } from "../workspace/index.ts";

export const browserToolInputSchema = z.object({
  action: z
    .enum([
      "start_session",
      "navigate",
      "snapshot",
      "markdown",
      "links",
      "search",
      "click",
      "fill",
      "select",
      "press_key",
      "scroll",
      "wait",
      "back",
      "forward",
      "reload",
      "screenshot",
      "terminate_session",
    ])
    .describe(
      "Read-only browser action: 'start_session', 'navigate', 'snapshot', 'markdown', 'links', 'search', 'click', 'fill', 'select', 'press_key', 'scroll', 'wait', 'back', 'forward', 'reload', 'screenshot', or 'terminate_session'.",
    ),
  url: z
    .string()
    .optional()
    .describe(
      "Public http(s) URL for 'start_session' (optional) or 'navigate'.",
    ),
  ref: z
    .string()
    .optional()
    .describe(
      "Element reference from the latest snapshot (for 'click', 'fill').",
    ),
  selector: z
    .string()
    .optional()
    .describe(
      "CSS selector (required for 'select', optional for 'wait' or 'screenshot').",
    ),
  value: z
    .string()
    .optional()
    .describe(
      "Input text or option value (for 'fill', 'select', or 'search' query).",
    ),
  key: z
    .string()
    .optional()
    .describe("Key name for 'press_key' (e.g. 'Enter', 'Escape')."),
  direction: z
    .enum(["up", "down", "top", "bottom"])
    .optional()
    .describe("Scroll direction for 'scroll' (default 'down')."),
  wait_text: z
    .string()
    .optional()
    .describe(
      "Text to wait for in 'wait', or before capturing in 'screenshot'.",
    ),
  timeout_ms: z
    .number()
    .int()
    .min(500)
    .max(15_000)
    .optional()
    .describe("Wait timeout in milliseconds for 'wait' (500..15000)."),
  settle_ms: z
    .number()
    .int()
    .min(0)
    .max(10_000)
    .optional()
    .describe(
      "Optional settle delay in milliseconds before 'screenshot' (0..10000, default 500).",
    ),
  full_page: z
    .boolean()
    .optional()
    .describe(
      "For 'markdown': false (default) reads only the visible viewport; true extracts the full rendered page. For 'screenshot': true captures the full scrollable page.",
    ),
  max_chars: z
    .number()
    .int()
    .min(200)
    .max(16_000)
    .optional()
    .describe("Optional output character cap for 'snapshot' or 'markdown'."),
});

export type BrowserToolInput = z.infer<typeof browserToolInputSchema>;

export interface BrowserToolOptions {
  readonly browserManager: BrowserManager;
  readonly trustGate: TrustGate;
  readonly workspaceService?: WorkspaceService;
}

export interface BrowserToolOutput {
  readonly ok: boolean;
  readonly action: BrowserToolInput["action"];
  readonly current_url?: string;
  readonly current_title?: string;
  readonly workspace_path?: string;
  readonly mime_type?: string;
  readonly size_bytes?: number;
  readonly output?: string;
  readonly error?: string;
}

function extensionForScreenshotMime(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case "image/jpeg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    default:
      return ".png";
  }
}

function isLikelyPasswordRef(
  lastSnapshot: string | undefined,
  ref: string,
): boolean {
  if (!lastSnapshot) return false;
  const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const refPattern = new RegExp(`(?:^|[\\s[("'])${escaped}(?:$|[\\s\\]"':,])`);
  const lines = lastSnapshot.split("\n");
  for (const line of lines) {
    if (
      refPattern.test(line) &&
      /\b(password|passcode|pin|secret|otp|2fa)\b/i.test(line)
    ) {
      return true;
    }
  }
  return false;
}

async function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal?.throwIfAborted();
    return;
  }
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Main-agent-only, read-only Obscura browser tool guarded by SSRF checks and Automod.
 */
export function createBrowserTool(
  options: BrowserToolOptions,
): AgentTool<typeof browserToolInputSchema, BrowserToolOutput> {
  const { browserManager, trustGate, workspaceService } = options;
  const uploadService = workspaceService
    ? new UploadService({ workspace: workspaceService })
    : undefined;

  function formatToolOutput(
    action: BrowserToolInput["action"],
    result: BrowserActionOutput,
  ): BrowserToolOutput {
    return {
      ok: true,
      action,
      current_url: result.currentUrl,
      current_title: result.currentTitle,
      output: result.text,
    };
  }

  async function authorizeGatedAction(
    action: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BrowserToolOutput | null> {
    const state = browserManager.getPageState();
    const decision = await trustGate.authorizeBrowserAction({
      action,
      currentUrl: state.url,
      currentTitle: state.title,
      snapshotExcerpt: state.lastSnapshot,
      arguments: args,
      signal,
    });

    if (!decision.allowed) {
      return {
        ok: false,
        action: action as BrowserToolInput["action"],
        error: decision.reason,
      };
    }

    return null;
  }

  return {
    name: "browser",
    description:
      "Optional, main-agent-only, read-only ephemeral headless browser for JS-rendered public pages, client-side docs, and public search/filters when webFetch is insufficient. " +
      "Actions: start_session, navigate, snapshot (returns @eN element refs), markdown (visible viewport by default; full_page: true for whole page), links, search, click, fill, select, press_key, scroll, wait, back, forward, reload, screenshot (saves PNG to workspace/uploads/), and terminate_session. " +
      "Gated actions (start_session with url, navigate, click, fill, select, press_key) are checked by Automod; logins, passwords, OTPs, payments, persistent cookies, and state mutations are blocked. Session closes after 2 minutes idle or on terminate_session.",
    inputSchema: browserToolInputSchema,
    execute: async (
      args: BrowserToolInput,
      context: ToolExecutionContext,
    ): Promise<BrowserToolOutput> => {
      try {
        if (args.action === "terminate_session") {
          await browserManager.terminateSession(
            "Browser session terminated by owner request/tool.",
          );
          return {
            ok: true,
            action: args.action,
            output: "Browser session terminated and in-memory state cleared.",
          };
        }

        if (args.action === "start_session") {
          const url = args.url?.trim();
          if (url) {
            const blocked = await authorizeGatedAction(
              "start_session",
              { url },
              context.abortSignal,
            );
            if (blocked) return blocked;
          }
          const result = await browserManager.startSession(
            url,
            context.abortSignal,
          );
          return await formatToolOutput(args.action, result);
        }

        if (args.action === "navigate") {
          const url = args.url?.trim();
          if (!url) {
            return {
              ok: false,
              action: args.action,
              error: "url is required for navigate.",
            };
          }
          const blocked = await authorizeGatedAction(
            "navigate",
            { url },
            context.abortSignal,
          );
          if (blocked) return blocked;

          const result = await browserManager.callAllowedAction(
            "browser_navigate",
            { url },
            context.abortSignal,
          );
          return await formatToolOutput(args.action, result);
        }

        if (args.action === "click") {
          const ref = args.ref?.trim();
          if (!ref) {
            return {
              ok: false,
              action: args.action,
              error: "ref is required for click.",
            };
          }
          const blocked = await authorizeGatedAction(
            "click",
            { ref },
            context.abortSignal,
          );
          if (blocked) return blocked;

          const result = await browserManager.callAllowedAction(
            "browser_click",
            { ref },
            context.abortSignal,
          );
          return await formatToolOutput(args.action, result);
        }

        if (args.action === "fill") {
          const ref = args.ref?.trim();
          if (!ref || args.value === undefined) {
            return {
              ok: false,
              action: args.action,
              error: "ref and value are required for fill.",
            };
          }
          if (
            isLikelyPasswordRef(browserManager.getPageState().lastSnapshot, ref)
          ) {
            return {
              ok: false,
              action: args.action,
              error:
                "Blocked: password, secret, and credential fields are prohibited in the read-only browser.",
            };
          }
          const blocked = await authorizeGatedAction(
            "fill",
            { ref, value: args.value },
            context.abortSignal,
          );
          if (blocked) return blocked;

          const result = await browserManager.callAllowedAction(
            "browser_fill",
            { ref, value: args.value },
            context.abortSignal,
          );
          return await formatToolOutput(args.action, result);
        }

        if (args.action === "select") {
          const selector = args.selector?.trim();
          if (!selector || args.value === undefined) {
            return {
              ok: false,
              action: args.action,
              error: "selector and value are required for select.",
            };
          }
          const blocked = await authorizeGatedAction(
            "select",
            { selector, value: args.value },
            context.abortSignal,
          );
          if (blocked) return blocked;

          const result = await browserManager.callAllowedAction(
            "browser_select_option",
            { selector, value: args.value },
            context.abortSignal,
          );
          return await formatToolOutput(args.action, result);
        }

        if (args.action === "press_key") {
          const key = args.key?.trim();
          if (!key) {
            return {
              ok: false,
              action: args.action,
              error: "key is required for press_key.",
            };
          }
          const blocked = await authorizeGatedAction(
            "press_key",
            { key },
            context.abortSignal,
          );
          if (blocked) return blocked;

          const result = await browserManager.callAllowedAction(
            "browser_press_key",
            { key },
            context.abortSignal,
          );
          return await formatToolOutput(args.action, result);
        }

        if (args.action === "markdown" && !args.full_page) {
          const result = await browserManager.readVisibleViewport(
            context.abortSignal,
          );
          return formatToolOutput(args.action, result);
        }

        if (args.action === "screenshot") {
          if (!uploadService) {
            return {
              ok: false,
              action: args.action,
              error: "Workspace upload service is required for screenshots.",
            };
          }
          const waitText = args.wait_text?.trim();
          if (waitText) {
            const timeoutSeconds = Math.max(
              1,
              Math.ceil((args.timeout_ms ?? 5_000) / 1_000),
            );
            await browserManager.callAllowedAction(
              "browser_wait_for_text",
              { text: waitText, timeout: timeoutSeconds },
              context.abortSignal,
            );
          }
          const settleMs = Math.min(args.settle_ms ?? 500, 10_000);
          await delayWithAbort(settleMs, context.abortSignal);

          const selector = args.selector?.trim();
          const shot = await browserManager.captureScreenshot(
            {
              ...(args.full_page !== undefined
                ? { fullPage: args.full_page }
                : {}),
              ...(selector ? { selector } : {}),
            },
            context.abortSignal,
          );
          const saved = await uploadService.saveBinaryUpload(
            `browser-tool-screenshot-${randomUUID()}`,
            extensionForScreenshotMime(shot.mimeType),
            shot.bytes,
            shot.mimeType,
          );
          return {
            ok: true,
            action: args.action,
            current_url: shot.currentUrl,
            current_title: shot.currentTitle,
            workspace_path: saved.path,
            mime_type: shot.mimeType,
            size_bytes: saved.sizeBytes,
            output: `Screenshot saved to ${saved.path}. Use media(action='transcribe_image', workspace_path='${saved.path}') to inspect it visually, or artifact(workspace_path='${saved.path}') to send it.`,
          };
        }

        if (args.action === "wait") {
          const waitText = args.wait_text?.trim();
          const selector = args.selector?.trim();
          const timeoutSeconds = Math.max(
            1,
            Math.ceil((args.timeout_ms ?? 5_000) / 1_000),
          );

          if (waitText) {
            const result = await browserManager.callAllowedAction(
              "browser_wait_for_text",
              { text: waitText, timeout: timeoutSeconds },
              context.abortSignal,
            );
            return await formatToolOutput(args.action, result);
          }

          if (selector) {
            const result = await browserManager.callAllowedAction(
              "browser_wait_for",
              { selector, timeout: timeoutSeconds },
              context.abortSignal,
            );
            return await formatToolOutput(args.action, result);
          }

          const delayMs = Math.min(args.timeout_ms ?? 1_500, 15_000);
          await delayWithAbort(delayMs, context.abortSignal);
          return {
            ok: true,
            action: args.action,
            output: `Waited ${delayMs}ms for page settle.`,
          };
        }

        const localActionMap: Record<
          string,
          { readonly tool: string; readonly params: Record<string, unknown> }
        > = {
          snapshot: {
            tool: "browser_snapshot",
            params:
              args.max_chars !== undefined ? { max_chars: args.max_chars } : {},
          },
          markdown: {
            tool: "browser_markdown",
            params:
              args.max_chars !== undefined ? { max_chars: args.max_chars } : {},
          },
          links: { tool: "browser_links", params: {} },
          search: {
            tool: "browser_search",
            params: { query: args.value ?? "" },
          },
          scroll: {
            tool: "browser_scroll",
            params: { direction: args.direction ?? "down" },
          },
          back: { tool: "browser_back", params: {} },
          forward: { tool: "browser_forward", params: {} },
          reload: { tool: "browser_reload", params: {} },
        };

        const mapped = localActionMap[args.action];
        if (!mapped) {
          return {
            ok: false,
            action: args.action,
            error: `Unsupported browser action: ${args.action}`,
          };
        }

        if (args.action === "search" && !args.value?.trim()) {
          return {
            ok: false,
            action: args.action,
            error: "value is required for search.",
          };
        }

        const result = await browserManager.callAllowedAction(
          mapped.tool,
          mapped.params,
          context.abortSignal,
        );
        return await formatToolOutput(args.action, result);
      } catch (err) {
        return {
          ok: false,
          action: args.action,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}
