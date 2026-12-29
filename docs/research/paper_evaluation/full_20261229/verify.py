"""Recalculate experiment outcomes using only the adjacent de-identified ledgers."""

import csv
import json
from collections import Counter, defaultdict
from decimal import Decimal as D
from pathlib import Path
from statistics import median

ROOT = Path(__file__).resolve().parent
if not __debug__:
    raise SystemExit("Run without -O to retain the integrity checks.")


def read(stem):
    with (ROOT / (stem + ".csv")).open(encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f))


def group(rows, *keys):
    result = defaultdict(list)
    for row in rows:
        result[tuple(row[k] for k in keys)].append(row)
    return result


def total(rows, k):
    return sum(D(r[k]) for r in rows)


def cost(rows, hit="cached", prefix=""):
    i, h, o = (total(rows, prefix + k) for k in ("input", hit, "output"))
    assert 0 <= h <= i and o >= 0
    return i - h + h / 20 + 5 * o


def reconcile(row, seq, prefix=""):
    known = [r for r in seq if r["input"]]
    assert len(seq) == int(row[prefix + "attempts"])
    assert len(seq) - len(known) == int(row[prefix + "unknown"])
    assert sum(int(r["error"]) for r in seq) == int(row[prefix + "errors"])
    for key in ("input", "hit", "output", "reasoning"):
        assert sum(D(r[key] or 0) for r in known) == D(row[prefix + key])
    assert cost(known, "hit") == D(row[prefix + "known_W"])
    if "idx" in row:
        later = [r for r in seq[1:] if r["input"]]
        assert cost(later, "hit") == D(row[prefix + "no_first_W"])


