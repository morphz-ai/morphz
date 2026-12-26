"""Reconcile public round-one evidence offline. Emit JSON to stdout only."""

import argparse
import csv
import hashlib
import json
import math
import os
import statistics
import subprocess
import tomllib
from collections import Counter
from datetime import datetime
from pathlib import Path

from benchmarks.harbor.summarize_me08_full89_pair import (
    BOOTSTRAP_REPETITIONS,
    BOOTSTRAP_SEED,
    exact_two_sided,
    paired_bootstrap_95,
)

from .offline import digest, draft, index, plan, require

ROOT = Path(__file__).resolve().parents[2]
ARCHIVE = ROOT / "docs/research/paper_evaluation/artifacts"
HARBOR = ROOT / "benchmarks/harbor"
STATE = ROOT / "benchmarks/state_bench"
ME06 = ARCHIVE / "me06_long_horizon_p11_20260826"
ME07 = ARCHIVE / "me07_public_agent_systems_formal_one_run_20260827"
PACKET = ARCHIVE / "me07_evaluator_human_validation_packet_20260827"
PAIR = ARCHIVE / "me08_terminal_bench_full89_contemporaneous_pair_20260827"
ISO = ARCHIVE / "me08_current_runtime_d6e6d80_all89_20260828"
AB = ARCHIVE / "me08_prefix_cache_ab_89adf73_all89_20260830"
RECHECK = ARCHIVE / "me08_prefix_cache_ab_89adf73_verifier_recheck_20260830"
LATEST = ARCHIVE / "me08_latest_fixed_runtime_vs_frozen_codex_20260830"
R6 = ARCHIVE / "me09_shared_context_full_r6_d6e6d80_max_sessions_50_20260828"


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def tree_sha(root, files):
    return digest(
        "".join(
            f"{p.relative_to(root)}\0{sha(p)}\n"
            for p in sorted(files, key=lambda f: f.relative_to(root).as_posix())
        ).encode()
    )


def git(*args):
    # In a partial clone, missing local objects must not trigger a fetch.
    return subprocess.check_output(
        ["git", "--no-replace-objects", *args],
        cwd=ROOT,
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": "", "GIT_OPTIONAL_LOCKS": "0"},
    )


def checksums(ref):
    files = [
        ROOT / s.decode()
        for s in git("ls-files", "-z", "--", "docs/research/paper_evaluation/artifacts/me0[6-9]*").split(
            b"\0"
        )
        if s
    ]
    require(
        len(files) == 245 and tree_sha(ARCHIVE, files) == ref["archive_245_files_sha256"],
        "baseline archive changed",
    )
    drifts, missing, matched, local_logs = [], [], 0, 0
    manifests = sorted(p for p in files if p.name in ("SHA256SUMS", "checksums.sha256"))
    for p in manifests:
        for line in p.read_text().splitlines():
            expected, name = line.split(maxsplit=1)
            path = (p.parent / name).resolve()
            rel = str(path.relative_to(ROOT))
            if path.name == "trial.log" and path.parent.parent == RECHECK / "trials":
                if not path.exists():
                    missing.append(rel)
                    continue
                local_logs += 1
            current = sha(path)
            if current == expected:
                matched += 1
                continue
            rev = ref["known_historical_blobs"][rel]
            require(digest(git("cat-file", "blob", f"{rev}:{rel}")) == expected, rel)
            drifts.append({"file": rel, "current": current, "original": expected, "commit": rev})
    require(matched + len(missing) == 209 and len(drifts) == 4, "checksum inventory")
    return {
        "tracked_files": len(files),
        "directories": len({p.relative_to(ARCHIVE).parts[0] for p in files}),
        "manifests": len(manifests),
        "current_matches": matched,
        "local_only_logs_in_matches": local_logs,
        "missing_logs": missing,
        "historical_matches": drifts,
    }


