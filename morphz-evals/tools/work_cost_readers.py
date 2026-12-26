"""Matched independent readers of one large catalog, with no nominated merge.

Only the explicit lookups select frame IDs. The heavy task, correction and
follow-up all use ordinary history. No custom prompt or projection code.
"""

import argparse
import hashlib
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
from work_cost_consolidation import inspect
from work_cost_long import long_tasks
from work_cost_retirements import annotate, category
from work_cost_topology import Fixture
from work_cost_wire import respond

LOOKUPS = {0: (0, 1, 2), 5: (0, 331, 335), 10: (0, 212, 518), 13: (0, 492, 510)}
READERS = ("ordinary", "selected")


def lookup(ids):
    names = [f"lab{n}" for n in ids]
    return (
        "独立的编号查询。请按顺序读取"
        + "、".join(names)
        + " 三条认知的 code 字段。仅回复三个代码，用半角竖线分隔。",
        "|".join(f"ZX{310 + n * 19}" for n in ids),
        names,
    )


def run(binary, path, live, model=MODEL, reverse=False):
    require(not path.exists(), "refusing to overwrite evidence")
    work = long_tasks()[:13]
    result = {
        "live": live,
        "model": model,
        "reverse": reverse,
        "effort": "high",
        "window": WINDOW,
        "binary": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "rates": RATES[model],
        "fixture": digest(
            [work, list(LOOKUPS.items()), [catalog(i) for i in range(18)]]
        ),
        "complete": False,
        "turns": [],
    }
    with (
        TemporaryDirectory() as d,
        environment(
            binary,
            model,
            "registered",
            Path(d),
            None if live else respond,
            max_requests=87,
        ) as env,
    ):
        f = Fixture(env, Path(d), "isolated")
        m = f.meter
        m.script = respond
        m.before_forward = inspect
        for i in range(18):
            f.turn(f"setup-{i}", catalog(i), other=True, commits=1)
        setup = len(m.rows)
        ctx = f.conn.execute(
            "SELECT context_id FROM sessions WHERE id=?", (f.a,)
        ).fetchone()[0]
        for sid in READERS:
            f.api(
                "sessions",
                {
                    "id": sid,
                    "title": sid,
                    "agent_id": f.api("admin/status")["agent_id"],
                    "mount": {"type": "existing_context", "context_id": ctx},
                    "context_sharing": "isolated",
                },
            )
        m.previous = []
        attempts = []
        if live:
            m.script = None

        def turn(role, label, text, expected, names=None):
            sid = f.a if role == "audit" else role
            msg = f.ipc(
                {
                    "id": role + "-" + label,
                    "text": text,
                    "posture": "work",
                    "annotations": "off",
                }
            )
            msg["activation"].update(dispatch_mode="parallel")
            if names:
                msg["activation"].update(input_context={"frame_ids": names})
            if not live:
                m.plan = [expected]
            events, replies, wire, state = run_turn(
                (*env[:4], sid), msg, separate_session=True
            )
            rows = verify_receipts(events, wire, model=model) if live else wire
            if live:
                annotate(f.conn, events, rows)
            attempts.extend(rows)
            require(rows and not state["writes"] and len(rows) < 8, "unexpected effect")
            ok = len(replies) == 1 and clean(replies[0].get("text", "")) == clean(
                expected
            )
            public = []
            for r in rows:
                one = {
                    k: r[k]
                    for k in ("frames", "protected", "critical", "space", "page")
                }
                if live:
                    one.update(
                        {
                            k: r[k]
                            for k in (
                                "input",
                                "cached",
                                "output",
                                "write",
                                "seed",
                                "reason",
                                "retry",
                                "schema",
                            )
                        }
                    )
                    one["assignment"] = r["admission"]["assignment"]
                    one["pressure"] = category(
                        {**r["admission"], "maintenance_assignment": one["assignment"]},
                        r["admission"]["soft"],
                    )
                    one["tx"] = r.get("committed_ops", {})
                    one["targets"] = r.get("retired_targets", {})
                public.append(one)
            ops = Counter(
                c["operation"]
                for k, p in events
                if k == "chat/context_tx_committed"
                for c in p["changes"]
            )
            result["turns"].append(
                {
                    "role": role,
                    "label": label,
                    "selected": bool(names),
                    "correct": ok,
                    "seconds": state["elapsed"],
                    "ops": ops,
                    "rows": public,
                }
            )
            record(path, result)
            print(
                role,
                label,
                ok,
                ops,
                [(r["frames"], r.get("input"), r.get("cached")) for r in rows],
                flush=True,
            )
            if names:
                require(
                    all(row["frames"] == len(names) for row in public),
                    "unexpected scope",
                )
            require(all(row["protected"] for row in public), "protected fact missing")

        order = READERS[::-1] if reverse else READERS
        for n in range(len(work) + 1):
            if n:
                label, text, answer, _ = work[n - 1]
                turn("audit", label, text, answer)
            if n in LOOKUPS:
                question, answer, names = lookup(LOOKUPS[n])
                for role in order[:: 1 if n % 2 == 0 else -1]:
                    turn(
                        role,
                        f"lookup-{n}",
                        question,
                        answer,
                        names if role == "selected" else None,
                    )
        for role in order:
            turn(
                role,
                "follow",
                "回到你刚才的最后一次编号查询。请倒序复述刚才回复的三个代码，仍只回复三个代码，用半角竖线分隔。",
                "|".join(reversed(answer.split("|"))),
            )
        turn(
            "audit",
            "cross",
            "请只回复第01批的可用内存整数、lab331 的代码和 lab0 的代码，用半角竖线分隔。",
            work[0][2].split("|")[1] + "|ZX6599|ZX310",
        )
        require(
            len(m.rows) == setup + sum(len(t["rows"]) for t in result["turns"]),
            "unaccounted attempt",
        )
        if live:
            require(
                len({r["id"] for r in attempts}) == len(attempts), "duplicate stream"
            )
            result["total"] = aggregate(attempts, RATES[model])["all"]
        result["complete"] = True
        record(path, result)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--live", action="store_true")
    p.add_argument("--model", choices=RATES, default=MODEL)
    p.add_argument("--reverse", action="store_true")
    p.add_argument("--out", type=Path, required=True)
    a = p.parse_args()
    run(a.bin.resolve(), a.out, a.live, a.model, a.reverse)
