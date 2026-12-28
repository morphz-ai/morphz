"""Two concurrent Work threads sharing a session and an image race.

The meter delays dispatch only. In --live mode every model request and tool
decision is real. In offline mode scripted decisions exercise the same Runtime
and Host with no billable estimate. Inputs are public fixtures.
"""

import argparse
import base64
import binascii
import hashlib
import json
import os
import sqlite3
import struct
import subprocess
import sys
import threading
import time
import zlib
from contextlib import closing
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
from work_cost_wire import respond

MODEL = "gpt-6.3-astra"
COMMAND = 'i=0; while test "$i" -lt 250; do if test -f gate; then break; fi; sleep 0.1; i=$((i+1)); done; echo READY'
OWNER = f"""请在当前执行节点完成色卡验收。严格按以下顺序分步操作。
1. 第一次只调用 exec，background=true，原样运行这个临时就绪检查命令，不能加其他参数或修改命令：{COMMAND}
2. 收到后台已启动的回执，立即单独调用 read 读取当前目录 source.png。不需要等待检查结束。
3. 识别图片上四个等宽竖色色块从左到右的颜色，红、绿、蓝、黄分别写成 R、G、B、Y。如果第一次没有收到图片，可单独重新 read 一次，不要用程序计算或猜测颜色。
4. 看到图之后，再单独 read 读取批次文件 seal.txt。最终只回复四个大写字母、竖线和文件中的批次号，不带其他内容。"""
PEER = "请独立核对当前工作区的票号。只调用一次 read 读取 ticket.txt，原样回复文件中唯一的票号。不要操作其他文件。"
PEER_IMAGE = "请独立验收另一幅色卡。只调用一次 read 读取 peer.png。按从左到右的顺序，红、绿、蓝、黄分别记为 R、G、B、Y。只返回四个字母，不要操作其他文件。"
TICKET = "DCK-9367"


def chart(code, *, height=384):
    def chunk(tag, data):
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", binascii.crc32(tag + data))
        )

    palette = {"R": b"\xff\0\0", "G": b"\0\xff\0", "B": b"\0\0\xff", "Y": b"\xff\xff\0"}
    line = b"\x00" + b"".join(palette[k] * 96 for k in code)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", 384, height, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(line * height))
        + chunk(b"IEND", b"")
    )


def image_items(request):
    return [
        (i, x["image_url"])
        for i, item in enumerate(request["input"])
        if isinstance(item.get("content"), list)
        for x in item["content"]
        if x["type"] == "input_image"
    ]


def check_image_budget(binary, limit):
    """A newer read wins under pressure, including on subsequent text steps."""
    colors = {"A": chart("BYRG"), "B": chart("GYBR")}
    labels = {
        "data:image/png;base64," + base64.b64encode(value).decode(): key
        for key, value in colors.items()
    }

    def inspect(handler, q, meta):
        meta["seen"] = [labels.get(url, "unknown") for _, url in image_items(q)]
        # Reopening a path after delivery would change the actual evidence.
        if meta["seen"] == ["A"] and len(handler.server.rows) == 2:
            (work / "A.png").write_bytes(chart("RBGY"))
        if "B" in meta["seen"]:
            (work / "B.png").unlink(missing_ok=True)
        respond(handler, q, meta)

    with (
        TemporaryDirectory() as home,
        environment(
            binary,
            MODEL,
            "registered",
            Path(home),
            inspect,
            max_input_attachments=limit,
        ) as env,
    ):
        meter, ipc, *_ = env
        work = Path(home) / "work"
        for key, data in colors.items():
            (work / f"{key}.png").write_bytes(data)
        (work / "batch.txt").write_text("Z824")
        meter.plan = [
            ("read", {"path": name})
            for name in ("A.png", "batch.txt", "B.png", "batch.txt")
        ] + ["DONE"]
        msg = ipc({"id": "budget", "posture": "work", "text": "Verify two charts"})
        _, replies, wire, _ = run_turn(env, msg, timeout=45)
        want = ["A", "B"][-limit:]
        require(
            [row["seen"] for row in wire] == [[], ["A"], ["A"], want, want]
            and [reply.get("text") for reply in replies] == ["DONE"]
            and not meter.plan,
            f"read snapshot or recency lost under image limit {limit}",
        )


