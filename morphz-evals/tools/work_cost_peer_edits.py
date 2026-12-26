"""Localize mixed receipt rebuilds without a provider. Writes only disposable stores."""

import argparse
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import environment, record, require
from work_cost_topology import MODEL, READ, Fixture, continuity
from work_cost_wire import respond


def observe(binary, mode, *, visible=False, candidate=False):
    with (
        TemporaryDirectory() as tmp,
        environment(
            binary, MODEL, "registered", Path(tmp), respond, max_requests=16
        ) as env,
    ):
        f = Fixture(env, Path(tmp), "shared" if visible else "isolated")
        base = f.baseline(mode)
        _, evidence = f.turn("peer", READ, other=True)
        require(evidence["file"] and evidence["peer"], "missing writer evidence")
        if visible:
            (base,) = f.turn("already-seen")
            require(base["file"], "missing overlap")
        target = f.conn.execute(
            "SELECT rowid FROM events INDEXED BY idx_events_topic WHERE topic='chat/tool_output' "
            "AND payload->>'tool_name'='read' ORDER BY rowid DESC LIMIT 1"
        ).fetchone()[0]
        source = f.conn.execute(
            "SELECT rowid FROM events INDEXED BY idx_events_topic WHERE topic='chat/user_message' "
            "AND session_id=? ORDER BY rowid DESC LIMIT 1",
            (f.b,),
        ).fetchone()[0]
        operations = {
            "remove": f"(retire @e{target})",
            "create": "(create audit-sky (note TESTFRAME_998))",
            "derive": f"(derive audit-sky (from @e{source}) (note TESTFRAME_998))",
        }
        for i, step in enumerate(mode.split("/")):
            edits = " ".join(operations[name] for name in step.split("+"))
            tx = (
                "context_tx",
                {
                    "transaction": f"(context-tx (base-version {i}) (reason reviewed) {edits})"
                },
            )
            _, committed = f.turn(f"commit-{i}", tx, other=True, commits=1)
        reader, next_request = f.finish(mode)
        require(
            reader["version"] == committed["version"] == mode.count("/") + 1,
            "wrong version",
        )
        require(
            reader["received"]["properties"] == base["received"]["properties"],
            "provider settings changed",
        )
        if not visible:
            require(
                not any(
                    x["peer"] or x["file"] for x in f.meter.rows if x["session"] == f.a
                ),
                "private evidence appeared on reader wire",
            )
        if "remove" in mode:
            require(
                not any(x["file"] for x in (committed, reader, next_request)),
                "retired file replayed",
            )
        require(
            all(x["mind"] == (mode != "remove") for x in (reader, next_request)),
            "shared fact not visible",
        )
        n = base["stable"]
        common = 0
        for a, b in zip(base["parts"][:n], reader["parts"]):
            if a != b:
                break
            common += 1
        if mode in ("create", "derive", "remove") and not visible:
            continuity(mode, base, reader, ("reuse", "append_mind"))
        elif visible:
            require(
                common < n and reader["reason"] not in ("append_mind", "reuse"),
                "kept a prefix containing removed evidence",
            )
        elif candidate or "+" not in mode:
            continuity(mode, base, reader, "append_mind")
        else:
            require(
                reader["reason"] == "mind_receipt_missing" and common < n,
                "expected original mixed-commit rejection",
            )
        return {
            "mode": mode,
            "visible": visible,
            "stable": n,
            "matched": common,
            "reason": reader["reason"],
            "following": next_request["reason"],
        }


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument(
        "--candidate",
        action="store_true",
        help="Require hidden mixed writes to preserve the prefix.",
    )
    a = p.parse_args()
    require(not a.out.exists(), "refuse to overwrite evidence")
    result = []
    for case in [
        "create",
        "derive",
        "remove",
        "create+remove",
        "derive+remove",
        "create/remove",
        "derive/remove",
    ]:
        result.append(observe(a.bin.resolve(), case, candidate=a.candidate))
        print(result[-1], flush=True)
    for case in ("create+remove", "derive+remove"):
        result.append(
            observe(a.bin.resolve(), case, visible=True, candidate=a.candidate)
        )
        print(result[-1])
    record(a.out, result)
