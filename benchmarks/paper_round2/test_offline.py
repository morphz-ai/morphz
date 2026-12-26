"""Synthetic tests only. No external task, service, model or credentials."""

import copy
import json
import unittest

from .offline import (
    draft,
    fits_cpu_node,
    paired_estimate,
    per_success_micros,
    plan,
    reconcile,
    usage,
    validate_inventory,
)


def part(cpu=1000, ram=2, disk=10):
    return {"millicpu": cpu, "memory_bytes": ram * 10**9, "disk_bytes": disk * 10**9}


def fixture(i):
    return {
        "task": f"fixture-{i}",
        "main": part(),
        "sidecars": [],
        "verifier": part(250, 1, 1),
        "gpu": None if i < 63 else "H100",
        "agent_timeout_s": 600,
        "verifier_timeout_s": 300,
        "task_sha256": f"{i + 1:064x}",
        "environment_sha256": "a" * 64,
        "verifier_sha256": "b" * 64,
    }


def inventory(n):
    return {
        "release": "v4.1.0",
        "registry_id": f"synthetic-{n}",
        "registry_digest": f"sha256:{n:064x}",
        "tasks": [fixture(i) for i in range(n)],
    }


class Inventory(unittest.TestCase):
    def test_draft_only(self):
        self.assertIs(draft()["execution_enabled"], False)
        self.assertIs(draft()["terminal_bench"]["official_release_verified"], False)
        self.assertIsNone(validate_inventory(inventory(63))[1])
        cpu, full = validate_inventory(inventory(63), inventory(66))
        self.assertEqual((len(cpu), len(full)), (63, 66))

    def test_legacy_identity_is_rejected(self):
        for k, v in {
            "release": "v2.1",
            "registry_id": "terminal-bench/terminal-bench-2-1",
            "registry_digest": "",
            "tasks": inventory(89)["tasks"],
        }.items():
            with self.subTest(field=k), self.assertRaises(ValueError):
                validate_inventory({**inventory(63), k: v}, inventory(66))

    def test_incomplete_or_repeated(self):
        for n in (62, 64):
            with self.assertRaises(ValueError):
                validate_inventory(inventory(n), inventory(66))
        cpu = inventory(63)
        cpu["tasks"][0] = cpu["tasks"][1]
        with self.assertRaisesRegex(ValueError, "duplicate"):
            validate_inventory(cpu, inventory(66))

    def test_drift_and_h100(self):
        for field, value in {
            "task_sha256": "c" * 64,
            "environment_sha256": "d" * 64,
            "verifier_sha256": "e" * 64,
            "sidecars": [part()],
            "verifier_timeout_s": 301,
            "agent_timeout_s": 601,
        }.items():
            full = inventory(66)
            full["tasks"][3][field] = value
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "drift"):
                validate_inventory(inventory(63), full)
        extra = inventory(66)
        extra["tasks"][-1]["gpu"] = None
        with self.assertRaisesRegex(ValueError, "GPU"):
            validate_inventory(inventory(63), extra)

    def test_total_capacity_includes_verifier_and_sidecars(self):
        normal = fixture(0)
        multi = {**fixture(1), "sidecars": [part(1000, 4)]}
        heavy = {**fixture(2), "main": part(6000, 10)}
        reserve = part(1000, 4, 20)
        self.assertTrue(fits_cpu_node([normal, normal, multi], reserve))
        self.assertTrue(fits_cpu_node([heavy], reserve))
        self.assertFalse(fits_cpu_node([heavy, normal], reserve))
        boundary = {**multi, "sidecars": [part(4500, 22, 158)]}
        self.assertTrue(fits_cpu_node([normal, boundary], reserve))
        for big in (part(4501), part(ram=23), part(disk=159)):
            self.assertFalse(fits_cpu_node([normal, {**multi, "sidecars": [big]}], reserve))
        with self.assertRaisesRegex(ValueError, "concurrency"):
            fits_cpu_node([normal] * 4, reserve)
        with self.assertRaisesRegex(ValueError, "GPU"):
            fits_cpu_node([fixture(63)], reserve)
        with self.assertRaisesRegex(ValueError, "reserve"):
            fits_cpu_node([normal], None)


