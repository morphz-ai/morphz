import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

function pdfFixture() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 280 120] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 280 120] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...["First browser page", "Second browser page"].map((text) => {
      const stream = "BT /F1 24 Tf 25 80 Td (" + text + ") Tj ET";
      return (
        "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream"
      );
    }),
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const position = pdf.length;
    pdf += String(i + 1) + " 0 obj\n" + object + "\nendobj\n";
    return position;
  });
  const table = pdf.length;
  pdf += "xref\n0 8\n0000000000 65535 f \n";
  for (const position of offsets)
    pdf += String(position).padStart(10, "0") + " 00000 n \n";
  return (
    pdf + "trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n" + table + "\n%%EOF"
  );
}

function storedZip(members: Record<string, string>) {
  const locals: Buffer[] = [];
  const entries: Buffer[] = [];
  let position = 0;
  for (const [path, value] of Object.entries(members)) {
    const name = Buffer.from(path),
      body = Buffer.from(value);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let i = 0; i < 8; i++)
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    crc = ~crc >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(position, 42);
    locals.push(local, name, body);
    entries.push(central, name);
    position += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(entries),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length / 2, 8);
  end.writeUInt16LE(entries.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(position, 16);
  return Buffer.concat([...locals, directory, end]).toString("base64");
}