def wait(check, label, timeout=120):
    end = time.monotonic() + timeout
    while not check():
        if time.monotonic() > end:
            raise TimeoutError(label)
        time.sleep(0.04)


def fixture(binary, code, live, out, history=0, both=False, recall=False):
    from work_cost_long import long_tasks

    tasks = long_tasks()[:history] if history else []
    require(not (live and recall), "recall probe uses scripted tool choices")
    image = chart(code)
    peer_text, peer_answer = (PEER_IMAGE, code[::-1]) if both else (PEER, TICKET)
    sources = {"owner": image}
    if both:
        sources["peer"] = chart(peer_answer)
    known = {
        "data:image/png;base64," + base64.b64encode(data).decode(): role
        for role, data in sources.items()
    }
    result = {
        "complete": False,
        "live": live,
        "version": subprocess.check_output([binary, "version"], text=True).strip(),
        "binary": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "model": MODEL,
        "fixture": digest([OWNER, peer_text, code, peer_answer, "Z824", tasks]),
        "both": both,
        "recall_probe": recall,
        "window": WINDOW,
        "effort": "high",
        "history": len(tasks),
        "route": digest(os.environ["MORPHZ_EVAL_BASE_URL"].rstrip("/"))
        if live
        else None,
        "rates": list(RATES[MODEL]) if live else None,
    }
    record(out, result)
    with (
        TemporaryDirectory() as temp,
        environment(
            binary,
            MODEL,
            "registered",
            Path(temp),
            None if live else respond,
            max_requests=14 + 3 * len(tasks),
            allow_unsandboxed_exec=(
                not live
                and sys.platform == "linux"
                and not Path("/run/morphz-sandbox/control.sock").exists()
            ),
        ) as env,
    ):
        meter, ipc, db, api, sid = env
        work = Path(temp) / "work"
        (work / "source.png").write_bytes(image)
        if both:
            (work / "peer.png").write_bytes(sources["peer"])
        (work / "ticket.txt").write_text(TICKET)
        (work / "seal.txt").write_text("Z824")
        # Hold A's read decision until the background completion is pending
        # and B's initial input is frozen. Keep A open for B's follow-up.
        release = threading.Event()
        gates = [threading.Event() for _ in range(6)]
        plan = [
            ("exec", {"command": COMMAND, "background": True}),
            ("read", {"path": "source.png"}),
            ("read", {"path": "peer.png" if both else "ticket.txt"}),
            ("read", {"path": "seal.txt"}),
            "PEER",
            "OWNER",
        ]
        boundary = 0

        def gate(q, meta):
            n = len(meter.rows) - boundary
            meta["dispatch"] = n
            images = image_items(q)
            meta["images"] = len(images)
            meta["image_owners"] = [known.get(s, "unknown") for _, s in images]
            if images:
                meta["image_prefix"] = digest(q["input"][: images[0][0] + 1])
            text = json.dumps(q["input"], ensure_ascii=False)
            meta["recall_metadata"] = any(
                field in text
                for field in (
                    "(recall-count-total ",
                    "(recall-count-recent ",
                    "(last-recalled-seq ",
                    "(operation update-recall-usage)",
                )
            )
            meta["seal_visible"] = "Z824" in text
            print("dispatch", n, "images", len(images), flush=True)
            if n < 6:
                gates[n].set()
            if n == 2:
                release.wait(25)
            if n in (3, 4):
                gates[n + 1].wait(120)

        def scripted(handler, q, meta):
            # Replies can arrive out of order. Bind them to their dispatch
            # instead of sharing a mutable queue across the two HTTP handlers.
            n = meta["dispatch"]
            step = plan[n - 1] if n <= len(plan) else "OWNER"
            if recall and n in (6, 7, 8, 9):
                # Use a separate read-only connection on the HTTP worker.
                uri = (Path(temp) / "eval.sqlite").as_uri() + "?mode=ro"
                with closing(sqlite3.connect(uri, uri=True)) as local:
                    items = list(
                        local.execute(
                            """SELECT o.rowid, c.rowid FROM events o JOIN events c
                        ON c.id=o.payload->>'assistant_call_event_id'
                        WHERE o.root_turn_id=? AND o.topic='chat/tool_output'
                        AND o.payload->>'tool_name'='read'
                        AND json_array_length(o.payload,'$.model_attachments')>0
                        ORDER BY o.rowid""",
                            (owner,),
                        )
                    )
                if n in (6, 7):
                    step = ("recall", {"event_id": f"@e{items[0][7 - n]}"})
                elif n == 8:
                    step = ("read", {"path": "source.png"})
                else:
                    retire = " ".join(f"(retire @e{row})" for row, _ in items)
                    step = (
                        "context_tx",
                        {
                            "transaction": f"(context-tx (base-version 0) (reason done) {retire})"
                        },
                    )
            respond(handler, q, meta, step=step, index=boundary + n)

        def send(text, key):
            msg = ipc({"id": key, "text": text, "posture": "work"})
            msg["activation"]["dispatch_mode"] = "parallel"
            answer = api("sessions/" + sid + "/io/messages", msg)
            require(not answer.get("interrupted"), "unexpected interruption")
            return answer["event_id"]

        try:
            for label, text, want, _ in tasks:
                if not live:
                    meter.plan = [want]
                msg = ipc({"id": label, "text": text, "posture": "work"})
                _, replies, _, _ = run_turn(env, msg)
                require(
                    [r.get("text", "").strip() for r in replies] == [want],
                    "history answer failed",
                )
                print("passed", label, flush=True)
            boundary = len(meter.rows)
            if not live:
                meter.script = scripted
            meter.before_forward = gate
            owner = send(OWNER, "owner")
            wait(gates[2].is_set, "background startup", 180)
            (work / "gate").touch()
            wait(
                lambda: db.execute(
                    "SELECT 1 FROM events WHERE root_turn_id=? AND payload->>'tool_name'='exec/background' LIMIT 1",
                    (owner,),
                ).fetchone(),
                "no pending background signal",
                10,
            )
            peer = send(peer_text, "peer")
            wait(gates[3].is_set, "no concurrent dispatch", 10)
            release.set()
            wait(
                lambda: (
                    db.execute(
                        "SELECT count(*) FROM threads WHERE root_turn_id IN (?,?) AND status IN ('completed','failed','cancelled')",
                        (owner, peer),
                    ).fetchone()[0]
                    == 2
                ),
                "thread settlement",
                400,
            )
            require(
                db.execute(
                    "SELECT count(*) FROM threads WHERE root_turn_id IN (?,?) AND status='completed'",
                    (owner, peer),
                ).fetchone()[0]
                == 2,
                "unsuccessful thread",
            )
            require(len(meter.rows) >= boundary + 5, "missing interleaving")
            events = [
                (k, json.loads(v))
                for k, v in db.execute(
                    "SELECT topic,payload FROM events WHERE topic IN ('runtime/model_attempt_state','runtime/model_usage') ORDER BY rowid"
                )
            ]
            # Usage arrives in completion order. Match to the observer by
            # physical request digest, never by the position of the thread.
            usage = [p for k, p in events if k == "runtime/model_usage"]
            by_request = {m["received"]["request"]: m for m in meter.rows}
            requests = [p["cache_wire"]["request"] for p in usage]
            require(
                len(meter.rows) == len(usage) == len(by_request)
                and set(requests) == set(by_request),
                "wire/usage mismatch",
            )
            if live:
                rows = measure(events, [by_request[r] for r in requests], MODEL)
            else:
                rows = [
                    {
                        "reason": p["context_shadow"]["view"]["delta_reason"],
                        "images": by_request[r].get("images", 0),
                        "image_prefix": by_request[r].get("image_prefix"),
                        "image_owners": by_request[r].get("image_owners", []),
                        "recall_metadata": by_request[r].get("recall_metadata", False),
                        "seal_visible": by_request[r].get("seal_visible", False),
                    }
                    for p, r in zip(usage, requests, strict=True)
                ]
            for p, r in zip(usage, rows, strict=True):
                r["thread"] = {owner: "owner", peer: "peer"}.get(
                    p["root_turn_id"], "history"
                )
                r["exact"] = all(
                    role == r["thread"] for role in r.get("image_owners", [])
                )
                r["new_images"] = db.execute(
                    """SELECT coalesce(sum(json_array_length(e.payload,'$.model_attachments')),0)
                    FROM activation_signals a JOIN thread_signals s ON s.id=a.signal_id
                    JOIN events e ON e.id=s.event_id WHERE a.activation_id=? AND e.topic='chat/tool_output'""",
                    (p["activation_id"],),
                ).fetchone()[0]
            ordered = {
                p["cache_wire"]["request"]: r for p, r in zip(usage, rows, strict=True)
            }
            all_rows = [ordered[m["received"]["request"]] for m in meter.rows]
            for prior in all_rows[:boundary]:
                require(
                    prior["thread"] == "history"
                    and not prior["new_images"]
                    and not prior.get("images"),
                    "unexpected image before concurrent turns",
                )
                prior["expected_images"] = 0
            rows = all_rows[boundary:]
            require(
                [r["thread"] for r in rows[:5]]
                == ["owner", "owner", "peer", "owner", "peer"],
                "missed interleaving",
            )
            kinds = [
                (name, n)
                for name, n in db.execute(
                    """SELECT e.payload->>'tool_name',json_array_length(e.payload,'$.model_attachments')
                FROM activation_signals a JOIN thread_signals s ON s.id=a.signal_id
                JOIN events e ON e.id=s.event_id WHERE a.activation_id=? ORDER BY a.ordinal""",
                    (
                        next(
                            p["activation_id"]
                            for p in usage
                            if p["cache_wire"]["request"]
                            == meter.rows[boundary + 3]["received"]["request"]
                        ),
                    ),
                )
            ]
            require(
                kinds and kinds[0][0] == "exec/background" and ("read", 1) in kinds[1:],
                "image not coalesced with earlier signal",
            )
            answers = {
                owner: code + "|Z824" if live else "OWNER",
                peer: peer_answer if live else "PEER",
            }
            correct = all(
                [
                    v.strip()
                    for (v,) in db.execute(
                        "SELECT payload->>'text' FROM events WHERE topic='chat/assistant_call' AND root_turn_id=? AND payload->>'terminal_outcome'=1",
                        (root,),
                    )
                ]
                == [expected]
                for root, expected in answers.items()
            )
            require(
                all(r["thread"] == "history" for r in all_rows[:boundary])
                and all(r["thread"] != "history" for r in rows),
                "unknown owner",
            )
            reads = db.execute(
                """SELECT count(*) FROM events WHERE topic='chat/tool_output' AND root_turn_id=? AND payload->>'tool_name'='read' AND json_array_length(payload,'$.model_attachments')>0""",
                (owner,),
            ).fetchone()[0]
            require(reads >= 1, "owner did not read the image")
            if recall:
                require(
                    db.execute(
                        """SELECT count(*) FROM events WHERE root_turn_id=? AND topic='chat/tool_output'
                    AND payload->>'tool_name'='recall' AND json_valid(payload->>'text')
                    AND json_extract(payload->>'text','$.event_id') IS NOT NULL""",
                        (owner,),
                    ).fetchone()[0]
                    == 2,
                    "missing recall evidence",
                )
                require(
                    db.execute(
                        "SELECT count(*) FROM events WHERE topic='chat/context_tx_committed'"
                    ).fetchone()[0]
                    == 1,
                    "retirement did not commit",
                )
            active = set()
            for n, r in enumerate(rows, 1):
                if r["new_images"]:
                    active.add(r["thread"])
                if recall and n == 10:
                    active.remove("owner")
                r["expected_images"] = int(r["thread"] in active)
            continuous = (
                rows[3]["images"] == 1
                and rows[4]["images"] == int(both)
                and any(
                    r["thread"] == "owner"
                    and r["seal_visible"]
                    and r["images"] == 1
                    and r["new_images"] == 0
                    for r in rows
                )
                and all(
                    r["exact"]
                    and r["images"] == r["expected_images"]
                    and not r["recall_metadata"]
                    and (r["thread"] in sources or r["images"] == 0)
                    for r in rows
                )
            )
            if not live:
                # Reuse the Session after both threads close. The new turn can
                # still see shared text, but must not inherit native pixels.
                meter.script = respond
                meter.plan = ["FRESH"]
                message = ipc(
                    {"id": "fresh", "text": "只回复 FRESH", "posture": "work"}
                )
                _, _, later, _ = run_turn(env, message, timeout=45)
                require(
                    len(later) == 1
                    and not meter.plan
                    and not later[0]["images"]
                    and not later[0]["recall_metadata"],
                    "new thread inherited media or retrieval telemetry",
                )
                result["new_thread_images"] = later[0]["images"]
            result.update(
                complete=True,
                correct=correct,
                coalesced=True,
                attempts=all_rows,
                reads=reads,
                continuous=continuous,
                no_media_rebase=all(r["reason"] != "missing_media" for r in rows),
            )
            if live:
                result.update(aggregate(all_rows, RATES[MODEL]))
                result["parallel"] = aggregate(rows, RATES[MODEL])["all"]
                for role in ("owner", "peer"):
                    result[role] = aggregate(
                        [r for r in rows if r["thread"] == role], RATES[MODEL]
                    )["all"]
            record(out, result)
            print(
                "correct",
                correct,
                "image counts",
                [r["images"] for r in rows],
                "Delta",
                [r["reason"] for r in rows],
                result.get("all"),
            )
            return result
        finally:
            release.set()
            for event in gates:
                event.set()
            if not result["complete"]:
                result["known_sends"] = [
                    {
                        k: m.get(k)
                        for k in (
                            "images",
                            "stream_complete",
                            "input",
                            "cached",
                            "output",
                        )
                    }
                    for m in meter.rows
                ]
                record(out, result)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--code", default="RBGY")
    parser.add_argument("--live", action="store_true")
    parser.add_argument(
        "--history",
        type=int,
        nargs="?",
        const=4,
        default=0,
        choices=(0, 4, 12),
        help="Precede the overlapping turns with this many verified resource audit turns",
    )
    parser.add_argument("--both-images", action="store_true")
    parser.add_argument(
        "--recall",
        action="store_true",
        help="Offline check for recall, deduplication and retirement",
    )
    args = parser.parse_args()
    require(sorted(args.code) == sorted("RBGY"), "pass a permutation of RBGY")
    r = fixture(
        args.bin.resolve(),
        args.code,
        args.live,
        args.out,
        args.history,
        args.both_images,
        args.recall,
    )
    if not (r["correct"] and r["continuous"] and r["no_media_rebase"]):
        raise SystemExit(1)
    if not args.live:
        current = [a for a in r["attempts"] if a["thread"] != "history"]
        require(
            len(current) == (10 if args.recall else 6)
            and all(a["reason"] == "reuse" for a in current[1:9]),
            "unexpected seed rebuild or extra model attempt",
        )
        if args.recall:
            require(current[-1]["reason"] == "retired", "missing retirement fence")
            owner_prefixes = [
                a["image_prefix"]
                for a in current
                if a["thread"] == "owner" and a["images"]
            ]
            require(
                len(owner_prefixes) == 5 and len(set(owner_prefixes)) == 1,
                "recall or rereading shifted the first visible copy of the image",
            )
            for limit in (1, 2):
                check_image_budget(args.bin.resolve(), limit)
            print("Verified immutable read snapshots with one and two image slots")
