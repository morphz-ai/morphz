"""Reconcile the frozen ME-08 comparisons against same-thread predecessors.

The archived request meter did not store thread IDs. Match the two delegated
trials to separate Runtime thread meters and reject ambiguous or altered data.
No prompts, tool arguments, item hashes, request IDs or account data are exported.
"""
import argparse
import csv
import hashlib
import json
from collections import Counter, defaultdict
from pathlib import Path

from prefix_cost import check, measure, phases, streams

LEDGER = "d1f9a6583d7a4639f37d7838a0a4dd8fe7e214355eeab0c8ba0925d362993900"
# From the completed trials' separate runtime/model_usage GROUP BY thread readings.
# Columns: requests, input, cached input, output. Each reply decision is a new root
# even if the main Session and the active Seed are the same.
METERS = {
    48: {
        "main": (44, 2292223, 2143037, 20386),
        "child1": (17, 554301, 512055, 5012),
        "child2": (18, 690101, 640555, 5634),
        "child3": (18, 710868, 658362, 8671),
        "child4": (6, 321865, 270382, 1565),
        "return1": (1, 44619, 4736, 18),
        "return2": (1, 47090, 8576, 18),
        "return3": (1, 52397, 45056, 18),
        "return4": (1, 55552, 50304, 18),
    },
    52: {
        "main": (31, 1314112, 1236878, 12077),
        "child1": (3, 79503, 56292, 181),
        "child2": (1, 36473, 0, 2740),
        "child3": (1, 37085, 4736, 594),
        "return1": (1, 25296, 4736, 50),
        "return2": (1, 36737, 23424, 18),
        "return3": (1, 38993, 34560, 18),
    },
}


def assign(n, events, steps, shapes, wire):
    controls = steps.get("controls", [])
    count = events["selected"].get("delegate", 0)
    check(count == sum(k.startswith("child") for k in METERS.get(n, {}))
          == len(controls), "Unexpected delegation topology")
    singles = {c["ordinal"] for c in controls if c["decision"] == "no_reply"}
    check(len(singles) == count, "Ambiguous return decisions")
    groups = defaultdict(list)
    for i, shape in enumerate(shapes, 1):
        check(shape["expected_profile"] and shape["tool_count"] == 11,
              "Different tool profile")
        # The Seed is only a provisional join key. Splitting on every new
        # hash without the independent checks below would hide rebases.
        key = ("return", i) if i in singles else ("seed", shape["items"][1][0])
        groups[key].append(i)
    if n not in METERS:
        check(len(groups) == 1 and events["delta"].get("initial") == 1,
              "Cannot establish a single chain")
        return ["main"] * len(wire)

    result = [None] * len(wire)
    for (kind, _), ordinals in groups.items():
        totals = (len(ordinals), *(sum(wire[i-1][k] for i in ordinals)
                                    for k in ("input", "cached", "output")))
        possible = [k for k, v in METERS[n].items() if v == totals]
        check(len(possible) == 1, "No unique thread meter")
        name = possible[0]
        check(name.startswith("return") == (kind == "return"), "Return mismatch")
        for i in ordinals:
            result[i-1] = name
    check(len(groups) == len(METERS[n]) and set(result) == set(METERS[n]),
          "Incomplete thread assignment")
    return result


def common(old, new):
    for i, (a, b) in enumerate(zip(old, new)):
        if a != b:
            return i
    return min(len(old), len(new))


def overlap(names, wire):
    # Window from first observed dispatch to last response per execution
    # thread. Concurrent activity inside a gap is possible, not guaranteed.
    windows = {}
    for k, r in zip(names, wire):
        windows[k] = (windows.get(k, (r["started"],))[0], r["started"] + r["elapsed"])
    return [any(k != name and not k.startswith("return") and
                lo <= r["started"] + r["elapsed"] and hi >= r["started"]
                for k, (lo, hi) in windows.items()) for name, r in zip(names, wire)]


