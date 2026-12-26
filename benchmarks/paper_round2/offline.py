"""Pure offline checks for normalized metadata and synthetic P0 receipts.

No imports from launchers, SDKs, or task packages. Passing these checks cannot
authorize execution or establish the authenticity of an upstream manifest.
"""

import hashlib
import json
import random
import re
from collections import Counter
from pathlib import Path

from benchmarks.harbor.summarize_me08_full89_pair import exact_two_sided, wilson_95


def require(ok, detail):
    if not ok:
        raise ValueError(detail)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def draft():
    lock = json.loads(Path(__file__).with_name("p0.draft.lock.json").read_text())
    require(
        lock["status"] == "offline_draft" and lock["execution_enabled"] is False,
        "this checker only accepts the disabled P0 draft",
    )
    tb = lock["terminal_bench"]
    require(
        tb["release"] == "v4.1.0"
        and tb["official_release_verified"] is False
        and tb["expected_cpu_tasks"] == 63
        and tb["expected_additional_h100_tasks"] == 3,
        "check the handoff version and counts before changing the draft",
    )
    return lock


def index(rows, key):
    result = {}
    for row in rows:
        name = row[key]
        require(
            isinstance(name, str) and name.strip() and name not in result,
            f"empty or duplicate {key}: {name}",
        )
        result[name] = row
    return result


def validate_inventory(cpu, full=None):
    """Compare local, normalized snapshots. Hashes must cover sidecars and tests."""
    target = draft()["terminal_bench"]
    for inventory in (cpu,) if full is None else (cpu, full):
        require(inventory["release"] == target["release"], "wrong release")
        require(
            re.fullmatch(r"sha256:[0-9a-f]{64}", inventory["registry_digest"]), "missing registry digest"
        )
        require(inventory["registry_id"].strip(), "missing registry ID")
        require(
            inventory["registry_id"] != "terminal-bench/terminal-bench-2-1"
            and inventory["registry_digest"]
            != "sha256:7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a",
            "legacy registry in second round",
        )
    cpu_rows = index(cpu["tasks"], "task")
    require(len(cpu_rows) == target["expected_cpu_tasks"], "CPU set")
    full_rows = None
    if full is not None:
        full_rows = index(full["tasks"], "task")
        require(cpu_rows.keys() <= full_rows.keys(), "CPU set")
        require(
            len(full_rows.keys() - cpu_rows.keys()) == target["expected_additional_h100_tasks"], "GPU set"
        )
        require(cpu["registry_digest"] != full["registry_digest"], "identical registry digest")
        for task, row in cpu_rows.items():
            require(row == full_rows[task], f"{task}: CPU/full metadata drift")
    for task, row in (full_rows or cpu_rows).items():
        require(row["gpu"] == (None if task in cpu_rows else "H100"), f"{task}: GPU scope")
        for field in ("task_sha256", "environment_sha256", "verifier_sha256"):
            require(re.fullmatch("[0-9a-f]{64}", row[field]), f"{task}: {field}")
        for field in ("agent_timeout_s", "verifier_timeout_s"):
            require(type(row[field]) is int and row[field] > 0, f"{task}: {field}")
        resources(row)
    return cpu_rows, full_rows


DIMENSIONS = ("millicpu", "memory_bytes", "disk_bytes")


def resources(row):
    # Each component represents a distinct reservation. Never infer sidecars
    # from a task's main-container limit. This conservative sum allows overlap.
    require(isinstance(row["sidecars"], list), "unknown sidecar inventory")
    parts = [row["main"], *row["sidecars"], row["verifier"]]
    for part in parts:
        for key in DIMENSIONS:
            require(type(part[key]) is int and part[key] > 0, f"missing resource: {key}")
    return {key: sum(part[key] for part in parts) for key in DIMENSIONS}


def fits_cpu_node(rows, reserve):
    node = draft()["node_proposal"]
    require(0 < len(rows) <= max(node["total_concurrency_steps"]), "total concurrency")
    require(all(row["gpu"] is None for row in rows), "GPU task in CPU plan")
    require(
        reserve and all(type(reserve[k]) is int and reserve[k] > 0 for k in DIMENSIONS),
        "host reserve unknown",
    )
    needs = [resources(row) for row in rows]
    capacity = [node["vcpu"] * 1000, node["memory_gb"] * 10**9, node["ssd_gb"] * 10**9]
    return all(
        reserve[k] + sum(t[k] for t in needs) <= limit
        for k, limit in zip(DIMENSIONS, capacity, strict=True)
    )


def plan(tasks, batch):
    """One pair per task, with stable IDs bound to batch, draft and task metadata."""
    config = draft()
    policy = config["pairing_proposal"]
    require(
        policy["repetitions"] == 1
        and policy["trial_retries"] == 0
        and policy["alternate_first_arm"] is True,
        "unsupported sampling policy",
    )
    by_id = index(tasks, "task")
    require(by_id and batch.strip(), "empty task set or batch")
    order = sorted(by_id, key=lambda k: digest(f"{policy['order_seed']}\0{k}".encode()))
    root = digest(json.dumps([batch, config, by_id], sort_keys=True, allow_nan=False).encode())
    arms = policy["arms"]
    return [(root, task, arm) for i, task in enumerate(order) for arm in (arms[::-1] if i % 2 else arms)]


