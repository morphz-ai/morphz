import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  CHANNEL_ATTACH_REPLY_INTENT,
  MAX_OUTBOUND_ATTACHMENTS_PER_REPLY,
  channelDeliveryUncertainty,
  classifyOutboundReceiptState,
  computeChannelReceiptTimeoutMs,
  isAttachmentDeliveryErrorClass,
  unsafeChannelReplay,
} from "../packages/core/src/channel-delivery-policy.js";
import { deliveryErrorExplanation } from "../apps/web/src/channels/ChannelBrandIcon.js";
import {
  ChannelOutboundAttachmentManager,
  OutboundAttachmentError,
  assertSafeScopedPath,
  assertValidSendIntent,
  resolveApprovedOutboundAttachmentSource,
  resolveWechatOutboundTarget,
  sha256Hex,
  validateOutboundAttachmentBytes,
  type OutboundAttachmentTurnBinding,
  type VerifiedDispatchAttachments,
  type WechatAccountSnapshot,
} from "../packages/application/src/channel-outbound-attachments.js";

// Synthetic binary fixtures only — never touch personal files or real accounts.
const SYNTHETIC_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
  "utf8",
);
const SYNTHETIC_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);
const SYNTHETIC_JPG = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

type CapturedOutbound = {
  body: Record<string, unknown>;
  readAttachments: Array<{
    path: string;
    name: string;
    size: number;
    sha256: string;
    modeOctal: string;
    bytes: Buffer;
  }>;
};

type ReceiptEvent = {
  type: "delivery_receipt";
  delivery_id: string;
  channel: "wechat";
  external_account_id: string;
  status: "delivered" | "quarantined" | "retryable_failed";
  reason_class?: string;
  attempt?: number;
};

class LocalMockWechatGateway {
  readonly server: http.Server;
  readonly token = "synthetic-wx-token-0123456789abcdef";
  readonly outbounds: CapturedOutbound[] = [];
  private sseClients = new Set<http.ServerResponse>();
  private eventSeq = 1;
  url = "";

  nextMode:
    | "delivered"
    | "http_409"
    | "http_500"
    | "disconnect"
    | "no_receipt"
    | {
        status: "quarantined" | "retryable_failed";
        reason_class: string;
      } = "delivered";

  constructor() {
    this.server = http.createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${this.token}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && reqUrl.pathname === "/v1/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.flushHeaders();
        this.sseClients.add(res);
        req.on("close", () => this.sseClients.delete(res));
        return;
      }
      if (req.method === "POST" && reqUrl.pathname === "/v1/outbound/deliveries") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const body = JSON.parse(
          Buffer.concat(chunks).toString("utf8"),
        ) as Record<string, unknown>;

        const mode = this.nextMode;
        this.nextMode = "delivered";

        if (mode === "disconnect") {
          req.socket.destroy();
          return;
        }
        if (mode === "http_409") {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "account_not_running" }));
          return;
        }
        if (mode === "http_500") {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "internal_error" }));
          return;
        }

        // Simulate Morphlink reading every staged attachment path from disk.
        const rawAttachments = Array.isArray(body.attachments)
          ? (body.attachments as string[])
          : [];
        const readAttachments: CapturedOutbound["readAttachments"] = [];
        for (const filePath of rawAttachments) {
          const st = lstatSync(filePath);
          assert.equal(st.isSymbolicLink(), false);
          assert.equal(st.isFile(), true);
          const bytes = readFileSync(filePath);
          readAttachments.push({
            path: filePath,
            name: basename(filePath),
            size: bytes.byteLength,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            modeOctal: (st.mode & 0o777).toString(8),
            bytes,
          });
        }
        this.outbounds.push({ body, readAttachments });

        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            accepted: true,
            delivery_id: String(body.delivery_id),
          }),
        );

        if (mode === "no_receipt") {
          return;
        }

        const receipt: ReceiptEvent =
          mode === "delivered"
            ? {
                type: "delivery_receipt",
                delivery_id: String(body.delivery_id),
                channel: "wechat",
                external_account_id: String(body.external_account_id),
                status: "delivered",
                attempt: Number(body.attempt ?? 0),
              }
            : {
                type: "delivery_receipt",
                delivery_id: String(body.delivery_id),
                channel: "wechat",
                external_account_id: String(body.external_account_id),
                status: mode.status,
                reason_class: mode.reason_class,
                attempt: Number(body.attempt ?? 0),
              };
        setTimeout(() => this.emitReceipt(receipt), 15);
        return;
      }

      res.writeHead(404).end();
    });
  }

  emitReceipt(event: ReceiptEvent): void {
    const id = this.eventSeq++;
    const frame = `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of this.sseClients) {
      client.write(frame);
    }
  }

  async start(): Promise<void> {
    await new Promise<void>((resolveListen, rejectListen) => {
      this.server.once("error", rejectListen);
      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server.address();
        assert.ok(addr && typeof addr !== "string");
        this.url = `http://127.0.0.1:${addr.port}`;
        resolveListen();
      });
    });
  }

  async close(): Promise<void> {
    for (const client of this.sseClients) {
      client.end();
    }
    this.sseClients.clear();
    await new Promise<void>((resolveClose) =>
      this.server.close(() => resolveClose()),
    );
  }
}