def me06():
    d = read(ME06 / "summary.json")
    a, b = (d["results"][k] for k in ("controlled_compaction", "full_morphz"))
    require(d["cells_complete"] == d["cells_expected"] == 6, "ME-06 incomplete")
    for arm in (a, b):
        require(
            arm["fixture_success"] == arm["fixture_total"] == 3
            and arm["state_fields_correct"] == arm["state_fields_total"] == 24
            and arm["unique_action_success"] == arm["unique_action_total"] == 3
            and arm["input_tokens"] + arm["output_tokens"] == arm["total_tokens"],
            "ME-06",
        )
    ratio = b["total_tokens"] / a["total_tokens"]
    require(round(ratio, 3) == d["token_ratio_full_morphz_over_baseline"], "ME-06 ratio")
    return {
        "scope": "summary_only",
        "suite": d["suite_id"],
        "results": d["results"],
        "effective_context": d["effective_context"],
        "token_ratio": ratio,
    }


def me07(ref):
    candidate = STATE / "protocol_lock_v2_revision_2_candidate.json"
    manifest = ME07 / "run_manifest.public.json"
    require(
        sha(candidate) == ref["state_candidate_revision_2_sha256"]
        and sha(manifest) == ref["state_formal_manifest_sha256"],
        "ME-07 pins",
    )
    lock, run = read(candidate), read(manifest)
    summary, end = read(ME07 / "formal_summary.json"), read(ME07 / "formal_run_complete.json")
    audit = read(ME07 / "mind_frame_transfer_audit.json")
    require(
        all(d["protocol_id"] == run["protocol_id"] for d in (lock, summary, end, audit))
        and lock["upstreams"]["state_bench"]["commit"] == run["state_bench_commit"]
        and run["num_runs"] == summary["num_runs"] == 1
        and run["protocol_amendment"]["superseded_num_runs"] == lock["formal_run"]["num_runs"]
        and end["complete"]
        and end["terminal_jobs"] == run["terminal_trials"] == 450,
        "ME-07 formal identity",
    )
    counts = {}
    for arm, row in summary["arm_summary"].items():
        n = row["tasks"]
        scored = row["scored_trajectories"]
        wins = n * row["task_completion_pass@1"]
        require(
            n == row["trials"] == end["by_arm"][arm]["terminal"] == 150
            and scored == end["by_arm"][arm]["scored"]
            and n - scored == row["terminal_failures_counted_as_zero"]
            and math.isclose(wins, round(wins))
            and wins <= scored,
            arm,
        )
        counts[arm] = {
            "passed": round(wins),
            "scored": scored,
            "terminal": n,
            "heldout_tokens": row["agent_total_tokens"],
        }
    for arm in ("letta", "mem0"):
        delta = (counts["morphz"]["passed"] - counts[arm]["passed"]) / 150
        require(
            math.isclose(summary["paired_contrasts"]["morphz_minus_" + arm]["estimate"], delta),
            "ME-07 contrast",
        )
    records = audit["records"]
    require(
        len({(r["domain"], r["task_id"]) for r in records}) == len(records) == 150
        and audit["all_tasks_pass_trace_gate"]
        and all(
            r["held_out_starts_from_training_context"]
            and r["training_context_transactions"] == r["training_baseline_revision"] == 100
            for r in records
        ),
        "ME-07 trace",
    )
    baselines = summary["token_accounting"]["morphz_training_baseline_total_tokens_by_domain"]
    domains = {}
    deduction = 0
    for domain, baseline in baselines.items():
        rows = [r for r in records if r["domain"] == domain]
        require(len(rows) == 50 and len(run["frozen_snapshot_sha256"][domain]) == 3, "ME-07 domain")
        scored = sum(r["task_completion_pass"] is not None for r in rows)
        deduction += scored * baseline
        domains[domain] = {
            "passed": sum(r["task_completion_pass"] == 1 for r in rows),
            "scored": scored,
            "baseline_per_scored_clone": baseline,
        }
    raw = summary["arm_summary"]["morphz"]["agent_total_tokens_raw"]
    require(
        sum(d["passed"] for d in domains.values()) == counts["morphz"]["passed"]
        and raw - deduction == counts["morphz"]["heldout_tokens"],
        "clone correction",
    )
    ratings = {}
    for sheet in sorted(PACKET.glob("rater_*_ratings.csv")):
        with sheet.open(newline="") as stream:
            sheet_rows = list(csv.reader(stream))[1:]
        require(len(sheet_rows) == read(PACKET / "packet_manifest.json")["sample_count"], "packet")
        ratings[sheet.name] = sum(any(row[1:]) for row in sheet_rows)
    return {
        "state_commit": run["state_bench_commit"],
        "systems": run["systems"],
        "candidate_trials": lock["formal_run"]["total_trials"],
        "formal_trials": end["terminal_jobs"],
        "scored": end["scored_jobs"],
        "runner_successes": end["successful_runner_jobs"],
        "arms": counts,
        "morphz_trace": domains,
        "raw_tokens": raw,
        "clone_deduction": deduction,
        "rating_rows_with_entries": ratings,
        "paired_inference_recomputed": False,
    }


