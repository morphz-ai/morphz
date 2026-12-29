"""Reconstruct the replacement cohort and reconcile its incremental cost, offline."""

import csv
import json
import re
import sys
from collections import Counter
from decimal import Decimal as D
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import verify as original

ARM = "morphz"
DOMAIN = "customer_support"
V5 = "b6804ed349814de8724d153bdb8314c9421671e0"
BINARY = "639885a21a0fe9f0e230f23edd72ed207a61b2156d0658425592544c93e2c50c"
SNAPSHOT = "d7d5d1e94022e11389d8384efbe15ecd9b1ecff92b1b45072798e962c21c5fdb"
ATTEMPTS = 50
ORDER = [str(i) for i in range(ATTEMPTS)]
KEYS = (
    "attempts",
    "unknown",
    "errors",
    "input",
    "hit",
    "miss",
    "output",
    "reasoning",
    "known_W",
)


def read(file):
    with (HERE / file).open(encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f))


def target(row):
    return row["arm"] == ARM and row["domain"] == DOMAIN


def numbers(records, prefix=""):
    return {k: original.total(records, prefix + k) for k in KEYS}


def unpack(seq):
    known = [x for x in seq if x["input"]]
    for row in seq:
        assert bool(row["input"]) == bool(row["hit"]) == bool(row["output"])
        assert row["error"] in {"0", "1"}
        if row["input"]:
            assert 0 <= int(row["hit"]) <= int(row["input"])
            assert 0 <= int(row["reasoning"] or 0) <= int(row["output"])
        else:
            assert row["error"] == "1"
    out = {
        "attempts": D(len(seq)),
        "unknown": D(len(seq) - len(known)),
        "errors": original.total(seq, "error"),
    }
    for key in ("input", "hit", "output", "reasoning"):
        out[key] = sum((D(row[key] or 0) for row in known), D(0))
    out["miss"] = out["input"] - out["hit"]
    out["known_W"] = original.cost(known, "hit") if known else D(0)
    return out


def check_training_events(old, new):
    # Pair successful training events with their own meter, skipping recovery attempts.
    trace = read("training_events.csv")
    assert len(trace) == 140
    for version, source in [
        ("v1", old[30:]),
        ("v2", [x for x in new[30:] if x["episode"]]),
    ]:
        events = [x for x in trace if x["version"] == version]
        assert len(events) == len(source) == 70
        for n, (event, row) in enumerate(zip(events, source), 31):
            assert int(event["episode"]) == n
            assert event["ordinal"] == row.get("ordinal", row["n"])
            assert event["seed"] in {"0", "1"}
            assert all(event[k] == row[k] for k in ("input", "hit", "output"))
        print(
            "Learning 31-100",
            version,
            "seeds",
            original.total(events, "seed"),
            "reasons",
            dict(Counter(x["reason"] for x in events)),
        )


def check_training(release, old, wire, extra):
    rows = read("training.csv")
    assert len(rows) == 106 and [int(x["n"]) for x in rows] == list(range(1, 107))
    assert all(target(x) and x["idx"] == "train" for x in rows)
    assert [int(x["episode"]) for x in rows if x["episode"]] == list(range(1, 101))
    assert [int(r["ordinal"]) for r in rows] == list(range(1, 31)) + list(range(1, 77))
    assert [r["version"] for r in rows] == ["v1"] * 30 + ["v2"] * 76
    assert all(
        x["role"] == "agent"
        and x["effort"] == "high"
        and x["error"] == "0"
        and x["http"] == "200"
        for x in rows
        if x["episode"]
    )
    assert [int(x["ordinal"]) for x in rows if x["error"] == "1"] == [5, 6, 7, 8, 9]
    for x in rows[34:39]:
        assert (x["http"], x["role"], x["effort"]) == ("503", "agent", "high")
        assert not x["episode"] and not x["input"]
    probes = [r for r in rows if r["role"] == "probe"]
    assert (
        probes == [rows[39]] and probes[0]["http"] == "200" and not probes[0]["episode"]
    )
    assert unpack(probes)["known_W"] == 357
    assert old["training_order_sha"] == release["training_order_sha"]
    old_wire = [r for r in wire if r["idx"] == "train"]
    check_training_events(old_wire, rows)
    assert len(old_wire) == 100 and unpack(old_wire) == numbers([old])
    assert all(
        all(r[k] == v for k, v in prev.items())
        for r, prev in zip(rows[:30], old_wire[:30])
    )
    # The earlier total already included this entire 76-attempt continuation.
    (supplement,) = [
        r for r in extra if r["arm"] == ARM and r["reason"] == "training_repair"
    ]
    assert unpack(rows[30:]) == numbers([supplement])
    official = unpack([r for r in rows if r["role"] == "agent"])
    omitted = unpack(old_wire[30:])
    assert official["unknown"] == 5 and official["attempts"] == 105
    assert official["known_W"] == D("6381088.20")
    assert omitted["known_W"] == D("9791676.50")
    for key in KEYS:
        assert official[key] + omitted[key] + unpack(probes)[key] == D(old[key]) + D(
            supplement[key]
        )
    return official, omitted, unpack(probes)


