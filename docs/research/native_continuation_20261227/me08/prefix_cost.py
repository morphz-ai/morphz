"""Match the post-pause benchmark's response meters to archived input-item digests.

Use only the completed official attempt for each arm. No prompts or identifiers
are emitted. Adjacent requests in a delegated task can belong to different
threads, so a difference is not evidence that a thread changed its own prefix.
"""
import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path

from paired_cost import FIELDS, SIDES, read_usage


def check(condition, reason):
    if not condition:
        raise ValueError(reason)


def boundary(prev, now):
    if prev is None:
        check(now["previous_count"] is None, "First request has a predecessor")
        return "first"
    old = prev["items"]
    check(old and now["items"], "Empty input")
    length = 0
    for a, b in zip(old, now["items"]):
        if a != b:
            break
        length += 1
    check(len(old) == now["previous_count"] and length == now["retained"]
          and now["full_previous"] is (length == len(old)), "Input comparison mismatch")
    if any(prev[k] != now[k] for k in ("model", "effort", "instructions", "tools", "route")):
        return "configuration"
    if length == len(old):
        return "preserved"
    if length == len(old) - 1:
        return "last"
    return "earlier"


def phases(steps, delegated):
    size = steps["count"]
    if delegated:
        return ["delegated_task"] * size
    active = set()
    for job in steps["jobs"]:
        a, b = job["ordinal"], job["completion"]
        check(b is not None and 1 <= a <= b <= size, "Unresolved job interval")
        active.update(range(a + 1, b + 1))
    return ["active" if i in active else "next" if i-1 in active else "outside"
            for i in range(1, size + 1)]


def streams(root, labels):
    shapes, ended = defaultdict(list), defaultdict(list)
    for name, out in (("messages", shapes), ("wire", ended)):
        with (root / (name + ".jsonl")).open() as f:
            for line in f:
                r = json.loads(line)
                if r["trial"] in labels and r.get("phase", "end") == "end" and not r.get("health_probe"):
                    out[r["trial"]].append(r)
    for label in labels:
        yield label, shapes[label], sorted(ended[label], key=lambda r: r["started"])


def measure(report, root):
    check(report["complete"], "Incomplete report")
    tasks = report["tasks"]
    groups = defaultdict(dict)
    for n in report["continuation"]["ranks"]:
        task = tasks[str(n)]
        check(task["stage"] == "continuation", "Wrong cohort")
        for side in SIDES:
            arm = task[side]
            check(arm["valid"] and arm["binary_verified"], "Unverified arm")
            label = arm["label"]
            folder = root
            if label.startswith("fix1-"):
                check(side == "morphz", "Unexpected reused control")
                folder = root / {24: "mediafix", 38: "mediafix", 39: "warranty", 52: "wait470"}[n]
            check(label not in groups[folder], "Duplicate trial")
            groups[folder][label] = (n, side, arm)

    totals = {s: defaultdict(Counter) for s in SIDES}
    interruptions = defaultdict(Counter)
    seen = set()
    for folder, labels in groups.items():
        for label, shapes, responses in streams(folder, labels):
            n, side, arm = labels[label]
            ref = read_usage(arm["usage"])
            check(ref["count"] == len(shapes) == len(responses), "Missing receipt or message")
            if side == "morphz":
                steps = json.loads((folder / f"steps-{n}.json").read_text())
                events = arm["events"]
                check(events["verified"] and steps["count"] == events["count"] == len(shapes),
                      "Unverified job sequence")
                tags = phases(steps, events["selected"].get("delegate", 0))
            prev, counts = None, Counter()
            for i, (sh, r) in enumerate(zip(shapes, responses)):
                check(sh["digest"] == r["digest"] and sh["started"] == r["started"],
                      "Request join failed")
                check(r["id"] and r["id"] not in seen, "Missing or repeated response ID")
                seen.add(r["id"])
                kind = boundary(prev, sh)
                prev = sh
                u = Counter(count=1, input=r["input"], cached=r["cached"],
                            uncached=r["input"] - r["cached"], output=r["output"],
                            zero=int(r["cached"] == 0))
                counts.update(u)
                totals[side][kind].update(u)
                if side == "morphz" and kind in ("last", "earlier"):
                    interruptions[tags[i]].update(u)
            check(all(counts[k] == ref[k] for k in FIELDS), "Task usage mismatch")
    for side, buckets in totals.items():
        ref = read_usage(report["continuation"]["pair_cost"][side])
        check(all(sum(v[k] for v in buckets.values()) == ref[k] for k in FIELDS),
              "Cohort usage mismatch")
    return dict(boundaries=totals, changed_morphz_inputs=interruptions)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ledger", type=Path)
    parser.add_argument("archive", type=Path, help="directory with the formal receipts")
    args = parser.parse_args()
    print(json.dumps(measure(json.loads(args.ledger.read_text()), args.archive), indent=2))
