"""Recompute the published ME-07 totals from public CSVs, without model calls."""

import csv
import json
from collections import Counter
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DOMAINS = ("customer_support", "shopping_assistant", "travel")
TASKS = {(d, str(i)) for d in DOMAINS for i in range(50)}


def check(ok, label):
    if not ok:
        raise ValueError(f"Mismatch in {label}")


def read(name, arm=None):
    with (ROOT / name).open(encoding="utf-8", newline="") as file:
        return [r for r in csv.DictReader(file) if arm is None or r["arm"] == arm]


def keyed(rows, *fields):
    result = {tuple(r[k] for k in fields): r for r in rows}
    check(len(result) == len(rows), f"duplicate {fields}")
    return result


def cost(row, prefix=""):
    total, hit, output = (int(row[prefix + k]) for k in ("input", "hit", "output"))
    check(0 <= hit <= total and output >= 0, "usage")
    return total - hit + Decimal("0.05") * hit + 5 * output


def check_letta():
    release = json.loads((ROOT / "release.json").read_text(encoding="utf-8"))
    check(release["version"] == "0.34.128" and release["phase"] == "formal", "release")
    requests = keyed(read("export/me07-letta-code-requests.csv"), "domain", "idx", "n")
    ledger, roles = Counter(), Counter()
    for (domain, idx, n), row in requests.items():
        role = row["role"]
        roles[role] += 1
        w = cost(row)
        check(w == Decimal(row["W"]), (domain, idx, n))
        # Native summaries are part of system usage. The evaluator is separate.
        if role != "evaluation":
            ledger[domain, idx] += w
    check(roles == {"agent": 1848, "summary": 52, "evaluation": 724}, "request counts")
    check(set(ledger) == TASKS | {(d, "train") for d in DOMAINS}, "request coverage")
    for r in read("export/me07-letta-code-train.csv"):
        check(ledger[r["domain"], "train"] == Decimal(r["known_W"]), r["domain"])
    for r in read("export/me07-letta-code-holdout.csv"):
        key = r["domain"], r["idx"]
        check(r["version"] == release["version"] and ledger[key] == Decimal(r["agent_known_W"]), key)

    episodes = keyed(read("export/me07-letta-code-episodes.csv"), "domain", "index")
    original = keyed(read("../me07_layout_20261229/episodes.csv"), "domain", "episode")
    check(set(episodes) == set(original) == {(d, str(i)) for d in DOMAINS for i in range(1, 101)}, "episodes")
    for key, row in episodes.items():
        check(row["ref"] == original[key]["canonical_sha256"], key)


def main():
    check_letta()
    paired = keyed(read("export/paired.csv"), "domain", "idx")
    check(set(paired) == TASKS, "paired tasks")
    systems = keyed(read("export/systems.csv"), "system", "domain")
    orders = {r["domain"]: r["training_order_sha"] for r in read("export/me07-letta-code-train.csv")}
    # The two Letta releases share an arm name in their respective original files.
    for label, column, stem, arm in [
        ("Letta Code 0.34.128", "lc", "export/me07-letta-code-", "letta"),
        ("Morphz 4b04b5051", "morphz", "../me07_layout_20261229/", "morphz"),
        ("OpenClaw + Mem0", "openclaw_mem0", "../full_20261229/me07-", "openclaw_mem0"),
        ("Letta 0.16.8 continuous", "letta", "../full_20261229/me07-", "letta"),
    ]:
        train = read(stem + "train.csv", arm)
        held = keyed(read(stem + "holdout.csv", arm), "domain", "idx")
        check(len(train) == 3 and {r["domain"] for r in train} == set(DOMAINS), label)
        check(set(held) == TASKS, label)
        for r in train:
            check(int(r["episodes"]) == 100 and r["training_order_sha"] == orders[r["domain"]], label)
        for key, r in held.items():
            pair = paired[key]
            check(r["task_digest"] == pair["task_digest"] and r["score"] == pair[column + "_score"], key)
            check(cost(r, "agent_") == Decimal(pair[column + "_agent_known_W"]), key)
        passes = sum(int(r["score"]) for r in held.values())
        learning = sum(cost(r) for r in train)
        answers = sum(cost(r, "agent_") for r in held.values())
        missing = sum(int(r["unknown"]) for r in train) + sum(int(r["agent_unknown"]) for r in held.values())
        s = systems[label, "all"]
        for field, value in [("pass_count", passes), ("n", len(held)), ("unknown", missing),
                             ("train_W", learning), ("answer_W", answers), ("total_W", learning + answers)]:
            check(Decimal(s[field]) == value, (label, field))
        print(f"{label}: {passes}/150, {learning + answers:,.2f} W, {missing} missing")


if __name__ == "__main__":
    main()