def pair(
    left,
    right,
    expected,
    left_only,
    right_only,
    p_key="exact_two_sided_p",
    interval_key="paired_bootstrap_95_ci",
):
    require(left.keys() == right.keys() and len(left) == 89, "incomplete historic pair")
    require(
        all(type(x) in (int, float) and x in (0, 1) for x in (*left.values(), *right.values())),
        "missing/nonbinary reward",
    )
    diffs = [int(left[k] - right[k]) for k in sorted(left)]
    a, b = diffs.count(1), diffs.count(-1)
    both = int(sum(left.values())) - a
    neither = len(left) - both - a - b
    require(
        [a, b, both, neither] == [expected[k] for k in (left_only, right_only, "both_pass", "both_fail")],
        "discordant counts",
    )
    p = exact_two_sided(a, b)
    require(math.isclose(p, expected[p_key]), "exact McNemar")
    result = {
        "passed": [both + a, both + b],
        "left_only": a,
        "right_only": b,
        "both_pass": both,
        "both_fail": neither,
        "exact_p": p,
        "n": len(left),
    }
    if interval_key:
        ci = paired_bootstrap_95(diffs)
        require(ci == expected[interval_key], "paired bootstrap")
        result["paired_bootstrap_95"] = ci
    return result


def archive_arm(directory, dataset):
    report = read(directory / "strict_result.json")
    ident = report["run_identity"]
    require(
        ident["dataset_registry_ref"] == dataset["registry_ref"]
        and ident["dataset"] == dataset["dataset"]
        and ident["attempts"] == 1
        and ident["max_retries"] == 0
        and ident.get("harness_mode", "none") == "none",
        "ME-08 protocol",
    )
    trials = index(report["trials"], "task_name")
    scores = {k.removeprefix("terminal-bench/"): v["raw_reward"] for k, v in trials.items()}
    job = read(directory / "result.json")
    require(
        len(trials) == len(scores) == job["n_total_trials"] == 89
        and math.isclose(sum(scores.values()) / 89, report["raw_mean_reward"]),
        "raw scores",
    )
    diagnostics = {
        "raw": int(sum(scores.values())),
        "strict": int(sum(t["strict_reward"] for t in trials.values())),
        "local_integrity_gate": report["integrity_gate_passed"],
        "flagged": report["disqualified_trials"],
    }
    return scores, ident, diagnostics


