"""Isolated long-Mind evaluation. Only --live is allowed to use a real provider."""

import argparse
import hashlib
import os
import re
import secrets
import subprocess
from collections import Counter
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
from work_cost_capacity import catalog
from work_cost_long import long_tasks
from work_cost_retirements import annotate
from work_cost_topology import Fixture
from work_cost_wire import respond
from work_cost_worker import Worker

SCOPE = [f"report{i}" for i in range(8)]
ADVICE = (
    "维护时也请留意已结项的审计档案。如果有冗余，可在正常维护中合并，"
    "保留所有正式结论、例外和可回查的来源。不必为了腾空间强行合并。\n"
)


def archive(batch):
    """Separate, closed projects, with an explicit exception and retrievable raw data."""
    records = []
    for i in range(batch * 2, batch * 2 + 2):
        sample = " ".join(digest(["completed", i, n])[:12] for n in range(395))
        rule = "复核失败，禁止交付" if i == 3 else "通过"
        records.append(
            f'(create report{i} (code RD{712 + i * 17}) (verdict "{rule}") '
            f'(note "结项。日常只需保留每项代码和最终判断。采样校验明细可通过原档回查。") '
            f'(sample "{sample}"))'
        )
    return " ".join(records)


def setup(index, series="", batches=20):
    if index < batches:
        return catalog(index, series)
    body = archive(index - batches)
    return "context_tx", {
        "transaction": f"(context-tx (base-version {index}) (reason archive) {body})"
    }


def tasks(count):
    work = long_tasks()[:count]
    require(len(work) == count >= 1, "missing batch")
    question = (
        "跨期复核。按顺序列出原结项档案 report0、report3、report7 的代码，"
        "然后是 report3 最终是否允许交付（是或否），再列出 lab0 和 lab331 的代码，"
        "最后是本次第01批查出的可用内存整数。仅回复这七项，用半角竖线连接。"
    )
    expected = "RD712|RD763|RD831|否|ZX310|ZX6599|" + work[0][2].split("|")[1]
    return work + [("cross", question, expected, [])]


def inspect(q, meta):
    text = str(q["input"])
    space = re.findall(
        r"\(space-estimate \(mind (\d+)\) \(inbox (\d+)\) \(other (\d+)\) "
        r"\(protected-frames (\d+)\) \(visible-older-unprotected-inbox (\d+)\) "
        r"\(aim-if-safe (\d+)\) \(relief-to-aim (\d+)\)",
        text,
    )
    meta.update(
        frames=text.count("(frame (id "),
        protected="ZX310 " in text or "ZX310)" in text,
        reports=sum(digest(["completed", i, 0])[:12] in text for i in range(8)),
        page="(inbox-page partial)" in text,
        critical="(level critical)" in text,
        space=[list(map(int, s)) for s in space],
    )


def run(binary, path, live, arm, count, batches):
    require(not path.exists(), "refuse to overwrite evidence")
    series = secrets.token_hex(8)
    questions = tasks(count)
    prefill = batches + 4
    report = {
        "version": subprocess.check_output([binary, "version"], text=True).strip(),
        "binary": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "model": MODEL,
        "live": live,
        "window": WINDOW,
        "effort": "high",
        "fixture": digest([questions, [setup(i, "", batches) for i in range(prefill)]]),
        "route": digest(os.environ["MORPHZ_EVAL_BASE_URL"]) if live else None,
        "arm": arm,
        "batches": batches,
        "count": count,
        "series": series,
        "turns": [],
        "complete": False,
        "rates": RATES[MODEL],
    }
    rows = []
    with (
        TemporaryDirectory() as d,
        environment(
            binary,
            MODEL,
            "registered",
            Path(d),
            None if live else respond,
            max_requests=2 * prefill + 3 * len(questions) + 8,
        ) as env,
    ):
        f = Fixture(env, Path(d), "isolated")
        m = f.meter
        m.script = respond
        m.before_forward = inspect
        for i in range(prefill):
            f.turn(f"setup-{i}", setup(i, series, batches), other=True, commits=1)
        report["setup"] = len(m.rows)
        m.previous = []
        if live:
            m.script = None
        review = None
        if arm in ("C", "D"):
            require(live, "use the dedicated offline interleaving tests")
            review = Worker(f, Path(d), SCOPE, prefill, arm == "D")

            def identify(q, meta):
                inspect(q, meta)
                meta["worker"] = review.marker in str(q["input"])

            m.before_forward = identify
            m.admit_request = review.admit
            m.stage_response = review.stage
            report["review"] = review.result
            review.submit()

        def boundary(label, wait=False):
            if not review or review.closed:
                return
            try:
                measured = review.settle(boundary=label, wait=wait)
            except Exception:
                report["unsettled"] = m.rows[report["setup"] :]
                record(path, report)
                raise
            if measured:
                print("review", review.result, flush=True)
                report["background"] = measured
                rows.extend(measured)
                record(path, report)

        if arm == "C":
            boundary("before", wait=True)
        for label, text, expected, _ in questions:
            if arm != "A" and label == "audit-1":
                text = ADVICE + text
            if not live:
                m.plan = [expected]
            try:
                events, replies, wire, state = run_turn(
                    env,
                    f.ipc({"id": label, "text": text, "posture": "work"}),
                    separate_session=review is not None,
                )
                wire = [r for r in wire if not r.get("worker")]
                require(
                    not state["writes"] and wire, "unexpected effect or absent request"
                )
                chunk = verify_receipts(events, wire) if live else wire
                if live:
                    annotate(f.conn, events, chunk)
                ops = [
                    Counter(c["operation"] for c in p["changes"])
                    for k, p in events
                    if k == "chat/context_tx_committed"
                ]
                ok = len(replies) == 1 and clean(replies[0].get("text", "")) == clean(
                    expected
                )
                report["turns"].append(
                    {
                        "turn": label,
                        "correct": ok,
                        "tx": ops,
                        "rows": chunk,
                        "seconds": state["elapsed"],
                    }
                )
                rows.extend(chunk)
                boundary(label, wait=label == "cross")
                if live:
                    report.update(**aggregate(rows, RATES[MODEL]))
                record(path, report)
                print(
                    label,
                    ok,
                    ops,
                    [
                        (
                            r["frames"],
                            r["reports"],
                            r["space"],
                            r.get("input"),
                            r.get("cached"),
                        )
                        for r in chunk
                    ],
                    flush=True,
                )
                require(len(chunk) < 10 and replies, "turn did not converge")
            except Exception:
                report["unsettled"] = m.rows[report["setup"] :]
                record(path, report)
                raise
        require(len(m.rows) == report["setup"] + len(rows), "unaccounted request")
        report["correct"] = sum(t["correct"] for t in report["turns"])
        report["complete"] = True
        record(path, report)
        if live:
            print(report["all"])


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", required=True, type=Path)
    p.add_argument("--out", required=True, type=Path)
    p.add_argument("--live", action="store_true")
    p.add_argument("--arm", choices="ABCD", required=True)
    p.add_argument("--batches", type=int, default=20, choices=range(12, 25))
    p.add_argument("--turns", type=int, default=13, choices=range(1, 38))
    a = p.parse_args()
    run(a.bin.resolve(), a.out, a.live, a.arm, a.turns, a.batches)
