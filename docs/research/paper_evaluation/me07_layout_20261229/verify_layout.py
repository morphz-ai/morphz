"""Check the new ME-07 cohort against the locked inputs and prior selected controls."""

import csv
import hashlib
import io
import json
import re
import sys
from collections import Counter, defaultdict
from contextlib import redirect_stdout
from decimal import Decimal as D
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASE = HERE.parent / "full_20261229"
sys.path.insert(0, str(BASE / "customer_repaired"))
import verify_customer as previous

original = previous.original
COMMIT = "4b04b505167af3adde1f3a26c088210da0b2df11"
TREE = "b35abf3acc36e4e9186533b4ba404be86d0ebd6c"
BINARY = "31524e8a2d25f7b1477f7590d216367f46a6af19c8c19a61b5c9c07396d8656a"
INPUTS = "972ddd4c77e54dc45845fe2528c35faf35c8fe7a305ac06ab36474235f665731"
DOMAINS = ("customer_support", "shopping_assistant", "travel")
ARMS = ("morphz", "letta", "openclaw_mem0")


def read(name):
    with (HERE / (name + ".csv")).open(encoding="utf-8", newline="") as fp:
        return list(csv.DictReader(fp))


def read_json(name):
    return json.loads((HERE / (name + ".json")).read_bytes())


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def hexes(row, *keys):
    assert all(re.fullmatch("[a-f0-9]{64}", row[key]) for key in keys)


def unique(rows, *keys):
    mapping = {tuple(r[k] for k in keys): r for r in rows}
    assert len(mapping) == len(rows)
    return mapping


def string_rows(rows):
    return [{k: str(v) for k, v in r.items()} for r in rows]


def baseline():
    with redirect_stdout(io.StringIO()):
        derived, holds, trains = previous.audit()
    for name, rows in derived.items():
        assert string_rows(rows) == previous.read(name), name
    return holds, trains, previous.numbers(derived["accounting.csv"])


def admission():
    data = read_json("inputs")
    assert sha(HERE / "inputs.json") == INPUTS
    for filename, expected in data["reference"].items():
        assert sha(BASE / filename) == expected
    assert data["arms"] == ["morphz"] and data["experience"] == [100]
    assert data["training_start"] == "empty" and data["window"] == 262144
    assert data["model"] == "gpt-6.3-astra" and data["effort"] == "high"
    assert set(data["domains"]) == set(DOMAINS)
    release = read_json("release")
    assert release["binary"] == BINARY and release["inputs"] == INPUTS
    assert release["commit"] == COMMIT and release["tree"] == TREE
    assert release["adapter"] == data["adapter_source"] and release["concurrency"] == 6
    assert release["hashes"]["inputs.json"] == INPUTS
    for key in ("model", "effort", "window", "protocol", "protocol_sorted", "evaluator",
                "adapter_patch", "upstream_version", "order", "reference", "driver"):
        assert data[key] == release[key], key
    return data


def valid_requests(seq, train=False):
    assert seq and [int(x["n"]) for x in seq] == list(range(1, len(seq) + 1))
    for r in seq:
        assert r["arm"] == "morphz"
        if r["included_interruption"] == "1":
            assert train and r["domain"] == "customer_support" and r["n"] == "93"
            assert not r["episode"] and r["input"] == "210484" and r["output"] == "629"
            assert previous.unpack([r])["known_W"] == D("56765")
        else:
            assert r["included_interruption"] == "0"
        assert r["role"] in ("agent", "probe", "unclassified", "evaluation")
        assert (r["idx"] == "train") == train
        if train:
            assert r["role"] in ("agent", "probe")
        else:
            assert not r["episode"]
        if r["role"] == "evaluation":
            assert r["detail"] in ("judge", "user_simulator")
        else:
            assert r["detail"] == r["role"]
        if r["role"] != "probe":
            assert r["effort"] == "high"
        assert r["disconnected"] == r["included_interruption"]
        if r["error"] == "0":
            assert r["http"] == "200" and r["input"] and r["provider_status"] == "completed"
        if r["same_body_completed_at"]:
            n = int(r["same_body_completed_at"])
            assert int(r["n"]) < n <= len(seq)
            assert seq[n-1]["provider_status"] == "completed"
            assert seq[n-1]["role"] == r["role"]
        assert D(r["elapsed_s"]) >= 0
        if r["role"] == "agent" and r["input"] and not int(r["error"]) and not int(r["included_interruption"]):
            assert r["delta"] and r["seed"] in {"0", "1"}
            assert r["maintenance"] in ("True", "False") and r["retry"] in ("True", "False")
    previous.unpack(seq)