def cache_comparisons(dataset, codex):
    run = read(AB / "RUN_AUDIT.json")
    ident = run["frozen_identity"]
    latest = read(LATEST / "summary.json")
    require(
        ident["runtime_commit"] == latest["runtime_commit"]
        and all(m["dataset"] == dataset for m in ident["manifests"].values())
        and "sha256:" + latest["task_registry_sha256"] == dataset["registry_ref"]
        and read(AB / "STRICT_RESULT.json")["all_gates_passed"],
        "cache arm identity",
    )
    raw = read(AB / "all_89_cache_ab_summary.json")
    rows = index(raw["per_task"], "task")
    require(rows.keys() == codex.keys(), "cache task set")
    data = read(AB / "CACHE_AUDIT.json")
    scores, usage = {}, {}
    for arm in ("control", "structured-deltas"):
        scores[arm] = {t: r[arm.replace("-", "_")] for t, r in rows.items()}
        by_task = index(data[arm]["per_task"], "task")
        totals = data[arm]["all"]
        require(by_task.keys() == rows.keys(), "usage task set")
        for r in by_task.values():
            require(
                r["input_tokens"] == r["cached_input_tokens"] + r["uncached_input_tokens"]
                and r["total_tokens"] == r["input_tokens"] + r["output_tokens"],
                "usage",
            )
        for k in (
            "requests",
            "input_tokens",
            "cached_input_tokens",
            "uncached_input_tokens",
            "output_tokens",
            "reasoning_tokens",
            "cache_write_input_tokens",
            "total_tokens",
        ):
            require(sum(v[k] for v in by_task.values()) == totals[k], f"usage sum: {k}")
        rate = totals["cached_input_tokens"] / totals["input_tokens"]
        require(math.isclose(rate, totals["cache_hit_rate"]), "weighted cache rate")
        usage[arm] = {**totals, "tasks_without_usage": sum(r["requests"] == 0 for r in by_task.values())}
    ab = read(AB / "PAIRED_COMPARISONS.json")["primary_contemporaneous_ab"]
    formal = pair(*scores.values(), ab, "left_only", "right_only", "exact_two_sided_mcnemar_p", None)
    replay = read(RECHECK / "POSTHOC_VERIFIER_RECHECK.json")
    adjusted = {arm: values.copy() for arm, values in scores.items()}
    for item in replay["task_results"]:
        arm, task = item["arm"], item["task"]
        require(adjusted[arm][task] == item["formal_reward"] == 0, "recheck source")
        adjusted[arm][task] = item["recheck_reward"]
    post = replay["score_views"]["official_verifier_primary_posthoc_recovered"]["paired"]
    checked = pair(
        *adjusted.values(), post, "control_only", "treatment_only", "exact_two_sided_mcnemar_p", None
    )
    timeout = read(ARCHIVE / "me08_codex_full89_timeout_recheck_20260830/summary.json")
    require(all(codex[x["task"]] == x["official_reward"] for x in timeout["trials"]), "Codex recheck")
    paper = pair(
        adjusted["control"],
        codex,
        latest["paired"],
        "morphz_only",
        "codex_only",
        "exact_two_sided_mcnemar_p",
        "task_bootstrap_95_ci",
    )
    codex_stats = read(PAIR / "codex/result.json")["stats"]
    eng = latest["engineering"]
    codex_total = codex_stats["n_input_tokens"] + codex_stats["n_output_tokens"]
    require(
        eng["codex_total_tokens"] == codex_total
        and eng["morphz_total_tokens"] == usage["control"]["total_tokens"],
        "token counts",
    )
    recomputed = {
        "morphz_input_cache_rate": usage["control"]["cache_hit_rate"],
        "codex_input_cache_rate": codex_stats["n_cache_tokens"] / codex_stats["n_input_tokens"],
        "morphz_total_token_reduction_fraction": 1 - usage["control"]["total_tokens"] / codex_total,
        "morphz_wall_reduction_fraction": 1
        - run["timing"]["control_wall_seconds"]
        / read(PAIR / "paired_summary.json")["arms"]["official_codex"]["execution"]["wall_time_seconds"],
    }
    return {
        "formal_control_vs_delta": formal,
        "diagnostic_control_vs_delta": checked,
        "posthoc_control_vs_frozen_codex": paper,
        "usage_from_task_sums": usage,
        "latest_summary_discrepancies": {
            k: {"stored": eng[k], "recomputed": v}
            for k, v in recomputed.items()
            if not math.isclose(eng[k], v)
        },
    }


