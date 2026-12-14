import { z } from "zod";
import type { ReplyCard } from "../../contracts/index.ts";
import { containsNullByte } from "./ApiAuth.ts";

const safeString = (maxLength: number) =>
  z
    .string()
    .max(maxLength)
    .refine((value) => !containsNullByte(value), "Null bytes are not allowed");

const pingFrameSchema = z
  .object({
    type: z.literal("ping"),
    id: safeString(128).optional(),
  })
  .strict();

const messageFrameSchema = z
  .object({
    type: z.literal("message"),
    id: safeString(128).optional(),
    client_message_id: safeString(128).optional(),
    text: safeString(32_000),
    attachment_ids: z.array(z.string().uuid()).max(10).optional(),
    reply_to: z
      .object({
        message_ref: safeString(128).optional(),
        author: z.enum(["owner", "assistant"]).optional(),
        text: safeString(16_000),
      })
      .strict()
      .optional(),
  })
  .strict();

const commandFrameSchema = z
  .object({
    type: z.literal("command"),
    id: safeString(128).optional(),
    text: safeString(4000),
  })
  .strict();

export const apiInboundFrameSchema = z.discriminatedUnion("type", [
  pingFrameSchema,
  messageFrameSchema,
  commandFrameSchema,
]);

export type ApiInboundFrame = z.infer<typeof apiInboundFrameSchema>;

export interface ApiOutboundFileInfo {
  readonly file_id: string;
  readonly filename: string;
  readonly bytes: number;
  readonly download_url: string;
}

export type ApiOutboundFrame =
  | {
      readonly type: "hello";
      readonly channel_id: "api";
      readonly session_id: string;
      readonly idle: boolean;
      readonly accepts_input: boolean;
      readonly command_prefix: string;
      readonly max_file_bytes: number;
    }
  | { readonly type: "pong"; readonly id?: string }
  | {
      readonly type: "ack";
      readonly id?: string;
      readonly client_message_id?: string;
      readonly turn_id?: string;
      readonly action: "started" | "injected" | "ignored" | "rejected";
      readonly duplicate?: boolean;
      readonly reason?: string;
    }
  | { readonly type: "presence"; readonly busy: boolean }
  | {
      readonly type: "turn_text";
      readonly turn_id: string;
      readonly ref: string;
      readonly text: string;
    }
  | {
      readonly type: "turn_file";
      readonly turn_id: string;
      readonly ref: string;
      readonly file_id: string;
      readonly filename: string;
      readonly bytes: number;
      readonly caption?: string;
      readonly download_url: string;
    }
  | {
      readonly type: "turn_finished";
      readonly turn_id: string;
      readonly action: "started" | "injected" | "ignored" | "rejected";
      readonly reason?: string;
    }
  | {
      readonly type: "command_reply";
      readonly id?: string;
      readonly text: string;
      readonly card?: ReplyCard;
      readonly file?: ApiOutboundFileInfo;
    }
  | {
      readonly type: "error";
      readonly id?: string;
      readonly code: string;
      readonly message: string;
    };