def verify_totals(record, requests, prefix=""):
    original.reconcile(record, requests, prefix)
    assert previous.unpack(requests) == previous.numbers([record], prefix)


def check_training(data, old):
    evidence = read("freezes")
    summaries = read("train")
    episodes = read("episodes")
    wire = read("training_requests")
    freeze = unique(evidence, "domain")
    totals = unique(summaries, "domain")
    samples = unique(episodes, "domain", "episode")
    calls = original.group(wire, "domain")
    assert len(freeze) == len(totals) == len(calls) == 3
    assert len(samples) == 300 and len({r["snapshot"] for r in evidence}) == 3
    for d in DOMAINS:
        config = data["domains"][d]
        ev, row, seq = freeze[d,], totals[d,], calls[d,]
        assert ev["initial_mind"] == ev["initial_tx"] == "0"
        assert ev["binary"] == BINARY and ev["commit"] == COMMIT
        hexes(ev, "snapshot", "progress", "receipt", "wire_sha256")
        assert ev["snapshot"] not in data["forbidden_prior_snapshots"]
        assert row["arm"] == "morphz" and int(row["episodes"]) == 100
        original_orders = {r["training_order_sha"] for r in old if r["domain"] == d}
        assert original_orders == {config["order"]} == {row["training_order_sha"]}
        valid_requests(seq, train=True)
        verify_totals(row, [r for r in seq if r["role"] == "agent"])
        bound = [r for r in seq if r["episode"]]
        assert all((r["role"] == "agent" and r["error"] == "0" and
                    r["included_interruption"] == "0") == bool(r["episode"]) for r in seq)
        indices = [int(r["episode"]) for r in bound]
        assert indices == sorted(indices)
        parts = original.group(bound, "episode")
        assert len(parts) == len(config["training"]) == 100
        for i, item in enumerate(config["training"], 1):
            assert item["index"] == i
            event = samples[d, str(i)]
            assert event["canonical_sha256"] == item["canonical"]
            assert event["source_sha256"] == item["source"]
            assert event["transaction_committed"] == "1"
            verify_totals(event, parts[str(i),])
        last = samples[d, "100"]
        assert ev["final_mind"] == last["mind_version"]
        assert ev["final_tx"] == last["context_tx_commits"]
    return freeze, summaries, wire


def check_test(data, freeze, old):
    holds = read("holdout")
    detail = read("requests")
    proofs = unique(read("evidence"), "domain", "idx")
    tests = unique(holds, "domain", "idx")
    groups = original.group(detail, "domain", "idx")
    assert groups.keys() == proofs.keys() == tests.keys() and len(tests) == 150
    assert len({p["archive_sha256"] for p in proofs.values()}) == 150
    prior = original.group(old, "domain", "idx")
    for d in DOMAINS:
        assert len(data["domains"][d]["tasks"]) == 50
        for i, locked in enumerate(data["domains"][d]["tasks"]):
            key = d, str(i)
            row, ev, seq = tests[key], proofs[key], groups[key]
            assert locked["domain"] == d and locked["index"] == i and locked["experience"] == 100
            assert row["arm"] == "morphz" and row["version"] == COMMIT[:9]
            assert ev["commit"] == COMMIT and ev["binary"] == BINARY
            assert ev["snapshot"] == row["snapshot"] == freeze[d,]["snapshot"]
            assert ev["snapshot"] not in {r["snapshot"] for r in prior[key]}
            assert D(ev["start"]) >= D(freeze[d,]["end"])
            assert ev["task_sha256"] == locked["task"] and ev["cell_sha256"] == locked["cell_hash"]
            assert {r["task_digest"] for r in prior[key]} == {row["task_digest"]} == {locked["task_digest"]}
            hexes(ev, "trial_sha256", "job_sha256", "archive_sha256", "wire_sha256")
            assert ev["integrity"] == ev["matched_custom"] == ev["agent_match"] == "1"
            assert ev["official"] == "0" and ev["terminal"] == ev["reportable"] == "1"
            assert row["score"] == ev["score"] and ev["score"] in ("0", "1")
            assert D(row["elapsed_s"]) >= 0
            valid_requests(seq)
            agent = [r for r in seq if r["role"] == "agent"]
            assert int(ev["events"]) == sum(bool(r["input"]) for r in agent) > 0
            assert int(ev["meter_complete"]) == int(all(r["input"] for r in seq))
            assert any(r["role"] == "evaluation" for r in seq)
            verify_totals(row, agent, "agent_")
            verify_totals(row, [r for r in seq if r["role"] != "probe"])
    return holds, detail, list(proofs.values())


