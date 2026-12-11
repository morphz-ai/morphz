import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
} from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-wasmfile-release-sync";
import wasmLocation from "@jitl/quickjs-wasmfile-release-sync/wasm?url";
import {
  programBudget,
  type ProgramFiles,
  type ProgramReply,
  type ProgramResult,
  type ProgramWork,
} from "./program-contract.js";
import { runWasm, type ProgramIO } from "./program-wasm.js";

const encode = new TextEncoder();
const { FileReaderSync } = globalThis as typeof globalThis & {
  FileReaderSync: new () => { readAsArrayBuffer(blob: Blob): ArrayBuffer };
};
function fileIndex(names: readonly string[], name: string) {
  const index = names.indexOf(name);
  if (index < 0) throw new Error("程序访问了未声明的文件。");
  return index;
}

async function runJavascript(
  source: string,
  files: ProgramFiles,
  io: ProgramIO,
) {
  if (encode.encode(source).byteLength > programBudget.sourceBytes)
    throw new Error("JavaScript 源码超过执行预算。");
  const module = await newQuickJSWASMModuleFromVariant(
    newVariant(variant, { wasmLocation }),
  );
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(programBudget.memoryBytes);
  runtime.setMaxStackSize(512 * 1024);
  const deadline = performance.now() + programBudget.timeMs;
  runtime.setInterruptHandler(() => performance.now() >= deadline);

  const context = runtime.newContext();
  try {
    const inputs = files.inputs.map(({ name }) => name);
    const bind = (
      name: string,
      fn: Parameters<typeof context.newFunction>[1],
    ) => {
      const handle = context.newFunction(name, fn);
      context.setProp(context.global, name, handle);
      handle.dispose();
    };
    bind("__size", (name) =>
      context.newNumber(
        files.inputs[fileIndex(inputs, context.getString(name))]!.file.size,
      ),
    );
    bind("__read", (name, offset, length) =>
      context.newArrayBuffer(
        io.read(
          fileIndex(inputs, context.getString(name)),
          context.getNumber(offset),
          context.getNumber(length),
        ),
      ),
    );
    bind("__write", (name, bytes) => {
      context
        .getArrayBuffer(bytes)
        .consume(({ value }) =>
          io.write(fileIndex(files.outputs, context.getString(name)), value),
        );
    });
    bind("__encode", (text) =>
      context.newArrayBuffer(encode.encode(context.getString(text)).buffer),
    );
    let decoders = 0;
    bind("__decoder", (fatal, ignoreBOM) => {
      if (++decoders > 256) throw new Error("程序创建了过多的文本解码器。");
      const decoder = new TextDecoder("utf-8", {
        fatal: context.getNumber(fatal) === 1,
        ignoreBOM: context.getNumber(ignoreBOM) === 1,
      });
      return context.newFunction("decode", (bytes, streaming) =>
        context
          .getArrayBuffer(bytes)
          .consume(({ value }) =>
            context.newString(
              decoder.decode(value, {
                stream: context.getNumber(streaming) === 1,
              }),
            ),
          ),
      );
    });

    const serialize = context.unwrapResult(
      context.evalCode(
        `
      (() => {
        const size = __size, read = __read, write = __write;
        const encode = __encode, decoder = __decoder;
        const stringify = JSON.stringify;
        Object.defineProperties(globalThis, {
          files: {value: Object.freeze({
            size: name => size(name),
            read: (name, offset, length) => new Uint8Array(read(name, offset, length)),
            write(name, data) {
              const bytes = typeof data === "string"
                ? encode(data)
                : data instanceof Uint8Array ? data.slice().buffer : data;
              if (!(bytes instanceof ArrayBuffer)) throw TypeError("Expected a string or Uint8Array");
              write(name, bytes);
            }
          })},
          TextEncoder: {value: class { encode(value = "") { return new Uint8Array(encode(String(value))); } }},
          TextDecoder: {value: class {
            #decode;
            constructor(label = "utf-8", options = {}) {
              if (!["utf-8", "utf8"].includes(String(label).trim().toLowerCase()))
                throw RangeError("Only utf-8 is supported");
              this.#decode = decoder(options.fatal ? 1 : 0, options.ignoreBOM ? 1 : 0);
            }
            decode(value = new Uint8Array(), options = {}) {
              if (ArrayBuffer.isView(value))
                value = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
              if (!(value instanceof ArrayBuffer)) throw TypeError("Expected an ArrayBuffer or view");
              return this.#decode(value, options.stream ? 1 : 0);
            }
          }}
        });
        for (const name of ["__size", "__read", "__write", "__encode", "__decoder"])
          delete globalThis[name];
        return value => {
          const text = stringify(value ?? null) ?? "null";
          if (text.length > ${programBudget.resultBytes}) throw RangeError("Program result is too large");
          return text;
        };
      })()
    `,
        "morphz-program-api.js",
      ),
    );
    try {
      const result = context.unwrapResult(
        context.evalCode(source, "program.js", { type: "global" }),
      );
      try {
        const text = context.unwrapResult(
          context.callFunction(serialize, context.undefined, result),
        );
        try {
          return context.getString(text);
        } finally {
          text.dispose();
        }
      } finally {
        result.dispose();
      }
    } finally {
      serialize.dispose();
    }
  } finally {
    context.dispose();
    runtime.dispose();
  }
}

async function execute({
  files,
  program,
}: ProgramWork): Promise<ProgramResult> {
  const reader = new FileReaderSync();
  const written = new Map<number, Uint8Array<ArrayBuffer>[]>();
  let bytesWritten = 0;
  const io: ProgramIO = {
    read(index, offset, length) {
      const input = files.inputs[index]?.file;
      if (
        !input ||
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset < 0 ||
        length < 0 ||
        length > programBudget.chunkBytes
      )
        throw new Error("程序读取范围无效。");
      return reader.readAsArrayBuffer(input.slice(offset, offset + length));
    },
    write(index, data) {
      if (files.outputs[index] === undefined)
        throw new Error("程序写入了未声明的输出。");
      if (
        data.byteLength > programBudget.chunkBytes ||
        bytesWritten + data.byteLength > programBudget.outputBytes
      )
        throw new Error("程序输出超过执行预算。");
      const accumulator = written.get(index) ?? [];
      if (accumulator.length >= 32_768) throw new Error("程序输出分块过多。");
      if (data.byteLength) accumulator.push(new Uint8Array(data));
      written.set(index, accumulator);
      bytesWritten += data.byteLength;
    },
  };
  const summary: string =
    program.language === "javascript"
      ? await runJavascript(program.source, files, io)
      : await runWasm(program.binary, files, io);
  if (encode.encode(summary).byteLength > programBudget.resultBytes)
    throw new Error("程序摘要过大，请把完整结果写入输出文件。");
  if (written.size !== files.outputs.length)
    throw new Error("程序没有生成全部声明的输出文件。");
  return {
    summary,
    files: await Promise.all(
      files.outputs.map(async (name, index) => ({
        name,
        bytes: await new Blob(written.get(index)).arrayBuffer(),
      })),
    ),
  };
}

self.addEventListener(
  "message",
  async ({ data }: MessageEvent<ProgramWork>) => {
    try {
      const result = await execute(data);
      const reply: ProgramReply = { ok: true, result };
      self.postMessage(reply, {
        transfer: result.files.map(({ bytes }) => bytes),
      });
    } catch (error) {
      const reply: ProgramReply = {
        ok: false,
        error:
          error instanceof Error
            ? error.message.slice(0, 512)
            : "浏览器程序执行失败。",
      };
      self.postMessage(reply);
    }
  },
  { once: true },
);
