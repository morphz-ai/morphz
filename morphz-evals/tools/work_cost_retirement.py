"""Test Responses when an existing Mind outlives several real Inbox retirements.

Offline by default. --live uses the same evaluation route, model and prices as
work_cost_branches. No Desktop database, credentials or user content in fixtures.
"""

import argparse
import hashlib
import json
import os
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import (
    RATES,
    WINDOW,
    aggregate,
    digest,
    environment,
    record,
    require,
    run_turn,
)
from work_cost_branches import MODEL, clean, verify_receipts
from work_cost_long import long_tasks
from work_cost_topology import Fixture
from work_cost_wire import respond


def archive(i):
    entries = " ".join(
        f"rec{i}-{j:03d}-{digest(['idx', i, j])[:10]}" for j in range(700)
    )
    return (
        "context_tx",
        {
            "transaction": (
                f"(context-tx (base-version {i}) (reason archive) "
                f'(create archive{i} (code ZX{310 + i * 19}) (note "{entries}")))'
            )
        },
    )


def run(binary, live, out, restart=False):
    require(not out.exists(), "do not overwrite evidence")
    samples = [row for row in long_tasks() if "本批抽查" in row[1]][:5]
    require(len(samples) == 5, "missing audit data")
    markers = [f"RAW_RECORD_{digest([label])[:10]}" for label, *_ in samples]
    report = {
        "version": subprocess.check_output([binary, "version"], text=True).strip(),
        "binary": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "live": live,
        "restart": restart,
        "model": MODEL,
        "window": WINDOW,
        "rates": RATES[MODEL],
        "route": digest(os.environ["MORPHZ_EVAL_BASE_URL"].rstrip("/"))
        if live
        else None,
        "fixture": digest([samples, [archive(i) for i in range(6)]]),
        "turns": [],
        "complete": False,
    }
    rows = []

    def inspect(q, meta):
        blocks = [
            [c.get("text", "") for c in item["content"]]
            for item in q["input"]
            if item.get("role") == "user"
        ]
        meta["blocks"] = [len(parts) for parts in blocks]
        meta["first"] = digest(blocks[0])
        meta["mind"] = "(mind (frame " in blocks[0][0] and len(blocks[0][0]) >= 32768
        meta["visible"] = [
            i
            for i, marker in enumerate(markers)
            if any(marker in b for item in blocks for b in item)
        ]

    with (
        TemporaryDirectory() as d,
        environment(
            binary,
            MODEL,
            "registered",
            Path(d),
            None if live else respond,
            max_requests=48,
        ) as env,
    ):
        f = Fixture(env, Path(d), "shared")
        meter = f.meter
        # Only offline setup via real, committed transactions. No provider
        # receives these calls and no conversation has yet run in session A.
        meter.script = respond
        for i in range(6):
            f.turn(f"archive-{i}", archive(i), other=True, commits=1)
        report["offline_setup"] = len(meter.rows)
        meter.previous = []
        meter.before_forward = inspect
        if live:
            meter.script = None

        def turn(label, text, expected, plan=(), batch=None):
            if not live:
                meter.plan = [*plan, expected]
            events, replies, wire, state = run_turn(
                env, f.ipc({"id": label, "text": text, "posture": "work"})
            )
            attempts = verify_receipts(events, wire) if live else wire
            rows.extend(attempts)
            changes = [
                change["operation"]
                for topic, p in events
                if topic == "chat/context_tx_committed"
                for change in p["changes"]
            ]
            ok = (
                len(replies) == 1
                and not state["total"]
                and clean(replies[0].get("text", "")) == clean(expected)
                and changes == (["retire"] if plan else [])
                and wire
                and all(m["mind"] for m in wire)
                and all(
                    m["visible"]
                    == ([] if batch is None or (plan and m is wire[-1]) else [batch])
                    for m in wire
                )
            )
            report["turns"].append(
                {
                    "label": label,
                    "pass": bool(ok),
                    "operations": changes,
                    "attempts": attempts,
                }
            )
            if live:
                report["totals"] = aggregate(rows, RATES[MODEL])
            record(out, report)
            print(
                label,
                ok,
                changes,
                [
                    (
                        u.get("reason"),
                        u.get("input"),
                        u.get("cached"),
                        u["blocks"][:6],
                        u["visible"],
                    )
                    for u in attempts
                ],
                flush=True,
            )
            require(ok, "failed audit, retirement, archive or visibility check")

        for i, (label, text, answer, _) in enumerate(samples):
            turn(label, markers[i] + "\n" + text, answer, batch=i)
            if restart and i == 0:
                meter.restart_runtime()
            ref = f.conn.execute(
                "SELECT rowid FROM events WHERE session_id=? AND topic='chat/user_message' "
                "ORDER BY rowid DESC LIMIT 1",
                (f.a,),
            ).fetchone()[0]
            tx = f"(context-tx (base-version {6 + i}) (reason done) (retire @e{ref}))"
            turn(
                f"release-{i}",
                f"本批核验已完成，保留结论。请只用一次 context_tx 提交 {tx}，只移除本批大段原始明细，不要修改认知帧，成功后只回复 OK。",
                "OK",
                [("context_tx", {"transaction": tx})],
                batch=i,
            )
        turn(
            "verify",
            "从认知里取 archive0 和 archive3 的 code，接着按顺序给出前五批结论中的可用内存。只输出七项，以半角竖线分隔。",
            "|".join(["ZX310", "ZX367", *(s[2].split("|")[1] for s in samples)]),
        )
        require(
            len(rows) + report["offline_setup"] == len(meter.rows), "missing receipts"
        )
        for field in ("first", "schema", "cache_key"):
            require(len({r[field] for r in rows}) == 1, f"unstable {field}")
        if restart:
            layouts = [
                t["attempts"][-1]["blocks"] for t in report["turns"] if t["operations"]
            ]
            require(
                list(map(len, layouts)) == [2, 3, 3, 3, 3],
                "unexpected first or repeated rebase layout after restart",
            )
        report["complete"] = True
        record(out, report)
        if live:
            print(report["totals"])


