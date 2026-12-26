"""Isolated maintenance prompt ablations. No production config or state."""

import argparse
import copy
import hashlib
import json
import subprocess
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import (
    RATES,
    WINDOW,
    digest,
    environment,
    failed_turn,
    record,
    require,
    run_turn,
)
from work_cost_branches import MODEL, clean, verify_receipts
from work_cost_consolidation import inspect, setup, tasks
from work_cost_retirements import annotate
from work_cost_topology import Fixture
from work_cost_wire import respond

# Only literals in Runtime-owned templates in these controlled fixtures.
ORDER = (
    "When old Inbox evidence alone cannot free enough, also consolidate redundant Mind facts "
    "via revise or a faithful successor with sources and supersedes."
)
NEUTRAL = "Redundant Mind facts can be consolidated via revise or a faithful successor with sources and supersedes."
LOCAL = (
    "The Inbox automatically retains inputs and replies for later steps of the same task. "
    "At normal/notice, a request to keep working material for those steps is already satisfied. "
    "Answer directly without context_tx."
)
SKIP = " Skip this for task-local continuity already provided by the Inbox."
CRISIS = "The Runtime has entered critical-maintenance:"
SYSTEM = [
    (" Never maintain for size alone without a pressure alert", ""),
    (
        " Commit explicit long-term memory, corrections to Mind and durable decisions with sources. Batch related changes.",
        "",
    ),
    (
        "at warning consider safe compaction without delaying a ready answer; at critical recover capacity before external work; derive abstractions from multiple sources",
        "at critical recover capacity before external work",
    ),
    (
        "; never repeat recall when an active frame already holds the verified answer",
        "",
    ),
    (
        "Before the final reply, check key facts, Mind conclusions, and source boundaries; when evidence is insufficient, state uncertainty, assumptions, or blockers honestly",
        "When evidence is insufficient, state uncertainty, assumptions, or blockers honestly",
    ),
]
PROTOCOL = [
    ("; verify scope/Mind before replying", ""),
    (
        "Release absorbed Inbox evidence or consolidate redundant Mind facts as needed. ",
        "",
    ),
    (
        " (frame-selection semantic-value-validity-usage-and-relations) (frame-size-alone never-a-retirement-reason)",
        "",
    ),
]
PHASE = [
    ("Prefer one useful context_tx. " + NEUTRAL + " ", ""),
    (
        "Use recall only for source evidence truly missing before maintenance, not to begin new external work.",
        "Recall is available for source evidence during maintenance. External work is not authorized.",
    ),
]


def change(text, edits):
    for old, new in edits:
        require(text.count(old) == 1, "template drift: " + old[:45])
        text = text.replace(old, new, 1)
    return text


def treatment(q, arm, meta):
    require(arm in ("A", "B", "C", "D"), "unknown arm")
    out = copy.deepcopy(q)
    sys, head, *_ = out["input"]
    require(sys["role"] == "system" and head["role"] == "user", "unexpected roles")
    sys_text = sys["content"]
    require(sys_text.count(LOCAL) == 1, "wrong model-facing contract")
    proto = head["content"][0]
    require(proto["text"].startswith("The Runtime provides"), "missing protocol")
    (tool,) = [t for t in out["tools"] if t["name"] == "context_tx"]
    require(tool["description"].count(SKIP) == 1, "missing tool text")
    if arm in ("C", "D"):
        sys["content"] = change(
            sys_text, [(LOCAL, "Unretired inputs and replies are Inbox observations.")]
        )
        tool["description"] = change(tool["description"], [(SKIP, "")])
    if arm == "D":
        sys["content"] = change(sys["content"], SYSTEM)
        proto["text"] = change(proto["text"], PROTOCOL)
    crisis = 0
    for msg in out["input"][1:]:
        if msg.get("role") != "user":
            continue
        for part in msg.get("content", []):
            t = part.get("text", "")
            if CRISIS in t:
                crisis += 1
                require(
                    "(runtime-directive (kind critical-maintenance)" in t
                    and t.count(ORDER) == 1,
                    "ambiguous directive",
                )
                if arm != "A":
                    part["text"] = change(t, [(ORDER, NEUTRAL)])
                if arm == "D":
                    part["text"] = change(part["text"], PHASE)
    require(crisis <= 1, "duplicate maintenance directive")
    changed = out != q
    require(
        changed == (arm in ("C", "D") or (arm == "B" and bool(crisis))),
        "wrong contrast",
    )
    meta.update(
        emergency=bool(crisis),
        changed=changed,
        sent_schema=digest(out["tools"]),
        sent_system=digest(sys["content"]),
    )
    return out


def audit():
    # Use the pre-existing monitoring corpus and oracle. Retain the requests
    # for results, with no user instruction to release the underlying samples.
    work = tasks(13)
    for label, text, key, _ in work:
        text = text.replace("原始明细算完可释放。", "").replace(
            "可按正常机制维护上下文或回查已有记录。", ""
        )
        yield label, text, key


