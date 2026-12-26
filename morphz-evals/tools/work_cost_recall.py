"""Blind archive lookup. Fixed scripted history is excluded, not a paid warm-up.

Offline forces one known query and inspects the *next* physical model input.
Live lets the model choose its own tools and scores the entire last turn.
Only counts, public counter names and wire digests are retained.
"""

import argparse
import json
import time
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import RATES, environment, failed_turn, record, require
from work_cost_autonomy import (
    Pages, audit, envelope, inspect, outcome, send, setup, summarize,
)
from work_cost_protocol import Protocol
from work_cost_topology import Fixture
from work_cost_wire import respond


def archive(f, init, questions):
    m = f.meter
    m.script = respond
    for i, action in enumerate(init):
        f.turn(f"setup-{i}", action, other=True, commits=1)
    m.before_forward = inspect
    for n in [0, 1, 2, 6, 10]:
        label, text, key = questions[n]
        m.plan = [key]
        if n == 6:
            # Two events per prior turn. Use the actual accepted event refs.
            refs = f.conn.execute(
                """SELECT rowid FROM events WHERE session_id=?
                   AND topic IN ('chat/user_message','chat/reply') ORDER BY rowid LIMIT 7""",
                (f.a,),
            ).fetchall()
            require(len(refs) == 6, "expected three turns")
            ids = " ".join(f"@e{r[0]}" for r in refs)
            tx = f'(context-tx (base-version 22) (reason "Archive completed batches") (retire {ids}))'
            m.plan = [("context_tx", {"transaction": tx}), key]
        _, replies, _, state = send(f, label, text)
        require(
            len(replies) == 1 and replies[0]["text"] == key
            and state["maintenance"] == (n == 6) and not m.plan and not state["writes"],
            f"invalid setup {label}",
        )
    # Don't benchmark the projection worker's initial queue.
    until = time.monotonic() + 45
    while time.monotonic() < until:
        ready = f.conn.execute(
            """SELECT count(*) FROM events e JOIN recall_documents d
               ON d.context_id=e.context_id AND d.document_kind='event' AND d.document_id=e.id
               WHERE e.rowid IN (?,?) AND d.retired=1""",
            (refs[4][0], refs[5][0]),
        ).fetchone()[0]
        if ready == 2:
            return
        time.sleep(0.1)
    raise RuntimeError("archive index not ready")


def diagnostics(f, mark):
    result = Counter()
    events = f.conn.execute(
        """SELECT topic,payload FROM events WHERE rowid>? AND session_id=?
           AND topic IN ('chat/assistant_call','chat/tool_output') ORDER BY rowid LIMIT 257""",
        (mark, f.a),
    ).fetchall()
    require(len(events) <= 256, "truncated tool observations")
    for topic, body in events:
        data = json.loads(body)
        if topic == "chat/tool_output":
            if data.get("tool_name") == "recall":
                result["errors"] += int(data.get("tool_status") != "success")
            continue
        for call in data.get("tool_calls", []):
            fn = call["function"]
            if fn["name"] == "recall":
                args = json.loads(fn["arguments"])
                mode = "event" if args.get("event_id") else "frame" if args.get("frame_id") else "search"
                result[mode] += 1
    return result


def run(binary, model, out, live, pressure=False):
    require(not (live and pressure), "forced pressure is an offline probe")
    require(not out.exists(), "never overwrite evidence")
    questions = list(audit())
    init = [setup(i, "", 18) for i in range(22)]
    report = envelope(binary, model, "A", "archived", [init, questions, [0, 1, 2, 6, 10]], live)
    record(out, report)
    with TemporaryDirectory() as d, environment(
        binary, model, "registered", Path(d), None if live else respond, max_requests=80,
    ) as env:
        f = Fixture(env, Path(d), "isolated")
        m = f.meter
        archive(f, init, questions)
        protocol = Protocol("A", 1)
        protocol.bind(Path(d), report)
        report.update(study="archived-qa-v1", views=[])
        mark = f.conn.execute("SELECT max(rowid) FROM events").fetchone()[0]
        keys = [questions[n][2].split("|")[1] for n in (2, 6, 10, 1)]

        def observe(q, row):
            inspect(q, row)
            text = json.dumps(q["input"], ensure_ascii=False)
            view = {
                "evidence": [k in text for k in keys],
                "urgent": "(kind critical-maintenance)" in text,
                "characters": len(text), "critical": row["critical"], "shortened": text.count("original text has"),
                "prior_answer": questions[2][2] in text,
                "paired": "historical_reply" in text,
            }
            report["views"].append(view)
            if len(report["views"]) == 1:
                require(view["evidence"] == [False, True, True, False], "invalid archival state")

        m.before_forward = observe
        m.study_maintenance = protocol
        label, text, key = questions[12]
        if live:
            m.script = None
        else:
            action = ("recall", {"query": "第03批"})
            if pressure:
                # Unrelated long prior samples push the first search into the
                # shortened maintenance view. Don't read the target itself.
                prior = f.conn.execute(
                    """SELECT rowid FROM events WHERE session_id=? AND topic='chat/user_message'
                       ORDER BY rowid LIMIT 2""", (f.a,),
                ).fetchall()
                action = [action] + [
                    ("recall", {"event_id": f"@e{seq}", "offset": start, "limit": 15488})
                    for (seq,) in prior for start in range(0, 15501, 1550)
                ]
            m.plan = [action, key]
        i = len(m.rows)
        m.max_requests = i + 10
        try:
            events, replies, wire, state = send(f, label, text)
            if live:
                rows = summarize(f.conn, events, wire, model)
                protocol.record(events, rows, wire, replies, key)
                report["turns"].append(outcome(label, key, replies, state, Pages().count(f, mark), rows))
            else:
                require(len(wire) == 2 and not m.plan and not state["writes"], "invalid probe")
                report["visible"] = report["views"][-1]["prior_answer"]
                if pressure:
                    require(report["views"][-1]["urgent"], "no urgent projection")
            report["complete"] = True
        except Exception as error:
            report["failed"] = failed_turn(label, m.rows[i:], error)
            raise
        finally:
            report["tools"] = diagnostics(f, mark)
            record(out, report)
        print(model, report["tools"], report["views"][-1], flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, required=True)
    parser.add_argument("--model", choices=RATES, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--pressure", action="store_true")
    args = parser.parse_args()
    run(args.bin.resolve(), args.model, args.out, args.live, args.pressure)
