import { z } from "zod";

export const programBudget = {
  sourceBytes: 65_536,
  moduleBytes: 4 * 1024 * 1024,
  chunkBytes: 1024 * 1024,
  outputBytes: 16 * 1024 * 1024,
  resultBytes: 16_384,
  memoryBytes: 32 * 1024 * 1024,
  timeMs: 10_000,
} as const;

const namePart = /^[A-Za-z0-9_.-]{1,64}$/u;
const safePart = (part: string) =>
  namePart.test(part) && part !== "." && part !== "..";

export function programOutputName(name: string) {
  const parts = name.split("/");
  return name.length <= 240 && parts.length <= 8 && parts.every(safePart);
}

const permissions = {
  sandbox_permissions: z.enum(["use_default", "require_escalated"]).optional(),
  requested_permissions: z
    .strictObject({ network: z.boolean().optional() })
    .optional(),
  approval_scope: z.enum(["once", "thread", "objective", "session"]).optional(),
  justification: z.string().optional(),
};

const files = {
  inputs: z
    .array(
      z.strictObject({
        name: z.string().refine(safePart),
        path: z.string().min(1).max(4096),
      }),
    )
    .max(8)
    .default([]),
  outputs: z.array(z.string().refine(programOutputName)).max(16).default([]),
};

export const browserProgram = z
  .discriminatedUnion("language", [
    z.strictObject({
      ...files,
      ...permissions,
      language: z.literal("javascript"),
      source: z.string().min(1).max(programBudget.sourceBytes),
    }),
    z.strictObject({
      ...files,
      ...permissions,
      language: z.literal("wasm"),
      module_path: z.string().min(1).max(4096),
    }),
  ])
  .refine(({ inputs, outputs }) => {
    const unique = new Set(outputs);
    return (
      new Set(inputs.map(({ name }) => name)).size === inputs.length &&
      unique.size === outputs.length &&
      outputs.every((name) => {
        const parts = name.split("/");
        return parts.every(
          (_, index) =>
            index === 0 || !unique.has(parts.slice(0, index).join("/")),
        );
      })
    );
  }, "Program files must have unique names without overlapping paths");

export type BrowserProgram = z.output<typeof browserProgram>;

export type ProgramFiles = {
  inputs: { name: string; file: File }[];
  outputs: string[];
};

export type ProgramResult = {
  summary: string;
  files: { name: string; bytes: ArrayBuffer }[];
};

export type ProgramWork = {
  files: ProgramFiles;
  networkEffects?: MessagePort;
  program:
    | { language: "javascript"; source: string }
    | {
        language: "wasm";
        binary: ArrayBuffer;
      };
};

export type ProgramReply =
  | { ok: true; result: ProgramResult }
  | {
      ok: false;
      error: string;
    };