def check_trials():
    meta = json.loads((HERE / "release.json").read_text())
    commits = json.loads((HERE.parent / "releases.json").read_text())["commits"]
    assert (meta["commit"], meta["binary"], meta["snapshot"]) == (V5, BINARY, SNAPSHOT)
    assert commits["v5"] == V5 and meta["tag"] == "paper-20261229-full-v5"
    assert (meta["domain"], meta["model"], meta["effort"], meta["window"]) == (
        DOMAIN,
        "gpt-6.3-astra",
        "high",
        262144,
    )
    assert meta["training"] == [
        {"first": 1, "last": 30, "commit": commits["v1"]},
        {"first": 31, "last": 100, "commit": commits["v2"]},
    ]
    old = original.read("me07-holdout")
    previous = [r for r in old if target(r)]
    current = read("holdout.csv")
    proof = read("evidence.csv")
    for table in [previous, current, proof]:
        assert [r["idx"] for r in table] == ORDER
    assert all(
        target(r) and r["version"] == "v5" and r["snapshot"] == SNAPSHOT
        for r in current
    )
    assert all(r["version"] == "v1" and r["snapshot"] != SNAPSHOT for r in previous)
    for k in ("job_sha256", "wire_sha256", "trial_sha256", "archive_sha256"):
        assert all(re.fullmatch("[0-9a-f]{64}", r[k]) for r in proof)
        assert len({r[k] for r in proof}) == ATTEMPTS
    attempts = read("requests.csv")
    detail = original.group(attempts, "idx")
    assert len(detail) == ATTEMPTS and all(target(r) for r in attempts)
    for orig, row, verified in zip(previous, current, proof):
        assert orig["task_digest"] == row["task_digest"] and row["score"] in {"0", "1"}
        assert (
            verified["launch_commit"],
            verified["binary"],
            verified["snapshot"],
        ) == (V5, BINARY, SNAPSHOT)
        assert verified["integrity"] == verified["agent_match"] == "1"
        assert int(verified["zero_request_startup_errors"]) == int(int(row["idx"]) < 6)
        seq = detail[row["idx"],]
        assert [int(r["n"]) for r in seq] == list(range(1, len(seq) + 1))
        assert int(verified["probe"]) == sum(r["role"] == "probe" for r in seq)
        assert all(
            r["role"] in {"agent", "evaluation", "probe", "unknown"} for r in seq
        )
        assert all(r["effort"] == "high" for r in seq if r["role"] != "probe")
        agent = [r for r in seq if r["role"] == "agent"]
        events = [r for r in agent if r["input"]]
        assert int(verified["events"]) == len(events) > 0
        assert all(r["seed"] in {"1", "0"} and r["delta"] for r in events)
        assert events[0]["seed"] == "1"
        for prefix, used in [
            ("", [r for r in seq if r["role"] != "probe"]),
            ("agent_", agent),
        ]:
            original.reconcile(row, used, prefix)
            assert unpack(used) == numbers([row], prefix)
    # Replace by identity only, never by score or cost.
    chosen = {r["idx"]: r for r in current}
    updated = [chosen[r["idx"]] if target(r) else r for r in old]
    assert (
        len(updated) == len({(r["domain"], r["idx"], r["arm"]) for r in updated}) == 450
    )
    assert sum(a != b for a, b in zip(old, updated)) == 50
    for group in original.group(updated, "domain", "idx").values():
        assert len(group) == 3 and len({r["task_digest"] for r in group}) == 1
    return meta, previous, current, updated, attempts


def counts(table, arm, training):
    subset = [r for r in table if r["arm"] == arm]
    assert len(subset) == 150
    tr = numbers([r for r in training if r["arm"] == arm])
    agent = numbers(subset, "agent_")
    all_test = numbers(subset)
    scores = {
        d: original.total(rr, "score")
        for (d,), rr in original.group(subset, "domain").items()
    }
    passed = sum(scores.values())
    w = tr["known_W"] + agent["known_W"]
    return dict(
        arm=arm,
        **scores,
        passed=passed,
        training_W=tr["known_W"],
        train_unknown=tr["unknown"],
        agent_W=agent["known_W"],
        total_W=w,
        per_pass_W=round(w / passed, 2),
        test_with_evaluation_W=all_test["known_W"],
        test_unknown=all_test["unknown"],
        agent_no_first_W=original.total(subset, "agent_no_first_W"),
        **{k: v for k, v in agent.items() if k != "known_W"},
    )


def compare(older, newer):
    assert len(older) == len(newer)
    a = {(x["domain"], x["idx"]): int(x["score"]) for x in older}
    b = {(x["domain"], x["idx"]): int(x["score"]) for x in newer}
    assert a.keys() == b.keys()
    return {
        "both": sum(a[k] * b[k] for k in a),
        "first_only": sum(a[k] > b[k] for k in a),
        "second_only": sum(a[k] < b[k] for k in a),
        "neither": sum(a[k] + b[k] == 0 for k in a),
    }


