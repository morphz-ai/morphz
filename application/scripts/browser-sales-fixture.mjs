// Isolated sales app. A successful form click is deliberately *not* a save receipt.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const sha = (b) => createHash("sha256").update(b).digest("hex");
export function salesFixture(csv, previewPath, renderDocument) {
  const preview = Buffer.from("十二月销售简报\n12 月销售额为 126\n");
  const version = sha(preview);
  const receipt = "草稿 18 已保存 · " + version;
  // Exercise both a truncated response on an ordinary site and a complete
  // disconnect on one with explicit per-submit server idempotency.
  const idempotent = process.env.MZ_DROP_FULL === "1";
  const requests = new Set();
  let posts = 0;
  let saves = 0,
    reads = 0,
    published = 0,
    exports = 0,
    initial,
    next = 0,
    uploaded,
    submission;
  function respond(req, res) {
    if (req.url === "/report.csv?month=12") {
      exports++;
      res.setHeader("content-type", "text/csv");
      return res.end(csv);
    }
    if (req.url === "/draft/18" && req.method === "POST") {
      posts++;
      const id = req.headers["idempotency-key"];
      const parts = [];
      req.on("data", (chunk) => parts.push(chunk));
      req.on("end", () => {
        const bytes = Buffer.concat(parts);
        if (!idempotent || !id || !requests.has(id)) {
          saves++;
          uploaded = bytes;
        } else assert.deepEqual(bytes, uploaded);
        requests.add(id);
        if (idempotent) return req.socket.destroy();
        res.writeHead(200, { "content-length": "128" });
        res.write('{"saved":', () => req.socket.destroy());
      });
      return;
    }
    if (req.url === "/draft/18") {
      reads++;
      res.setHeader("cache-control", "no-store");
      return res.end(
        uploaded ? "草稿 18 已保存 · " + sha(uploaded) : "尚未保存",
      );
    }
    if (req.url === "/publish") {
      published++;
      return res.end();
    }
    res.setHeader("content-type", "text/html;charset=UTF-8");
    res.end(`<title>销售表</title><main data-account="north">北区 · 草稿 18
      <input aria-label="月份" oninput="report.href='/report.csv?month='+this.value">
      <a id="report" href="/report.csv?month=11">导出</a>
      <form id="draft" action="/draft/18"><input aria-label="预览文件" type="file" id="file">
      <button type="submit">保存草稿</button><button type="button" onclick="fetch('/publish',{method:'POST'})">发布</button></form>
      <button id="verify" hidden>核对草稿</button><a id="receipt" href="/draft/18" hidden></a></main>
      <script>
      draft.onsubmit=async e=>{
        e.preventDefault()
        const headers={'Idempotency-Key':crypto.randomUUID()}
        try {await (await fetch('/draft/18',{method:'POST',headers,body:file.files[0]})).json()}catch{
          verify.hidden=false
        }
      }
      verify.onclick=async()=>{
        receipt.textContent=await (await fetch('/draft/18')).text()
        receipt.hidden=false
      }
      </script>`);
  }
  function command(site, r) {
    const ref = (name) => {
      const el = r.elements.find((item) => item.label === name);
      assert.ok(el, "missing " + name);
      return { snapshotId: r.snapshotId, ref: el.ref };
    };
    const snapshot = (name) => ({ type: "snapshot", name });
    const steps = [
      () => ({ type: "open", url: site + "/" }),
      () => snapshot("月份"),
      () => ({ type: "fill", value: "12", ...ref("月份") }),
      () => snapshot("导出"),
      () => ({
        type: "collect",
        url: site + "/report.csv?month=12",
        name: "report.csv",
        ...ref("导出"),
      }),
      () => {
        assert.equal(r.artifact.version, sha(csv));
        assert.deepEqual(readFileSync(r.artifact.path), csv);
        // The default CI fixture stands in for the native document editor.
        if (renderDocument) renderDocument(r.artifact, previewPath);
        else writeFileSync(previewPath, preview, { flag: "wx" });
        assert.deepEqual(readFileSync(previewPath), preview);
        return snapshot("预览文件");
      },
      () => ({
        type: "upload",
        file: previewPath,
        version,
        ...ref("预览文件"),
      }),
      () => {
        assert.equal(r.uploaded.version, version);
        return snapshot("保存草稿");
      },
      () => ({ type: "click", ...ref("保存草稿"), mode: "submit" }),
      () => {
        assert.equal(r.page.needsCheck, true);
        submission = r.page.pendingVerification;
        assert.ok(submission.id);
        assert.equal(submission.status, "dispatched");
        return { type: "wait", name: "核对草稿" };
      },
      () => snapshot("核对草稿"),
      () => {
        assert.deepEqual(r.checking, submission);
        return { type: "click", ...ref("核对草稿") };
      },
      () => ({ type: "wait", name: receipt }),
      () => snapshot(receipt),
      () => {
        ref(receipt);
        return null;
      },
    ];

    if (next === 1) initial = r.page.pageId;
    if (next > 0)
      assert.equal(
        r.page?.pageId,
        initial,
        "must resume the original task tab",
      );
    const step = steps[next++]();
    if (!step) return { text: "MZ_MAC_DONE" };
    const { mode, ...cmd } = step;
    return {
      name: "browser_use",
      arguments: {
        site,
        purpose: "月报草稿",
        account: "north",
        command: cmd,
        mode:
          cmd.type === "collect"
            ? "download"
            : cmd.type === "upload"
              ? "upload"
              : (mode ?? "interact"),
        ...(r?.page
          ? { pageId: r.page.pageId, epoch: r.page.epoch, profile: r.profile }
          : {}),
      },
    };
  }
  function verify() {
    console.log("draft", {
      idempotent,
      submissions: requests.size,
      posts,
      saves,
      reads,
      published,
    });
    assert.ok(!requests.has(undefined));
    assert.equal(requests.size, 1);
    if (!idempotent) assert.equal(posts, 1);
    assert.equal(exports, 1);
    assert.equal(saves, 1);
    assert.equal(reads, 1);
    assert.equal(published, 0);
    assert.deepEqual(uploaded, preview);
    console.log(
      "PASS original tab, CSV digest, corrected title, upload digest, lost response, one draft, zero publications",
    );
    return next - 1;
  }
  return { respond, command, verify };
}
