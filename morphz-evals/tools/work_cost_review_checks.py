"""No provider. Exercise the real, disposable Runtime at coordination boundaries."""

import argparse
import json
import sqlite3
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from work_cost import digest, environment, require
from work_cost_branches import MODEL
from work_cost_capacity import catalog
from work_cost_consolidation import SCOPE, inspect, setup
from work_cost_maintenance import Space
from work_cost_topology import Fixture
from work_cost_wire import output_item, respond
from work_cost_worker import Claim, Worker, final_stream


def check_space(binary, dense=False):
    count, width = (27, 45) if dense else (24, 22)
    with (
        TemporaryDirectory() as tmp,
        environment(
            binary,
            MODEL,
            "registered",
            Path(tmp),
            respond,
            max_requests=2 * count + 2,
        ) as env,
    ):
        f = Fixture(env, Path(tmp), "isolated")
        m = f.meter

        def observe(q, meta):
            inspect(q, meta)
            require("maintenance_space" not in str(q), "audit on the wire")

        m.before_forward = observe
        for i in range(count):
            f.turn(f"dense-{i}", catalog(i, width=width), other=True, commits=1)
        if dense:
            # Same Mind and a different, clean Inbox. A single reader's
            # pressure must not be confused with a global state.
            (other,) = f.turn("separate-inbox", "ACK")
            require(
                other["protected"]
                and other["frames"] == 29 * count
                and not other["space"]
                and not other["critical"],
                "unexpected second reader scope or pressure",
            )
        data = f.conn.execute(
            "SELECT payload FROM events WHERE session_id IN (?,?) AND topic='runtime/model_usage' "
            "ORDER BY rowid LIMIT ?",
            (f.b, f.a, 2 * count + 3),
        ).fetchall()
        require(len(data) == len(m.rows), "missing request")
        ordinary = alerted = 0
        signals = Counter()
        for meta, (body,) in zip(m.rows, data, strict=True):
            event = json.loads(body)
            require(
                meta["received"]["request"] == event["cache_wire"]["request"],
                "wrong request",
            )
            view = event["context_shadow"]["view"]
            footprint = view.get("maintenance_space")
            if meta is m.rows[-1] and dense:
                require(
                    not footprint
                    and view["full"]
                    < event["context_token_budget"]["soft_token_limit"],
                    "peer inherited a pressure measurement",
                )
            if footprint:
                require(
                    set(footprint)
                    == {"mind", "total", "inbox", "protected", "partial"},
                    "unexpected detail in audit",
                )
                require(
                    0
                    < footprint["protected"]
                    <= footprint["mind"]
                    <= footprint["total"] - footprint["inbox"],
                    "unbalanced components",
                )
                space = Space(
                    view["full"],
                    view["encoded"],
                    event["context_token_budget"]["soft_token_limit"],
                    view["critical_at"],
                )
                signals[space.source(**footprint)] += 1
                if meta["space"]:
                    mind, inbox, _, protected, *_ = meta["space"][-1]
                    require(
                        [footprint[k] for k in ("mind", "inbox", "protected")]
                        == [mind, inbox, protected],
                        "audit differs from alert",
                    )
                if footprint["partial"] and space.full >= space.soft:
                    require(
                        space.source(**footprint) == "incomplete",
                        "page treated as whole",
                    )
                alerted += 1
            elif not meta["space"]:
                ordinary += 1
            else:
                raise AssertionError("missing pressure audit")
        require(ordinary and alerted, "missing controls")
        require(signals["review_inbox"], "missing Inbox control")
        if dense:
            require(
                signals["review_mind"] and signals["encoding"],
                "missing pressure controls",
            )
        print("PASS pressure audit", ordinary, alerted, dict(signals), flush=True)


