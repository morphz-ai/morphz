import { z } from "zod";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "./identity.js";
import { resourceMime } from "../../core/src/resource-policy.js";
import {
  programBudget,
  programOutputName,
  type ProgramResult,
} from "./program-contract.js";

export const programStorage = ".morphz-programs";
export const programDirectory = "runs";
export const programKeyPattern = /^[a-f0-9]{64}$/u;
// JSON can escape each summary byte as six ASCII bytes. Reserve enough room
// for that form plus the bounded names and lengths of all declared outputs.
const headerBudget = 6 * programBudget.resultBytes + 8 * 1024;

const headerSchema = z.strictObject({
  version: z.literal(1),
  summary: z.string().max(programBudget.resultBytes),
  files: z
    .array(
      z.strictObject({
        name: z.string().refine(programOutputName),
        size: z.number().int().nonnegative().max(programBudget.outputBytes),
        sha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
      }),
    )
    .max(16),
});

type ProgramHeader = z.infer<typeof headerSchema>;
export type ProgramReceipt = ReturnType<typeof programReceipt>;

export function programReceipt(key: string, header: ProgramHeader) {
  return {
    summary: header.summary,
    directory: `/workspace/${programDirectory}/${key}`,
    files: header.files.map(({ name, size, sha256 }) => ({
      path: `/workspace/${programDirectory}/${key}/${name}`,
      bytes: size,
      ...(sha256 ? { sha256 } : {}),
    })),
  };
}

export function packProgramResult(result: ProgramResult): Blob {
  const header = new TextEncoder().encode(
    JSON.stringify(
      headerSchema.parse({
        version: 1,
        summary: result.summary,
        files: result.files.map(({ name, bytes }) => ({
          name,
          size: bytes.byteLength,
          sha256: hex(sha256(new Uint8Array(bytes))),
        })),
      }),
    ),
  );
  if (header.byteLength > headerBudget) throw new Error("程序产物记录过大。");
  const length = new ArrayBuffer(4);
  new DataView(length).setUint32(0, header.byteLength, true);
  return new Blob([length, header, ...result.files.map(({ bytes }) => bytes)]);
}

export async function programResultHeader(bundle: Blob) {
  if (
    bundle.size < 4 ||
    bundle.size > 4 + headerBudget + programBudget.outputBytes
  )
    throw new Error("程序产物记录不完整。");
  const length = new DataView(await bundle.slice(0, 4).arrayBuffer()).getUint32(
    0,
    true,
  );
  if (!length || length > headerBudget || bundle.size < 4 + length)
    throw new Error("程序产物记录无效。");
  const header = headerSchema.parse(
    JSON.parse(await bundle.slice(4, 4 + length).text()),
  );
  if (
    4 + length + header.files.reduce((total, { size }) => total + size, 0) !==
    bundle.size
  )
    throw new Error("程序产物大小与回执不符。");
  return { header, start: 4 + length };
}

export async function programResultFile(bundle: File, name: string) {
  const { header, start } = await programResultHeader(bundle);
  let offset = start;
  for (const entry of header.files) {
    if (entry.name === name) {
      const leaf = name.split("/").at(-1)!;
      const extension = /\.[^.]*$/u.exec(leaf)?.[0].toLowerCase() ?? "";
      return new File([bundle.slice(offset, offset + entry.size)], leaf, {
        type: resourceMime[extension] ?? "application/octet-stream",
        lastModified: bundle.lastModified,
      });
    }
    offset += entry.size;
  }
  throw new DOMException("找不到程序产物。", "NotFoundError");
}