class LocalWechatDeliveryHarness {
  readonly manager: ChannelOutboundAttachmentManager;
  readonly ledger = new Map<
    string,
    {
      deliveryId: string;
      accountId: string;
      conversationId: string;
      peerId: string;
      text: string;
      hasAttachments: boolean;
      state: "pending" | "delivered" | "quarantined" | "failed";
      errorClass: string | null;
      attemptCount: number;
    }
  >();
  readonly receipts: Array<{
    deliveryId: string;
    state: string;
    errorClass: string | null;
  }> = [];
  private sseReq: http.ClientRequest | null = null;
  private receiptTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly gateway: LocalMockWechatGateway,
    stagingRoot: string,
    private readonly receiptTimeoutMs = 400,
    ticketTtlMs = 30_000,
  ) {
    this.manager = new ChannelOutboundAttachmentManager({
      stagingRoot,
      ticketTtlMs,
    });
  }

  async connectSse(): Promise<void> {
    const url = new URL("/v1/events", this.gateway.url);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: "GET",
          headers: {
            Authorization: `Bearer ${this.gateway.token}`,
            Accept: "text/event-stream",
          },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          resolveOpen();
          res.setEncoding("utf8");
          let buf = "";
          res.on("data", (chunk: string) => {
            buf += chunk;
            let split = buf.indexOf("\n\n");
            while (split !== -1) {
              const raw = buf.slice(0, split);
              buf = buf.slice(split + 2);
              const dataLine = raw
                .split("\n")
                .find((l) => l.startsWith("data:"));
              if (dataLine) {
                const evt = JSON.parse(dataLine.slice(5).trim()) as ReceiptEvent;
                void this.handleReceipt(evt);
              }
              split = buf.indexOf("\n\n");
            }
          });
        },
      );
      req.once("error", rejectOpen);
      req.end();
      this.sseReq = req;
    });
  }

  private async handleReceipt(evt: ReceiptEvent): Promise<void> {
    const row = this.ledger.get(evt.delivery_id);
    if (!row || row.state === "delivered" || row.state === "quarantined") return;
    const timer = this.receiptTimers.get(evt.delivery_id);
    if (timer) {
      clearTimeout(timer);
      this.receiptTimers.delete(evt.delivery_id);
    }
    const nextState = classifyOutboundReceiptState(
      evt.status,
      evt.reason_class ?? null,
    );
    if (nextState === "delivered" || nextState === "quarantined") {
      await this.manager.cleanupDelivery(evt.delivery_id);
    }
    row.state = nextState;
    row.errorClass = evt.reason_class ?? null;
    if (nextState === "failed") row.attemptCount += 1;
    this.receipts.push({
      deliveryId: row.deliveryId,
      state: row.state,
      errorClass: row.errorClass,
    });
  }

  private async postOutbound(
    payload: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const url = new URL("/v1/outbound/deliveries", this.gateway.url);
    const json = Buffer.from(JSON.stringify(payload), "utf8");
    return new Promise((resolveReq, rejectReq) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.gateway.token}`,
            "Content-Type": "application/json",
            "Content-Length": json.byteLength,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) =>
            chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
          );
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            resolveReq({
              status: res.statusCode ?? 500,
              body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
            });
          });
        },
      );
      req.once("error", rejectReq);
      req.end(json);
    });
  }

  async sendFinalReply(params: {
    tenantId: string;
    accountId: string;
    externalAccountId: string;
    conversationId: string;
    peerId: string;
    principalId: string;
    inputId: string;
    kind: "reply" | "error";
    text: string;
    replyToMessageId?: string;
  }): Promise<{ deliveryId: string | null; skipped: boolean }> {
    if (params.kind === "error") {
      await this.manager.releaseTurn(params.inputId);
      if (!params.text.trim()) return { deliveryId: null, skipped: true };
    }
    const hasText = params.text.trim().length > 0;
    const hasStaged =
      params.kind === "reply" && this.manager.hasStagedForTurn(params.inputId);
    if (!hasText && !hasStaged) {
      return { deliveryId: null, skipped: true };
    }

    const deliveryId = `deliv_v2_${randomUUID().slice(0, 12)}`;
    const row = {
      deliveryId,
      accountId: params.accountId,
      conversationId: params.conversationId,
      peerId: params.peerId,
      text: params.text,
      hasAttachments: false,
      state: "pending" as "pending" | "delivered" | "quarantined" | "failed",
      errorClass: null as string | null,
      attemptCount: 0,
    };
    this.ledger.set(deliveryId, row);

    if (hasStaged) {
      try {
        const claimed = await this.manager.claimForDelivery(
          {
            tenantId: params.tenantId,
            accountId: params.accountId,
            channel: "wechat",
            conversationId: params.conversationId,
            peerId: params.peerId,
            principalId: params.principalId,
            inputId: params.inputId,
          },
          deliveryId,
        );
        row.hasAttachments = Boolean(claimed);
      } catch {
        row.state = "quarantined";
        row.errorClass = "attachment-binding-mismatch";
        this.receipts.push({
          deliveryId,
          state: row.state,
          errorClass: row.errorClass,
        });
        return { deliveryId, skipped: false };
      }
    }

    await this.dispatch(params.tenantId, params.externalAccountId, deliveryId, params.kind === "error" ? "error_notice" : "final_reply", params.replyToMessageId);
    return { deliveryId, skipped: false };
  }

  async retryDelivery(
    tenantId: string,
    externalAccountId: string,
    deliveryId: string,
  ): Promise<void> {
    const row = this.ledger.get(deliveryId);
    assert.ok(row, "delivery exists");
    const uncertainty = channelDeliveryUncertainty(row, "wechat");
    if (uncertainty) {
      throw new OutboundAttachmentError("conflict", uncertainty);
    }
    if (
      (row.hasAttachments || row.errorClass?.includes(":with-attachments")) &&
      !this.manager.hasClaimedDelivery(deliveryId)
    ) {
      throw new OutboundAttachmentError(
        "conflict",
        "原微信回复包含的暂存附件已过期或已清理，无法重推，请让智能体重新发送。",
      );
    }
    row.state = "pending";
    await this.dispatch(tenantId, externalAccountId, deliveryId, "final_reply");
  }

  private async dispatch(
    tenantId: string,
    externalAccountId: string,
    deliveryId: string,
    mode: "final_reply" | "error_notice",
    replyToMessageId?: string,
  ): Promise<void> {
    const row = this.ledger.get(deliveryId)!;
    let verified: VerifiedDispatchAttachments | null = null;
    if (row.hasAttachments) {
      try {
        verified = await this.manager.verifyStagedForDispatch(deliveryId, {
          tenantId,
          accountId: row.accountId,
          channel: "wechat",
          conversationId: row.conversationId,
          peerId: row.peerId,
        });
      } catch {
        row.state = "quarantined";
        row.errorClass = "attachment-integrity-failed";
        this.receipts.push({
          deliveryId,
          state: row.state,
          errorClass: row.errorClass,
        });
        return;
      }
      if (!verified) {
        row.state = "quarantined";
        row.errorClass = "attachment-staging-missing";
        return;
      }
    }

    const waitMs = computeChannelReceiptTimeoutMs(
      "wechat",
      row.text,
      verified ? { count: verified.count, totalBytes: verified.totalBytes } : undefined,
      this.receiptTimeoutMs,
    );
    const timer = setTimeout(() => {
      this.receiptTimers.delete(deliveryId);
      if (row.state === "pending") {
        void this.manager.cleanupDelivery(deliveryId).then(() => {
          row.state = "quarantined";
          row.errorClass = "wechat-outcome-unknown:timeout";
          this.receipts.push({
            deliveryId,
            state: row.state,
            errorClass: row.errorClass,
          });
        });
      }
    }, waitMs);
    timer.unref?.();
    this.receiptTimers.set(deliveryId, timer);

    try {
      const hasText = row.text.trim().length > 0;
      const resp = await this.postOutbound({
        delivery_id: deliveryId,
        attempt: row.attemptCount,
        channel: "wechat",
        external_account_id: externalAccountId,
        peer_id: row.peerId,
        chat_kind: "dm",
        mode,
        ...(hasText ? { text: row.text } : {}),
        ...(verified ? { attachments: verified.paths } : {}),
        ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      });
      if (resp.status === 409) {
        clearTimeout(timer);
        this.receiptTimers.delete(deliveryId);
        row.state = "failed";
        row.errorClass = verified
          ? "account_not_running:with-attachments"
          : "account_not_running";
        row.attemptCount += 1;
        this.receipts.push({
          deliveryId,
          state: row.state,
          errorClass: row.errorClass,
        });
        return;
      }
      if (resp.status !== 202 || resp.body.accepted !== true) {
        throw new Error(`HTTP ${resp.status}`);
      }
    } catch {
      clearTimeout(timer);
      this.receiptTimers.delete(deliveryId);
      row.state = "quarantined";
      row.errorClass = "wechat-outcome-unknown:dispatch";
      await this.manager.cleanupDelivery(deliveryId);
      this.receipts.push({
        deliveryId,
        state: row.state,
        errorClass: row.errorClass,
      });
    }
  }

  async close(): Promise<void> {
    for (const timer of this.receiptTimers.values()) clearTimeout(timer);
    this.receiptTimers.clear();
    this.sseReq?.destroy();
    await this.manager.dispose();
  }
}

async function waitFor(
  check: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(check(), "condition timed out");
}

function makeOwnerBinding(
  overrides: Partial<OutboundAttachmentTurnBinding> = {},
): OutboundAttachmentTurnBinding {
  return {
    tenantId: "tenant_local",
    accountId: "chacc_wx_1",
    channel: "wechat",
    conversationId: "conv_wx_owner",
    projectId: "proj_main",
    peerId: "wx_owner_peer@im.wechat",
    principalId: "principal_owner",
    actorActantId: "actant_owner",
    inputId: `chin_${randomUUID().slice(0, 12)}`,
    origin: "im",
    accountRole: "owner",
    ...overrides,
  };
}

test("1. 端到端交付：PDF（workspace/reader）、图文（PNG+正文）、纯附件与原文本回归，以及临时文件全生命周期清理", async () => {
  const root = makeTempDir("wx-out-e2e-");
  const stagingRoot = join(root, "outbound-staging");
  const gateway = new LocalMockWechatGateway();
  await gateway.start();
  const harness = new LocalWechatDeliveryHarness(gateway, stagingRoot);
  await harness.connectSse();

  try {
    // (A) PDF via workspace + text reply
    const bindingPdf = makeOwnerBinding();
    let assertSourceCalls = 0;
    const resolvedPdf = await resolveApprovedOutboundAttachmentSource(
      { kind: "workspace", path: "reports/q4.pdf", sha256: sha256Hex(SYNTHETIC_PDF) },
      {
        readWorkspaceFile: async (path, expected) => {
          assert.equal(path, "reports/q4.pdf");
          assert.equal(expected, sha256Hex(SYNTHETIC_PDF));
          return {
            name: "q4.pdf",
            bytes: SYNTHETIC_PDF,
            sha256: sha256Hex(SYNTHETIC_PDF),
            assertSource: async () => {
              assertSourceCalls += 1;
            },
          };
        },
      },
    );
    const stagedPdf = await harness.manager.stageForTurn(bindingPdf, {
      commandId: "cmd_pdf_1",
      ...resolvedPdf,
      explicitFilename: "季度报告.pdf",
    });
    assert.equal(assertSourceCalls, 1);
    assert.equal(stagedPdf.deduplicated, false);
    assert.equal(stagedPdf.attachment.name, "季度报告.pdf");
    assert.equal(stagedPdf.attachment.mime, "application/pdf");

    const pdfReply = await harness.sendFinalReply({
      tenantId: bindingPdf.tenantId,
      accountId: bindingPdf.accountId,
      externalAccountId: "wx_bot_1",
      conversationId: bindingPdf.conversationId,
      peerId: bindingPdf.peerId,
      principalId: bindingPdf.principalId,
      inputId: bindingPdf.inputId,
      kind: "reply",
      text: "这是本季度报告 PDF，请查收。",
      replyToMessageId: "turn_ctx_1",
    });
    await waitFor(
      () => harness.ledger.get(pdfReply.deliveryId!)?.state === "delivered",
    );
    assert.equal(gateway.outbounds.length, 1);
    assert.equal(gateway.outbounds[0]!.body.mode, "final_reply");
    assert.equal(gateway.outbounds[0]!.body.text, "这是本季度报告 PDF，请查收。");
    assert.equal(gateway.outbounds[0]!.body.reply_to_message_id, "turn_ctx_1");
    assert.equal(gateway.outbounds[0]!.readAttachments.length, 1);
    assert.equal(gateway.outbounds[0]!.readAttachments[0]!.name, "季度报告.pdf");
    assert.equal(
      gateway.outbounds[0]!.readAttachments[0]!.sha256,
      sha256Hex(SYNTHETIC_PDF),
    );
    assert.equal(gateway.outbounds[0]!.readAttachments[0]!.modeOctal, "600");
    // Staged temp file & turn dir cleaned up after terminal receipt.
    assert.equal(
      existsSync(gateway.outbounds[0]!.readAttachments[0]!.path),
      false,
    );
    assert.deepEqual(readdirSync(stagingRoot), []);

    // (B) Image + Text + Reader PDF in the SAME reply (multi-attachment ordering)
    const bindingImgText = makeOwnerBinding();
    const resolvedPng = await resolveApprovedOutboundAttachmentSource(
      { kind: "attachment", assetId: "asset_png_1" },
      {
        attachments: [
          { assetId: "asset_png_1", name: "chart.png", mime: "image/png" },
        ],
        readAcceptedAttachment: async (assetId) =>
          assetId === "asset_png_1"
            ? { mime: "image/png", bytes: SYNTHETIC_PNG }
            : null,
      },
    );
    const resolvedReader = await resolveApprovedOutboundAttachmentSource(
      { kind: "reader", artifactId: "book_content_1", revision: 2 },
      {
        readReaderPdf: async (artifactId, rev) => {
          assert.equal(artifactId, "book_content_1");
          assert.equal(rev, 2);
          return {
            title: "技术白皮书",
            revision: 2,
            byteLength: SYNTHETIC_PDF.byteLength,
            sha256: sha256Hex(SYNTHETIC_PDF),
            readAllBytes: async () => SYNTHETIC_PDF,
          };
        },
      },
    );
    await harness.manager.stageForTurn(bindingImgText, {
      commandId: "cmd_img_1",
      ...resolvedPng,
    });
    await harness.manager.stageForTurn(bindingImgText, {
      commandId: "cmd_reader_1",
      ...resolvedReader,
    });
    const imgTextReply = await harness.sendFinalReply({
      tenantId: bindingImgText.tenantId,
      accountId: bindingImgText.accountId,
      externalAccountId: "wx_bot_1",
      conversationId: bindingImgText.conversationId,
      peerId: bindingImgText.peerId,
      principalId: bindingImgText.principalId,
      inputId: bindingImgText.inputId,
      kind: "reply",
      text: "附上图表和原始 PDF。",
    });
    await waitFor(
      () => harness.ledger.get(imgTextReply.deliveryId!)?.state === "delivered",
    );
    const outB = gateway.outbounds[1]!;
    assert.equal(outB.body.text, "附上图表和原始 PDF。");
    assert.deepEqual(
      outB.readAttachments.map((a) => a.name),
      ["chart.png", "技术白皮书.pdf"],
    );
    assert.equal(outB.readAttachments[0]!.sha256, sha256Hex(SYNTHETIC_PNG));
    assert.equal(outB.readAttachments[1]!.sha256, sha256Hex(SYNTHETIC_PDF));
    assert.deepEqual(readdirSync(stagingRoot), []);

    // (C) Attachment-only reply (empty text / no_reply with staged document .md)
    const bindingAttachOnly = makeOwnerBinding();
    const resolvedDoc = await resolveApprovedOutboundAttachmentSource(
      { kind: "document", artifactId: "doc_1", revision: 3 },
      {
        readDocument: async () => ({
          title: "会议纪要",
          revision: 3,
          markdown: "# 会议纪要\n\n- 完成交付\n",
        }),
      },
    );
    await harness.manager.stageForTurn(bindingAttachOnly, {
      commandId: "cmd_doc_1",
      ...resolvedDoc,
    });
    const attachOnlyReply = await harness.sendFinalReply({
      tenantId: bindingAttachOnly.tenantId,
      accountId: bindingAttachOnly.accountId,
      externalAccountId: "wx_bot_1",
      conversationId: bindingAttachOnly.conversationId,
      peerId: bindingAttachOnly.peerId,
      principalId: bindingAttachOnly.principalId,
      inputId: bindingAttachOnly.inputId,
      kind: "reply",
      text: "   ",
    });
    await waitFor(
      () =>
        harness.ledger.get(attachOnlyReply.deliveryId!)?.state === "delivered",
    );
    const outC = gateway.outbounds[2]!;
    assert.equal("text" in outC.body, false, "纯附件回复不应发送空白 text");
    assert.equal(outC.readAttachments.length, 1);
    assert.equal(outC.readAttachments[0]!.name, "会议纪要.md");
    assert.deepEqual(readdirSync(stagingRoot), []);

    // Empty reply without staged attachments MUST be ignored (no empty outbound)
    const emptyNoAtt = await harness.sendFinalReply({
      tenantId: "tenant_local",
      accountId: "chacc_wx_1",
      externalAccountId: "wx_bot_1",
      conversationId: "conv_wx_owner",
      peerId: "wx_owner_peer@im.wechat",
      principalId: "principal_owner",
      inputId: "chin_empty_none",
      kind: "reply",
      text: "",
    });
    assert.equal(emptyNoAtt.skipped, true);
    assert.equal(gateway.outbounds.length, 3);

    // (D) Plain-text regression: file paths in assistant text MUST NEVER be auto-attached
    const bindingPlain = makeOwnerBinding();
    const fakePathText =
      "文件保存在 /etc/passwd 、~/Documents/secret.pdf 和 ./reports/q4.pdf，请知悉。";
    const plainReply = await harness.sendFinalReply({
      tenantId: bindingPlain.tenantId,
      accountId: bindingPlain.accountId,
      externalAccountId: "wx_bot_1",
      conversationId: bindingPlain.conversationId,
      peerId: bindingPlain.peerId,
      principalId: bindingPlain.principalId,
      inputId: bindingPlain.inputId,
      kind: "reply",
      text: fakePathText,
    });
    await waitFor(
      () => harness.ledger.get(plainReply.deliveryId!)?.state === "delivered",
    );
    const outD = gateway.outbounds[3]!;
    assert.equal(outD.body.text, fakePathText);
    assert.equal("attachments" in outD.body, false);
    assert.equal(outD.readAttachments.length, 0);
  } finally {
    await harness.close();
    await gateway.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("2. 主体、接收者、通道状态与发送意图鉴权校验（Owner + 共享成员严格隔离）", async () => {
  // Invalid send intent rejected
  assert.throws(
    () => assertValidSendIntent("send_to_arbitrary_peer"),
    (err: unknown) =>
      err instanceof OutboundAttachmentError && err.code === "forbidden",
  );
  assert.doesNotThrow(() => assertValidSendIntent(CHANNEL_ATTACH_REPLY_INTENT));

  const ownerWechat: WechatAccountSnapshot = {
    accountId: "chacc_wx_owner",
    channel: "wechat",
    projectId: "proj_1",
    conversationId: "conv_wx_owner",
    status: "online",
    autoReply: true,
    syncUiReplies: false,
    ownerPeerId: "owner_wx@im.wechat",
    ownerPrincipalId: "p_owner",
    accountRole: "owner",
  };
  const feishuAccount: WechatAccountSnapshot = {
    ...ownerWechat,
    accountId: "chacc_fs_1",
    channel: "feishu",
    conversationId: "conv_fs",
  };

  // Non-WeChat channel rejected
  await assert.rejects(
    () =>
      resolveWechatOutboundTarget(
        {
          tenantId: "t1",
          principalId: "p_owner",
          actorActantId: "a_owner",
          projectId: "proj_1",
          conversationId: "conv_fs",
          inputId: "chin_fs_1",
        },
        {
          findActiveAccountByConversation: async () => feishuAccount,
          getAccountById: async () => feishuAccount,
          findInboundDeliveryByInput: async () => null,
        },
      ),
    /不是微信/,
  );

  // Wrong principal attempting to send on Owner's WeChat channel rejected
  await assert.rejects(
    () =>
      resolveWechatOutboundTarget(
        {
          tenantId: "t1",
          principalId: "p_intruder",
          actorActantId: "a_intruder",
          projectId: "proj_1",
          conversationId: "conv_wx_owner",
          inputId: "chin_wx_1",
          channelOrigin: { channel: "wechat", accountId: "chacc_wx_owner" },
        },
        {
          findActiveAccountByConversation: async () => ownerWechat,
          getAccountById: async () => ownerWechat,
          findInboundDeliveryByInput: async () => ({
            externalMessageId: "m1",
            replyToMessageId: "r1",
            peerId: "owner_wx@im.wechat",
          }),
        },
      ),
    /无权代表/,
  );

  // Paused or autoReply=false or unclaimed rejected
  for (const mutated of [
    { ...ownerWechat, status: "paused" },
    { ...ownerWechat, autoReply: false },
    { ...ownerWechat, ownerPeerId: null },
  ]) {
    await assert.rejects(
      () =>
        resolveWechatOutboundTarget(
          {
            tenantId: "t1",
            principalId: "p_owner",
            actorActantId: "a_owner",
            projectId: "proj_1",
            conversationId: "conv_wx_owner",
            inputId: "chin_wx_2",
            channelOrigin: { channel: "wechat", accountId: "chacc_wx_owner" },
          },
          {
            findActiveAccountByConversation: async () => mutated,
            getAccountById: async () => mutated,
            findInboundDeliveryByInput: async () => null,
          },
        ),
      (err: unknown) =>
        err instanceof OutboundAttachmentError && err.code === "forbidden",
    );
  }

  // UI-origin message in WeChat thread requires syncUiReplies=true
  await assert.rejects(
    () =>
      resolveWechatOutboundTarget(
        {
          tenantId: "t1",
          principalId: "p_owner",
          actorActantId: "a_owner",
          projectId: "proj_1",
          conversationId: "conv_wx_owner",
          inputId: "ui_input_1",
        },
        {
          findActiveAccountByConversation: async () => ownerWechat,
          getAccountById: async () => ownerWechat,
          findInboundDeliveryByInput: async () => null,
        },
      ),
    /未开启端内回复同步/,
  );
  const uiAllowed = await resolveWechatOutboundTarget(
    {
      tenantId: "t1",
      principalId: "p_owner",
      actorActantId: "a_owner",
      projectId: "proj_1",
      conversationId: "conv_wx_owner",
      inputId: "ui_input_2",
    },
    {
      findActiveAccountByConversation: async () => ({
        ...ownerWechat,
        syncUiReplies: true,
      }),
      getAccountById: async () => ({ ...ownerWechat, syncUiReplies: true }),
      findInboundDeliveryByInput: async () => null,
    },
  );
  assert.equal(uiAllowed.origin, "morphz_ui");
  assert.equal(uiAllowed.peerId, "owner_wx@im.wechat");

  // Inbound peer mismatch rejected
  await assert.rejects(
    () =>
      resolveWechatOutboundTarget(
        {
          tenantId: "t1",
          principalId: "p_owner",
          actorActantId: "a_owner",
          projectId: "proj_1",
          conversationId: "conv_wx_owner",
          inputId: "chin_spoof",
          channelOrigin: { channel: "wechat", accountId: "chacc_wx_owner" },
        },
        {
          findActiveAccountByConversation: async () => ownerWechat,
          getAccountById: async () => ownerWechat,
          findInboundDeliveryByInput: async () => ({
            externalMessageId: "m2",
            replyToMessageId: "r2",
            peerId: "stranger@im.wechat",
          }),
        },
      ),
    /不一致/,
  );

  // Shared member: active member with valid WeChat peer binding succeeds; revoked/other principal fails
  const sharedBinding = await resolveWechatOutboundTarget(
    {
      tenantId: "t1",
      principalId: "p_shared_alice",
      actorActantId: "p_shared_alice",
      projectId: "proj_shared",
      conversationId: "conv_shared_alice",
      inputId: "chin_shared_1",
      channelOrigin: { channel: "wechat", accountId: "chacc_wx_owner" },
    },
    {
      findActiveAccountByConversation: async () => null,
      getAccountById: async () => ownerWechat,
      findInboundDeliveryByInput: async () => ({
        externalMessageId: "m_sh",
        replyToMessageId: "r_sh",
        peerId: "alice_wx@im.wechat",
      }),
      findSharedMemberByConversation: async () => ({
        memberId: "mem_alice",
        ownerPrincipalId: "p_owner",
        memberPrincipalId: "p_shared_alice",
        dialogueProjectId: "proj_shared",
        dialogueConversationId: "conv_shared_alice",
        status: "active",
      }),
      findChannelPeerBinding: async (_acc, peerId) =>
        peerId === "alice_wx@im.wechat"
          ? { conversationId: "conv_shared_alice", state: "active" }
          : null,
    },
  );
  assert.equal(sharedBinding.peerId, "alice_wx@im.wechat");
  assert.equal(sharedBinding.accountRole, "shared_invitee");
  assert.equal(sharedBinding.memberId, "mem_alice");

  // Non-channel ordinary conversation rejected
  await assert.rejects(
    () =>
      resolveWechatOutboundTarget(
        {
          tenantId: "t1",
          principalId: "p_owner",
          actorActantId: "a_owner",
          projectId: "proj_1",
          conversationId: "conv_plain",
          inputId: "inp_plain",
        },
        {
          findActiveAccountByConversation: async () => null,
          getAccountById: async () => null,
          findInboundDeliveryByInput: async () => null,
          findSharedMemberByConversation: async () => null,
        },
      ),
    /未绑定微信通道/,
  );
});

test("3. 路径逃逸、越权目录/附件、版本错配、伪装文件、大小超限、TOCTOU 与符号链接替换防御", async () => {
  const root = makeTempDir("wx-out-sec-");
  const stagingRoot = join(root, "outbound-staging");
  const manager = new ChannelOutboundAttachmentManager({ stagingRoot });

  try {
    // Path traversal & home-dir escape checks
    for (const badPath of [
      "../secret.pdf",
      "sub/../../etc/passwd",
      "~/private.pdf",
      "bad\0name.pdf",
      "",
    ]) {
      assert.throws(
        () => assertSafeScopedPath(badPath),
        OutboundAttachmentError,
      );
    }
    // Directory grant escape check
    assert.throws(
      () => assertSafeScopedPath("/etc/passwd", "/tmp/granted-dir"),
      /超出本次输入的授权目录范围/,
    );
    await assert.rejects(
      () =>
        resolveApprovedOutboundAttachmentSource(
          { kind: "directory", grantId: "grant_missing", path: "a.pdf" },
          { directories: [{ grantId: "grant_ok", path: "/tmp/granted" }] },
        ),
      /未授权访问此目录/,
    );

    // Attachment not belonging to immutable input rejected
    await assert.rejects(
      () =>
        resolveApprovedOutboundAttachmentSource(
          { kind: "attachment", assetId: "other_turn_asset" },
          {
            attachments: [
              { assetId: "my_asset", name: "ok.png", mime: "image/png" },
            ],
            readAcceptedAttachment: async () => ({
              mime: "image/png",
              bytes: SYNTHETIC_PNG,
            }),
          },
        ),
      /不属于本次已提交的输入/,
    );

    // Document revision mismatch rejected
    await assert.rejects(
      () =>
        resolveApprovedOutboundAttachmentSource(
          { kind: "document", artifactId: "doc_1", revision: 5 },
          {
            readDocument: async () => ({
              title: "合同",
              revision: 4,
              markdown: "# v4",
            }),
          },
        ),
      /版本与请求版本不一致/,
    );

    // Spoofed PDF / PNG header, empty file, oversized image (>6MB), wrong sha256, bad explicit filename
    const binding = makeOwnerBinding();
    await assert.rejects(
      () =>
        manager.stageForTurn(binding, {
          commandId: "cmd_spoof_pdf",
          sourceKind: "workspace",
          sourceRef: "fake.pdf",
          name: "fake.pdf",
          bytes: Buffer.from("NOT A REAL PDF"),
        }),
      /PDF 文件头无效/,
    );
    await assert.rejects(
      () =>
        manager.stageForTurn(binding, {
          commandId: "cmd_spoof_png",
          sourceKind: "workspace",
          sourceRef: "fake.png",
          name: "fake.png",
          bytes: SYNTHETIC_JPG,
        }),
      /PNG 图片文件头无效/,
    );
    await assert.rejects(
      () =>
        manager.stageForTurn(binding, {
          commandId: "cmd_empty",
          sourceKind: "workspace",
          sourceRef: "empty.txt",
          name: "empty.txt",
          bytes: Buffer.alloc(0),
        }),
      /空文件/,
    );
    await assert.rejects(
      () =>
        manager.stageForTurn(binding, {
          commandId: "cmd_huge_img",
          sourceKind: "workspace",
          sourceRef: "big.png",
          name: "big.png",
          bytes: Buffer.concat([SYNTHETIC_PNG, Buffer.alloc(6 * 1024 * 1024)]),
        }),
      /图片不能超过 6 MB/,
    );
    await assert.rejects(
      () =>
        manager.stageForTurn(binding, {
          commandId: "cmd_bad_hash",
          sourceKind: "workspace",
          sourceRef: "q.pdf",
          name: "q.pdf",
          bytes: SYNTHETIC_PDF,
          expectedSha256: "0".repeat(64),
        }),
      /摘要不匹配/,
    );
    await assert.rejects(
      () =>
        manager.stageForTurn(binding, {
          commandId: "cmd_bad_name",
          sourceKind: "document",
          sourceRef: "doc@r1",
          name: "doc.md",
          requiredExtension: ".md",
          explicitFilename: "../escape.md",
          bytes: Buffer.from("# hi"),
        }),
      /安全/,
    );
    await assert.rejects(
      () =>
        manager.stageForTurn(binding, {
          commandId: "cmd_wrong_ext",
          sourceKind: "document",
          sourceRef: "doc@r1",
          name: "doc.md",
          requiredExtension: ".md",
          explicitFilename: "spoof.pdf",
          bytes: Buffer.from("# hi"),
        }),
      /扩展名.*不一致/,
    );

    // TOCTOU source swap detected by assertSource() — MUST roll back staged dir with 0 leaks
    const toctouBinding = makeOwnerBinding();
    await assert.rejects(
      () =>
        manager.stageForTurn(toctouBinding, {
          commandId: "cmd_toctou",
          sourceKind: "workspace",
          sourceRef: "report.pdf",
          name: "report.pdf",
          bytes: SYNTHETIC_PDF,
          assertSource: async () => {
            throw new OutboundAttachmentError(
              "conflict",
              "源文件在读取后已被替换",
            );
          },
        }),
      /已被替换/,
    );
    assert.equal(manager.hasStagedForTurn(toctouBinding.inputId), false);
    assert.deepEqual(readdirSync(stagingRoot), []);

    // Tampered staged file on disk BEFORE dispatch MUST fail closed and clean up
    const tamperBinding = makeOwnerBinding();
    await manager.stageForTurn(tamperBinding, {
      commandId: "cmd_tamper",
      sourceKind: "workspace",
      sourceRef: "a.pdf",
      name: "a.pdf",
      bytes: SYNTHETIC_PDF,
    });
    const claimedTamper = await manager.claimForDelivery(
      tamperBinding,
      "deliv_tamper",
    );
    assert.ok(claimedTamper);
    const turnDirName = readdirSync(stagingRoot)[0]!;
    const stagedFile = join(stagingRoot, turnDirName, "01", "a.pdf");
    chmodSync(stagedFile, 0o600);
    writeFileSync(stagedFile, Buffer.from("%PDF-1.4\nTAMPERED_CONTENT_BYTES!\n"));
    await assert.rejects(
      () =>
        manager.verifyStagedForDispatch("deliv_tamper", {
          tenantId: tamperBinding.tenantId,
          accountId: tamperBinding.accountId,
          channel: "wechat",
          conversationId: tamperBinding.conversationId,
          peerId: tamperBinding.peerId,
        }),
      /大小发生变化|摘要校验失败|被替换/,
    );
    assert.deepEqual(readdirSync(stagingRoot), []);

    // Symlink swap attack on staged file BEFORE dispatch MUST fail closed and clean up
    const symBinding = makeOwnerBinding();
    await manager.stageForTurn(symBinding, {
      commandId: "cmd_sym",
      sourceKind: "workspace",
      sourceRef: "b.pdf",
      name: "b.pdf",
      bytes: SYNTHETIC_PDF,
    });
    await manager.claimForDelivery(symBinding, "deliv_sym");
    const symTurnDir = readdirSync(stagingRoot)[0]!;
    const symStagedFile = join(stagingRoot, symTurnDir, "01", "b.pdf");
    const externalSecret = join(root, "outside-secret.pdf");
    writeFileSync(externalSecret, SYNTHETIC_PDF);
    unlinkSync(symStagedFile);
    symlinkSync(externalSecret, symStagedFile);
    await assert.rejects(
      () =>
        manager.verifyStagedForDispatch("deliv_sym", {
          tenantId: symBinding.tenantId,
          accountId: symBinding.accountId,
          channel: "wechat",
          conversationId: symBinding.conversationId,
          peerId: symBinding.peerId,
        }),
      /符号链接替换/,
    );
    assert.deepEqual(readdirSync(stagingRoot), []);
  } finally {
    await manager.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("4. 同轮票据幂等、并发安全、跨轮/跨接收者拦截、错误释放、TTL 与启动孤儿清扫", async () => {
  const root = makeTempDir("wx-out-ticket-");
  const stagingRoot = join(root, "outbound-staging");
  mkdirSync(join(stagingRoot, "turn_orphan_from_crash"), { recursive: true });
  writeFileSync(
    join(stagingRoot, "turn_orphan_from_crash", "stale.pdf"),
    SYNTHETIC_PDF,
  );

  const manager = new ChannelOutboundAttachmentManager({
    stagingRoot,
    ticketTtlMs: 5_000,
  });

  try {
    // Startup orphan sweep removes stale turn_* dirs from crashed processes
    const swept = await manager.sweepOrphanedOnStart();
    assert.equal(swept, 1);
    assert.deepEqual(readdirSync(stagingRoot), []);

    // Concurrent staging on the same turn serializes cleanly without overwriting
    const turnA = makeOwnerBinding({ inputId: "chin_turn_A" });
    const [r1, r2] = await Promise.all([
      manager.stageForTurn(turnA, {
        commandId: "cmd_c1",
        sourceKind: "workspace",
        sourceRef: "1.pdf",
        name: "1.pdf",
        bytes: SYNTHETIC_PDF,
      }),
      manager.stageForTurn(turnA, {
        commandId: "cmd_c2",
        sourceKind: "workspace",
        sourceRef: "2.png",
        name: "2.png",
        bytes: SYNTHETIC_PNG,
      }),
    ]);
    assert.equal(r1.ticketId, r2.ticketId);
    assert.equal(manager.peekTurn(turnA.inputId)?.count, 2);

    // Same commandId & same source+digest deduplicate idempotently
    const dupCmd = await manager.stageForTurn(turnA, {
      commandId: "cmd_c1",
      sourceKind: "workspace",
      sourceRef: "1.pdf",
      name: "1.pdf",
      bytes: SYNTHETIC_PDF,
    });
    assert.equal(dupCmd.deduplicated, true);
    assert.equal(dupCmd.countInTurn, 2);

    const dupContent = await manager.stageForTurn(turnA, {
      commandId: "cmd_c1_other",
      sourceKind: "workspace",
      sourceRef: "1.pdf",
      name: "1.pdf",
      bytes: SYNTHETIC_PDF,
    });
    assert.equal(dupContent.deduplicated, true);
    assert.equal(dupContent.countInTurn, 2);

    // Claiming for wrong peerId rejects and purges ticket
    await assert.rejects(
      () =>
        manager.claimForDelivery(
          { ...turnA, peerId: "hijacked_peer@im.wechat" },
          "deliv_hijack",
        ),
      /不匹配/,
    );
    assert.equal(manager.hasStagedForTurn(turnA.inputId), false);
    assert.deepEqual(readdirSync(stagingRoot), []);

    // Per-reply attachment count cap (8 max)
    const turnCap = makeOwnerBinding({ inputId: "chin_turn_cap" });
    for (let i = 1; i <= MAX_OUTBOUND_ATTACHMENTS_PER_REPLY; i++) {
      await manager.stageForTurn(turnCap, {
        commandId: `cmd_cap_${i}`,
        sourceKind: "workspace",
        sourceRef: `note_${i}.txt`,
        name: `note_${i}.txt`,
        bytes: Buffer.from(`synthetic file #${i}`),
      });
    }
    await assert.rejects(
      () =>
        manager.stageForTurn(turnCap, {
          commandId: "cmd_cap_9",
          sourceKind: "workspace",
          sourceRef: "note_9.txt",
          name: "note_9.txt",
          bytes: Buffer.from("too many"),
        }),
      /最多附带 8 个/,
    );

    // Claim once, reject late append & ignore duplicate claim
    const claimed = await manager.claimForDelivery(turnCap, "deliv_cap_1");
    assert.equal(claimed?.count, 8);
    assert.equal(
      await manager.claimForDelivery(turnCap, "deliv_cap_2"),
      null,
    );
    await assert.rejects(
      () =>
        manager.stageForTurn(turnCap, {
          commandId: "cmd_late",
          sourceKind: "workspace",
          sourceRef: "late.txt",
          name: "late.txt",
          bytes: Buffer.from("late"),
        }),
      /已进入发送或终态/,
    );
    await manager.cleanupDelivery("deliv_cap_1");
    assert.deepEqual(readdirSync(stagingRoot), []);

    // TTL expiry automatically cleans up unconsumed turn staging dirs
    const ttlRoot = makeTempDir("wx-out-ticket-ttl-");
    const ttlStagingRoot = join(ttlRoot, "outbound-staging");
    const ttlManager = new ChannelOutboundAttachmentManager({
      stagingRoot: ttlStagingRoot,
      ticketTtlMs: 120,
    });
    try {
      const turnTtl = makeOwnerBinding({ inputId: "chin_turn_ttl" });
      await ttlManager.stageForTurn(turnTtl, {
        commandId: "cmd_ttl",
        sourceKind: "workspace",
        sourceRef: "ttl.pdf",
        name: "ttl.pdf",
        bytes: SYNTHETIC_PDF,
      });
      assert.equal(readdirSync(ttlStagingRoot).length, 1);
      await waitFor(() => readdirSync(ttlStagingRoot).length === 0, 1000);
      assert.equal(ttlManager.hasStagedForTurn(turnTtl.inputId), false);
    } finally {
      await ttlManager.dispose();
      rmSync(ttlRoot, { recursive: true, force: true });
    }
  } finally {
    await manager.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("5. 部分失败、未知状态（断连/超时）、错误通知释放与发送前 409 安全重推闭环", async () => {
  const root = makeTempDir("wx-out-faults-");
  const stagingRoot = join(root, "outbound-staging");
  const gateway = new LocalMockWechatGateway();
  await gateway.start();
  const harness = new LocalWechatDeliveryHarness(gateway, stagingRoot, 120);
  await harness.connectSse();

  try {
    // (A) Partial attachment failure (even if gateway labels retryable_failed):
    // MUST become quarantined, block replay, explain accurately, and clean up temp files.
    const bPartial = makeOwnerBinding();
    await harness.manager.stageForTurn(bPartial, {
      commandId: "cmd_p1",
      sourceKind: "workspace",
      sourceRef: "1.pdf",
      name: "1.pdf",
      bytes: SYNTHETIC_PDF,
    });
    await harness.manager.stageForTurn(bPartial, {
      commandId: "cmd_p2",
      sourceKind: "workspace",
      sourceRef: "2.png",
      name: "2.png",
      bytes: SYNTHETIC_PNG,
    });
    gateway.nextMode = {
      status: "retryable_failed",
      reason_class: "wechat-attachment-partial:attachment=2/2",
    };
    const partialRes = await harness.sendFinalReply({
      tenantId: bPartial.tenantId,
      accountId: bPartial.accountId,
      externalAccountId: "wx_bot_1",
      conversationId: bPartial.conversationId,
      peerId: bPartial.peerId,
      principalId: bPartial.principalId,
      inputId: bPartial.inputId,
      kind: "reply",
      text: "两个文件一起发你",
    });
    await waitFor(
      () =>
        harness.ledger.get(partialRes.deliveryId!)?.state === "quarantined",
    );
    const partialRow = harness.ledger.get(partialRes.deliveryId!)!;
    assert.equal(unsafeChannelReplay(partialRow), true);
    const msg = channelDeliveryUncertainty(partialRow, "wechat");
    assert.ok(msg && msg.includes("已确认前 1 个附件") && msg.includes("未重复发送"));
    await assert.rejects(
      () => harness.retryDelivery(bPartial.tenantId, "wx_bot_1", partialRes.deliveryId!),
      /未重复发送/,
    );
    assert.deepEqual(readdirSync(stagingRoot), []);

    // Text already sent, first attachment failed -> ALSO unsafe to replay!
    assert.equal(
      unsafeChannelReplay({
        state: "failed",
        errorClass: "wechat-attachment-failed:text-sent:attachment=1/2",
      }),
      true,
    );
    const textSentMsg = channelDeliveryUncertainty(
      {
        state: "quarantined",
        errorClass: "wechat-attachment-failed:text-sent:attachment=1/2",
      },
      "wechat",
    );
    assert.ok(textSentMsg && textSentMsg.includes("已发出回复正文"));

    // (B) Unknown dispatch outcome (socket disconnect) -> quarantined, no false delivered, no replay, cleaned
    const bDisconnect = makeOwnerBinding();
    await harness.manager.stageForTurn(bDisconnect, {
      commandId: "cmd_disc",
      sourceKind: "workspace",
      sourceRef: "d.pdf",
      name: "d.pdf",
      bytes: SYNTHETIC_PDF,
    });
    gateway.nextMode = "disconnect";
    const discRes = await harness.sendFinalReply({
      tenantId: bDisconnect.tenantId,
      accountId: bDisconnect.accountId,
      externalAccountId: "wx_bot_1",
      conversationId: bDisconnect.conversationId,
      peerId: bDisconnect.peerId,
      principalId: bDisconnect.principalId,
      inputId: bDisconnect.inputId,
      kind: "reply",
      text: "发一份 PDF",
    });
    const discRow = harness.ledger.get(discRes.deliveryId!)!;
    assert.equal(discRow.state, "quarantined");
    assert.equal(discRow.errorClass, "wechat-outcome-unknown:dispatch");
    await assert.rejects(
      () => harness.retryDelivery(bDisconnect.tenantId, "wx_bot_1", discRes.deliveryId!),
      /发送结果未知/,
    );
    assert.deepEqual(readdirSync(stagingRoot), []);

    // (C) Unknown receipt outcome (timeout without SSE receipt) -> quarantined, cleaned, no replay
    const bTimeout = makeOwnerBinding();
    await harness.manager.stageForTurn(bTimeout, {
      commandId: "cmd_to",
      sourceKind: "workspace",
      sourceRef: "t.pdf",
      name: "t.pdf",
      bytes: SYNTHETIC_PDF,
    });
    gateway.nextMode = "no_receipt";
    const toRes = await harness.sendFinalReply({
      tenantId: bTimeout.tenantId,
      accountId: bTimeout.accountId,
      externalAccountId: "wx_bot_1",
      conversationId: bTimeout.conversationId,
      peerId: bTimeout.peerId,
      principalId: bTimeout.principalId,
      inputId: bTimeout.inputId,
      kind: "reply",
      text: "",
    });
    await waitFor(
      () => harness.ledger.get(toRes.deliveryId!)?.state === "quarantined",
    );
    assert.equal(
      harness.ledger.get(toRes.deliveryId!)?.errorClass,
      "wechat-outcome-unknown:timeout",
    );
    assert.deepEqual(readdirSync(stagingRoot), []);

    // (D) Error notice on same turn MUST NOT attach staged files and MUST release temp dir
    const bErr = makeOwnerBinding();
    await harness.manager.stageForTurn(bErr, {
      commandId: "cmd_err_rel",
      sourceKind: "workspace",
      sourceRef: "err.pdf",
      name: "err.pdf",
      bytes: SYNTHETIC_PDF,
    });
    const beforeCount = gateway.outbounds.length;
    const errRes = await harness.sendFinalReply({
      tenantId: bErr.tenantId,
      accountId: bErr.accountId,
      externalAccountId: "wx_bot_1",
      conversationId: bErr.conversationId,
      peerId: bErr.peerId,
      principalId: bErr.principalId,
      inputId: bErr.inputId,
      kind: "error",
      text: "执行遇到异常，请稍后重试。",
    });
    await waitFor(
      () => harness.ledger.get(errRes.deliveryId!)?.state === "delivered",
    );
    const errOutbound = gateway.outbounds[beforeCount]!;
    assert.equal(errOutbound.body.mode, "error_notice");
    assert.equal("attachments" in errOutbound.body, false);
    assert.deepEqual(readdirSync(stagingRoot), []);

    // (E) Pre-send HTTP 409 (account_not_running) -> failed (safe retry) -> manual retry ships WITH attachments!
    const bRetry = makeOwnerBinding();
    await harness.manager.stageForTurn(bRetry, {
      commandId: "cmd_retry_409",
      sourceKind: "workspace",
      sourceRef: "retry.pdf",
      name: "retry.pdf",
      bytes: SYNTHETIC_PDF,
    });
    gateway.nextMode = "http_409";
    const retryRes = await harness.sendFinalReply({
      tenantId: bRetry.tenantId,
      accountId: bRetry.accountId,
      externalAccountId: "wx_bot_1",
      conversationId: bRetry.conversationId,
      peerId: bRetry.peerId,
      principalId: bRetry.principalId,
      inputId: bRetry.inputId,
      kind: "reply",
      text: "请查收重试后的 PDF",
    });
    const failedRow = harness.ledger.get(retryRes.deliveryId!)!;
    assert.equal(failedRow.state, "failed");
    assert.equal(failedRow.errorClass, "account_not_running:with-attachments");
    assert.equal(unsafeChannelReplay(failedRow), false);
    // Staging file retained for safe pre-send retry
    assert.equal(readdirSync(stagingRoot).length, 1);

    gateway.nextMode = "delivered";
    const beforeRetryCount = gateway.outbounds.length;
    await harness.retryDelivery(bRetry.tenantId, "wx_bot_1", retryRes.deliveryId!);
    await waitFor(
      () => harness.ledger.get(retryRes.deliveryId!)?.state === "delivered",
    );
    const retriedOut = gateway.outbounds[beforeRetryCount]!;
    assert.equal(retriedOut.body.text, "请查收重试后的 PDF");
    assert.equal(retriedOut.readAttachments.length, 1);
    assert.equal(retriedOut.readAttachments[0]!.name, "retry.pdf");
    assert.deepEqual(readdirSync(stagingRoot), []);
  } finally {
    await harness.close();
    await gateway.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("6. 契约与接线自检：工具注册、入口连线、回执超时扩展与 16KB 描述上限守卫", () => {
  const repoRoot = join(import.meta.dirname, "..");
  const read = (rel: string) => readFileSync(join(repoRoot, rel), "utf8");

  const opsSrc = read("packages/application/src/application-operations.ts");
  assert.match(opsSrc, /"channels\.attach-reply"/);
  assert.match(opsSrc, /channelAttachReplyRequestSchema/);

  const agentToolsSrc = read("packages/application/src/agent-tools.ts");
  assert.match(agentToolsSrc, /"channels\.attach-reply"/);
  assert.match(agentToolsSrc, /supportsChannelOutboundAttachments/);
  assert.match(agentToolsSrc, /channelOutboundAttachments/);

  const platformAgentSrc = read("packages/application/src/platform-agent-tools.ts");
  assert.match(platformAgentSrc, /action === "channel-attach-reply"/);
  assert.match(platformAgentSrc, /assertForegroundInput/);
  assert.match(platformAgentSrc, /identity\.collaborator/);
  assert.match(platformAgentSrc, /resolveApprovedOutboundAttachmentSource/);

  const routerSrc = read("packages/application/src/channel-router.ts");
  assert.match(routerSrc, /outboundAttachmentBridge\(\)/);
  assert.match(routerSrc, /verifyStagedForDispatch/);
  assert.match(routerSrc, /attachments: verifiedAttachments\.paths/);
  assert.match(routerSrc, /sweepOrphanedOnStart/);

  const desktopSrc = read("apps/desktop/application-host.ts");
  assert.equal(
    (desktopSrc.match(/outboundAttachmentBridge\(\)/g) ?? []).length,
    2,
  );
  const serviceSrc = read("apps/service/src/main.ts");
  assert.match(serviceSrc, /outboundAttachmentBridge\(\)/);

  // Verify timeout budget scales upward with attachments
  const textOnlyTimeout = computeChannelReceiptTimeoutMs("wechat", "hello");
  const withTwoPdfs = computeChannelReceiptTimeoutMs("wechat", "hello", {
    count: 2,
    totalBytes: 12 * 1024 * 1024,
  });
  assert.ok(withTwoPdfs > textOnlyTimeout);
});

test("7. 边界极限：40MB 总量配额、目录授权合法读、同轮重名隔离、长中文名/保留名/WebP 校验、过期拒降级与 HTTP 400/500 语义", async () => {
  const root = makeTempDir("wx-out-edge-");
  const stagingRoot = join(root, "outbound-staging");
  const grantedDir = join(root, "granted-docs");
  mkdirSync(grantedDir, { recursive: true });
  const gateway = new LocalMockWechatGateway();
  await gateway.start();
  const harness = new LocalWechatDeliveryHarness(gateway, stagingRoot, 150, 120);
  await harness.connectSse();

  try {
    // (A) Valid directory source + WebP magic bytes + long Chinese filename + Windows reserved name
    const validWebp = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.alloc(4),
      Buffer.from("WEBP", "ascii"),
      Buffer.from("VP8 "),
    ]);
    const dirResolved = await resolveApprovedOutboundAttachmentSource(
      { kind: "directory", grantId: "grant_1", path: "nested/diagram.webp" },
      {
        directories: [{ grantId: "grant_1", path: grantedDir }],
        readWorkspaceFile: async (path, _sha, writeRoot) => {
          assert.equal(path, "nested/diagram.webp");
          assert.equal(writeRoot, grantedDir);
          return {
            name: "diagram.webp",
            bytes: validWebp,
            sha256: sha256Hex(validWebp),
            assertSource: async () => {},
          };
        },
      },
    );
    const bNames = makeOwnerBinding();
    const s1 = await harness.manager.stageForTurn(bNames, {
      commandId: "cmd_webp",
      ...dirResolved,
    });
    assert.equal(s1.attachment.mime, "image/webp");

    // Two different sources with the SAME filename "report.pdf" do not collide (each has its own seq subdir)
    const pdfV1 = Buffer.from("%PDF-1.4\n%version-1\n%%EOF\n");
    const pdfV2 = Buffer.from("%PDF-1.4\n%version-2\n%%EOF\n");
    const sSame1 = await harness.manager.stageForTurn(bNames, {
      commandId: "cmd_same_1",
      sourceKind: "workspace",
      sourceRef: "a/report.pdf",
      name: "report.pdf",
      bytes: pdfV1,
    });
    const sSame2 = await harness.manager.stageForTurn(bNames, {
      commandId: "cmd_same_2",
      sourceKind: "workspace",
      sourceRef: "b/report.pdf",
      name: "report.pdf",
      bytes: pdfV2,
    });
    assert.equal(sSame1.attachment.name, "report.pdf");
    assert.equal(sSame2.attachment.name, "report.pdf");
    assert.equal(sSame2.countInTurn, 3);

    // Long Chinese filename truncated within UTF-8 byte budget while preserving .md
    const longZh = "非常长的项目评审与方案对比文档标题".repeat(6) + ".md";
    const sLong = await harness.manager.stageForTurn(bNames, {
      commandId: "cmd_long_zh",
      sourceKind: "document",
      sourceRef: "doc_long@r1",
      name: longZh,
      requiredExtension: ".md",
      bytes: Buffer.from("# 内容"),
    });
    assert.ok(Buffer.byteLength(sLong.attachment.name, "utf8") <= 120);
    assert.ok(sLong.attachment.name.endsWith(".md"));

    // Windows reserved device name neutralized safely
    const sReserved = await harness.manager.stageForTurn(bNames, {
      commandId: "cmd_win_res",
      sourceKind: "workspace",
      sourceRef: "CON.txt",
      name: "CON.txt",
      bytes: Buffer.from("safe text"),
    });
    assert.ok(sReserved.attachment.name.startsWith("file_"));

    // Cleanup account purges all tickets belonging to that account without touching others
    const otherAccBinding = makeOwnerBinding({ accountId: "chacc_wx_other" });
    await harness.manager.stageForTurn(otherAccBinding, {
      commandId: "cmd_other_acc",
      sourceKind: "workspace",
      sourceRef: "keep.pdf",
      name: "keep.pdf",
      bytes: SYNTHETIC_PDF,
    });
    await harness.manager.cleanupAccount(bNames.accountId);
    assert.equal(harness.manager.hasStagedForTurn(bNames.inputId), false);
    assert.equal(harness.manager.hasStagedForTurn(otherAccBinding.inputId), true);
    await harness.manager.cleanupAccount(otherAccBinding.accountId);
    assert.deepEqual(readdirSync(stagingRoot), []);

    // (B) 40 MB per-turn total byte limit: 19MB + 19MB ok, +5MB rejected while keeping first 2 intact
    const bigManager = new ChannelOutboundAttachmentManager({
      stagingRoot,
      ticketTtlMs: 30_000,
    });
    try {
      const bQuota = makeOwnerBinding();
      const mkPdfOfSize = (size: number, tag: string) => {
        const buf = Buffer.alloc(size, 0x20);
        Buffer.from(`%PDF-1.4\n%${tag}\n`).copy(buf, 0);
        return buf;
      };
      const pdf19a = mkPdfOfSize(19 * 1024 * 1024, "A");
      const pdf19b = mkPdfOfSize(19 * 1024 * 1024, "B");
      const pdf5c = mkPdfOfSize(5 * 1024 * 1024, "C");
      await bigManager.stageForTurn(bQuota, {
        commandId: "cmd_19a",
        sourceKind: "workspace",
        sourceRef: "a.pdf",
        name: "a.pdf",
        bytes: pdf19a,
      });
      await bigManager.stageForTurn(bQuota, {
        commandId: "cmd_19b",
        sourceKind: "workspace",
        sourceRef: "b.pdf",
        name: "b.pdf",
        bytes: pdf19b,
      });
      await assert.rejects(
        () =>
          bigManager.stageForTurn(bQuota, {
            commandId: "cmd_5c",
            sourceKind: "workspace",
            sourceRef: "c.pdf",
            name: "c.pdf",
            bytes: pdf5c,
          }),
        /总大小不能超过 40 MB/,
      );
      assert.equal(bigManager.peekTurn(bQuota.inputId)?.count, 2);
    } finally {
      await bigManager.dispose();
    }
    assert.deepEqual(readdirSync(stagingRoot), []);

    // (C) Pre-send 409 whose staged attachments later expire by TTL MUST refuse retry
    // rather than silently downgrading to text-only!
    const bExpire = makeOwnerBinding();
    await harness.manager.stageForTurn(bExpire, {
      commandId: "cmd_exp_409",
      sourceKind: "workspace",
      sourceRef: "exp.pdf",
      name: "exp.pdf",
      bytes: SYNTHETIC_PDF,
    });
    gateway.nextMode = "http_409";
    const expRes = await harness.sendFinalReply({
      tenantId: bExpire.tenantId,
      accountId: bExpire.accountId,
      externalAccountId: "wx_bot_1",
      conversationId: bExpire.conversationId,
      peerId: bExpire.peerId,
      principalId: bExpire.principalId,
      inputId: bExpire.inputId,
      kind: "reply",
      text: "带附件的回复（绝不能降级成纯文本）",
    });
    assert.equal(harness.ledger.get(expRes.deliveryId!)?.state, "failed");
    assert.equal(
      harness.ledger.get(expRes.deliveryId!)?.errorClass,
      "account_not_running:with-attachments",
    );
    // Simulate process restart clearing in-memory cache (`hasAttachments=false` on reloaded row):
    // persisted `:with-attachments` marker in errorClass MUST STILL prevent text-only downgrade!
    harness.ledger.get(expRes.deliveryId!)!.hasAttachments = false;
    await waitFor(() => readdirSync(stagingRoot).length === 0, 1000);
    await assert.rejects(
      () => harness.retryDelivery(bExpire.tenantId, "wx_bot_1", expRes.deliveryId!),
      /暂存附件已过期或已清理/,
    );

    // (D) HTTP 500 during dispatch -> unknown outcome (quarantined), never retried, temp cleaned
    const b500 = makeOwnerBinding();
    await harness.manager.stageForTurn(b500, {
      commandId: "cmd_500",
      sourceKind: "workspace",
      sourceRef: "f500.pdf",
      name: "f500.pdf",
      bytes: SYNTHETIC_PDF,
    });
    gateway.nextMode = "http_500";
    const res500 = await harness.sendFinalReply({
      tenantId: b500.tenantId,
      accountId: b500.accountId,
      externalAccountId: "wx_bot_1",
      conversationId: b500.conversationId,
      peerId: b500.peerId,
      principalId: b500.principalId,
      inputId: b500.inputId,
      kind: "reply",
      text: "发送测试",
    });
    assert.equal(harness.ledger.get(res500.deliveryId!)?.state, "quarantined");
    assert.equal(
      harness.ledger.get(res500.deliveryId!)?.errorClass,
      "wechat-outcome-unknown:dispatch",
    );
    assert.deepEqual(readdirSync(stagingRoot), []);
  } finally {
    await harness.close();
    await gateway.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("8. MorphLink 媒体上传与发送阶段回执策略：区分预上传失败、正文后部分失败、孤立不确定发送与无降级重推", () => {
  // Pre-send media upload / CDN failures: nothing sent to WeChat yet, not uncertain replay,
  // but still recognized as attachment-bearing so Host never downgrades retry to text-only.
  for (const preSendReason of [
    "media-upload-url-missing",
    "media-upload-url-invalid",
    "media-upload-rejected:ilink=-1",
    "media-upload-rejected:ilink=-14",
    "media-upload-timeout",
    "media-cdn-rejected:http=403",
    "media-cdn-missing-param",
    "attachment-read-failed",
  ]) {
    assert.equal(isAttachmentDeliveryErrorClass(preSendReason), true, preSendReason);
    assert.equal(
      unsafeChannelReplay({ state: "quarantined", errorClass: preSendReason }),
      false,
      preSendReason,
    );
    assert.equal(
      channelDeliveryUncertainty(
        { state: "quarantined", errorClass: preSendReason },
        "wechat",
      ),
      null,
      preSendReason,
    );
    assert.equal(
      classifyOutboundReceiptState("quarantined", preSendReason),
      "quarantined",
      preSendReason,
    );
  }

  // Pure text errors must NOT be misclassified as attachment-bearing
  for (const textOnlyReason of [
    null,
    "",
    "send-rejected:ilink=-2",
    "send-connect-failed",
    "reply-context-unavailable",
  ]) {
    assert.equal(isAttachmentDeliveryErrorClass(textOnlyReason), false, String(textOnlyReason));
  }

  // Single-attachment uncertain sendmessage MUST be fenced even without :part=
  assert.equal(
    unsafeChannelReplay({
      state: "quarantined",
      errorClass: "media-send-outcome-uncertain",
    }),
    true,
  );
  assert.equal(
    classifyOutboundReceiptState("retryable_failed", "media-send-outcome-uncertain"),
    "quarantined",
  );
  assert.equal(
    channelDeliveryUncertainty(
      { state: "quarantined", errorClass: "media-send-outcome-uncertain" },
      "wechat",
    ),
    "微信附件发送结果未知。请先核对微信中的消息与文件，避免重复发送。",
  );

  // Post-text attachment failure carries exact attachment progress copy
  assert.equal(
    channelDeliveryUncertainty(
      {
        state: "quarantined",
        errorClass:
          "media-send-rejected:ilink=-2:part=2/3:after-text:attachment=1/2",
      },
      "wechat",
    ),
    "微信已发出回复正文，第 1 个附件（共 2 个）未能发送。未重复发送整条消息。",
  );
  assert.equal(
    channelDeliveryUncertainty(
      {
        state: "quarantined",
        errorClass:
          "media-send-outcome-uncertain:part=2/3:after-text:attachment=1/2",
      },
      "wechat",
    ),
    "微信已发出回复正文，第 1 个附件（共 2 个）发送结果未知。未重复发送整条消息。",
  );

  // Multi-attachment pure-attachment partial failure
  assert.equal(
    channelDeliveryUncertainty(
      {
        state: "quarantined",
        errorClass: "media-send-rejected:ilink=-2:part=2/2:attachment=2/2",
      },
      "wechat",
    ),
    "微信已确认前 1 个附件，第 2 个附件（共 2 个）未能发送。未重复发送整条消息。",
  );

  // Legacy MorphLink send-outcome-uncertain:part=2/3 tagged with :with-attachments by Host
  assert.equal(
    unsafeChannelReplay({
      state: "quarantined",
      errorClass: "send-outcome-uncertain:part=2/3:with-attachments",
    }),
    true,
  );
  assert.equal(
    channelDeliveryUncertainty(
      {
        state: "quarantined",
        errorClass: "send-outcome-uncertain:part=2/3:with-attachments",
      },
      "wechat",
    ),
    "微信已确认前 1 项内容，第 2 项（共 3 项）发送结果未知。未重复发送整条消息。",
  );

  // User-facing delivery error copy (Simplified Chinese, no raw protocol codes or jargon)
  assert.equal(
    deliveryErrorExplanation("media-upload-rejected:ilink=-1"),
    "附件上传失败，本次回复未发出，请让智能体重新发送",
  );
  assert.equal(
    deliveryErrorExplanation("media-upload-url-missing"),
    "附件上传失败，本次回复未发出，请让智能体重新发送",
  );
  assert.equal(
    deliveryErrorExplanation("media-cdn-rejected:http=403"),
    "附件上传失败，本次回复未发出，请让智能体重新发送",
  );
  assert.equal(
    deliveryErrorExplanation("media-cdn-missing-param"),
    "附件上传失败，本次回复未发出，请让智能体重新发送",
  );
  assert.equal(
    deliveryErrorExplanation("media-upload-timeout"),
    "附件上传时网络异常，本次回复未发出，请稍后让智能体重新发送",
  );
  assert.equal(
    deliveryErrorExplanation("media-cdn-connect-failed"),
    "附件上传时网络异常，本次回复未发出，请稍后让智能体重新发送",
  );
  assert.equal(
    deliveryErrorExplanation("media-upload-rejected:ilink=-14"),
    "微信登录已过期，请重新扫码登录",
  );
  assert.equal(
    deliveryErrorExplanation("media-send-rejected:ilink=-14"),
    "微信登录已过期，请重新扫码登录",
  );
  assert.equal(
    deliveryErrorExplanation("media-credentials-unavailable"),
    "微信登录已过期，请重新扫码登录",
  );
  assert.equal(
    deliveryErrorExplanation("attachment-read-failed"),
    "待发送的附件已不可用，本次回复未发出，请让智能体重新发送",
  );
  assert.equal(
    deliveryErrorExplanation("media-send-rejected:ilink=-2"),
    "微信拒绝了这个附件，请让智能体重新发送",
  );
  assert.equal(
    deliveryErrorExplanation("media-send-connect-failed"),
    "发送附件时未连接到微信，请检查网络后让智能体重新发送",
  );
  assert.equal(
    deliveryErrorExplanation("reply-context-unavailable:with-attachments"),
    "请先在微信发一条消息，恢复同步后再试",
  );
});

test("generated 出站附件校验：utf8/base64、GIF/PNG 魔数、可执行扩展名拦截与体积上限", async () => {
  const md = await resolveApprovedOutboundAttachmentSource(
    { kind: "generated", encoding: "utf8", content: "# 周报\n\n一切顺利。" },
    { explicitFilename: "report.md" },
  );
  assert.equal(md.sourceKind, "generated");
  assert.equal(md.name, "report.md");
  assert.equal(Buffer.from(md.bytes).toString("utf8"), "# 周报\n\n一切顺利。");

  const validPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const png = await resolveApprovedOutboundAttachmentSource(
    { kind: "generated", encoding: "base64", content: validPng.toString("base64") },
    { explicitFilename: "chart.png" },
  );
  assert.equal(png.sourceKind, "generated");
  assert.equal(png.name, "chart.png");
  assert.deepEqual(Buffer.from(png.bytes), validPng);

  const validGif = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary");
  const gif = await resolveApprovedOutboundAttachmentSource(
    { kind: "generated", encoding: "base64", content: validGif.toString("base64") },
    { explicitFilename: "anim.gif" },
  );
  const validatedGif = validateOutboundAttachmentBytes({
    name: gif.name,
    bytes: gif.bytes,
    expectedSha256: gif.expectedSha256,
  });
  assert.equal(validatedGif.mime, "image/gif");

  assert.throws(
    () =>
      validateOutboundAttachmentBytes({
        name: "fake.gif",
        bytes: Buffer.from("not-a-gif-at-all"),
      }),
    /GIF/,
  );

  // Missing filename or missing extension rejected.
  await assert.rejects(
    () =>
      resolveApprovedOutboundAttachmentSource(
        { kind: "generated", encoding: "utf8", content: "hi" },
        {},
      ),
    (err: unknown) => err instanceof OutboundAttachmentError && err.code === "invalid",
  );
  await assert.rejects(
    () =>
      resolveApprovedOutboundAttachmentSource(
        { kind: "generated", encoding: "utf8", content: "hi" },
        { explicitFilename: "README" },
      ),
    (err: unknown) => err instanceof OutboundAttachmentError && err.code === "invalid",
  );

  // Dangerous executable/script extensions blocked.
  for (const name of ["evil.sh", "run.exe", "drop.dmg", "payload.ps1"]) {
    await assert.rejects(
      () =>
        resolveApprovedOutboundAttachmentSource(
          { kind: "generated", encoding: "utf8", content: "echo hi" },
          { explicitFilename: name },
        ),
      (err: unknown) => err instanceof OutboundAttachmentError && err.code === "invalid",
    );
  }

  // Binary extensions rejected under utf8 encoding.
  await assert.rejects(
    () =>
      resolveApprovedOutboundAttachmentSource(
        { kind: "generated", encoding: "utf8", content: "%PDF-1.4" },
        { explicitFilename: "doc.pdf" },
      ),
    (err: unknown) => err instanceof OutboundAttachmentError && err.code === "invalid",
  );

  // NUL byte rejected under utf8 encoding.
  await assert.rejects(
    () =>
      resolveApprovedOutboundAttachmentSource(
        { kind: "generated", encoding: "utf8", content: "abc\0def" },
        { explicitFilename: "bad.txt" },
      ),
    (err: unknown) => err instanceof OutboundAttachmentError && err.code === "invalid",
  );

  // Invalid base64 rejected.
  await assert.rejects(
    () =>
      resolveApprovedOutboundAttachmentSource(
        { kind: "generated", encoding: "base64", content: "%%%not-base64%%%" },
        { explicitFilename: "bad.png" },
      ),
    (err: unknown) => err instanceof OutboundAttachmentError && err.code === "invalid",
  );

  // Over 700 KB rejected.
  const oversize = Buffer.alloc(700 * 1024 + 1, 0x41);
  await assert.rejects(
    () =>
      resolveApprovedOutboundAttachmentSource(
        { kind: "generated", encoding: "base64", content: oversize.toString("base64") },
        { explicitFilename: "big.bin" },
      ),
    (err: unknown) => err instanceof OutboundAttachmentError && err.code === "invalid",
  );
});