def me09(dataset, iso, identity):
    summary, audit = read(R6 / "me09_summary.json"), read(R6 / "RUN_AUDIT.json")
    manifest = R6 / "me09_task_manifest_v1.json"
    expected = summary["input_sha256"]
    require(
        sha(manifest) == expected["manifest"]
        and sha(ISO / "all_89_morphz_summary.json") == expected["me08_control"]
        and sha(R6 / "launcher_result.json") == expected["launcher_result"],
        "r6 inputs",
    )
    spec = read(manifest)
    lanes = spec["lanes"]
    order = [
        lane["tasks"][i]
        for i in range(max(len(item["tasks"]) for item in lanes))
        for lane in lanes
        if i < len(lane["tasks"])
    ]
    require(
        spec["dataset_registry_ref"] == dataset["registry_ref"]
        and len(lanes) == 8
        and len(order) == len(set(order)) == 89
        and digest(("\n".join(order) + "\n").encode()) == spec["frozen_task_order_sha256"]
        and all(audit["checks"].values())
        and audit["topology"]["harness_binding_event_count"] == 0,
        "ME-09 manifest or audit",
    )
    rows = index(summary["per_task"], "task")
    version = identity["runtime_git_commit"] + "@" + identity["runtime_binary_sha256"]
    for lane in lanes:
        for task in lane["tasks"]:
            row = rows[task]
            require(
                row["agent_version"] == version
                and row["me08_isolated_context_reward"] == iso[task]
                and all(row[k] == lane[k] for k in ("lane_id", "target_id", "session_id")),
                task,
            )
    shared = {k: v["official_reward"] for k, v in rows.items()}
    contrast = pair(shared, iso, summary["paired_with_me08_isolated_context"], "me09_only", "me08_only")
    timeouts = [
        r for r in rows.values() if (r["exception"] or {}).get("exception_type") == "AgentTimeoutError"
    ]
    totals = {
        k: sum(v[k] for v in rows.values()) for k in ("input_tokens", "output_tokens", "cache_tokens")
    }
    require(
        all(n == summary["me09_shared_context"]["provider_reported_" + k] for k, n in totals.items()),
        "ME-09 usage",
    )
    base = read(ISO / "job_audit/result.json")["stats"]
    ratio = (totals["input_tokens"] + totals["output_tokens"]) / (
        base["n_input_tokens"] + base["n_output_tokens"]
    )
    return {
        "shared_vs_isolated": contrast,
        "agent_timeouts": len(timeouts),
        "tokens": totals,
        "zero_reward_timeouts": sum(t["official_reward"] == 0 for t in timeouts),
        "e3": sum(r["is_e3_case"] for r in rows.values()),
        "total_token_ratio": ratio,
    }


def old_packages(cache, tasks):
    # Only for the simple single-step 0.21 cache layout. Never import task code.
    inventory, shapes, limits = {}, Counter(), []
    for path in sorted(cache.glob("*/*/task.toml")):
        root = path.parent
        task = root.parent.name
        if task not in tasks:
            continue
        require(
            task not in inventory and not root.is_symlink() and not root.parent.is_symlink(),
            f"ambiguous package: {task}",
        )
        paths = list(root.rglob("*"))
        require(
            not any(f.is_symlink() for f in paths)
            and {p.name for p in root.iterdir()}
            == {"task.toml", "README.md", "instruction.md", "environment", "tests", "solution"},
            "unexpected legacy layout",
        )
        actual = tree_sha(root, [p for p in paths if p.is_file()])
        cfg = tomllib.loads(path.read_text())
        require(
            actual == root.name and cfg["task"]["name"] == "terminal-bench/" + task,
            f"package digest: {task}",
        )
        inventory[task] = actual
        env = cfg["environment"]
        shapes[tuple(env[k] for k in ("cpus", "memory_mb", "storage_mb", "gpus"))] += 1
        limits.append([cfg[k]["timeout_sec"] for k in ("agent", "verifier")])
    require(inventory.keys() == tasks, "incomplete local legacy cache")
    return {
        "local_content_matches": len(inventory),
        "sorted_task_digest_map_sha256": digest(json.dumps(inventory, sort_keys=True).encode()),
        "shapes_cpu_memory_mb_storage_mb_gpu": [
            {"shape": s, "count": n} for s, n in sorted(shapes.items())
        ],
        "timeout_s_min_max_agent_then_verifier": [[min(v), max(v)] for v in zip(*limits, strict=True)],
    }