class Pairing(unittest.TestCase):
    def setUp(self):
        self.tasks = inventory(63)["tasks"]
        self.schedule = plan(self.tasks, "fixture")

    def test_alternating_stable_order(self):
        self.assertEqual(len(set(self.schedule)), 126)
        self.assertEqual(self.schedule, plan(self.tasks[::-1], "fixture"))
        self.assertNotEqual(self.schedule, plan(self.tasks, "other-batch"))
        changed = copy.deepcopy(self.tasks)
        changed[0]["agent_timeout_s"] += 1
        self.assertNotEqual(self.schedule[0][0], plan(changed, "fixture")[0][0])
        for i, (left, right) in enumerate(zip(self.schedule[::2], self.schedule[1::2], strict=True)):
            self.assertEqual(left[:2], right[:2])
            self.assertNotEqual(left[-1], right[-1])
            self.assertEqual(left[-1], "codex_cli" if i % 2 else "morphz_native")

    def test_resume_preserves_zero_unknown_and_missing_result(self):
        zero = {"key": self.schedule[0], "state": "terminal", "raw_reward": 0}
        log = [
            zero,
            zero,
            {"key": self.schedule[1], "state": "started"},
            {"key": self.schedule[1], "state": "unknown"},
            {"key": self.schedule[2], "state": "terminal", "raw_reward": None},
        ]
        state = reconcile(self.schedule, json.loads(json.dumps(log)))
        self.assertEqual(state["untouched"], self.schedule[3:])
        self.assertEqual(state["hold"], self.schedule[1:3])
        self.assertEqual(state["scored"], {self.schedule[0]: 0})
        self.assertFalse(state["complete"])
        with self.assertRaisesRegex(ValueError, "unresolved"):
            paired_estimate(self.schedule, log)
        log.append({"key": self.schedule[1], "state": "terminal", "raw_reward": 1})
        self.assertEqual(reconcile(self.schedule, log)["hold"], [self.schedule[2]])

    def test_rejects_invalid_receipts_and_incomplete_schedule(self):
        settled = {"key": self.schedule[0], "state": "terminal", "raw_reward": 1}
        for update in [
            {"raw_reward": 0},
            {"raw_reward": 2},
            {"raw_reward": True},
            {"key": plan(self.tasks, "pilot")[0]},
            {"state": "started"},
        ]:
            with self.subTest(update=update), self.assertRaises(ValueError):
                reconcile(self.schedule, [settled, {**settled, **update}])
        with self.assertRaisesRegex(ValueError, "incomplete"):
            reconcile(self.schedule[:-1], [])
        with self.assertRaisesRegex(ValueError, "incomplete"):
            reconcile(self.schedule[:-2], [])

    def test_first_reward_and_task_pairing(self):
        log = [
            {
                "key": k,
                "state": "terminal",
                "raw_reward": int(k[2] == "morphz_native" and int(k[1].split("-")[1]) < 6),
                "posthoc_reward": 1,
                "timeout": True,
            }
            for k in self.schedule
        ]
        stats = paired_estimate(self.schedule, log)
        self.assertEqual(stats["passed"], [6, 0])
        self.assertEqual(stats["n"], 63)
        self.assertEqual(stats["exact_p"], 2 / 64)
        self.assertEqual(stats, paired_estimate(self.schedule, log[::-1]))


class Metering(unittest.TestCase):
    def setUp(self):
        self.zero = {
            "route": "A",
            "request_id": "r1",
            "input": 100,
            "cached": 0,
            "write": 10,
            "output": 40,
            "reasoning": 30,
            "model_micros": 50,
        }
        self.hit = {**self.zero, "request_id": "r2", "input": 900, "cached": 800, "model_micros": 30}

    def test_missing_is_not_zero(self):
        ledger = usage([self.zero, self.hit, self.hit])
        self.assertEqual(ledger["requests"], 2)
        self.assertEqual(ledger["cache_rate"], 0.8)
        self.assertEqual(ledger["uncached_known"], 200)
        missing = usage([self.zero, {**self.hit, "cached": None}])
        self.assertIsNone(missing["cache_rate"])
        self.assertEqual(missing["missing"], {"cached": 1})
        self.assertEqual(usage([self.zero])["cache_rate"], 0)

    def test_charge_failed_task_and_distinct_retry(self):
        ledger = usage([self.zero, self.hit, {**self.hit, "request_id": "retry"}])
        self.assertEqual(per_success_micros(ledger, 40, [0, 1], reconciled=True), 150)
        self.assertIsNone(per_success_micros(ledger, 40, [0, 0], reconciled=True))
        self.assertIsNone(per_success_micros(ledger, None, [0, 1], reconciled=True))
        self.assertIsNone(per_success_micros(ledger, 40, [0, 1], reconciled=False))
        incomplete = usage([{**self.zero, "model_micros": None}])
        self.assertIsNone(per_success_micros(incomplete, 40, [1], reconciled=True))

    def test_conflict_or_impossible_counter(self):
        with self.assertRaisesRegex(ValueError, "conflicting"):
            usage([self.zero, {**self.zero, "cached": 1}])
        for update in ({"cached": 101}, {"reasoning": 41}, {"input": -1}):
            with self.assertRaises(ValueError):
                usage([{**self.zero, **update}])
