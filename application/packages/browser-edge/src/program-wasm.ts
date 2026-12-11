import { programBudget, type ProgramFiles } from "./program-contract.js";
import type { BrowserProgramNetwork } from "./program-network.js";

const maxMemoryPages = programBudget.memoryBytes / 65_536;
const maxTableEntries = 16_384;

class Binary {
  constructor(
    readonly bytes: Uint8Array,
    public position = 0,
  ) {}

  byte() {
    if (this.position >= this.bytes.length)
      throw new Error("WebAssembly 模块结构无效。");
    return this.bytes[this.position++]!;
  }

  uint() {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = this.byte();
      if (shift === 28 && byte >= 16) break;
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error("WebAssembly 模块中的整数无效。");
  }

  section(size: number) {
    const end = this.position + size;
    if (end > this.bytes.length) throw new Error("WebAssembly 模块不完整。");
    const section = new Binary(this.bytes.subarray(this.position, end));
    this.position = end;
    return section;
  }
}

function checkLimits(section: Binary, type: "memory" | "table", limit: number) {
  const declarations = section.uint();
  if (declarations > 1) throw new Error(`WebAssembly 仅支持一个 ${type}。`);
  if (!declarations) return;
  if (type === "table" && ![0x70, 0x6f].includes(section.byte()))
    throw new Error("WebAssembly 表类型不可用。");
  if (section.uint() !== 1)
    throw new Error(`WebAssembly ${type} 需要声明上限，且不能共享。`);
  const minimum = section.uint();
  const maximum = section.uint();
  if (maximum < minimum || maximum > limit)
    throw new Error(`WebAssembly ${type} 超出执行预算。`);
}

function checkTypes(section: Binary) {
  const count = section.uint();
  for (let i = 0; i < count; i++) {
    if (section.byte() !== 0x60)
      throw new Error("WebAssembly 程序须使用基础函数类型。");
    for (let vector = 0; vector < 2; vector++) {
      const length = section.uint();
      if (length > 64) throw new Error("WebAssembly 函数签名过长。");
      for (let n = 0; n < length; n++) {
        if (![0x7f, 0x7e, 0x7d, 0x7c, 0x7b].includes(section.byte()))
          throw new Error("WebAssembly 函数须使用数值类型。");
      }
    }
  }
}

/** Only bounded linear memory and tables can reach the native engine. The
 * engine still validates the entire binary and all instructions. */
function checkResourceDeclarations(binary: ArrayBuffer) {
  const bytes = new Uint8Array(binary);
  if (bytes.length < 8 || bytes.length > programBudget.moduleBytes)
    throw new Error("WebAssembly 模块大小不可用。");
  const reader = new Binary(bytes, 8);
  while (reader.position < bytes.length) {
    const id = reader.byte();
    const section = reader.section(reader.uint());
    if (id === 1) checkTypes(section);
    if (id === 4) checkLimits(section, "table", maxTableEntries);
    if (id === 5) checkLimits(section, "memory", maxMemoryPages);
    if (id === 8) throw new Error("请通过 run() 进入 WebAssembly 程序。");
  }
}

export type ProgramIO = {
  read(index: number, offset: number, length: number): ArrayBuffer;
  write(index: number, data: Uint8Array): void;
};