def check_interruptions(requests, evidence):
    more = read("incomplete")
    valid_requests(more)
    assert len(more) == 12
    assert {(row["domain"], row["idx"]) for row in more} == {("shopping_assistant", "9")}
    assert [r["http"] for r in more[-4:]] == ["502", "503", "503", "503"]
    assert all(r["detail"] == "user_simulator" and not r["input"] for r in more[-4:])
    packets = original.group(requests, "domain", "idx")
    table = unique(evidence, "domain", "idx")
    interruptions = read("interruptions")
    assert [r["idx"] for r in interruptions] == ["8", "9", "10"]
    segments = []
    for row in interruptions:
        d, i = row["domain"], row["idx"]
        assert d == "shopping_assistant"
        hexes(row, "original_job", "original_wire", "original_archive", "recovery_job", "recovery_wire")
        ev = table[d, i]
        assert row["mode"] == ev["recovery"]
        assert D(row["original_start"]) < D(row["original_end"]) < D(row["recovery_start"]) < D(row["recovery_end"])
        packet = packets[d, i]
        if i == "9":
            assert row["mode"] == "resume"
            assert (ev["start"], ev["end"]) == (row["recovery_start"], row["recovery_end"])
            assert (ev["job_sha256"], ev["wire_sha256"]) == (row["recovery_job"], row["recovery_wire"])
            before, after = more, packet
            segments.append(dict(start=row["original_start"], end=row["original_end"]))
        else:
            assert row["mode"] == "score"
            assert (ev["start"], ev["end"]) == (row["original_start"], row["original_end"])
            assert (ev["job_sha256"], ev["wire_sha256"]) == (row["original_job"], row["original_wire"])
            assert row["original_archive"] == ev["archive_sha256"]
            split = int(row["original_requests"])
            before, after = packet[:split], packet[split:]
            assert len(after) == 2 and all(v["detail"] == "judge" and v["error"] == "0" for v in after)
            segments.append(dict(start=row["recovery_start"], end=row["recovery_end"]))
        assert sum(bool(v["input"]) for v in before) == int(row["original_measured"])
        for name, segment in [("original", before), ("recovery", after)]:
            assert len(segment) == int(row[name + "_requests"])
            assert D(row[name + "_W"]) == previous.unpack(segment)["known_W"]
    assert sum(bool(r["recovery"]) for r in evidence) == 3
    return more, segments


def concurrency(freezes, evidence):
    entries = []
    for r in list(freezes.values()) + evidence:
        start, end = D(r["start"]), D(r["end"])
        assert start < end
        entries.extend(((start, 1), (end, -1)))
    active = peak = 0
    for _, shift in sorted(entries):
        active += shift
        peak = max(active, peak)
        assert 0 <= active <= 6
    assert active == 0
    return peak, max(entries)[0] - min(entries)[0]


def subset(rows, arm, domain=None):
    return [r for r in rows if r["arm"] == arm and (domain is None or domain == r["domain"])]


def paired(answers, train, old, old_train):
    pairs, domains = [], []
    for kind, arm in (("layout", "morphz"), ("previous", "morphz"),
                      ("control", "letta"), ("control", "openclaw_mem0")):
        tests = answers if kind == "layout" else old
        learning = train if kind == "layout" else old_train
        rows = subset(tests, arm)
        assert len(rows) == 150
        for d in DOMAINS:
            g = subset(rows, arm, d)
            h = subset(learning, arm, d)
            assert len(g) == 50 and len(h) == 1
            n = previous.numbers(g, "agent_")
            score = original.total(g, "score")
            system = n["known_W"] + D(h[0]["known_W"])
            domains.append(dict(scope=kind, arm=arm, domain=d, passed=score,
                                training_W=h[0]["known_W"], agent_W=n["known_W"],
                                total_W=system, per_pass_W=round(system / score, 2) if score else "",
                                agent_no_first_W=original.total(g, "agent_no_first_W"),
                                evaluation_W=original.total(g, "known_W") - n["known_W"],
                                **{k: v for k, v in n.items() if k != "known_W"},
                                **previous.compare([x for x in answers if x["domain"] == d], g)))
        counts = previous.counts(tests, arm, learning)
        pairs.append(dict(scope=kind, **counts, **previous.compare(answers, rows)))
    return pairs, domains