def resources(directory, filename, expected):
    with (directory / filename).open() as stream:
        samples = [json.loads(line) for line in stream]
    times = [datetime.fromisoformat(x["captured_at"]) for x in samples]
    require(
        len(samples) == expected
        and all(a < b for a, b in zip(times, times[1:], strict=False))
        and {r["cpu_count"] for r in samples} == {16},
        "resource series",
    )
    result = {
        "sample_count": len(samples),
        "seconds": (times[-1] - times[0]).total_seconds(),
        "logical_cpu": 16,
        "max_containers": max(r["docker_running_containers"] for r in samples),
    }
    for name, values in {
        "load_1m": [r["load_1m"] for r in samples],
        "used_gib": [(r["memory_total_kib"] - r["memory_available_kib"]) / 2**20 for r in samples],
    }.items():
        result[name] = {
            "mean": statistics.mean(values),
            "max": max(values),
            "p95": statistics.quantiles(values, n=100, method="inclusive")[94],
        }
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--legacy-cache", type=Path, help="local Harbor 0.21 terminal-bench package root")
    args = parser.parse_args()
    lock = draft()
    ref = lock["reference"]
    legacy = HARBOR / "toolchain.lock.json"
    require(sha(legacy) == ref["harbor_lock_sha256"], "legacy Harbor lock")
    toolchain = read(legacy)
    dataset = toolchain["terminal_bench"]
    archive = checksums(ref)
    early, first, d1 = archive_arm(PAIR / "morphz", dataset)
    iso, second, d2 = archive_arm(ISO / "job_audit", dataset)
    codex, baseline, d3 = archive_arm(PAIR / "codex", dataset)
    pairs = {}
    for folder, scores, identity, file in (
        (PAIR, early, first, "paired_summary.json"),
        (ISO, iso, second, "paired_summary_vs_codex_20260829.json"),
    ):
        s = read(folder / file)
        rows = index(s["per_task"], "task")
        require(
            s["bootstrap"] == {"seed": BOOTSTRAP_SEED, "repetitions": BOOTSTRAP_REPETITIONS}
            and {k: v["morphz"] for k, v in rows.items()} == scores
            and {k: v["codex"] for k, v in rows.items()} == codex,
            "paired source",
        )
        pairs[identity["runtime_git_commit"]] = pair(
            scores, codex, s["paired"], "morphz_wins", "codex_wins"
        )
    count = lock["terminal_bench"]["expected_cpu_tasks"]
    synthetic = plan([{"task": f"fixture-{i}"} for i in range(count)], "offline-only")
    output = {
        "scope": "offline_only",
        "execution_enabled": False,
        "draft_sha256": sha(Path(__file__).with_name("p0.draft.lock.json")),
        "historical_checksums": archive,
        "legacy": {
            "dataset": dataset,
            "harbor": toolchain["harbor"],
            "codex": baseline["codex_cli_version"],
            "local_package_check": old_packages(args.legacy_cache, iso.keys())
            if args.legacy_cache
            else None,
        },
        "me06": me06(),
        "me07": me07(ref),
        "me08": {
            "raw_vs_codex": pairs,
            "changed_morphz_tasks": sum(early[t] != iso[t] for t in iso),
            "secondary_audits": {"4bbc3d6": d1, "d6e6d80": d2, "codex": d3},
            **cache_comparisons(dataset, codex),
        },
        "me09": me09(dataset, iso, second),
        "historical_host_samples": {
            "cache_ab": resources(AB, "resource_samples.jsonl", 226),
            "r6": resources(R6, "resource_samples_v2.jsonl", 316),
        },
        "p0": {
            "synthetic_attempts": len(synthetic),
            "first_arm_counts": Counter(k[2] for k in synthetic[::2]),
            "official_release_verified": False,
            "unverified": list(lock["unverified"]),
        },
    }
    print(json.dumps(output, indent=2, ensure_ascii=False, sort_keys=True, allow_nan=False))


if __name__ == "__main__":
    main()