export async function runWasm(
  binary: ArrayBuffer,
  files: ProgramFiles,
  io: ProgramIO,
  network: BrowserProgramNetwork,
) {
  checkResourceDeclarations(binary);
  const module = await WebAssembly.compile(binary);
  let memory: WebAssembly.Memory | undefined;
  let summary: string | undefined;
  function buffer(pointer: number, count: number) {
    const bytes = memory?.buffer;
    if (
      !bytes ||
      !Number.isSafeInteger(pointer) ||
      !Number.isSafeInteger(count) ||
      pointer < 0 ||
      count < 0 ||
      pointer + count > bytes.byteLength ||
      count > programBudget.chunkBytes
    )
      throw new Error("WebAssembly 宿主调用超出内存范围。");
    return new Uint8Array(bytes, pointer, count);
  }
  const fileFunctions: Record<string, WebAssembly.ImportValue> = {
    input_size(index: number) {
      const file = files.inputs[index]?.file;
      if (!file) throw new Error("WebAssembly 读取了未声明的文件。");
      return BigInt(file.size);
    },
    read_input(index: number, offset: bigint, pointer: number, length: number) {
      const target = buffer(pointer, length);
      const chunk = io.read(index, Number(offset), length);
      target.set(new Uint8Array(chunk));
      return chunk.byteLength;
    },
    write_output(index: number, pointer: number, length: number) {
      io.write(index, buffer(pointer, length));
    },
    set_result(pointer: number, length: number) {
      if (length > programBudget.resultBytes) throw new Error("程序摘要过大。");
      summary = new TextDecoder("utf-8", { fatal: true }).decode(
        buffer(pointer, length),
      );
    },
  };
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  type NetworkRequest = {
    response?: { id: number; info: Uint8Array };
    read?: number;
    pending: boolean;
  };
  const requests: NetworkRequest[] = [];
  const pending: Promise<void>[] = [];
  function schedule(operation: Promise<void>) {
    // A bad guest can trap after starting an operation. The outer task
    // disposes the native fetch in that case.
    void operation.catch(() => {});
    pending.push(operation);
  }
  function response(id: number) {
    const request = requests[id];
    if (!request?.response)
      throw new Error("WebAssembly HTTP response is not available yet.");
    return { request, ...request.response };
  }
  const networkFunctions = {
    fetch_open(
      pointer: number,
      length: number,
      bodyPointer: number,
      bodyLength: number,
    ) {
      const { url, init = {} } = JSON.parse(
        decoder.decode(buffer(pointer, length)),
      ) as {
        url: string;
        init?: RequestInit;
      };
      const body = bodyLength
        ? buffer(bodyPointer, bodyLength).slice().buffer
        : undefined;
      const request: NetworkRequest = { pending: false };
      const id = requests.push(request) - 1;
      schedule(
        network.open(url, init, body).then(({ id, ...info }) => {
          request.response = { id, info: encoder.encode(JSON.stringify(info)) };
        }),
      );
      return id;
    },
    fetch_info(id: number, pointer: number, capacity: number) {
      const { info } = response(id);
      if (capacity >= info.byteLength)
        buffer(pointer, info.byteLength).set(info);
      return info.byteLength;
    },
    fetch_read(id: number, pointer: number, capacity: number) {
      const { request, id: responseId } = response(id);
      if (request.pending)
        throw new Error(
          "WebAssembly already has a read pending for this response.",
        );
      buffer(pointer, capacity);
      request.pending = true;
      schedule(
        network.read(responseId, capacity).then((chunk) => {
          if (chunk)
            buffer(pointer, chunk.byteLength).set(new Uint8Array(chunk));
          request.read = chunk?.byteLength ?? 0;
          request.pending = false;
        }),
      );
    },
    fetch_bytes_read(id: number) {
      const { request } = response(id);
      if (request.pending || request.read === undefined)
        throw new Error("WebAssembly HTTP read is not available yet.");
      return request.read;
    },
    fetch_cancel(id: number) {
      const { id: responseId } = response(id);
      schedule(network.cancel(responseId));
    },
  };
  const imports = WebAssembly.Module.imports(module);
  for (const item of imports) {
    if (
      item.module !== "morphz" ||
      item.kind !== "function" ||
      (!Object.hasOwn(fileFunctions, item.name) &&
        !Object.hasOwn(networkFunctions, item.name))
    )
      throw new Error("WebAssembly 模块请求了不可用的宿主接口。");
  }
  const instance = await WebAssembly.instantiate(module, {
    morphz: { ...fileFunctions, ...networkFunctions },
  });
  const entry = instance.exports.run;
  if (typeof entry !== "function" || entry.length !== 0)
    throw new Error("WebAssembly 模块须导出无参数的 run()。");
  if (instance.exports.memory instanceof WebAssembly.Memory)
    memory = instance.exports.memory;
  const resume = instance.exports.resume;
  if (
    imports.some(({ name }) => Object.hasOwn(networkFunctions, name)) &&
    (typeof resume !== "function" || resume.length !== 0)
  )
    throw new Error(
      "WebAssembly programs using HTTP must export resume() with no parameters.",
    );
  let result: unknown = entry();
  while (pending.length > 0) {
    await Promise.all(pending.splice(0));
    if (typeof resume !== "function")
      throw new Error("WebAssembly HTTP resume() is unavailable.");
    result = resume();
  }
  if (summary !== undefined) return summary;
  if (typeof result === "bigint") return result.toString();
  return JSON.stringify(result ?? null);
}