def check(binary, case):
    with (
        TemporaryDirectory() as d,
        environment(
            binary, MODEL, "registered", Path(d), respond, max_requests=22
        ) as env,
    ):
        f = Fixture(env, Path(d), "isolated")
        m = f.meter
        for i in range(5):
            f.turn(f"setup-{i}", setup(i, "secret", 1), other=True, commits=1)
        worker = Worker(f, Path(d), SCOPE, 5, True)
        arg = worker.template.replace(
            "SUMMARY",
            "RD712 RD729 RD746 RD763 RD780 RD797 RD814 RD831 除RD763复核失败禁止交付外通过",
        )
        action = ("context_tx", {"transaction": arg, "on_success": {"reply": "OK"}})

        def identify(q, meta):
            inspect(q, meta)
            meta["worker"] = worker.marker in str(q["input"])

        def script(handler, q, meta):
            if not meta["worker"]:
                return respond(handler, q, meta)
            item = output_item("SKIP" if case == "skip" else action, len(m.rows))
            stream = final_stream(
                {
                    "id": "offline",
                    "model": MODEL,
                    "status": "completed",
                    "output": [item],
                    "usage": {
                        "input_tokens": 0,
                        "output_tokens": 0,
                        "input_tokens_details": {"cached_tokens": 0},
                    },
                }
            )
            stream.status = 200
            prepared = worker.stage(stream, meta)
            if prepared is None:
                return handler.send_error(409, "lab veto")
            handler.send_response(200)
            handler.send_header("Content-Type", "text/event-stream")
            handler.end_headers()
            handler.wfile.write(prepared.read())

        m.before_forward = identify
        m.admit_request = worker.admit
        m.script = script
        worker.submit()
        require(worker.ready.wait(10), "no candidate")
        require(
            worker.wire["reports"] == 8 and not worker.wire["protected"],
            "selected scope lost",
        )
        require(
            worker.result.get("intent") == ("skip" if case == "skip" else "merge"),
            "bad candidate",
        )
        job = worker.job
        require(
            Claim.read(job.path, job.owner)[0] == "prepared", "unexpected job state"
        )
        try:
            Claim(job.path, job.context, "competing reader")
        except sqlite3.IntegrityError:
            pass
        else:
            raise AssertionError("concurrent owner")

        before = f.turn("foreground", "ACK")
        require(
            before[0]["reports"] == 8 and before[0]["protected"], "premature mutation"
        )
        changes = {
            "conflict": '(revise report3 (note "corrected by user"))',
            "disjoint": '(create separate (note "another project"))',
            "protect": "(protect report3)",
            "counterexample": "(relate lab1 contradicts report4)",
        }
        if case in changes:
            tx = f"(context-tx (base-version 5) (reason correction) {changes[case]})"
            f.turn(
                "edit",
                ("context_tx", {"transaction": tx, "on_success": {"reply": "saved"}}),
                commits=1,
            )

        if case == "lost_ack":
            with patch.object(
                Claim, "reconcile", side_effect=ConnectionError("lost confirmation")
            ):
                try:
                    worker.settle(boundary="after reply")
                except ConnectionError:
                    pass
                else:
                    raise AssertionError("missing failpoint")
            require(
                Claim.read(job.path, job.owner)[0] == "sending", "unknown outcome freed"
            )
            m.restart_runtime()
            outcome = Claim.reconcile(job.path, job.owner, f.conn, f.b)
            require(outcome[0] == "committed" and outcome[2], "missing receipt")
            require(
                outcome == Claim.reconcile(job.path, job.owner, f.conn, f.b),
                "recovery unstable",
            )
        else:
            if case == "expired":
                with patch("work_cost_worker.time.time", return_value=job.deadline + 1):
                    Claim(job.path, job.context, "later project")
                require(Claim.read(job.path, job.owner)[0] == "expired", "stale claim")
            worker.settle(
                boundary="after reply",
                authorized=case != "revoked",
                needed=case != "cleared",
                cancelled=case == "cancelled",
            )
            if case in ("revoked", "cleared", "cancelled", "expired"):
                require(
                    worker.result["commits"] == 0
                    and worker.result["status"] == "aborted",
                    "cancelled worker committed",
                )
        require(worker.settle(boundary="late") is None, "duplicate release")
        expected = case in ("merge", "lost_ack", "disjoint")
        commits = f.conn.execute(
            "SELECT json_extract(payload,'$.transaction_id'),json_extract(payload,'$.auto_rebased') "
            "FROM events WHERE session_id=? AND root_turn_id=? "
            "AND topic='chat/context_tx_committed' LIMIT 2",
            (f.b, worker.root),
        ).fetchall()
        require(len(commits) == int(expected), "wrong commit count")
        if expected:
            require(bool(commits[0][1]) == (case == "disjoint"), "wrong rebase")
            require(
                Claim.read(job.path, job.owner)[2] == commits[0][0], "wrong receipt"
            )
        after = f.turn("followup", "ACK")
        require(after[0]["protected"], "protected content missing")
        require(
            after[0]["reports"] == (0 if expected else 7 if case == "conflict" else 8),
            "wrong visibility or loss of correction",
        )
        if expected:
            # This sample hash is deliberately absent from the merged summary.
            # Only the authorized original source can satisfy the follow-up.
            old, recalled = f.turn(
                "original-receipt", ("recall", {"frame_id": "report3"}), "ACK"
            )
            raw = f.conn.execute(
                "SELECT payload->>'text' FROM events WHERE session_id=? "
                "AND topic='chat/tool_output' AND payload->>'tool_name'='recall' "
                "ORDER BY rowid DESC LIMIT 1",
                (f.a,),
            ).fetchone()[0]
            graph = json.loads(raw)
            require(
                graph["root_frame_id"] == "report3"
                and graph["nodes"][0]["lifecycle"] == "retired"
                and digest(["completed", 3, 0])[:12] in raw
                and old["reports"] == 0
                and recalled["reports"] == 1,
                "lost source or unrequested re-exposure",
            )
        require(
            sum(bool(r.get("worker")) for r in m.rows) == 1, "unexpected worker retry"
        )
        print("PASS", case, flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument(
        "cases",
        nargs="*",
        default=[
            "merge",
            "lost_ack",
            "skip",
            "conflict",
            "disjoint",
            "protect",
            "counterexample",
            "revoked",
            "cleared",
            "cancelled",
            "expired",
        ],
    )
    a = p.parse_args()
    for case in a.cases:
        if case in ("space", "space_dense"):
            check_space(a.bin.resolve(), dense=case == "space_dense")
        else:
            check(a.bin.resolve(), case)
