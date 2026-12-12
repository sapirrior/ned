import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NedChannelHost } from "../../src/channels/index.ts";
import type { TurnOutput } from "../../src/contracts/index.ts";
import type { TurnCoordinator } from "../../src/engine/index.ts";
import { UploadService, WorkspaceService } from "../../src/workspace/index.ts";

const silentOutput: TurnOutput = {
  sendText: async () => [],
  sendFile: async () => undefined,
};

describe("NedChannelHost replyTo handling", () => {
  let homeDir: string;

  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), "ned-chhost-test-"));
  });

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true });
  });

  test("inlines short replyTo (<= 1500 chars) inside <replied_to> XML", async () => {
    const prompts: string[] = [];
    const coordinator = {
      phase: "idle",
      canAcceptOwnerInput: () => true,
      submitOwnerMessage: async (opts: { prompt: string }) => {
        prompts.push(opts.prompt);
        return { action: "started" as const };
      },
    } as unknown as TurnCoordinator;

    const workspace = new WorkspaceService({ homeDir });
    const uploads = new UploadService({ workspace });
    const host = new NedChannelHost({ coordinator, uploads });

    await host.submitOwnerMessage(
      {
        messageRef: "m-10",
        text: "Use option B",
        attachments: [],
        replyTo: {
          messageRef: "m-5",
          author: "assistant",
          text: "Option A & Option B <details>",
        },
      },
      silentOutput,
    );

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(
      '<replied_to author="assistant" message_ref="m-5">Option A &amp; Option B &lt;details&gt;</replied_to>',
    );
    expect(prompts[0]).toContain("<text>Use option B</text>");
  });

  test("saves long replyTo (> 1500 chars) to uploads/msg-reply-<uuid>.txt with workspace_path", async () => {
    const prompts: string[] = [];
    const coordinator = {
      phase: "idle",
      canAcceptOwnerInput: () => true,
      submitOwnerMessage: async (opts: { prompt: string }) => {
        prompts.push(opts.prompt);
        return { action: "started" as const };
      },
    } as unknown as TurnCoordinator;

    const workspace = new WorkspaceService({ homeDir });
    const uploads = new UploadService({ workspace });
    const host = new NedChannelHost({ coordinator, uploads });

    const longReply = "A".repeat(1600);
    await host.submitOwnerMessage(
      {
        messageRef: "m-11",
        text: "Summarize this",
        attachments: [],
        replyTo: {
          messageRef: "m-6",
          author: "owner",
          text: longReply,
        },
      },
      silentOutput,
    );

    expect(prompts).toHaveLength(1);
    const match = prompts[0]!.match(
      /workspace_path="(uploads\/msg-reply-[^"]+\.txt)"/,
    );
    expect(match).not.toBeNull();

    const savedPath = join(homeDir, "workspace", match![1]!);
    const savedContent = await readFile(savedPath, "utf8");
    expect(savedContent).toBe(longReply);
    expect(prompts[0]).toContain("<text>Summarize this</text>");
  });
});