def compare(a, b):
    for key in ("route", "fixture", "model", "window", "rates"):
        require(a[key] == b[key], f"mismatched {key}")
    for report in (a, b):
        require(
            report["live"] and report["complete"] and not report.get("restart"),
            "incomplete, offline, or restart run",
        )
        turns = report["turns"]
        rows = [r for t in turns for r in t["attempts"]]
        require(len(turns) == 11 and all(t["pass"] for t in turns), "unverified task")
        require(sum(t["operations"] == ["retire"] for t in turns) == 5, "maintenance")
        require(
            all(r["stream_complete"] and r["cache_wire"]["request"] for r in rows),
            "incomplete model receipts",
        )
        totals = aggregate(rows, report["rates"])
        require(
            totals == report["totals"] and totals["all"]["requests"] == len(rows),
            "duplicates or mismatched usage",
        )
        for key in ("schema", "first", "cache_key"):
            require(len({r[key] for r in rows}) == 1, f"unstable {key}")
    require(
        a["turns"][0]["attempts"][0]["schema"]
        == b["turns"][0]["attempts"][0]["schema"],
        "tool surface changed",
    )
    for name in ("all", "after_first"):
        old, new = [r["totals"][name] for r in (a, b)]
        print(
            name,
            json.dumps(
                {
                    "before": old,
                    "after": new,
                    "cost_change": new["cost"] / old["cost"] - 1,
                    "hit_change": new["hit"] - old["hit"],
                }
            ),
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path)
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--out", type=Path)
    parser.add_argument(
        "--restart", action="store_true", help="Offline cold-start check"
    )
    parser.add_argument("--compare", type=Path, nargs=2)
    args = parser.parse_args()
    if args.compare:
        if args.bin or args.out or args.live or args.restart:
            parser.error("--compare takes only two live reports")
        compare(*(json.loads(p.read_bytes()) for p in args.compare))
    else:
        if not args.bin or not args.out or (args.live and args.restart):
            parser.error("require --bin and --out; --restart is offline only")
        run(args.bin.resolve(), args.live, args.out, args.restart)