def learning():
    train = read("me07-train")
    test = read("me07-holdout")
    arms = {"morphz", "letta", "openclaw_mem0"}
    assert all(r["score"] in {"0", "1"} for r in test)
    assert len(train) == len(arms) * 3 and len(test) == len(arms) * 150
    domains = {"customer_support", "shopping_assistant", "travel"}
    assert {r["domain"] for r in train} == {r["domain"] for r in test} == domains
    for (domain,), rows in group(train, "domain").items():
        assert {v["arm"] for v in rows} == arms
        assert len({v["training_order_sha"] for v in rows}) == 1
        assert all(v["episodes"] == "100" for v in rows)
        cells = [v for v in test if v["domain"] == domain]
        for (arm,), arm_cells in group(cells, "arm").items():
            snapshots = {v["snapshot"] for v in arm_cells}
            assert len(snapshots) == 1 and len(next(iter(snapshots))) == 64
        assert {int(v["idx"]) for v in cells} == set(range(50))
        for pair in group(cells, "idx").values():
            assert len(pair) == len(arms) and {r["arm"] for r in pair} == arms
            assert len({r["task_digest"] for r in pair}) == 1
    req = group(read("me07-requests"), "domain", "idx", "arm")
    assert len(req) == len(train) + len(test)
    for row in train + test:
        seq = req[row["domain"], row.get("idx", "train"), row["arm"]]
        assert [int(r["n"]) for r in seq] == list(range(1, 1 + len(seq)))
        for r in seq:
            assert r["role"] in {
                "agent",
                "mem0",
                "agent_checkpoint",
                "summary",
                "evaluation",
                "unknown",
            }
            if r["role"] == "mem0":
                assert not r["effort"] and r["arm"] == "openclaw_mem0"
            elif r["role"] == "agent_checkpoint":
                assert r["effort"] in ("low", "high") and r["arm"] == "openclaw_mem0"
            else:
                assert r["effort"] == "high"
            assert bool(r["input"]) == bool(r["hit"]) == bool(r["output"])
        reconcile(row, seq)
        if "idx" in row:
            reconcile(
                row,
                [r for r in seq if r["role"] not in {"evaluation", "unknown"}],
                "agent_",
            )
        assert cost([row], "hit") == D(row["known_W"])
        assert D(row["input"]) - D(row["hit"]) == D(row["miss"])
    for (arm,), rows in group(test, "arm").items():
        for r in rows:
            assert cost([r], "hit", "agent_") == D(r["agent_known_W"])
        passed = sum(D(r["score"] or 0) for r in rows)
        no_score = sum(not r["score"] for r in rows)
        training = [v for v in train if v["arm"] == arm]
        tr = cost(training, "hit")
        agent = cost(rows, "hit", "agent_")
        print(
            "07",
            arm,
            "passed by domain",
            {
                d: sum(D(t["score"] or 0) for t in rows if t["domain"] == d)
                for d in sorted(domains)
            },
            "train + agent",
            tr + agent,
            "per success",
            round((tr + agent) / passed, 2),
            "agent-first",
            total(rows, "agent_no_first_W"),
            "unknown train, agent",
            total(training, "unknown"),
            total(rows, "agent_unknown"),
        )
        w = cost(rows, "hit")
        print(
            "07",
            arm,
            f"{passed}/{len(rows)}",
            "unscored",
            no_score,
            "train",
            tr,
            "test",
            w,
            "test-first",
            total(rows, "no_first_W"),
            "agent",
            cost(rows, "hit", "agent_"),
            "test/pass",
            round(w / passed, 2),
            "unknown",
            total(rows, "unknown"),
        )

    checks = read("me07-letta-checks")
    assert len(checks) == len({(r["domain"], r["idx"]) for r in checks}) == 150
    for r in checks:
        seen = req[r["domain"], r["idx"], "letta"]
        assert (
            r["isolation"] == r["recompiled"] == "1"
            and r["learning_instruction"] == "0"
        )
        assert (
            int(r["agent_sent"])
            == int(r["current_instruction"])
            == sum(z["role"] == "agent" for z in seen)
        )
        assert int(r["history_visible"]) == int(r["history_expected"]) > 0
        assert int(r["summary_attempts"]) == sum(z["role"] == "summary" for z in seen)
        assert int(r["agent_sent"]) > 0
    assert len({(r["domain"], r["idx"]) for r in test}) == 150
    print(
        "07 Letta first history fully visible",
        sum(x["history_expected"] == x["history_visible"] for x in checks),
    )
    lt = [
        r for r in read("me07-requests") if r["arm"] == "letta" and r["idx"] == "train"
    ]
    interrupted = [r for r in lt if r["included_interruption"] == "1"]
    assert len(interrupted) == 1 and cost(interrupted, "hit") == D("13473.20")
    assert sum(r["role"] == "summary" for r in lt) == 18
    for r in read("me07-extra"):
        assert cost([r], "hit") == D(r["known_W"])


def transport(trials, details):
    releases = json.loads((ROOT / "releases.json").read_text())
    assert (releases["model"], releases["effort"], releases["window"]) == (
        "gpt-6.3-astra",
        "high",
        262144,
    )
    probes = read("me08-probes")
    meter = probes + [r for rows in details.values() for r in rows]
    assert sorted(int(r["ordinal"]) for r in meter) == list(range(1, len(meter) + 1))
    assert {r["attempt"] for r in probes} <= {r["attempt"] for r in trials}
    for row in trials:
        name = row["attempt"]
        health = [r for r in probes if r["attempt"] == name]
        assert len(health) == int(row["probe"]) and cost(health) == D(row["probe_W"])
        is_morphz = row["arm"] == "morphz"
        if is_morphz:
            assert (
                row["release"] in releases["commits"].values()
                and len(row["binary"]) == 64
            )
        else:
            assert row["release"] == releases["codex"]
        seq = details[name,]
        assert sum(r["http"] == "503" for r in seq) == int(row["http503"])
        prev = {}
        for r in seq:
            assert r["morphz_tools"] == ("11" if is_morphz else "")
            t = r["thread"]
            assert bool(t) == bool(int(r["thread_known"]))
            if t and t in prev:
                assert (r["prior_n"], r["prior_items"]) == (
                    prev[t]["n"],
                    prev[t]["items"],
                )
                retained, before, now = (
                    int(r[k]) for k in ("matched", "prior_items", "items")
                )
                assert 0 <= retained <= min(before, now)
                assert int(r["append"]) == int(retained == before < now)
            else:
                assert not any(
                    r[k] for k in ("prior_n", "prior_items", "matched", "append")
                )
            if t:
                prev[t] = r
    for rows in group([r for r in trials if r["arm"] == "morphz"], "release").values():
        assert len({r["binary"] for r in rows}) == 1


