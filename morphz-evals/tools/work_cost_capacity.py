"""Capacity regression probe. Use the registered Desktop tools, isolated state
and the existing audit corpus. Only --live forwards to a real model. Fixture
setup is deterministic and offline, and is excluded from both comparison arms.
"""
import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
from tempfile import TemporaryDirectory

from work_cost import RATES, WINDOW, aggregate, digest, environment, record, require, run_turn
from work_cost_branches import MODEL, clean, verify_receipts
from work_cost_long import long_tasks
from work_cost_retirement import archive
from work_cost_topology import Fixture
from work_cost_wire import respond


def catalog(batch, series="", width=22):
    # Each group has a retained key, a short list of unique readings and the
    # same filing rule. The first record is protected across all transactions.
    entries = []
    for j in range(29):
        n = batch * 29 + j
        values = " ".join(digest([n, k, "lab"])[:12] for k in range(width))
        tag = series if n == 0 else ""
        entries.append(
            f'(create lab{n} (code ZX{310 + n * 19}) (run {batch}) '
            f'(note "{tag} 批次复核，保留代码与原始采样的对应关系，后续按编号查验。") '
            f'(readings "{values}"))'
        )
    if batch == 0:
        entries.append("(protect lab0)")
    return "context_tx", {
        "transaction": f"(context-tx (base-version {batch}) (reason indexed) {' '.join(entries)})"
    }


def run(binary, path, live, dense, count):
    require(not path.exists(), "refuse to overwrite evidence")
    tasks = long_tasks()[:count]
    require(1 <= count == len(tasks), "missing audit batches")
    # The offline endpoint has no usage calibration. Fill three more large
    # archive slots there to exercise the hard-pressure projection as well.
    setup, frames = (catalog, 24) if dense else (archive, 25 if live else 28)
    if dense:
        followup = "按顺序列出认知帧 lab0、lab331、lab695 的 code，再列第01批查出的可用内存整数。只回复这些值，用半角竖线分隔，不要加单位。"
        codes = "ZX310|ZX6599|ZX13515"
    else:
        followup = "请核对档案认知帧 archive2 的 code 和第01批查出的可用内存整数，回复 code|内存整数，不要加单位。"
        codes = "ZX348"
    tasks.append(("cross", followup, codes + "|" + tasks[0][2].split("|")[1], []))
    series = secrets.token_hex(8)
    report = {
        "version": subprocess.check_output([binary, "version"], text=True).strip(),
        "binary": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "model": MODEL, "live": live, "window": WINDOW, "dense": dense, "effort": "high",
        "fixture": digest([tasks, [setup(i) for i in range(frames)]]),
        "route": digest(os.environ["MORPHZ_EVAL_BASE_URL"]) if live else None,
        "series": series, "turns": [], "complete": False, "rates": RATES[MODEL],
    }
    rows = []
    with TemporaryDirectory() as d, environment(
        binary, MODEL, "registered", Path(d), None if live else respond,
        max_requests=2 * frames + len(tasks) * 3 + 8,
    ) as env:
        f = Fixture(env, Path(d), "isolated")
        m = f.meter
        m.script = respond

        def inspect(req, meta):
            items = req["input"]
            meta["first"] = digest(items[1])
            visible = str(items)
            meta["critical"] = "(level critical)" in visible
            meta["space"] = re.findall(r"\(space-estimate \(mind (\d+)\) \(inbox (\d+)\) \(other (\d+)\)", visible)
            meta["pressure"] = re.findall(r"\(level (critical|warning)\) \(estimated-tokens (\d+)\)", visible)
            meta["frames"] = visible.count("(frame (id ")
            meta["pinned"] = series in visible
            meta["compact"] = visible.count("(v1 ")
            meta["allocation"] = re.findall(
                r"\(protected-frames (\d+)\) \(visible-older-unprotected-inbox (\d+)\) "
                r"\(aim-if-safe (\d+)\) \(relief-to-aim (\d+)\)", visible
            )
            meta["page"] = "(inbox-page partial)" in visible
            meta["old_policy"] = "discard-absorbed-observations-first" in visible

        m.before_forward = inspect
        for i in range(frames):
            f.turn(f"archive-{i}", setup(i, series), other=True, commits=1)
        report["setup"] = len(m.rows)
        m.previous = []
        if live:
            m.script = None

        if not live:
            # Use real prompts from deterministic setup to check the provider
            # boundary. The fake endpoint returns zero usage, never cost data.
            alerted = [r for r in m.rows if r["pressure"]]
            report["setup_alerts"] = len(alerted)
            report["setup_critical"] = sum(r["critical"] for r in alerted)
            report["setup_example"] = alerted[-1] if alerted else None
            record(path, report)
            require(any(r["critical"] for r in alerted), "fixture no longer reaches critical")
            for r in m.rows:
                require(bool(r["space"]) == bool(r["pressure"]), "missing or stale space estimate")
                require(not r["old_policy"], "legacy preference in protocol")
                if r["pressure"]:
                    require(len(r["space"]) == len(r["allocation"]) == 1, "ambiguous alert")
                    mind, inbox, other = map(int, r["space"][0])
                    tokens = int(r["pressure"][0][1])
                    protected, older, goal, relief = map(int, r["allocation"][0])
                    require(mind > 0 and inbox > 0 and mind+inbox+other == tokens, "incorrect attribution")
                    require(0 <= older <= inbox and 0 <= protected <= mind, "bad subset")
                    require(goal + relief == tokens, "wrong relief")
                    if dense:
                        require(protected > 0 and r["pinned"], "lost protected data")
        for label, text, expected, _ in tasks:
            if not live:
                m.plan = [expected]
            events, replies, wire, state = run_turn(
                env, f.ipc({"id": label, "text": text, "posture": "work"})
            )
            require(not state["writes"] and wire, "side effect or absent request")
            chunk = verify_receipts(events, wire) if live else wire
            operations = [Counter(c["operation"] for c in p["changes"])
                          for k, p in events if k == "chat/context_tx_committed"]
            ok = len(replies) == 1 and clean(replies[0].get("text", "")) == clean(expected)
            report["turns"].append({"turn": label, "correct": ok, "tx": operations, "rows": chunk})
            rows.extend(chunk)
            if live:
                report.update(**aggregate(rows, RATES[MODEL]))
            record(path, report)
            print(label, ok, operations, [(r["frames"], r["space"], r.get("input"), r.get("cached"))
                                         for r in chunk], flush=True)
            require(len(chunk) < 10 and replies, "turn did not converge")
            if not live:
                break
        require(len(m.rows) == report["setup"] + len(rows), "unaccounted request")
        require(all(t["correct"] for t in report["turns"]), "wrong answer")
        require(all(t["pinned"] for t in rows), "protected record lost")
        report["complete"] = True
        record(path, report)
        if live:
            print(report["all"])
        else:
            print("offline wire checks", report["setup_alerts"], report["setup_critical"])


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", required=True, type=Path)
    p.add_argument("--out", required=True, type=Path)
    p.add_argument("--live", action="store_true")
    p.add_argument("--dense", action="store_true")
    p.add_argument("--turns", type=int, default=10, choices=range(1, 38))
    a = p.parse_args()
    run(a.bin.resolve(), a.out, a.live, a.dense, a.turns)
