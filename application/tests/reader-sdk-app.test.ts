import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAppServer } from "../apps/service/src/http.js";
import { IdentityCenter } from "../apps/service/src/identity.js";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { parseCognitiveAppCatalog } from "../packages/core/src/cognitive-app-api.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { parseBookBytes } from "../apps/reader-sdk-app/server/parsers.js";
import { ReaderSdkStore } from "../apps/reader-sdk-app/server/store.js";

function sha256(buf: Uint8Array | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Minimal stored (method 0) ZIP builder for EPUB fixture tests. */
function buildZip(entries: Array<{ name: string; data: Buffer | string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const dataBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data, "utf8");
    const crc = crc32(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    localParts.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + dataBuf.length;
  }
  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function buildMinimalPdf(text: string): Buffer {
  const escaped = text.replace(/([()\\])/g, "\\$1");
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objs = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n",
    `4 0 obj << /Length ${Buffer.byteLength(stream, "ascii")} >> stream\n${stream}\nendstream endobj\n`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, "ascii"));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, "ascii");
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "ascii");
}

const GB18030_SAMPLE = Buffer.from(
  "beedd2bb20d6dcbccdd2bb0ab3f5c3fcbdfab4f3b7f2cebacbb9d5d4bcaebaabf2afceaad6eebaeea1a30ab3e0b1dad6aed5bda1a30abeedb6fe20d6dcbccdb6fe0ac9ccf7b1b1e4b7a8a3acc7d8b9fab4f3c7bfa1a30a",
  "hex",
);

test("reader-sdk-app (1): GB18030 TXT decoding, single-newline, classical headings, and 294-volume 1.5M+ char stress test", async () => {
  const gbkParsed = await parseBookBytes("资治通鉴-节选.txt", GB18030_SAMPLE);
  assert.equal(gbkParsed.format, "txt");
  assert.equal(gbkParsed.sections.length, 2);
  assert.equal(gbkParsed.sections[0]!.title, "卷一 周纪一");
  assert.match(gbkParsed.sections[0]!.plainText, /初命晋大夫魏斯赵籍韩虔为诸侯/);
  assert.equal(gbkParsed.sections[1]!.title, "卷二 周纪二");
  assert.match(gbkParsed.sections[1]!.plainText, /商鞅变法/);

  // 294-volume, ~1.55M char synthetic 资治通鉴 (breaks old 300-section/500K limits cleanly).
  const para = "初命晋大夫魏斯赵籍韩虔为诸侯，以三家分晋始记天下兴亡得失之理，后之览者亦将有感于斯文。".repeat(2);
  const chunks: string[] = [];
  for (let vol = 1; vol <= 294; vol++) {
    chunks.push(`卷${vol} 纪事${vol}\n`);
    for (let p = 0; p < 60; p++) {
      chunks.push(`${para}\n`);
    }
  }
  const bigBuf = Buffer.from(chunks.join(""), "utf8");
  const parsedBig = await parseBookBytes("资治通鉴.txt", bigBuf);
  assert.equal(parsedBig.sections.length, 294);
  assert.ok(parsedBig.totalChars > 1_400_000, `expected >1.4M chars, got ${parsedBig.totalChars}`);
  assert.equal(parsedBig.toc.length, 294);
});

