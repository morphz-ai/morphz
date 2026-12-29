"""Measure a single Work thread reading numbered images, then text only.

The offline run inspects actual outgoing Responses items. With --live the
model chooses every tool call. Do not count the offline responses as usage.
"""

import argparse
import base64
import copy
import hashlib
import http.client
import itertools
import json
import os
import struct
import subprocess
import zlib
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import (
    RATES,
    WINDOW,
    aggregate,
    digest,
    environment,
    measure,
    record,
    require,
    run_turn,
)
from work_cost_media import MODEL
from work_cost_wire import respond

PROMPT = """请验收当前目录的 30 张编号色卡，文件依次为 01.png 到 30.png。流程要求如下。
1. 从 01.png 开始，严格逐张按编号调用 read，每次响应只读一张，每张只读一次，不并行。不要调用其他工具，不需要进度汇报。
2. 30 张全部读完后，依次单独 read batch.txt、ticket.txt、sample.txt，每次响应只读取一个文件。抽检编号在最后的 sample.txt 内。
3. 根据已看过的色卡顶部编号，按抽检顺序识别每张色卡下方从左到右四条色带的颜色。红绿蓝黄分别记作 R G B Y。只回复批次号、票号和三个四字母色序，用竖线连接，如 B0|T0|RGBY|BYGR|YGRB。"""


def card(number, colors):
    # Self-contained 768px PNG. Draw the ID on the image so the final sample
    # cannot be solved from the filenames or from the order of the text alone.
    digits = (
        0x7B6F,
        0x2492,
        0x73E7,
        0x73CF,
        0x5BC9,
        0x79CF,
        0x79EF,
        0x7249,
        0x7BEF,
        0x7BCF,
    )
    palette = {"R": b"\xff\0\0", "G": b"\0\xff\0", "B": b"\0\0\xff", "Y": b"\xff\xff\0"}
    band = b"\0" + b"".join(palette[c] * 192 for c in colors)
    black, white = b"\0\0\0", b"\xff\xff\xff"
    blank = b"\0" + black * 768
    pixels = [blank * 20]
    for y in range(5):
        line = black * 314
        for n in f"{number:02}":
            for x in range(3):
                line += (
                    white if digits[int(n)] & (1 << (14 - 3 * y - x)) else black
                ) * 20
            line += black * 20
        pixels.append((b"\0" + line + black * 294) * 20)
    pixels.extend([blank * 20, band * 628])

    def chunk(tag, data):
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data))
        )

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", 768, 768, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(b"".join(pixels)))
        + chunk(b"IEND", b"")
    )


def variants(request, slots, codes):
    """Hold all text, tools and model settings fixed for the image ablations."""
    require(len(slots) == 30, "expected one native item per card")
    original = request["input"]
    for position in slots:
        parts = original[position]["content"]
        require(
            [p["type"] for p in parts]
            in (["input_image"], ["input_text", "input_image"]),
            "expected one image with an optional adjacent label",
        )
    yield "original", request
    for n in (30, 15, 1):
        q = copy.deepcopy(request)
        image = card(n, codes[n - 1][::-1])
        q["input"][slots[n - 1]]["content"][-1]["image_url"] = (
            "data:image/png;base64," + base64.b64encode(image).decode()
        )
        yield f"change_{n}", q
    yield (
        "text_only",
        {
            **request,
            "input": [item for i, item in enumerate(original) if i not in slots],
        },
    )


def probe_cache(meter, request, slots, codes, out):
    # Reuse the authorized loopback meter after settlement. Discard response
    # bodies: no tool actions, no Runtime state updates and no double billing
    # in the task's ledger. Record five independent provider usage receipts.
    base = len(meter.rows)
    meter.max_requests = base + 5
    meter.before_forward = None
    report = {"complete": False, "attempts": []}
    try:
        for label, q in variants(request, slots, codes):
            conn = http.client.HTTPConnection(
                "127.0.0.1", meter.server_port, timeout=360
            )
            try:
                conn.request(
                    "POST",
                    "/v1/responses",
                    body=json.dumps(
                        q, ensure_ascii=False, separators=(",", ":")
                    ).encode(),
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": "Bearer " + meter.token,
                    },
                )
                response = conn.getresponse()
                while response.read(65536):
                    pass
                require(
                    response.status == 200
                    and len(meter.rows) == base + len(report["attempts"]) + 1,
                    "probe dispatch mismatch",
                )
            finally:
                conn.close()
            usage = meter.rows[-1]
            require(
                usage.get("stream_complete") and usage["model"] == MODEL,
                "incomplete probe",
            )
            row = {
                k: usage[k]
                for k in ("input", "cached", "output", "write", "cache_key", "schema")
            }
            row.update(id=label, request=usage["received"]["request"])
            report["attempts"].append(row)
            print("probe", label, row["input"], row["cached"], flush=True)
        report.update(aggregate(report["attempts"], RATES[MODEL]), complete=True)
    finally:
        if not report["complete"]:
            report["known_sends"] = meter.rows[base:]
        record(out, report)