test(
  "Browser Read worker returns actual PDF pages, CSV continuation and video frames from OPFS",
  { timeout: 45_000 },
  async (t) => {
    const assets = await mkdtemp(join(tmpdir(), "morphz-browser-read-"));
    t.after(() => rm(assets, { recursive: true, force: true }));
    const server = await createServer({
      root: resolve("."),
      configFile: false,
      cacheDir: join(assets, "vite-cache"),
      optimizeDeps: {
        noDiscovery: true,
        include: [
          "@noble/hashes/sha2.js",
          "@xmldom/xmldom",
          "zod",
          "mediabunny",
          "pdfjs-dist",
        ],
      },
      logLevel: "error",
      plugins: [
        {
          name: "isolated-browser-read",
          configureServer(server) {
            server.middlewares.use((request, response, next) => {
              if (request.url === "/read-fixture") {
                response.setHeader("Content-Type", "text/html");
                response.end(
                  "<!doctype html><title>Morphz browser Read test</title>",
                );
              } else if (request.url === "/read-worker.js") {
                response.setHeader("Content-Type", "text/javascript");
                response.end(
                  [
                    'import { openBrowserWorkspace } from "/packages/browser-edge/src/workspace.ts";',
                    'import { readBrowserResource, resourceReadArgs } from "/packages/browser-edge/src/resource-read.ts";',
                    'import { Output, WebMOutputFormat, BufferTarget, CanvasSource } from "/node_modules/mediabunny/dist/modules/src/index.js";',
                    'async function makeVideo(){const canvas=new OffscreenCanvas(80,48);const ctx=canvas.getContext("2d");const output=new Output({format:new WebMOutputFormat(),target:new BufferTarget()});const video=new CanvasSource(canvas,{codec:"vp8",bitrate:160000});output.addVideoTrack(video);await output.start();for(let i=0;i<20;i++){ctx.fillStyle=i<10?"red":"blue";ctx.fillRect(0,0,80,48);await video.add(i/10,0.1,{keyFrame:i===0});}await output.finalize();return output.target.buffer;}',
                    "onmessage=async({data})=>{try{",
                    'const ws=await openBrowserWorkspace("native-read-fixture");',
                    'for(const [name,bytes] of Object.entries(data.files||{})) await ws.write("/workspace/"+name,new Blob([Uint8Array.from(atob(bytes),c=>c.charCodeAt(0))]).stream(),{replace:false});',
                    'if(data.files) await ws.write("/workspace/colors.webm",new Blob([await makeVideo()],{type:"video/webm"}).stream(),{replace:false});',
                    'const output=await readBrowserResource(ws,resourceReadArgs.parse(data.request),"test-browser",AbortSignal.timeout(15000));',
                    "postMessage({output:JSON.parse(output)});",
                    "}catch(error){postMessage({error:String(error.stack||error)});}};",
                  ].join("\n"),
                );
              } else next();
            });
          },
        },
      ],
      server: { host: "127.0.0.1", port: 0 },
    });
    t.after(() => server.close());
    await server.listen();
    const url = server.resolvedUrls!.local[0]!;
    const browser = await chromium.launch({
      channel: process.env.MORPHZ_TEST_BROWSER_EXECUTABLE
        ? undefined
        : "chromium",
      executablePath: process.env.MORPHZ_TEST_BROWSER_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(new URL("/read-fixture", url).href);
    const call = async (request: unknown, files?: Record<string, string>) =>
      page.evaluate(
        ({ request, files }) =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            const worker = new Worker("/read-worker.js", { type: "module" });
            worker.onmessage = ({ data }) => {
              worker.terminate();
              if (data.error) reject(new Error(data.error));
              else resolve(data.output);
            };
            worker.onerror = (event) => {
              worker.terminate();
              reject(new Error(event.message));
            };
            worker.postMessage({ request, files });
          }),
        { request, files },
      );
    const pdf = await call(
      { path: "/workspace/test.pdf", view: "text" },
      {
        "test.pdf": Buffer.from(pdfFixture()).toString("base64"),
        "table.csv": Buffer.from(
          'name,note\r\n张三,"two\r\nlines"\r\n李四,last\r\n',
        ).toString("base64"),
        "report.docx": storedZip({
          "word/document.xml":
            "<w:document xmlns:w='urn:w'><w:body><w:p><w:r><w:t>Office &amp; browser evidence</w:t></w:r></w:p></w:body></w:document>",
        }),
        "items.zip": storedZip({
          "../never.txt": "unsafe entry",
          "evidence.txt": "archived evidence",
        }),
        "data.xlsx": storedZip({
          "xl/workbook.xml":
            "<workbook xmlns:r='urn:r'><sheets><sheet name='Data' r:id='s1'/></sheets></workbook>",
          "xl/_rels/workbook.xml.rels":
            "<Relationships><Relationship Id='s1' Target='worksheets/sheet1.xml'/></Relationships>",
          "xl/worksheets/sheet1.xml":
            "<worksheet><sheetData><row r='7'><c r='C7'><f>DO_NOT_EXECUTE()</f><v>27</v></c></row></sheetData></worksheet>",
        }),
      },
    );
    assert.match(JSON.stringify(pdf.content), /First browser page/u);
    assert.doesNotMatch(JSON.stringify(pdf.content), /Second browser page/u);
    const second = await call(pdf.next);
    assert.match(JSON.stringify(second.content), /Second browser page/u);
    const rows = await call({
      path: "/workspace/table.csv",
      view: "rows",
      select: { limit: 2 },
    });
    assert.match(JSON.stringify(rows.content), /two\\r\\nlines/u);
    const tail = await call(rows.next);
    assert.match(JSON.stringify(tail.content), /李四/u);
    const word = await call({ path: "/workspace/report.docx" });
    assert.match(JSON.stringify(word.content), /Office & browser evidence/u);
    const zip = await call({ path: "/workspace/items.zip" });
    assert.doesNotMatch(JSON.stringify(zip.content), /never\.txt/u);
    const member = await call({
      path: "/workspace/items.zip",
      view: "entries",
      select: { entry: "evidence.txt", limit: 8 },
    });
    assert.match(JSON.stringify(member.content), /"text":"archived"/u);
    assert.equal(member.complete, false);
    const memberTail = await call(member.next);
    assert.match(JSON.stringify(memberTail.content), /"text":" evidenc"/u);
    assert.equal(memberTail.complete, false);
    const memberLast = await call(memberTail.next);
    assert.match(JSON.stringify(memberLast.content), /"text":"e"/u);
    assert.equal(memberLast.complete, true);
    const sheet = await call({
      path: "/workspace/data.xlsx",
      view: "rows",
      select: { sheet: "Data", columns: [3, 3] },
    });
    assert.match(JSON.stringify(sheet.content), /"row":7,"values":\[27\]/u);
    assert.doesNotMatch(JSON.stringify(sheet.content), /DO_NOT_EXECUTE/u);
    const media = await call({
      path: "/workspace/colors.webm",
      view: "frames",
      select: { start_ms: 300, end_ms: 1900, max_frames: 2 },
    });
    const result = media._morphz_tool_result as {
      text: string;
      model_attachments: { data_base64: string }[];
    };
    const colors = await page.evaluate(async (frames) => {
      const colors: number[][] = [];
      for (const { data_base64 } of frames) {
        const chosen = await createImageBitmap(
          new Blob(
            [Uint8Array.from(atob(data_base64), (c) => c.charCodeAt(0))],
            { type: "image/png" },
          ),
        );
        const canvas = new OffscreenCanvas(chosen.width, chosen.height);
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(chosen, 0, 0);
        colors.push(Array.from(ctx.getImageData(5, 5, 1, 1).data));
        chosen.close();
      }
      return colors;
    }, result.model_attachments);
    const [red, blue] = colors;
    assert(red && red[0]! > 180 && red[2]! < 60);
    assert(blue && blue[2]! > 180 && blue[0]! < 60);
    assert.match(result.text, /"presentation_ms":1100/u);
    const clip = await call({
      path: "/workspace/colors.webm",
      view: "clip",
      select: { start_ms: 700, end_ms: 1300 },
    });
    const clipOutput = clip._morphz_tool_result as {
      text: string;
      model_attachments: { media_type: string; data_base64: string }[];
    };
    assert.equal(clipOutput.model_attachments[0]?.media_type, "video/webm");
    const clipDetails = JSON.parse(clipOutput.text).content;
    assert.equal(clipDetails.contains_video, true);
    assert.equal(clipDetails.contains_audio, false);
    assert(
      clipDetails.output_duration_ms >= 550 &&
        clipDetails.output_duration_ms <= 650,
    );
  },
);