def trial(n, arm, folder, shapes, wire):
    steps = json.loads((folder / f"steps-{n}.json").read_text())
    events = arm["events"]
    check(not events["retired"] and not events["maintenance"] and not steps["pending"],
          "Different maintenance or background history")
    names = assign(n, events, steps, shapes, wire)
    tags = phases(steps, False)
    concurrent = overlap(names, wire)
    for job in steps["jobs"]:
        check(all(t == names[job["ordinal"] - 1] for t in
                  names[job["ordinal"]:job["completion"]]), "Ambiguous job owner")
    last, additions, ends = {}, {}, {}
    for i, (s, r, name) in enumerate(zip(shapes, wire, names), 1):
        j = last.get(name)
        old = shapes[j-1]["items"] if j else []
        now = s["items"]
        k = common(old, now)
        last[name] = i
        additions[i] = now[k:]
        origin = ends.get((name, k + 1, old[k][0])) if k < len(old) else None
        ends[name, len(now), now[-1][0]] = i
        if j:
            prev = wire[j-1]
            check(prev["started"] + prev["elapsed"] <= r["started"],
                  "Requests within a reconstructed thread overlap")
        by_time = "first" if i == 1 else ("kept" if s["full_previous"] else "changed")
        peer = bool(j and (concurrent[j-1] or concurrent[i-1]))
        if not j:
            reason = "first"
        elif k == len(old):
            check(len(now) > len(old), "Identical request, no append")
            reason = "append"
        elif len(old) == k + 1:
            check(old[k][3] == "user" and all(x[3] == "user" for x in now[k:]),
                  "Different tail shape")
            calls = sum(v[2] == "function_call" for v in additions[j])
            if tags[i-1] == "active":
                reason = "live_tail"
            elif tags[i-1] == "next":
                reason = "settlement_tail"
            elif tags[j-1] == "next":
                reason = "after_settlement"
            else:
                check(calls > 0, "Missing native call before tail")
                reason = "after_batch" if calls > 1 else "after_single"
        elif k == 2 and sum(x[2] == "function_call_output" for x in old) == 54:
            reason = "history_budget"
        elif tags[j-1] == "active":
            check(len(now[k:]) == 3 and all(x[3] == "user" for x in now[k:]) and
                  not any(c["ordinal"] == j for c in steps["commands"]),
                  "Unrecognized wake transition")
            reason = "wait_like"
        else:
            check(tags[i-1] == "active" and origin and
                  shapes[origin-1]["items"] == old[:k+1] and
                  any(job["ordinal"] == j for job in steps["jobs"]),
                  "No earlier retained status at job start")
            reason = "job_start_history"
        if reason in ("first", "append"):
            bucket = reason
        elif reason == "wait_like":
            bucket = "wait_like"
        elif peer:
            bucket = "peer_window"
        elif n in METERS:
            bucket = "delegated_trial_candidate"
        elif reason == "history_budget":
            bucket = "budget_candidate"
        else:
            bucket = "status_candidate"
        yield dict(rank=n, request=i, thread=name, time_prev=i-1 or "", thread_prev=j or "",
                   time_check=by_time, time_kept=s["retained"], time_items=s["previous_count"],
                   thread_kept=k if j else "", thread_items=len(old) if j else "",
                   reason=reason, bucket=bucket, earlier_tail=origin if reason == "job_start_history" else "",
                   input=r["input"], cached=r["cached"], uncached=r["input"]-r["cached"])


def audit(ledger, root):
    raw = ledger.read_bytes()
    check(hashlib.sha256(raw).hexdigest() == LEDGER, "Requires the frozen final ledger")
    report = json.loads(raw)
    measure(report, root)  # Reconcile both arms, physical joins, IDs and all usage fields.
    trials = defaultdict(dict)
    for n in report["continuation"]["ranks"]:
        arm = report["tasks"][str(n)]["morphz"]
        folder = root / {24: "mediafix", 38: "mediafix", 39: "warranty", 52: "wait470"}.get(n, "")
        trials[folder][arm["label"]] = n
    rows = []
    for folder, labels in trials.items():
        for label, shapes, wire in streams(folder, labels):
            n = labels[label]
            arm = report["tasks"][str(n)]["morphz"]
            matched = list(trial(n, arm, folder, shapes, wire))
            if n not in METERS:
                # One final delivery per non-delegated trial. This equality
                # corroborates the wait hypothesis only in aggregate.
                receipt = json.loads((folder / "evidence" / f"{label}.json").read_text())
                tools = receipt["continuation"]["tool_responses"]
                check(len(matched) - tools - 1 == sum(r["reason"] == "wait_like" for r in matched),
                      "Unexplained gap in assistant-call counts")
            rows.extend(matched)
    return sorted(rows, key=lambda r: (r["rank"], r["request"]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ledger", type=Path)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--csv", type=Path)
    args = parser.parse_args()
    rows = audit(args.ledger, args.archive)
    selected = [r for r in rows if r["time_check"] == "changed"]
    check(all(r["reason"] in ("first", "append") or r["time_check"] == "changed" for r in rows),
          "A new same-thread loss is missing from the original difference list")
    print(len(rows), "requests", len(selected), "original differences")
    print(Counter(r["bucket"] for r in rows))
    print(Counter(r["reason"] for r in selected))
    for b in sorted({r["bucket"] for r in selected}):
        sub = [r for r in selected if r["bucket"] == b]
        print(b, len(sub), sum(r["uncached"] for r in sub))
    if args.csv:
        with args.csv.open("w", newline="") as f:
            out = csv.DictWriter(f, fieldnames=selected[0].keys(), lineterminator="\n")
            out.writeheader()
            out.writerows(selected)
