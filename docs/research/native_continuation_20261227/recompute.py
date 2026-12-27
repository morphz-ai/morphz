"""Offline accounting for the accompanying 2026-12-27 trial ledger."""
import csv
from collections import defaultdict
from pathlib import Path


def total(rows):
    i, h, o, r = (sum(int(row[k]) for row in rows)
                  for k in ("input", "cached", "output", "reasoning"))
    # Integer twentieths. Reasoning is already included in output.
    price = (20 * (i - h) + h + 100 * o) / 20
    return f"{len(rows):3}  {i:9,}  {h:9,}  {100*h/i:6.2f}%  {o:7,}  {r:7,}  {price:11,.2f}"


def main():
    with Path(__file__).with_name("usage.csv").open(encoding="utf-8", newline="") as f:
        rows = list(csv.DictReader(f))
    groups = defaultdict(list)
    forks = defaultdict(dict)
    positions = defaultdict(dict)
    seen = set()
    for row in rows:
        key = (row["trial"], row["step"], row["arm"])
        assert key not in seen
        seen.add(key)
        assert row["side"] in {"main", "shadow"}
        assert 0 <= int(row["cached"]) <= int(row["input"])
        assert 0 <= int(row["reasoning"]) <= int(row["output"])
        if row["arm"] != "C":
            assert int(row["encrypted_sent"]) == 0
        if row["side"] == "main":
            groups[row["trial"]].append(row)
        elif row["trial"].startswith("boundary-"):
            positions[row["trial"]][row["arm"]] = int(row["input"])
        else:
            assert row["checkpoint"] != "-"
        if row["checkpoint"] != "-":
            choices = forks[row["trial"], row["step"]]
            assert row["arm"] not in choices
            choices[row["arm"]] = row
    print(f"{'series':25}   n      input     cached     hit     output   reason         cost")
    for name, group in sorted(groups.items()):
        assert [int(r["step"]) for r in group] == list(range(1, len(group) + 1))
        print(f"{name:25}", total(group))
        if name in {f"{task}-{arm}" for task in ("decoder", "plugin") for arm in "ABC"}:
            assert group[-1]["actions"] == "answer"
            prior = 0
            for row in group:
                if row["arm"] == "C":
                    assert int(row["encrypted_sent"]) == prior
                prior += int(row["encrypted_returned"])
            print(f"{'  excluding first':25}", total(group[1:]))
            if name.startswith("plugin"):
                edited = next(i for i, r in enumerate(group) if "edit" in r["actions"].split())
                checked = next(i for i in range(edited, len(group)) if group[i]["tested"] == "1")
                assert checked + 1 == {"A": 9, "B": 10, "C": 9}[group[0]["arm"]]
                print(f"{'  through check':25}", total(group[:checked + 1]))
                print(f"{'  after check':25}", total(group[checked + 1:]))
    shadows = [r for r in rows if r["side"] == "shadow"]
    print(f"{'shadow only':25}", total(shadows))
    assert sum(map(len, groups.values())) + len(shadows) == len(rows)
    assert len(rows) == 135 and len(forks) == 4 and len(positions) == 4
    print(f"{'all charged requests':25}", total(rows))
    for point, choices in forks.items():
        assert set(choices) == set("ABC")
        a, b, c = (choices[k] for k in "ABC")
        assert b["native_calls_sent"] == c["native_calls_sent"]
        assert int(c["encrypted_sent"]) > 0
        print(point, [(x["arm"], x["input"], x["actions"]) for x in (a, b, c)])
    for name, counts in positions.items():
        print(name, counts, "difference", counts["C"] - counts["B"])


if __name__ == "__main__":
    main()