def verify_selection():
    trials = read("me07-letta-attempts")
    by_task = group(trials, "domain", "idx")
    eligible = [x for x in read("me07-holdout") if x["arm"] == "letta"]
    selected = group(eligible, "domain", "idx")
    assert len({x["job_sha"] for x in trials}) == len(trials)
    assert len(selected) == 150 and by_task.keys() == selected.keys()
    pre = group(read("me07-letta-truncated"), "domain", "idx")
    post = group(read("me07-letta-replacements"), "domain", "idx")
    extra = {
        x["scope"]: x for x in read("me07-extra") if x["reason"] == "client_round_limit"
    }
    assert len(trials) == 150 + len(extra)
    assert pre.keys() == post.keys() == {("travel", "21"), ("travel", "27")}
    current = {(r["domain"], r["idx"]): r for r in read("me07-letta-checks")}
    for key, seq in by_task.items():
        (keep,) = [r for r in seq if r["outcome"] != "truncated"]
        (result,) = selected[key]
        assert keep["score"] == result["score"] and keep["score"] in ("0", "1")
        assert keep["lane"] == current[key]["lane"]
        assert {r["snapshot"] for r in seq} == {result["snapshot"]}
        if key not in pre:
            assert len(seq) == 1 and keep["outcome"] == "original"
            continue
        assert len(seq) == 2 and keep["outcome"] == "replacement"
        (rejected,) = [r for r in seq if r["outcome"] == "truncated"]
        assert not rejected["score"] and rejected["client_cap"] == "16"
        assert not keep["client_cap"] and keep["begin_utc"] > rejected["end_utc"]
        assert rejected["adapter_sha"] != keep["adapter_sha"]
        assert len(pre[key]) == 17 and all(
            r["stop"] == "requires_approval" for r in pre[key]
        )
        assert [int(r["returned"]) for r in pre[key]] == [1] * 16 + [0]
        spend = extra["-".join(key)]
        assert cost(pre[key]) == D(spend["known_W"])
        assert len(post[key]) <= 15 and all(
            r["requested"] == r["returned"] for r in post[key]
        )
        print(
            "07 Letta",
            *key,
            "excluded",
            cost(pre[key]),
            "new score",
            keep["score"],
            "longest exchange",
            max(int(r["returned"]) for r in post[key]),
        )
    last = read("me07-letta-travel-49")
    (last_attempt,) = by_task["travel", "49"]
    assert last_attempt["outcome"] == "original" and not last_attempt["client_cap"]
    assert len(last) == 15 and last[0]["returned"] == "19"
    assert all(v["requested"] == v["returned"] for v in last)
    common_tasks = set(selected) - set(pre)
    common = [
        x for x in read("me07-holdout") if (x["domain"], x["idx"]) in common_tasks
    ]
    for (arm,), rows in group(common, "arm").items():
        assert len(rows) == len(common_tasks)
        print(
            "07 excluding capped tasks",
            arm,
            total(rows, "score"),
            "of",
            len(rows),
            "answer cost",
            cost(rows, "hit", "agent_"),
        )