def table_lines(prev, updated, oldtrain, training):
    for label, rows, train in [
        ("previous", prev, oldtrain),
        ("selected", updated, training),
    ]:
        a = [r for r in rows if r["arm"] == ARM]
        for arm in ("morphz", "letta", "openclaw_mem0"):
            cell = counts(rows, arm, train)
            b = [r for r in rows if r["arm"] == arm]
            yield dict(scope=label, **cell, **compare(a, b))


def breakdown(wires, old, new):
    for label, wire, scores in wires:
        by_task = original.group([v for v in wire if v["role"] == "agent"], "idx")
        assert {idx for (idx,) in by_task} == set(ORDER)
        head = [z[0] for z in by_task.values()]
        tail = [r for z in by_task.values() for r in z[1:]]
        info = numbers(scores, "agent_")
        assert unpack(head + tail) == info
        assert unpack(tail)["known_W"] == original.total(scores, "agent_no_first_W")
        for where, seq in [("all", head + tail), ("first", head), ("later", tail)]:
            yield dict(scope=label, part=where, **unpack(seq))
    print("Customer pairs, previous then selected", compare(old, new))


def audit():
    meta, previous, current, updated, attempts = check_trials()
    original_training = original.read("me07-train")
    old_requests = [x for x in original.read("me07-requests") if target(x)]
    extra = original.read("me07-extra")
    orig = original.read("me07-holdout")
    (old_train,) = [x for x in original_training if target(x)]
    official, retired, probe = check_training(meta, old_train, old_requests, extra)
    training = [dict(r, **official) if target(r) else r for r in original_training]
    result = list(table_lines(orig, updated, original_training, training))
    assert result[1]["passed"] == result[4]["passed"] == 122
    assert result[2]["passed"] == result[5]["passed"] == 114
    assert result[3]["passed"] - result[0]["passed"] == original.total(
        current, "score"
    ) - original.total(previous, "score")
    parts = list(
        breakdown(
            [
                (
                    "previous",
                    [v for v in old_requests if v["idx"] != "train"],
                    previous,
                ),
                ("selected", attempts, current),
            ],
            previous,
            current,
        )
    )
    probes = unpack([r for r in attempts if r["role"] == "probe"])
    # All previous expenses stay in the ledger, even the replaced observations.
    # The added training suffix was already there, under training_repair.
    earlier = numbers(original_training + orig + extra)
    additional = unpack(attempts)
    keep = [
        r for r in extra if not (r["arm"] == ARM and r["reason"] == "training_repair")
    ]
    ledger = [
        ("active_training", numbers(training)),
        ("active_test_with_evaluation", numbers(updated)),
        ("other_previous_expenses", numbers(keep)),
        ("unused_v1_training_31_to_100", retired),
        ("unused_v1_tests_with_evaluation", numbers(previous)),
        ("training_recovery_probe", probe),
        ("new_test_probes", probes),
    ]
    ledger_sum = numbers([r for _, r in ledger])
    assert all(earlier[k] + additional[k] == ledger_sum[k] for k in KEYS)
    assert ledger_sum["known_W"] == D("207285800.80") + additional["known_W"]
    assert ledger_sum["unknown"] == 174 + additional["unknown"]
    assert numbers(current)["known_W"] + probes["known_W"] == additional["known_W"]
    remaining = (
        original.cost(original.read("me08-attempts"))
        + original.cost(original.read("me08-probes"))
        + original.cost(original.read("me09-requests"))
    )
    assert remaining == D("30102769.20")
    print(
        "Operational ME-07 W", ledger_sum["known_W"], "missing", ledger_sum["unknown"]
    )
    print(
        "Operational total W",
        ledger_sum["known_W"] + remaining,
        "missing",
        ledger_sum["unknown"]
        + original.total(original.read("me08-attempts"), "unknown"),
    )
    print("Increment W", additional["known_W"], "probe W", probes["known_W"])
    print(
        "Customer passes",
        original.total(current, "score"),
        "agent W",
        parts[3]["known_W"],
        "no first W",
        parts[5]["known_W"],
    )
    print("Events", dict(Counter(x["delta"] for x in attempts if x["delta"])))
    for v in result[3:]:
        print(
            v["arm"],
            "passes",
            v["passed"],
            "train W",
            v["training_W"],
            "agent W",
            v["agent_W"],
            "total W",
            v["total_W"],
            "per pass W",
            v["per_pass_W"],
        )
    return (
        {
            "comparison.csv": result,
            "customer_parts.csv": parts,
            "accounting.csv": [
                dict(category=key, **metrics) for key, metrics in ledger
            ],
        },
        updated,
        training,
    )


if __name__ == "__main__":
    derived, _, _ = audit()
    for name, records in derived.items():
        ref = read(name)
        assert [
            {key: str(value) for key, value in row.items()} for row in records
        ] == ref, name
    print("All three derived tables match.")
