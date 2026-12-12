import { z } from "zod";
import { executionReadScopeSchema } from "./execution.js";
import { id } from "./model.js";

const token = z.string().regex(/^[a-f0-9]{32}$/);
const unit = z.number().finite().gte(0).lt(1);
export const computerInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("click"), x: unit, y: unit }).strict(),
  z
    .object({
      action: z.literal("scroll"),
      x: unit,
      y: unit,
      delta: z.number().int().min(-4096).max(4096),
    })
    .strict(),
  z
    .object({ action: z.literal("type"), text: z.string().min(1).max(256) })
    .strict(),
  z
    .object({
      action: z.literal("key"),
      key: z.enum([
        "enter",
        "tab",
        "escape",
        "backspace",
        "left",
        "right",
        "up",
        "down",
        "select_all",
        "save",
        "undo",
      ]),
    })
    .strict(),
]);
export const computerCommand = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("view"),
      thumbnail: z.boolean(),
      key: token.optional(),
    })
    .strict(),
  z.object({ action: z.literal("take"), epoch: token }).strict(),
  z
    .object({
      action: z.literal("input"),
      key: token,
      frame: token,
      sequence: z.number().int().positive().safe(),
      input: computerInput,
    })
    .strict(),
  z.object({ action: z.literal("pause"), key: token }).strict(),
  z.object({ action: z.literal("hand_back"), key: token }).strict(),
  z.object({ action: z.literal("stop"), epoch: token }).strict(),
]);
export const computerRequest = z.union([
  z
    .object({
      action: z.literal("open"),
      scope: executionReadScopeSchema,
      jobId: id,
    })
    .strict(),
  z
    .object({
      action: z.literal("send"),
      viewer: token,
      command: computerCommand,
    })
    .strict(),
  z.object({ action: z.literal("close"), viewer: token }).strict(),
]);
export const computerReceipt = z.object({
  viewer: token.optional(),
  controller: z.enum(["human", "agent", "stopped", "paused"]).optional(),
  epoch: token.optional(),
  frame: token.optional(),
  key: token.optional(),
  jpeg: z.string().min(1).max(2_800_000).optional(),
  source: z
    .object({
      window: z.string().max(128),
      app: z.string().max(512),
      title: z.string().max(1024),
    })
    .optional(),
  width: z.number().int().positive().max(2560).optional(),
  height: z.number().int().positive().max(2560).optional(),
  delivered: z.boolean().optional(),
});
export type ComputerCommand = z.infer<typeof computerCommand>;
export type ComputerInput = z.infer<typeof computerInput>;
export type ComputerRequest = z.infer<typeof computerRequest>;
export type ComputerReceipt = z.infer<typeof computerReceipt>;
