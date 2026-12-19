import { z } from "zod";
import { executionReadScopeSchema } from "./execution.js";
import { id } from "./model.js";

const token = z.string().regex(/^[a-f0-9]{32}$/);
const unit = z.number().finite().gte(0).lt(1);
const point = { x: unit, y: unit };
export const computerKeys = [
  "enter",
  "tab",
  "escape",
  "backspace",
  "left",
  "right",
  "up",
  "down",
  "home",
  "end",
  "page_up",
  "page_down",
  "delete",
  "space",
  "save",
  "select_all",
  "undo",
  "redo",
  "copy",
  "cut",
  "paste",
] as const;
const coordinateIndex = z.number().int().min(0).max(0xffffffff);
const shortcutKey = z.union([
  z.enum([
    "enter",
    "tab",
    "escape",
    "backspace",
    "left",
    "right",
    "up",
    "down",
    "home",
    "end",
    "page_up",
    "page_down",
    "delete",
    "space",
  ]),
  z.string().regex(/^(?:[a-z0-9]|f(?:[1-9]|1[0-2])|[-=\[\]\\;',.\/`])$/),
]);
export const computerInput = z.discriminatedUnion("action", [
  z
    .object({
      action: z.enum([
        "click",
        "right_click",
        "double_click",
        "hover",
        "long_press",
      ]),
      ...point,
    })
    .strict(),
  z
    .object({ action: z.literal("drag"), ...point, end_x: unit, end_y: unit })
    .strict()
    .refine((p) => p.x !== p.end_x || p.y !== p.end_y),
  z
    .object({
      action: z.enum(["scroll", "horizontal_scroll"]),
      ...point,
      delta: z
        .number()
        .int()
        .min(-4096)
        .max(4096)
        .refine((n) => n !== 0),
    })
    .strict(),
  z
    .object({
      action: z.literal("type"),
      text: z
        .string()
        .min(1)
        .max(256)
        .refine((s) => !s.includes("\0")),
    })
    .strict(),
  z.object({ action: z.literal("key"), key: z.enum(computerKeys) }).strict(),
  z
    .object({
      action: z.literal("shortcut"),
      key: shortcutKey,
      modifiers: z
        .array(
          z.enum([
            "primary",
            "command",
            "meta",
            "alt",
            "option",
            "control",
            "shift",
          ]),
        )
        .min(1)
        .max(4)
        .refine((mods) => new Set(mods).size === mods.length),
    })
    .strict(),
  z.object({ action: z.literal("focus") }).strict(),
  z.object({ action: z.literal("menu_item"), index: coordinateIndex }).strict(),
]);
export const computerCommand = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("offer"),
      epoch: token,
      key: token.optional(),
      offer: z.string().min(1).max(32768),
    })
    .strict(),
  z
    .object({ action: z.literal("renew"), peer: token, input: z.boolean() })
    .strict(),
  z.object({ action: z.literal("hangup"), peer: token }).strict(),
  z
    .object({
      action: z.literal("view"),
      previous: token.optional(),
      thumbnail: z.boolean(),
      menu_offset: coordinateIndex.optional(),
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
  rtc_available: z.boolean().optional(),
  peer: token.optional(),
  answer: z.string().min(1).max(32768).optional(),
  ticket: token.optional(),
  controller: z.enum(["human", "agent", "stopped", "paused"]).optional(),
  epoch: token.optional(),
  frame: token.optional(),
  key: token.optional(),
  jpeg: z.string().min(1).max(2_800_000).optional(),
  preview_id: token.optional(),
  unchanged: z.boolean().optional(),
  source: z
    .object({
      window: z.string().max(128),
      app: z.string().max(512),
      title: z.string().max(1024),
    })
    .optional(),
  width: z.number().int().positive().max(2560).optional(),
  height: z.number().int().positive().max(2560).optional(),
  foreground: z.boolean().optional(),
  text_input: z.boolean().optional(),
  pointer: z.object({ ...point, element: z.boolean() }).optional(),
  menu: z
    .array(
      z.object({
        index: coordinateIndex,
        title: z.string().max(512),
        enabled: z.boolean(),
      }),
    )
    .max(24)
    .optional(),
  menu_offset: coordinateIndex.optional(),
  menu_next: coordinateIndex.optional(),
  delivered: z.boolean().optional(),
});
export type ComputerCommand = z.infer<typeof computerCommand>;
export type ComputerInput = z.infer<typeof computerInput>;
export type ComputerRequest = z.infer<typeof computerRequest>;
export type ComputerReceipt = z.infer<typeof computerReceipt>;