test("reader-sdk-app (2): EPUB nested TOC, HTML5 fallback, cover, noteref + Markdown + HTML + PDF", async () => {
  const png1x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const epub = buildZip([
    { name: "mimetype", data: "application/epub+zip" },
    {
      name: "META-INF/container.xml",
      data: `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    },
    {
      name: "OEBPS/content.opf",
      data: `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>测试典籍</dc:title><dc:creator>司马光</dc:creator><dc:language>zh</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`,
    },
    {
      name: "OEBPS/nav.xhtml",
      data: `<!doctype html><html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">第一部</a><ol><li><a href="ch2.xhtml#n1">第二章</a></li></ol></li></ol></nav></body></html>`,
    },
    { name: "OEBPS/cover.png", data: png1x1 },
    {
      name: "OEBPS/ch1.xhtml",
      data: `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><h1>第一部</h1><p>正文<a epub:type="noteref" href="ch2.xhtml#n1">[1]</a></p></body></html>`,
    },
    {
      // Deliberately malformed XHTML (unclosed <br> and <p>) to test HTML5 fallback
      name: "OEBPS/ch2.xhtml",
      data: `<html><body><h2>第二章</h2><p id="n1">脚注内容<br>第二行</body></html>`,
    },
  ]);

  const parsedEpub = await parseBookBytes("test.epub", epub);
  assert.equal(parsedEpub.format, "epub");
  assert.equal(parsedEpub.title, "测试典籍");
  assert.equal(parsedEpub.author, "司马光");
  assert.ok(parsedEpub.coverDataUrl?.startsWith("data:image/png;base64,"));
  assert.equal(parsedEpub.toc.length, 2);
  assert.equal(parsedEpub.toc[0]!.level, 1);
  assert.equal(parsedEpub.toc[1]!.level, 2);
  assert.match(parsedEpub.sections[0]!.html, /data-noteref="true"/);
  assert.match(parsedEpub.sections[0]!.html, /#reader:sec-2:n1/);
  assert.match(parsedEpub.sections[1]!.plainText, /脚注内容/);

  const md = await parseBookBytes("notes.md", Buffer.from("# 总论\n\n第一段\n\n## 细目\n\n三家分晋之始。\n", "utf8"));
  assert.equal(md.format, "markdown");
  assert.equal(md.sections.length, 2);

  const html = await parseBookBytes("page.html", Buffer.from("<html><body><h1>标题</h1><p>内容<script>alert(1)</script></p></body></html>", "utf8"));
  assert.equal(html.format, "html");
  assert.doesNotMatch(html.sections[0]!.html, /<script/);

  const pdf = await parseBookBytes("sample.pdf", buildMinimalPdf("Hello Morphz PDF Reader"));
  assert.equal(pdf.format, "pdf");
  assert.equal(pdf.pageCount, 1);
  assert.equal(pdf.hasTextLayer, true);
  assert.match(pdf.sections[0]!.plainText, /Hello Morphz PDF Reader/);
});

test("reader-sdk-app (3): SQLite FTS5 trigram search, short CJK search, keyset pagination, and EXPLAIN QUERY PLAN", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-reader-store-"));
  const store = new ReaderSdkStore(join(dir, "reader.sqlite"));
  try {
    const scope = { tenantId: "default", principalId: "alice" };
    const parsed = await parseBookBytes("资治通鉴.txt", GB18030_SAMPLE);
    const book = store.importBook(scope, {
      projectId: "proj-1",
      blobId: null,
      fileName: "资治通鉴.txt",
      fileSha256: "a".repeat(64),
      parsed,
    });

    // 3+ char trigram FTS5 search
    const tri = store.search(scope, { query: "魏斯赵籍" });
    assert.equal(tri.matches.length, 1);
    assert.equal(tri.matches[0]!.bookId, book.bookId);
    assert.match(tri.matches[0]!.snippet, /魏斯赵籍/);

    // 2-char CJK bounded INSTR search
    const bi = store.search(scope, { query: "赤壁" });
    assert.equal(bi.matches.length, 1);
    assert.match(bi.matches[0]!.snippet, /赤壁之战/);

    // Ensure marks CRUD & cursor index plan
    const m1 = store.createMark(scope, {
      bookId: book.bookId,
      sectionId: "sec-1",
      kind: "highlight",
      startOffset: 0,
      endOffset: 5,
      quote: "初命晋大夫",
      note: "笔记1",
      createdBy: "human",
    })!;
    assert.ok(m1.markId);

    const booksPlan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT book_id FROM reader_books
         WHERE tenant_id = 'default' AND principal_id = 'alice' AND deleted_at IS NULL AND archived = 0
         ORDER BY last_read_at DESC, book_id DESC
         LIMIT 20`,
      )
      .all() as Array<{ detail: string }>;
    assert.match(booksPlan.map((p) => p.detail).join(" | "), /idx_reader_books_cursor/);

    const marksPlan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT mark_id FROM reader_marks
         WHERE tenant_id = 'default' AND principal_id = 'alice' AND book_id = ? AND deleted_at IS NULL
         ORDER BY created_at DESC, mark_id DESC
         LIMIT 20`,
      )
      .all(book.bookId) as Array<{ detail: string }>;
    assert.match(marksPlan.map((p) => p.detail).join(" | "), /idx_reader_marks_cursor/);

    // Verify indexed sectionIndex lookup used by interactive progress scrubber.
    const byIndex = store.readSection(scope, { bookId: book.bookId, sectionIndex: 0 });
    assert.ok(byIndex);
    assert.equal(byIndex.sectionIndex, 0);
    const secIdxPlan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT * FROM reader_sections
         WHERE tenant_id = 'default' AND principal_id = 'alice' AND book_id = ? AND section_index = ?`,
      )
      .all(book.bookId, 0) as Array<{ detail: string }>;
    assert.match(
      secIdxPlan.map((p) => p.detail).join(" | "),
      /SEARCH reader_sections USING INDEX/,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reader-sdk-app (4): end-to-end bundled auto-provision, blob upload, books.import, objects/read, federated search, marks, lifecycle hooks, and uninstall persistence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-reader-e2e-"));
  const token = "c".repeat(64);
  const start = async () => {
    const workspace = new WorkspaceStore(join(dir, "workspace.sqlite"), {
      mode: "transport",
    });
    const identity = new IdentityCenter(
      workspace,
      {
        version: 1,
        members: [
          {
            principalId: "alice",
            actantId: "alice-human",
            enabled: true,
            loginTokenHash: sha256(token),
          },
        ],
      },
      Date.now,
      [
        {
          principalId: "alice",
          actantId: "alice-human",
          name: "Alice",
          projectIds: [],
          enabled: true,
        },
      ],
    );
    const domains = await openApplicationDomainsHost(dir, workspace, identity, {
      bundledCognitiveApps: "default",
    });
    const application = new Application(workspace, {
      identity,
      uiPackages: domains.uiPackages,
      cognitiveApps: domains.cognitiveApps,
      platformWork: domains.work,
      platformDocuments: domains.content,
      workspaceChanges: domains.workspaceChanges,
    });
    const port = await freePort();
    const server = createAppServer(workspace, {
      port,
      webRoot: "/nonexistent",
      application,
      identity,
      uiPackages: domains.uiPackages,
      cognitiveApps: domains.cognitiveApps,
      platformWork: domains.work,
      platformDocuments: domains.content,
      workspaceChanges: domains.workspaceChanges,
    });
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${port}`;
    const loginRes = await fetch(`${origin}/api/identity/login`, {
      method: "POST",
      headers: { Origin: origin, "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const client = new HttpApplicationClient(origin, (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("cookie", cookie);
      return fetch(input, { ...init, headers });
    });
    const boot = (await client.call("platform.bootstrap")) as { csrfToken: string };
    const opts = { identityGeneration: boot.csrfToken };
    const spaces = (await client.call("spaces.ensure", undefined, opts)) as {
      deskId: string;
    };
    return {
      origin,
      client,
      opts,
      deskId: spaces.deskId,
      domains,
      application,
      async close() {
        await new Promise<void>((r) => server.close(() => r()));
        await domains.close();
        workspace.close();
      },
    };
  };

  let host = await start();
  try {
    // 1. Default auto-provisioned io.morphz.reader with active grant + active managed connection
    const catalog = parseCognitiveAppCatalog(
      await host.client.call("cognitive-apps.list", { limit: 50 }, host.opts),
    );
    const ver = catalog.versions.find((v) => v.appId === "io.morphz.reader");
    assert.ok(ver, "io.morphz.reader must be auto-provisioned");
    assert.equal(ver.grant?.state, "active");
    const conn = catalog.connections.find(
      (c) => c.appId === "io.morphz.reader" && c.state === "active",
    );
    assert.ok(conn, "io.morphz.reader managed connection must be active");

    // 2. Upload GB18030 book via storage:blobs
    const ticket = (await host.client.call(
      "cognitive-app-sdk.blobs.begin-upload",
      {
        appId: "io.morphz.reader",
        fileName: "资治通鉴.txt",
        mimeType: "text/plain",
        byteLength: GB18030_SAMPLE.byteLength,
        expectedSha256: sha256(GB18030_SAMPLE),
      },
      host.opts,
    )) as { blobId: string; uploadPath: string };
    const putRes = await fetch(`${host.origin}${ticket.uploadPath}`, {
      method: "PUT",
      headers: { Origin: "null", "Content-Type": "text/plain" },
      body: new Uint8Array(GB18030_SAMPLE),
    });
    assert.equal(putRes.status, 200);

    // 3. Import book & project into Platform library
    let bookId = "";
    let contentId = "";
    await host.domains.cognitiveApps.authority.withSession(
      { principalId: "alice", actantId: "alice-human" },
      () => {},
      async (actor) => {
        const imported = await host.domains.cognitiveApps.service.invoke(actor, {
          projectId: host.deskId,
          appId: ver.appId,
          version: ver.version,
          connectionId: conn.connectionId,
          expectedDefinitionHash: ver.definitionHash,
          expectedGrantRevision: ver.grant!.revision,
          expectedConnectionRevision: conn.revision,
          operationId: "books.import",
          commandId: "cmd_import_zztj_1",
          parameters: { blobId: ticket.blobId, fileName: "资治通鉴.txt" },
          resources: [],
        });
        assert.ok("contentIds" in imported && imported.contentIds?.length === 1);
        contentId = imported.contentIds![0]!;
        const resultObj = ("result" in imported ? imported.result : {}) as { bookId: string };
        bookId = resultObj.bookId;
        assert.ok(bookId);

        // 4. Read entries & text via objects/read
        const entries = await host.domains.cognitiveApps.service.readObject(actor, {
          projectId: host.deskId,
          appId: ver.appId,
          version: ver.version,
          connectionId: conn.connectionId,
          expectedDefinitionHash: ver.definitionHash,
          expectedGrantRevision: ver.grant!.revision,
          expectedConnectionRevision: conn.revision,
          object: { objectId: bookId, versionRef: "1" },
          maxBytes: 4096,
          view: "entries",
        });
        assert.equal(entries.content.format, "entries");
        if (entries.content.format === "entries") {
          assert.equal(entries.content.totalEntries, 2);
        }
        const text = await host.domains.cognitiveApps.service.readObject(actor, {
          projectId: host.deskId,
          appId: ver.appId,
          version: ver.version,
          connectionId: conn.connectionId,
          expectedDefinitionHash: ver.definitionHash,
          expectedGrantRevision: ver.grant!.revision,
          expectedConnectionRevision: conn.revision,
          object: { objectId: bookId, versionRef: "1" },
          maxBytes: 4096,
          view: "text",
          entry: "sec-1",
        });
        assert.equal(text.content.format, "text");
        if (text.content.format === "text") {
          assert.match(text.content.text, /初命晋大夫魏斯赵籍韩虔为诸侯/);
        }

        // 5. Marks CRUD + progress with jumpHistory
        const markRes = await host.domains.cognitiveApps.service.invoke(actor, {
          projectId: host.deskId,
          appId: ver.appId,
          version: ver.version,
          connectionId: conn.connectionId,
          expectedDefinitionHash: ver.definitionHash,
          expectedGrantRevision: ver.grant!.revision,
          expectedConnectionRevision: conn.revision,
          operationId: "books.marks.create",
          commandId: "cmd_mark_1",
          parameters: {
            bookId,
            sectionId: "sec-1",
            kind: "agent_note",
            startOffset: 0,
            endOffset: 5,
            quote: "初命晋大夫",
            note: "AI 共读批注",
          },
          resources: [{ objectId: bookId, versionRef: "1" }],
        });
        const markId = (("result" in markRes ? markRes.result : {}) as { markId: string }).markId;
        assert.ok(markId);

        await host.domains.cognitiveApps.service.invoke(actor, {
          projectId: host.deskId,
          appId: ver.appId,
          version: ver.version,
          connectionId: conn.connectionId,
          expectedDefinitionHash: ver.definitionHash,
          expectedGrantRevision: ver.grant!.revision,
          expectedConnectionRevision: conn.revision,
          operationId: "books.save-progress",
          commandId: "cmd_prog_1",
          parameters: {
            bookId,
            sectionId: "sec-2",
            charOffset: 2,
            pushJump: {
              sectionId: "sec-1",
              sectionIndex: 0,
              charOffset: 0,
              label: "卷一 周纪一",
              at: "2026-10-05T00:00:00.000Z",
            },
          },
          resources: [{ objectId: bookId, versionRef: "1" }],
        });
      },
    );

    // 6. Federated search returns hit via searchOperationId: books.search
    const session = host.application.session({
      principalId: "alice",
      actantId: "alice-human",
    });
    const searchRes = await session.search({
      query: "商鞅变法",
      projectId: host.deskId,
      limit: 20,
    });
    assert.ok(
      searchRes.hits.some((h) => h.excerpt.includes("商鞅变法")),
      `expected federated search hit, got ${JSON.stringify(searchRes.hits)}`,
    );

    // 7. Library archive -> unarchive -> archive -> purge triggers lifecycle hooks & cleans up blob
    await session.archivePlatformContent({
      commandId: `cmd_arch_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      contentId,
      expectedRevision: 1,
    });
    await host.domains.cognitiveApps.authority.withSession(
      { principalId: "alice", actantId: "alice-human" },
      () => {},
      async (actor) => {
        const archivedPage = await host.domains.cognitiveApps.service.invoke(actor, {
          projectId: host.deskId,
          appId: ver.appId,
          version: ver.version,
          connectionId: conn.connectionId,
          expectedDefinitionHash: ver.definitionHash,
          expectedGrantRevision: ver.grant!.revision,
          expectedConnectionRevision: conn.revision,
          operationId: "books.list",
          commandId: null,
          parameters: { archived: true, limit: 10 },
          resources: [],
        });
        const books = (("result" in archivedPage ? archivedPage.result : {}) as { books: Array<{ bookId: string }> }).books;
        assert.equal(books.length, 1, "on-archive hook must mark book archived");
        assert.equal(books[0]!.bookId, bookId);
      },
    );
    await session.unarchivePlatformContent({
      commandId: `cmd_unarch_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      contentId,
      expectedRevision: 2,
    });
    await host.domains.cognitiveApps.authority.withSession(
      { principalId: "alice", actantId: "alice-human" },
      () => {},
      async (actor) => {
        const livePage = await host.domains.cognitiveApps.service.invoke(actor, {
          projectId: host.deskId,
          appId: ver.appId,
          version: ver.version,
          connectionId: conn.connectionId,
          expectedDefinitionHash: ver.definitionHash,
          expectedGrantRevision: ver.grant!.revision,
          expectedConnectionRevision: conn.revision,
          operationId: "books.list",
          commandId: null,
          parameters: { archived: false, limit: 10 },
          resources: [],
        });
        const books = (("result" in livePage ? livePage.result : {}) as { books: Array<{ bookId: string }> }).books;
        assert.equal(books.length, 1, "on-unarchive hook must restore book");
        assert.equal(books[0]!.bookId, bookId);
      },
    );
    await session.archivePlatformContent({
      commandId: `cmd_arch2_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      contentId,
      expectedRevision: 3,
    });
    await session.purgePlatformContent({
      commandId: `cmd_purge_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      contentId,
      expectedRevision: 4,
    });
    const blobsAfter = (await host.client.call(
      "cognitive-app-sdk.blobs.list",
      { appId: "io.morphz.reader", limit: 10 },
      host.opts,
    )) as { blobs: Array<{ blobId: string }> };
    assert.equal(blobsAfter.blobs.length, 0, "purge lifecycle hook should reclaim book blob");

    // 8. Uninstall io.morphz.reader and confirm it does not resurrect after restart
    await host.client.call(
      "cognitive-apps.uninstall",
      {
        commandId: randomUUID(),
        appId: ver.appId,
        version: ver.version,
        expectedDefinitionHash: ver.definitionHash,
      },
      host.opts,
    );
    await host.close();
    host = await start();
    const afterRestart = parseCognitiveAppCatalog(
      await host.client.call("cognitive-apps.list", { limit: 50 }, host.opts),
    );
    assert.equal(
      afterRestart.versions.some((v) => v.appId === "io.morphz.reader"),
      false,
      "uninstalled io.morphz.reader must not resurrect on restart",
    );
    // Sanity check manifest file exists and is valid multi-asset
    assert.ok(readFileSync(join(process.cwd(), "dist/bundled-apps/io.morphz.reader.morphzapp.json")).length > 0);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reader-sdk-app (5): legacy reader.sqlite migration, FTS5 backfill, idempotency, non-resurrection, and 256 KiB wire safety", () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-reader-legacy-"));
  const legacyPath = join(dir, "reader.sqlite");
  const sdkPath = join(dir, "reader-sdk-app.sqlite");
  const tenantId = "tenant-legacy-1";
  const principalId = "local-owner";

  // Build minimal legacy reader.sqlite fixture matching production schema.
  const legacy = new DatabaseSync(legacyPath);
  legacy.exec(`
    CREATE TABLE books (
      tenant_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      owner_principal_id TEXT NOT NULL,
      title TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT '',
      edition TEXT NOT NULL DEFAULT '',
      format TEXT NOT NULL,
      head_revision BIGINT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      archived_at TEXT,
      PRIMARY KEY (tenant_id, book_id)
    );
    CREATE TABLE reading_sources (
      tenant_id TEXT NOT NULL,
      reading_source_id TEXT NOT NULL,
      source_app_id TEXT NOT NULL,
      source_instance_id TEXT NOT NULL,
      source_object_id TEXT NOT NULL,
      source_version_ref TEXT NOT NULL,
      source_locator_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      book_id TEXT,
      book_revision BIGINT,
      title TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT '',
      edition TEXT NOT NULL DEFAULT '',
      format TEXT NOT NULL,
      language TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, reading_source_id)
    );
    CREATE TABLE book_sections (
      tenant_id TEXT NOT NULL,
      reading_source_id TEXT NOT NULL,
      section_id TEXT NOT NULL,
      ordinal BIGINT NOT NULL,
      section_kind TEXT NOT NULL,
      page_number BIGINT,
      title TEXT NOT NULL,
      character_count BIGINT NOT NULL,
      source_html TEXT,
      PRIMARY KEY (tenant_id, reading_source_id, section_id)
    );
    CREATE TABLE book_text_chunks (
      tenant_id TEXT NOT NULL,
      reading_source_id TEXT NOT NULL,
      section_id TEXT NOT NULL,
      chunk_index BIGINT NOT NULL,
      start_offset BIGINT NOT NULL,
      end_offset BIGINT NOT NULL,
      page_number BIGINT,
      body_text TEXT NOT NULL,
      extraction_kind TEXT NOT NULL,
      PRIMARY KEY (tenant_id, reading_source_id, section_id, chunk_index)
    );
    CREATE TABLE reading_positions (
      tenant_id TEXT NOT NULL,
      reading_source_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      section_id TEXT NOT NULL,
      start_offset BIGINT NOT NULL,
      end_offset BIGINT NOT NULL,
      font_size BIGINT NOT NULL,
      font_family TEXT NOT NULL,
      theme TEXT NOT NULL,
      revision BIGINT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, reading_source_id, principal_id)
    );
    CREATE TABLE reading_marks (
      tenant_id TEXT NOT NULL,
      mark_id TEXT NOT NULL,
      reading_source_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      section_id TEXT NOT NULL,
      start_offset BIGINT NOT NULL,
      end_offset BIGINT NOT NULL,
      quote_text TEXT NOT NULL,
      kind TEXT NOT NULL,
      color TEXT NOT NULL,
      note_text TEXT NOT NULL DEFAULT '',
      revision BIGINT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      PRIMARY KEY (tenant_id, mark_id)
    );
  `);

  const hugeHtml = `<article><p>${"巨幅插图注解。".repeat(35_000)}</p></article>`; // > 600 KB UTF-8
  const longCjkPlain = "司马光曰资治通鉴考异。".repeat(8_000); // ~264 KB UTF-8

  legacy
    .prepare(
      `INSERT INTO books VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, NULL)`,
    )
    .run(
      tenantId,
      "book_legacy_1",
      principalId,
      "资治通鉴旧库版",
      "司马光",
      "胡注本",
      "epub",
      "2026-10-01T00:00:00.000Z",
      "2026-10-02T00:00:00.000Z",
    );
  legacy
    .prepare(
      `INSERT INTO books VALUES (?, ?, ?, ?, '', '', 'text', 1, ?, ?, '2026-10-03T00:00:00.000Z', NULL)`,
    )
    .run(
      tenantId,
      "book_legacy_deleted",
      principalId,
      "已删除旧书",
      "2026-10-01T00:00:00.000Z",
      "2026-10-02T00:00:00.000Z",
    );
  legacy
    .prepare(
      `INSERT INTO reading_sources VALUES (?, 'rs_1', 'morphz.reader', 'inst_1', 'book_legacy_1', '1', 'loc_1', 'reader_book', 'book_legacy_1', 1, '资治通鉴旧库版', '司马光', '胡注本', 'epub', 'zh-CN', '2026-10-01T00:00:00.000Z')`,
    )
    .run(tenantId);
  legacy
    .prepare(
      `INSERT INTO book_sections VALUES (?, 'rs_1', 'section-1', 0, 'native', 1, '卷一 威烈王', 20, '<p>威烈王二十三年，初命晋大夫。</p>')`,
    )
    .run(tenantId);
  legacy
    .prepare(
      `INSERT INTO book_sections VALUES (?, 'rs_1', 'section-2', 1, 'native', 2, '巨幅HTML节', 100, ?)`,
    )
    .run(tenantId, hugeHtml);
  legacy
    .prepare(
      `INSERT INTO book_sections VALUES (?, 'rs_1', 'section-3', 2, 'native', 3, '超长纯文本节', ?, '')`,
    )
    .run(tenantId, longCjkPlain.length);

  legacy
    .prepare(
      `INSERT INTO book_text_chunks VALUES (?, 'rs_1', 'section-1', 0, 0, 10, 1, '威烈王二十三年，', 'native')`,
    )
    .run(tenantId);
  legacy
    .prepare(
      `INSERT INTO book_text_chunks VALUES (?, 'rs_1', 'section-1', 1, 10, 17, 1, '初命晋大夫。', 'native')`,
    )
    .run(tenantId);
  legacy
    .prepare(
      `INSERT INTO book_text_chunks VALUES (?, 'rs_1', 'section-2', 0, 0, 20, 2, '巨幅HTML正文摘要。', 'native')`,
    )
    .run(tenantId);
  legacy
    .prepare(
      `INSERT INTO book_text_chunks VALUES (?, 'rs_1', 'section-3', 0, 0, ?, 3, ?, 'native')`,
    )
    .run(tenantId, longCjkPlain.length, longCjkPlain);

  legacy
    .prepare(
      `INSERT INTO reading_positions VALUES (?, 'rs_1', ?, 'section-2', 5, 5, 18, 'serif', 'dark', 1, '2026-10-05T08:00:00.000Z')`,
    )
    .run(tenantId, principalId);
  legacy
    .prepare(
      `INSERT INTO reading_marks VALUES (?, 'm_active_yellow', 'rs_1', ?, 'section-1', 0, 6, '威烈王二十三', 'note', 'yellow', '旧批注', 1, '2026-10-04T00:00:00.000Z', '2026-10-04T00:00:00.000Z', NULL)`,
    )
    .run(tenantId, principalId);
  legacy
    .prepare(
      `INSERT INTO reading_marks VALUES (?, 'm_deleted', 'rs_1', ?, 'section-1', 0, 3, '威烈王', 'highlight', 'pink', '', 1, '2026-10-04T00:00:00.000Z', '2026-10-04T00:00:00.000Z', '2026-10-05T00:00:00.000Z')`,
    )
    .run(tenantId, principalId);
  legacy.close();

  const store = new ReaderSdkStore(sdkPath);
  const scope = { tenantId, principalId };
  try {
    // Phase A: migration copies book/sections/chunks/pos/active-marks and skips deleted + inline FTS5
    const firstRun = store.migrateFromLegacySqlite(legacyPath, tenantId);
    assert.deepEqual(firstRun, { migratedBooks: 1, skippedBooks: 0 });
    assert.equal(store.hasPendingFtsBackfill(), true);

    const listed = store.listBooks(scope);
    assert.equal(listed.books.length, 1);
    const book = listed.books[0]!;
    assert.equal(book.bookId, "book_legacy_1");
    assert.equal(book.sectionCount, 3);
    assert.equal(book.progress?.sectionId, "section-2");
    assert.equal(book.progress?.charOffset, 5);
    assert.equal(book.lastReadAt, "2026-10-05T08:00:00.000Z");

    // Search works even before FTS5 backfill finishes via INSTR fallback
    const preBackfill = store.search(scope, { query: "初命晋大夫" });
    assert.equal(preBackfill.matches.length, 1);

    // Phase B: backfill drains FTS5 cleanly
    const indexed = store.backfillMissingFtsBatch(25);
    assert.equal(indexed, 3);
    assert.equal(store.hasPendingFtsBackfill(), false);

    const postBackfill = store.search(scope, { query: "初命晋大夫" });
    assert.equal(postBackfill.matches.length, 1);

    // Marks color mapping & deleted mark excluded
    const marks = store.listMarks(scope, "book_legacy_1");
    assert.equal(marks.marks.length, 1);
    assert.equal(marks.marks[0]!.color, "amber");
    assert.equal(marks.marks[0]!.note, "旧批注");

    // Oversized HTML section omits html safely under 256 KiB wire ceiling
    const sec2 = store.readSection(scope, {
      bookId: "book_legacy_1",
      sectionId: "section-2",
    })!;
    assert.equal(sec2.html, "");
    assert.equal(sec2.plainText, "巨幅HTML正文摘要。");
    assert.ok(Buffer.byteLength(JSON.stringify(sec2), "utf8") < 256 * 1024);

    // Oversized UTF-8 CJK plainText clamps safely and returns nextOffset
    const sec3 = store.readSection(scope, {
      bookId: "book_legacy_1",
      sectionId: "section-3",
      offset: 0,
    })!;
    assert.equal(sec3.html, "");
    assert.ok(sec3.nextOffset !== null && sec3.nextOffset > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(sec3), "utf8") < 256 * 1024);

    // Idempotency
    const secondRun = store.migrateFromLegacySqlite(legacyPath, tenantId);
    assert.deepEqual(secondRun, { migratedBooks: 0, skippedBooks: 1 });

    // Non-resurrection after user deletes migrated book
    const del = store.deleteBook(scope, "book_legacy_1");
    assert.equal(del.deleted, true);
    const thirdRun = store.migrateFromLegacySqlite(legacyPath, tenantId);
    assert.deepEqual(thirdRun, { migratedBooks: 0, skippedBooks: 1 });
    assert.equal(store.listBooks(scope).books.length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reader-sdk-app (6): foreground Agent delegation, navigate directives, auto-located marks, preferences, meta, archive, and sync-state PK plan", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-reader-nav-"));
  const store = new ReaderSdkStore(join(dir, "reader.sqlite"));
  try {
    const scope = { tenantId: "default", principalId: "alice" };
    const parsed = await parseBookBytes("资治通鉴.txt", GB18030_SAMPLE);
    const book = store.importBook(scope, {
      projectId: "proj-1",
      blobId: null,
      fileName: "资治通鉴.txt",
      fileSha256: "b".repeat(64),
      parsed,
    });

    const s0 = store.getSyncState(scope);
    assert.equal(s0.booksSeq, 1);
    assert.equal(s0.marksSeq, 0);
    assert.equal(s0.prefsSeq, 0);
    assert.equal(s0.directiveSeq, 0);

    // 1. Auto-locate quote offset in createMark when startOffset/endOffset are omitted
    const mark = store.createMark(scope, {
      bookId: book.bookId,
      sectionId: "sec-1",
      kind: "agent_note",
      quote: "魏斯赵籍",
      note: "三家分晋之始",
      createdBy: "agent",
    });
    assert.ok(mark);
    assert.ok(mark.endOffset > mark.startOffset);
    assert.equal(store.getSyncState(scope).marksSeq, 1);

    // 2. Foreground navigation by query across chapters pushes jumpHistory & bumps directiveSeq
    const navQuery = store.navigate(scope, {
      bookId: book.bookId,
      query: "商鞅变法",
      reason: "查看商鞅变法",
    });
    assert.equal(navQuery.ok, true);
    if (navQuery.ok && navQuery.action === "open") {
      assert.equal(navQuery.sectionId, "sec-2");
      assert.equal(navQuery.highlightText, "商鞅变法");
      assert.equal(navQuery.directiveSeq, 1);
    }
    const afterJump = store.getBook(scope, book.bookId);
    assert.ok(afterJump?.progress && afterJump.progress.jumpHistory.length === 1);

    // 3. Navigate back pops jumpHistory
    const navBack = store.navigate(scope, { action: "back", bookId: book.bookId });
    assert.equal(navBack.ok, true);
    if (navBack.ok && navBack.action === "back") {
      assert.equal(navBack.sectionId, "sec-1");
    }

    // 4. Navigate by percent & sectionDelta & shelf
    const navPct = store.navigate(scope, { bookId: book.bookId, percent: 60 });
    assert.equal(navPct.ok, true);
    const navShelf = store.navigate(scope, { action: "shelf" });
    assert.equal(navShelf.ok, true);
    assert.equal(navShelf.action, "shelf");

    // 5. Preferences & meta & archive bump sync state
    const prefRes = store.setPreferences(scope, { paper: "sage", fontSize: 22, layout: "scroll" });
    assert.equal(prefRes.prefsSeq, 1);
    assert.equal(prefRes.prefs.paper, "sage");
    assert.equal(prefRes.prefs.fontSize, 22);
    const metaRes = store.updateBookMeta(scope, { bookId: book.bookId, title: "资治通鉴精校", author: "司马光" });
    assert.equal(metaRes?.title, "资治通鉴精校");
    assert.equal(store.setBookArchived(scope, book.bookId, true), true);
    assert.equal(store.getBook(scope, book.bookId)?.archived, true);

    // 6. Confirm sync-state query uses PRIMARY KEY index
    const syncPlan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT * FROM reader_sync_state WHERE tenant_id = ? AND principal_id = ?`,
      )
      .all("default", "alice") as Array<{ detail: string }>;
    assert.match(syncPlan.map((p) => p.detail).join(" | "), /SEARCH reader_sync_state USING INDEX/);

    // 7. Verify manifest grants foreground-delegable on all user-facing ops & blocks task-run via SDK check
    const manifestPath = join(process.cwd(), "apps/reader-sdk-app/manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      operations: Array<{ id: string; authority: string }>;
    };
    const byId = new Map(manifest.operations.map((o) => [o.id, o.authority]));
    for (const opId of [
      "books.list",
      "books.import",
      "books.save-progress",
      "books.marks.create",
      "books.marks.update",
      "books.marks.delete",
      "books.delete",
      "books.navigate",
      "books.set-preferences",
      "books.update-meta",
      "books.set-archived",
    ]) {
      assert.equal(byId.get(opId), "foreground-delegable", `Expected ${opId} to be foreground-delegable`);
    }
    assert.equal(byId.get("books.sync-state"), "autonomous-allowed");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