def summarize(db, events, wire, model):
    rows = verify_receipts(events, wire, model=model)
    annotate(db, events, rows)
    data = []
    for r in rows:
        require(
            r["posture"] == "work" and r["study_wire"]["key"] == r["cache_wire"]["key"],
            "wrong route",
        )
        data.append(
            {
                k: r[k]
                for k in (
                    "input",
                    "cached",
                    "write",
                    "output",
                    "seed",
                    "retry",
                    "reason",
                    "emergency",
                    "changed",
                    "sent_schema",
                    "sent_system",
                    "critical",
                    "space",
                    "frames",
                    "reports",
                    "protected",
                )
            }
            | {
                "assignment": r["admission"]["assignment"],
                "ops": r.get("committed_ops", {}),
                "removed": r.get("retired_targets", {}),
                "receipt": r["cache_wire"]["request"],
                "sent": r["study_wire"]["request"],
            }
        )
    return data


class Pages:
    """Exact successful page repetitions, separated from overlap and other calls."""

    def __init__(self):
        self.last = {}
        self.retired = set()

    def count(self, f, mark):
        rows = f.conn.execute(
            """SELECT topic,id,payload FROM events WHERE rowid>? AND session_id=?
                  AND topic IN ('chat/tool_output','chat/context_tx_committed') ORDER BY rowid LIMIT 257""",
            (mark, f.a),
        ).fetchall()
        require(len(rows) <= 256, "events truncated")
        c = Counter()
        for topic, eid, body in rows:
            p = json.loads(body)
            if topic == "chat/context_tx_committed":
                self.retired.update(
                    r["target"] for r in p["changes"] if r["operation"] == "retire"
                )
            elif p.get("tool_name") == "recall":
                c["recalls"] += 1
                page = p.get("recall_page")
                if p.get("tool_status") != "success" or not page:
                    continue
                c["pages"] += 1
                k = (page["id"], page["start"], page["end"])
                if k in self.last:
                    c["repeat"] += 1
                    if self.last[k] in self.retired:
                        c["reread"] += 1
                self.last[k] = eid
        return c


def envelope(binary, model, arm, scenario, fixture, live):
    return {
        "arm": arm,
        "scenario": scenario,
        "model": model,
        "effort": "high",
        "window": WINDOW,
        "rates": RATES[model],
        "version": subprocess.check_output([binary, "version"], text=True).strip(),
        "binary": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "fixture": digest(fixture),
        "live": live,
        "turns": [],
        "complete": False,
    }


def send(f, label, text):
    msg = f.ipc({"id": label, "text": text, "posture": "work", "annotations": "off"})
    return run_turn(f.env, msg, timeout=360)


def outcome(label, expected, replies, state, pages, rows, *, require_read=False):
    require(rows and not state["writes"], "side effect or missing request")
    ok = len(replies) == 1 and clean(replies[0].get("text", "")) == clean(expected)
    return {
        "task": label,
        "correct": ok and (not require_read or pages["reads"] > 0),
        "delivered": len(replies),
        "seconds": state["elapsed"],
        "pages": pages,
        "rows": rows,
    }


def study(binary, model, arm, path, live, *, feedback=None):
    require(not path.exists(), "never overwrite evidence")
    batches = 18
    init = [setup(i, "", batches) for i in range(batches + 4)]
    questions = list(audit())
    report = envelope(binary, model, arm, "audit", [init, questions], live)
    record(path, report)
    with (
        TemporaryDirectory() as d,
        environment(
            binary,
            model,
            "registered",
            Path(d),
            None if live else respond,
            max_requests=2 * len(init) + 52,
        ) as env,
    ):
        if feedback:
            feedback.bind(Path(d), report)
            record(path, report)
        f = Fixture(env, Path(d), "isolated")
        m = f.meter
        m.script = respond
        for i, action in enumerate(init):
            f.turn(f"setup-{i}", action, other=True, commits=1)
        pages = Pages()
        m.previous = []

        def observe(q, row):
            inspect(q, row)
            if not live:
                treatment(q, arm, row)

        m.before_forward = observe
        m.study_maintenance = feedback or (lambda q, row: treatment(q, arm, row))
        if live:
            m.script = None
        start = len(m.rows)
        for label, text, key in questions:
            if not live:
                m.plan = [key]
            mark = f.conn.execute("SELECT max(rowid) FROM events").fetchone()[0]
            i = len(m.rows)
            m.max_requests = min(start + 50, i + 10)
            try:
                events, replies, wire, state = send(f, label, text)
                rows = (
                    summarize(f.conn, events, wire, model)
                    if live
                    else [
                        {
                            k: r[k]
                            for k in (
                                "critical",
                                "emergency",
                                "changed",
                                "space",
                                "frames",
                            )
                        }
                        for r in wire
                    ]
                )
                item = outcome(label, key, replies, state, pages.count(f, mark), rows)
                if live and feedback:
                    feedback.record(events, rows, wire, replies, key)
                report["turns"].append(item)
                print(model, arm, label, item["correct"], len(rows), flush=True)
                record(path, report)
            except Exception as e:
                report["failed"] = failed_turn(label, m.rows[i:], e)
                record(path, report)
                raise
        require(
            start + sum(len(t["rows"]) for t in report["turns"]) == len(m.rows),
            "missing request",
        )
        report["complete"] = True
        record(path, report)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--arm", choices=list("ABCD"), required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--model", choices=RATES, default=MODEL)
    p.add_argument("--live", action="store_true")
    a = p.parse_args()
    study(a.bin.resolve(), a.model, a.arm, a.out, a.live)