def reconcile(schedule, receipts):
    """A durable start without a known terminal outcome stays on hold."""
    allowed = set(schedule)
    require(len(allowed) == len(schedule) and schedule, "duplicate or empty schedule")
    batch_ids = {k[0] for k in schedule}
    tasks = {k[1] for k in schedule}
    config = draft()
    arms = config["pairing_proposal"]["arms"]
    require(len(tasks) == config["terminal_bench"]["expected_cpu_tasks"], "incomplete CPU schedule")
    require(
        len(batch_ids) == 1 and allowed == {(schedule[0][0], t, a) for t in tasks for a in arms},
        "incomplete or mixed pair schedule",
    )
    states = {}
    for row in receipts:
        key = tuple(row["key"])
        require(key in allowed, "foreign receipt")
        state = row["state"]
        require(state in {"started", "unknown", "terminal"}, "invalid state")
        score = row.get("raw_reward")
        require(
            score is None or (state == "terminal" and type(score) is int and score in (0, 1)),
            "invalid reward",
        )
        if key in states:
            old = states[key]
            if old == row:
                continue
            require(old["state"] != "terminal" and state != "started", "conflicting receipt")
        states[key] = row
    done = {k: v["raw_reward"] for k, v in states.items() if v.get("raw_reward") is not None}
    pending = [k for k in schedule if k not in states]
    held = [k for k in schedule if k in states and k not in done]
    complete = len(done) == len(schedule)
    return {"untouched": pending, "hold": held, "scored": done, "complete": complete}


def paired_estimate(schedule, receipts):
    """Task-level inference for a complete single repetition, in draft arm order."""
    result = reconcile(schedule, receipts)
    require(result["complete"], "unresolved trials")
    rewards = result["scored"]
    policy = draft()["pairing_proposal"]
    arms = policy["arms"]
    tasks = sorted({k[1] for k in schedule})
    n = len(tasks)
    left, right = [[rewards[schedule[0][0], t, a] for t in tasks] for a in arms]
    diff = [x - y for x, y in zip(left, right, strict=True)]
    wins, losses = diff.count(1), diff.count(-1)
    rng = random.Random(policy["bootstrap_seed"])
    m = policy["bootstrap_samples"]
    draws = sorted(sum(diff[rng.randrange(n)] for _ in tasks) / n for _ in range(m))
    return {
        "n": n,
        "passed": [sum(left), sum(right)],
        "wilson_95": [wilson_95(sum(side), n) for side in (left, right)],
        "left_only": wins,
        "right_only": losses,
        "difference": sum(diff) / n,
        "exact_p": exact_two_sided(wins, losses),
        "paired_bootstrap_95": [draws[int(0.025 * m)], draws[int(0.975 * m)]],
    }


def usage(rows):
    """One arm, batch and currency. Each row is a final request usage receipt.

    Distinct provider retries have distinct IDs. The spend field is the model
    charge in integer micro-units; do not mix simulated and actual ledgers.
    """
    seen = {}
    missing = Counter()
    totals = Counter()
    known_input = 0
    for row in rows:
        key = (row["route"], row["request_id"])
        require(all(isinstance(k, str) and k.strip() for k in key), "missing request identity")
        if key in seen:
            require(seen[key] == row, "conflicting usage")
            continue
        seen[key] = row
        for k in ("input", "cached", "write", "output", "reasoning", "model_micros"):
            n = row.get(k)
            if n is None:
                missing[k] += 1
            else:
                require(type(n) is int and n >= 0, f"invalid {k}")
                totals[k] += n
        if row.get("cached") is not None:
            require(row.get("input") is not None and row["cached"] <= row["input"], "cache")
            known_input += row["input"]
        if row.get("reasoning") is not None:
            require(row.get("output") is not None and row["reasoning"] <= row["output"], "reasoning")
    return {
        "requests": len(seen),
        "observed": dict(totals),
        "missing": dict(missing),
        "uncached_known": known_input - totals["cached"],
        "cache_rate": totals["cached"] / known_input
        if known_input and not missing["cached"] and not missing["input"]
        else None,
    }


def per_success_micros(ledger, machine_micros, rewards, *, reconciled):
    """Caller must reconcile every request, including failures and maintenance."""
    if not reconciled or not ledger["requests"] or ledger["missing"].get("model_micros"):
        return None
    if machine_micros is None or not rewards or None in rewards:
        return None
    require(type(machine_micros) is int and machine_micros >= 0, "machine charge")
    require(all(type(r) is int and r in (0, 1) for r in rewards), "invalid rewards")
    return (ledger["observed"]["model_micros"] + machine_micros) / sum(rewards) if sum(rewards) else None