def paired():
    trials = read("me08-attempts")
    details = group(read("me08-requests"), "attempt")
    assert len({r["attempt"] for r in trials}) == len(trials) == len(details)
    assert len({r["ordinal"] for seq in details.values() for r in seq}) == sum(
        map(len, details.values())
    )
    for row in trials:
        seq = details[row["attempt"],]
        assert [int(r["n"]) for r in seq] == list(range(1, int(row["requests"]) + 1))
        assert all(
            bool(r["input"]) == bool(r["cached"]) == bool(r["output"]) for r in seq
        )
        known = [r for r in seq if r["input"]]
        assert len(seq) - len(known) == int(row["unknown"])
        for k in ("input", "cached", "output", "reasoning"):
            assert total(known, k) == D(row[k])
        assert cost(known) == D(row["known_W"]) == cost([row])
        assert cost([r for r in known if r["n"] != "1"]) == D(row["no_first_W"])
        assert cost(known[1:]) == D(row["no_first_measured_W"])
        assert all(
            row["route"] == ("Mac" if int(r["ordinal"]) <= 2733 else "Tokyo")
            for r in seq
        )
        if not row["reward"]:
            assert row["exception"] == "VerifierTimeoutError" and row["rank"] == "15"
        assert total(seq, "delivery_lost") == D(row["local_only"])
        assert total(seq, "failed") == D(row["fail"])
        assert sum(r["append"] == "1" for r in seq) == int(row["append"])
        assert sum(r["append"] != "" for r in seq) == int(row["compared"])
        if row["effective"] == "0":
            assert (
                row["exception"]
                and row["arm"] == "codex"
                and row["rank"] in {"17", "32", "58"}
            )
    nominated = [r for r in trials if r["effective"] == "1"]
    assert len({(r["rank"], r["arm"]) for r in nominated}) == len(nominated)
    scope = {r["rank"]: r for r in read("me08-scope")}
    assert len(scope) == 51 and len(nominated) == sum(
        int(x["launched"]) for x in scope.values()
    )
    missing = {k for k, v in scope.items() if not int(v["launched"])}
    assert len(trials) == 105 and len(nominated) == 102
    assert not missing and set(scope) == {v["rank"] for v in nominated}
    transport(trials, details)
    for (rank,), pair in group(nominated, "rank").items():
        assert len(pair) == int(scope[rank]["launched"]) == 2
        assert {v["task_package"] for v in pair} == {scope[rank]["package"]}
        assert {v["arm"] for v in pair if v["order"] == "1"} == {scope[rank]["first"]}
        complete = len(pair) == 2 and all(r["reward"] != "" for r in pair)
        assert all(int(r["paired"]) == int(complete) for r in pair)
    valid = [r for r in nominated if r["paired"] == "1"]
    assert len(valid) == sum(v["paired"] == "True" for v in scope.values()) * 2
    assert {v["rank"] for v in nominated if not v["reward"]} == {"15"}
    for agent in ("morphz", "codex"):
        check = json.loads((ROOT / f"me08-verifier-15-{agent}.json").read_text())
        assert check["source"]["patch"] == check["regrade"]["patch"]
        assert all(
            v["error"] == "VerifierTimeoutError" and v["reward"] is None
            for v in check.values()
        )
    for pair in group(valid, "rank").values():
        assert len(pair) == 2 and {r["arm"] for r in pair} == {"morphz", "codex"}
        assert len({r["task_package"] for r in pair}) == 1 and {
            r["order"] for r in pair
        } == {"1", "2"}
        assert all(D(r["reward"]) in (0, 1) for r in pair)
    matched = list(group(valid, "rank").values())
    wins = sum(int(D(r["reward"])) for r in valid if r["arm"] == "morphz")
    joint = sum(all(D(r["reward"]) == 1 for r in p) for p in matched)
    rival = sum(int(D(r["reward"])) for r in valid if r["arm"] == "codex")
    print(
        "08 both, Morphz only, Codex only, neither",
        joint,
        wins - joint,
        rival - joint,
        len(matched) - wins - rival + joint,
    )
    bad = {
        r["rank"]
        for r in trials
        if r["effective"] == "0"
        or any(int(r[k]) for k in ("unknown", "local_only", "no_meter"))
    }
    delegated = {
        r["rank"] for r in valid if r["arm"] == "morphz" and int(r["delegates"]) > 0
    }
    for label, excluded in [
        ("without affected network pairs", bad),
        ("without delegated tasks", delegated),
    ]:
        for (arm,), rows in group(
            [r for r in valid if r["rank"] not in excluded], "arm"
        ).items():
            print(
                "08",
                label,
                arm,
                total(rows, "reward"),
                "of",
                len(rows),
                "W",
                cost(rows),
            )
    for (arm,), rows in group(valid, "arm").items():
        all_attempts = [v for v in trials if v["arm"] == arm]
        p = total(rows, "reward")
        w = cost(rows)
        elapsed = [D(r["answer_exact_s"]) for r in rows]
        print(
            "08",
            arm,
            f"{p}/{len(rows)}",
            "W",
            w,
            "W-first",
            total(rows, "no_first_W"),
            "W-first-known",
            total(rows, "no_first_measured_W"),
            "W/pass",
            round(w / p, 2),
            "requests",
            total(rows, "requests"),
            "unknown",
            total(rows, "unknown"),
            "all attempts",
            cost(all_attempts),
            "extra probes",
            total(all_attempts, "probe_W"),
            "hit%",
            round(100 * total(rows, "cached") / total(rows, "input"), 3),
            "agent sec",
            round(sum(elapsed), 2),
            "median sec",
            round(median(elapsed), 2),
        )