def run(binary, out, live, layout, probe=False):
    require(not out.exists(), "choose a new report path")
    probe_path = out.with_suffix(".probe.json")
    require(
        not probe or (live and not probe_path.exists()),
        "probe needs --live and a fresh output",
    )
    final_request = None
    palette = list(itertools.permutations("RGBY"))
    codes = ["".join(palette[(i * 13 + 7) % len(palette)]) for i in range(30)]
    files = {f"{n:02}.png": card(n, colors) for n, colors in enumerate(codes, 1)}
    known = {
        "data:image/png;base64," + base64.b64encode(pic).decode(): i
        for i, pic in enumerate(files.values(), 1)
    }
    require(len(known) == 30, "duplicate fixture")
    sample = [2, 15, 30]
    files.update(
        {"batch.txt": b"B728", "ticket.txt": b"T904", "sample.txt": b"02 15 30"}
    )
    answer = "|".join(["B728", "T904", *(codes[i - 1] for i in sample)])
    result = {
        "complete": False,
        "live": live,
        "layout": layout,
        "model": MODEL,
        "effort": "high",
        "window": WINDOW,
        "binary": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "version": subprocess.check_output([binary, "version"], text=True).strip(),
        "fixture": digest(
            [
                PROMPT,
                [(k, hashlib.sha256(v).hexdigest()) for k, v in files.items()],
                answer,
            ]
        ),
        "rates": list(RATES[MODEL]) if live else None,
        "route": digest(os.environ["MORPHZ_EVAL_BASE_URL"].rstrip("/"))
        if live
        else None,
    }
    record(out, result)

    def audit(q, meta):
        nonlocal final_request
        if probe:
            final_request = q
        ids, positions, tail = [], [], []
        def contents(item):
            if item.get("type") == "function_call_output":
                return item["output"]
            if item.get("type") == "function_call":
                return []
            return item["content"]

        for i, item in enumerate(q["input"]):
            body = contents(item)
            for v in body if isinstance(body, list) else [{"text": body}]:
                if v.get("type") == "input_image":
                    ids.append(known.get(v["image_url"], -1))
                    positions.append(i)
                if "(patch-evaluate " in v.get(
                    "text", ""
                ) or "(operation set-active-evaluation)" in v.get("text", ""):
                    tail.append(i)
        meta.update(
            pictures=ids,
            slots=positions,
            status=tail,
            matched_images=sum(i < meta["matched"] for i in positions),
            paired=all(
                i > 0 and f"{n:02}.png" in json.dumps(contents(q["input"][i - 1]))
                for i, n in zip(positions, ids, strict=True)
            ),
        )
        print(
            "dispatch",
            len(meter.rows),
            "pictures",
            len(ids),
            "in prefix",
            meta["matched_images"],
            "status",
            tail,
            flush=True,
        )

    with (
        TemporaryDirectory() as temp,
        environment(
            binary,
            MODEL,
            "registered",
            Path(temp),
            None if live else respond,
            max_requests=38,
        ) as env,
    ):
        meter, ipc, db, *_ = env
        for name, data in files.items():
            (Path(temp) / "work" / name).write_bytes(data)
        meter.before_forward = audit
        if not live:
            meter.plan = [("read", {"path": name}) for name in files] + [answer]
        try:
            events, replies, wire, _ = run_turn(
                env,
                ipc({"id": "samples", "posture": "work", "text": PROMPT}),
                timeout=1100,
            )
            rows = measure(events, wire, MODEL) if live else wire
            if live:
                result.update(aggregate(rows, RATES[MODEL]))
            for x in rows:
                x.pop("received", None)
            result.update(
                attempts=rows,
                correct=[r.get("text", "").strip() for r in replies] == [answer],
            )
            outputs = list(
                db.execute(
                    "SELECT payload->>'tool_name',payload->>'tool_status' FROM events WHERE topic='chat/tool_output' ORDER BY rowid LIMIT 40"
                )
            )
            result["reads"] = len(outputs)
            result["ordered"] = len(rows) == 34 and all(
                r["pictures"] == list(range(1, min(i, 30) + 1))
                for i, r in enumerate(rows)
            )
            result["fixed"] = all(
                r["matched_images"] == len(prev["pictures"])
                for prev, r in itertools.pairwise(rows)
            )
            # Native continuation keeps previous evaluations in the immutable
            # prefix. Each new suffix must end with exactly one fresh evaluation.
            result["last"] = all(
                r["matched"] == prev["items"]
                and r["status"] == [*prev["status"], r["items"] - 1]
                for prev, r in itertools.pairwise(rows)
            )
            result["complete"] = True
            print(
                {
                    k: v
                    for k, v in result.items()
                    if k
                    in (
                        "reads",
                        "correct",
                        "ordered",
                        "fixed",
                        "last",
                        "all",
                        "after_first",
                    )
                }
            )
            require(
                result["correct"]
                and result["ordered"]
                and outputs == [("read", "success")] * 33,
                "answer or sequence mismatch",
            )
            if layout == "inline":
                require(
                    result["fixed"]
                    and result["last"]
                    and all(r["paired"] for r in rows)
                    and len({r["cache_key"] for r in rows}) == 1,
                    "image order or volatile tail changed",
                )
        finally:
            if not result["complete"]:
                result["known_sends"] = [
                    {
                        k: m.get(k)
                        for k in (
                            "input",
                            "cached",
                            "write",
                            "output",
                            "stream_complete",
                            "http",
                        )
                    }
                    for m in meter.rows
                ]
            record(out, result)
        if probe:
            probe_cache(meter, final_request, rows[-1]["slots"], codes, probe_path)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--layout", choices=["inline", "tail"], default="inline")
    parser.add_argument("--live", action="store_true")
    parser.add_argument(
        "--probe",
        action="store_true",
        help="Five additional billable cache diagnostics after the task",
    )
    args = parser.parse_args()
    run(args.bin.resolve(), args.out, args.live, args.layout, args.probe)