def breakdown(wire, tests):
    groups = []
    for d in (*DOMAINS, "total"):
        learning = [r for r in wire if d in (r["domain"], "total")]
        heldout = [r for r in tests if d in (r["domain"], "total")]
        first = [v[0] for v in original.group(
            [r for r in heldout if r["role"] == "agent"], "domain", "idx"
        ).values()]
        for phase, group in (
            ("learning", [x for x in learning if x["role"] == "agent"]),
            ("agent", [x for x in heldout if x["role"] == "agent"]),
            ("agent_first_subset", first),
            ("user_simulator", [x for x in heldout if x["detail"] == "user_simulator"]),
            ("judge", [x for x in heldout if x["detail"] == "judge"]),
            ("unclassified", [x for x in heldout if x["role"] == "unclassified"]),
            ("probe", [x for x in learning + heldout if x["role"] == "probe"]),
        ):
            counts = previous.unpack(group)
            hit = round(100 * counts["hit"] / counts["input"], 5) if counts["input"] else ""
            groups.append(dict(domain=d, phase=phase, **counts, hit_pct=hit))
    return groups


def transitions(wire, tests):
    totals = defaultdict(list)
    for name, rows in (("learning", wire), ("holdout", tests)):
        for r in rows:
            if r["delta"]:
                totals[name, r["domain"], r["delta"]].append(r)
    return [dict(phase=phase, domain=d, reason=why,
                 seeds=sum(int(r["seed"]) for r in rows),
                 maintenance=sum(r["maintenance"] == "True" for r in rows),
                 retries=sum(r["retry"] == "True" for r in rows), **previous.unpack(rows))
            for (phase, d, why), rows in sorted(totals.items())]


def first_steps(wires):
    groups = defaultdict(list)
    for r in wires:
        if r["role"] == "agent":
            groups[r["domain"], r["idx"]].append(r)
    table = []
    for domain in DOMAINS:
        for step in (1, 2, 3):
            rows = [r for (d, _), seq in groups.items() if d == domain
                    for r in (seq[step - 1:step] if step != 3 else seq[2:])]
            counts = previous.unpack(rows)
            table.append(dict(domain=domain, stage=("first", "second", "rest")[step - 1],
                              questions=len({r["idx"] for r in rows}), **counts,
                              contract_changed=sum(r["delta"] == "contract_changed" for r in rows),
                              new_seed=sum(r["seed"] == "1" for r in rows),
                              reuse=sum(r["delta"] == "reuse" for r in rows)))
    assert previous.numbers(table) == previous.unpack([r for r in wires if r["role"] == "agent"])
    return table


def audit():
    if not __debug__:
        raise RuntimeError("Use ordinary Python without -O")
    data = admission()
    old, old_train, prior = baseline()
    freeze, train, w = check_training(data, old_train)
    answers, h, evidence = check_test(data, freeze, old)
    more, segments = check_interruptions(h, evidence)
    peak, duration = concurrency(freeze, evidence + segments)
    assert set(ARMS) == {r["arm"] for r in old}
    assert len(old) == 450 and len(old_train) == 9
    pairs, domain_rows = paired(answers, train, old, old_train)
    stages = breakdown(w, h)
    included = [r for r in stages if r["domain"] == "total" and r["phase"] != "agent_first_subset"]
    selected_costs = previous.unpack(w + h)
    assert previous.numbers(included) == selected_costs
    added = previous.unpack(w + h + more)
    campaign = previous.numbers([prior, added])
    assert prior["known_W"] == D("209939755.80") and prior["unknown"] == 174
    costs = [dict(category=k, **v) for k, v in (
        ("prior_me07", prior), ("new_scored_scope_and_probes", selected_costs),
        ("discarded_partial_task", previous.unpack(more)), ("increment", added),
        ("cumulative_me07", campaign))]
    probes = previous.unpack([r for r in w + h if r["role"] == "probe"])
    assert previous.numbers([*train, *answers, probes]) == selected_costs
    selected = pairs[0]
    first, = [r for r in stages if r["domain"] == "total" and r["phase"] == "agent_first_subset"]
    assert first["known_W"] + selected["agent_no_first_W"] == selected["agent_W"]
    assert selected["training_W"] + selected["test_with_evaluation_W"] + probes["known_W"] == selected_costs["known_W"]
    print("New episodes 300, verified scores 150, max slots", peak, "wall seconds", round(duration, 2))
    print("New attempts", added["attempts"], "unknown", added["unknown"], "known W", added["known_W"])
    for row in pairs:
        print(row["scope"], row["arm"], row["passed"], row["training_W"], row["agent_W"],
              row["total_W"], row["per_pass_W"])
    return {
        "comparison": pairs,
        "domains": domain_rows,
        "stages": stages,
        "steps": first_steps(h),
        "transitions": transitions(w, h),
        "accounting": costs,
    }


if __name__ == "__main__":
    for name, rows in audit().items():
        assert string_rows(rows) == read(name), name
    print("All derived tables match.")