def full_ledger():
    tables = (read("me07-train"), read("me07-holdout"), read("me07-extra"))
    state = sum(cost(rows, "hit") for rows in tables)
    tasks = read("me08-attempts")
    hosted = cost(tasks) + cost(read("me08-probes"))
    concurrent = cost(read("me09-requests"))
    missing = sum(total(rows, "unknown") for rows in tables) + total(tasks, "unknown")
    print("All archived attempts, including separately reported costs")
    print(
        "07",
        state,
        "08",
        hosted,
        "09",
        concurrent,
        "W",
        state + hosted + concurrent,
        "missing usage",
        missing,
    )


def concurrency():
    groups = group(read("me09-requests"), "group")
    checks = group(read("me09-checks"), "group")
    assert groups.keys() == checks.keys() and len(groups) == 4
    for k, seq in groups.items():
        prev = {}
        assert len(checks[k]) == len(seq) == 83
        for n, r in enumerate(seq, 1):
            s = r["session"]
            assert s in {"A", "B"} and int(r["n"]) == n
            if s in prev:
                assert (r["prior_n"], r["prior_items"]) == (
                    prev[s]["n"],
                    prev[s]["items"],
                )
                full = int(r["matched"]) == int(r["prior_items"]) < int(r["items"])
                assert int(r["append"]) == int(full)
            else:
                assert not r["append"] and r["seed"] == "1"
            prev[s] = r
        assert Counter((r["wave"], r["session"]) for r in seq) == Counter(
            (r["wave"], r["session"]) for r in checks[k]
        )
        assert all(r["passed"] in {"0", "1"} for r in checks[k])
        z = [v for v in seq if v["append"]]
        deltas = [v for v in z if v["seed"] == "0"]
        assert len(z) == 81
        print(
            "09",
            *k,
            "passed",
            total(checks[k], "passed"),
            "W",
            cost(seq),
            "W-first",
            cost(seq[1:]),
            "append",
            total(z, "append"),
            "/",
            len(z),
            "nonseed",
            total(deltas, "append"),
            "/",
            len(deltas),
        )


if __name__ == "__main__":
    paired()
    learning()
    verify_selection()
    concurrency()
    full_ledger()
