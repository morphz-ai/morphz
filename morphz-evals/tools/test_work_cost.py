"""Offline tests for accounting and gates. Rows here are not model evidence."""

import copy
import json
import re
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from work_cost import (
    DETAILS,
    RATES,
    SIGNATURES,
    TALK,
    TASKS,
    WINDOW,
    aggregate,
    digest,
    environment,
    failed_turn,
    has_receipts,
    measure,
    native_contract,
    offline_exec_without_service,
    table_matches,
    received,
    record,
)
from work_cost_branches import compare as compare_branches
from work_cost_continuity import analyze, selected
from work_cost_gate import check_report, compare
from work_cost_images import variants
from work_cost_long import long_tasks
from work_cost_matrix import comparison_summary, matrix
from work_cost_proxy import audit
from work_cost_topology import check_restart_replies, continuity, reviewed_members

MODEL = "gpt-6.3-astra"


def row(n, view="full"):
    return {
        "id": str(n),
        "input": 100,
        "cached": 80 if n else 0,
        "write": 0,
        "output": 3,
        "reasoning": 2,
        "seed": n == 0,
        "delta": True,
        "matched": 2 if n else 0,
        "stream_complete": True,
        "model": MODEL,
        "retry": False,
        "posture": "work",
        "host": view,
        "schema": view,
        "native": "native",
        "cache_key": "stable",
    }


def report(view="full", mode="work"):
    turns = []
    for i, (label, _, _, ops) in enumerate(TASKS):
        first = row(i, view)
        requests = [first]
        if (mode == "hinted" and not ops) or (mode == "auto" and i < 2):
            if i == 1:
                requests.append(row(90, view))
            first.update(posture="chat", host="none", schema="chat")
        turns.append(
            {
                "label": label,
                "passed": True,
                "replies": 1,
                "total": int(i >= 2),
                "writes": int(i >= 2),
                "observed": [{"op": op, "ok": True} for op in ops],
                "attempts": requests,
            }
        )
    return update(
        {
            "view": view,
            "model": MODEL,
            "rates": list(RATES[MODEL]),
            "mode": mode,
            "window": WINDOW,
            "fixture": digest(TASKS),
            "binary": "revision",
            "route": "same",
            "effort": "high",
            "turns": turns,
            "complete": True,
        }
    )


def update(data):
    data.update(
        aggregate(
            [a for turn in data["turns"] for a in turn["attempts"]], data["rates"]
        )
    )
    return data


class CacheInventory(unittest.TestCase):
    def test_registered_tools_are_unique_per_posture(self):
        reviewed = reviewed_members()
        for posture in ("ChatTools", "WorkTools"):
            with self.subTest(posture=posture):
                names = reviewed[posture]
                self.assertCountEqual(names, set(names))

    def test_restart_reply_ownership(self):
        turn = dict(session_id="s", delivery_kind="turn_reply", thread_id="new", text="ACK")
        batch = dict(
            session_id="s", delivery_kind="thread_delivery", thread_kind="delivery",
            attempt_id="batch", covers=["a", "b"], result_event_ids=["x", "y"],
        )
        callbacks = {"a": ("x", "batch"), "b": ("y", "batch")}
        for replies in ([turn], [batch, turn], [turn, batch]):
            check_restart_replies("s", "new", replies, callbacks)
        for replies in (
            [turn, turn], [batch], [turn, batch, batch], [dict(turn, thread_id="old")],
            [turn, dict(batch, session_id="other")], [turn, dict(batch, covers=["a", "z"])],
            [turn, dict(batch, attempt_id="other")], [turn, dict(batch, result_event_ids=[])],
            [turn, dict(batch, result_event_ids=["y", "x"])],
        ):
            with self.subTest(replies=replies), self.assertRaises(ValueError):
                check_restart_replies("s", "new", replies, callbacks)

    def test_reviewed_kernel_features(self):
        # Static change detector, not evidence of any provider hit. The same
        # register also covers both tool sets seen on the actual HTTP wire.
        root = Path(__file__).resolve().parents[2] / "morphz/src"
        reviewed = reviewed_members()
        files = {
            "steering.rs": "InputDestination",
            "response_annotations.rs": "Protocol AnnotationKind NoReplyMode TerminalDecision",
            "memory/contract/context_and_work.rs": "WorkAssignmentStatus",
            "config.rs": "ModelProtocol PromptCacheStrategy ModelRouteAffinity ModelRouteSelection",
            "session_io/mod.rs": "Activation Content InitialPosture",
            "context_economics/shadow.rs": "DeltaReason MaintenanceAssignment FinalBudget",
            "memory/contract/thread_schedule_and_objective.rs": "ThreadKind ThreadLifetime ThreadSupervisorKind ThreadControlAction ThreadPhase DeliveryStatus ScheduleStatus ObjectiveWaitCondition ObjectiveStatus DelegationStatus",
            "memory/contract/session_and_activation.rs": "MessageDispatchMode SessionContextSharing SessionMountKind",
            "memory/contract/thread_group_and_approval.rs": "ThreadGroupPolicy",
            "orchestrator/orchestrator/prompts.rs": "SessionPosture",
            "orchestrator/orchestrator/terminal_and_cache.rs": "SessionDeltaContractInputs SessionDeltaCacheRequest PromptCacheDeltaKind PromptCacheTransportSeed PromptCacheLineageStep",
            "orchestrator/context/types.rs": "ContextView ContextObservation ContextUsage SessionProjection SessionWorkingSetExclusions CONTEXT_OPERATIONS",
            "provider/errors_and_cache.rs": "PromptCacheWireMode",
            "scheduler/command.rs": "KernelCommandPayload",
            "permission.rs": "PermissionMode",
        }
        for file, types in files.items():
            source = (root / file).read_text()
            for name in types.split():
                with self.subTest(name=name):
                    if name == "CONTEXT_OPERATIONS":
                        table = source.split("const CONTEXT_OPERATIONS:", 1)[1].split(
                            "];", 1
                        )[0]
                        actual = re.findall(r'name: "([^"]+)"', table)
                    else:
                        decl = re.search(
                            r"\b(enum|struct) " + name + r"\b[^{]*\{(.*?)\n}",
                            source,
                            re.DOTALL,
                        )
                        self.assertIsNotNone(decl)
                        pattern = (
                            r"^    ([A-Z]\w*)\b"
                            if decl[1] == "enum"
                            else r"^    (?:pub(?:\(.*?\))? )?([a-z0-9_]+):"
                        )
                        actual = re.findall(pattern, decl[2], re.MULTILINE)
                    self.assertTrue(actual)
                    self.assertCountEqual(
                        actual,
                        reviewed.pop(name),
                        "review the cache effect in docs/architecture/cache_feature_audit.md",
                    )
        self.assertEqual(set(reviewed), {"ChatTools", "WorkTools"})

    def test_continuity_is_physical_and_scoped(self):
        before = {
            "parts": ["protocol", "seed", "old tail"],
            "stable": 2,
            "session": "reader",
            "received": {"properties": "fixed"},
        }
        after = {**before, "parts": ["protocol", "seed", "append"], "reason": "reuse"}
        with patch("builtins.print"):
            continuity("ok", before, after)
            lost = {**after, "parts": ["protocol", "other"]}
            for bad in (
                {**lost, "reason": "contract_changed"},
                {**after, "reason": "cross_turn_blocked"},
                {**after, "reason": "directory_changed"},
                {**after, "reason": "mind_projection_changed"},
                lost,
                {**after, "session": "sibling"},
                {**after, "received": {"properties": "changed"}},
                {**after, "parts": ["different"], "reason": "contract_changed"},
            ):
                with self.assertRaises(ValueError):
                    continuity("unexpected", before, bad)


class Accounting(unittest.TestCase):
    def test_fixed_exec_exception_only_for_offline_linux_without_service(self):
        for platform, installed, expected in (
            ("linux", False, True),
            ("linux", True, False),
            ("darwin", False, False),
            ("win32", False, False),
        ):
            with (
                self.subTest(platform=platform, installed=installed),
                patch("work_cost.sys.platform", platform),
                patch("work_cost.Path.exists", return_value=installed),
            ):
                self.assertEqual(offline_exec_without_service(), expected)
        with self.assertRaisesRegex(ValueError, "for offline tests only"):
            with environment(None, None, None, None, allow_unsandboxed_exec=True):
                self.fail("live metering must never allow the offline override")

    def test_branch_cost_requires_completed_matching_tasks_and_wire_receipts(self):
        tasks = [("audit-1", False, "q", "a"), ("audit-2", False, "q2", "b")]
        attempts = [
            dict(row(n), admission={"soft": 90}, cache_wire={"request": str(n)})
            for n in range(2)
        ]
        report = {
            "scenario": "threads",
            "route": "local",
            "complete": True,
            "version": "test",
            "fixture": digest(tasks),
            "rates": RATES[MODEL],
            "effort": "high",
            "model": MODEL,
            "window": WINDOW,
            "totals": aggregate(attempts, RATES[MODEL]),
            "turns": [
                {
                    "label": label,
                    "pass": True,
                    "answer_correct": True,
                    "operations": ["retire"] if n else [],
                    "attempts": [attempts[n]],
                }
                for n, (label, *_) in enumerate(tasks)
            ],
        }
        with patch("work_cost_branches.batches", return_value=tasks):
            summary = compare_branches(report, report)
            self.assertEqual(summary["after_first"]["before"]["requests"], 1)
            self.assertEqual(summary["all"]["cost_change"], 0)
            missed = copy.deepcopy(report)
            missed["turns"][1]["attempts"][0]["cached"] = 0
            for bad in (
                missed,
                dict(report, route="new"),
                dict(report, turns=report["turns"][:1]),
                dict(report, complete=False),
                dict(report, fixture="foreign"),
                dict(report, effort="low"),
            ):
                with self.assertRaises(ValueError):
                    compare_branches(report, bad)

        # The single-session control cannot relax any of the long-task
        # gates or admit other transactions, children or delegated calls.
        notes = [("note-2", False, "first", "OK"), ("note-5", False, "second", "OK")]
        single = copy.deepcopy(report)
        single.update(scenario="single", fixture=digest(notes))
        for step, task in zip(single["turns"], notes, strict=True):
            step.update(
                label=task[0], operations=["create"], children=0, delegations=[]
            )
        with patch("work_cost_branches.batches", return_value=notes):
            self.assertEqual(compare_branches(single, single)["all"]["cost_change"], 0)
            for change in (
                {"children": 1},
                {"operations": ["retire"]},
                {"delegations": ["blank"]},
            ):
                invalid = copy.deepcopy(single)
                invalid["turns"][0].update(change)
                with self.assertRaises(ValueError):
                    compare_branches(single, invalid)
            with self.assertRaises(ValueError):
                compare_branches(
                    dict(single, scenario="shared"), dict(single, scenario="shared")
                )

    def test_pure_chat_and_signature_probes_reject_other_actions(self):
        for suite in (TALK, SIGNATURES, DETAILS):
            chat = suite is TALK
            sample = report(mode="auto" if chat else "work")
            sample["fixture"] = digest(suite)
            sample["turns"] = sample["turns"][: len(suite)]
            for i, (turn, (label, _, _, wanted)) in enumerate(
                zip(sample["turns"], suite)
            ):
                r = row(i)
                if chat:
                    r.update(posture="chat", host="none", schema="chat")
                turn.update(
                    label=label,
                    observed=[{"op": op, "ok": True} for op in wanted],
                    attempts=[r],
                    total=0,
                    writes=0,
                )
            check_report(update(sample))
            if suite is DETAILS:
                extra = copy.deepcopy(sample)
                extra["turns"][0]["tool_statuses"] = [{"name": "terminal", "status": "success"}]
                with self.assertRaisesRegex(ValueError, "parameter inspection"):
                    check_report(extra)
            sample["turns"][-1]["observed"].append(
                {"op": "work-tasks.comment", "ok": True}
            )
            with self.assertRaises(ValueError):
                check_report(sample)

    def test_zero_first_write_and_paid_retry(self):
        first = row(0)
        retry = dict(row(1), input=900, cached=810, write=10, retry=True)
        result = aggregate([first, first, retry], [1, 0.1, 5, 2])
        a, b = result["all"], result["after_first"]
        self.assertEqual((a["hit"], b["hit"]), (0.81, 0.9))
        self.assertEqual((a["requests"], a["retries"], a["zero"]), (2, 1, 1))
        self.assertEqual(a["cost"], 180 + 81 + 6 * 5 + 10 * 2)
        self.assertEqual(b["cost"], 80 + 81 + 3 * 5 + 10 * 2)
        self.assertIsNone(aggregate([first], RATES[MODEL])["after_first"])

    def test_unknown_is_never_free(self):
        self.assertIsNone(
            aggregate([row(1), dict(row(2), missing=True)], RATES[MODEL])["all"]
        )
        for bad in [
            {"cached": 101},
            {"write": 30},
            {"output": -1},
            {"id": ""},
            {"cached": None},
        ]:
            with self.assertRaises(ValueError):
                aggregate([dict(row(1), **bad)], RATES[MODEL])
        with self.assertRaises(ValueError):
            aggregate([row(1), dict(row(1), output=4)], RATES[MODEL])
        with self.assertRaises(ValueError):
            measure([], [row(1)], MODEL)
        with self.assertRaises(ValueError):
            aggregate([row(1)], [1, 0.1, 5, float("nan")])

    def test_platform_projection_cannot_mask_core_or_routing_drift(self):
        full = [
            {"name": "read", "parameters": {"type": "object"}},
            {
                "name": "mobile_system",
                "parameters": {
                    "required": ["action"],
                    "properties": {
                        "action": {"enum": ["contacts_search"]},
                        "approval_scope": {"enum": ["once"]},
                        "target": {"type": "string"},
                        "shortcut_input": {"type": "object"},
                    },
                },
            },
        ]
        lean = copy.deepcopy(full)
        del lean[1]["parameters"]["properties"]["shortcut_input"]
        lean.append({"name": "tool_schema"})
        self.assertEqual(native_contract(full), native_contract(lean))
        for key in ["approval_scope", "target", "action"]:
            changed = copy.deepcopy(lean)
            del changed[1]["parameters"]["properties"][key]
            self.assertNotEqual(native_contract(full), native_contract(changed))
        self.assertNotEqual(native_contract(full), native_contract(lean[1:]))
        before, after = report(), report("discovery")
        for example, tools in [(before, full), (after, lean)]:
            for turn in example["turns"]:
                turn["attempts"][0].update(
                    native=digest(tools),
                    native_contract=native_contract(tools),
                    platform_lookup=tools is lean,
                )
        self.assertFalse(compare(before, after)["failures"])
        after["turns"][0]["attempts"][0]["native_contract"] = "other"
        with self.assertRaises(ValueError):
            compare(before, after)

    def test_direct_and_registry_table_patches_have_the_same_receipt(self):
        for name in ["patch-interactive", "table.patch"]:
            self.assertTrue(has_receipts([{"op": name, "ok": True}], ["patch-interactive"]))
            self.assertFalse(has_receipts([{"op": name, "ok": False}], ["patch-interactive"]))
        self.assertFalse(has_receipts([{"op": "table.revise", "ok": True}], ["patch-interactive"]))

    def test_persisted_rows_and_native_receipts_are_checked(self):
        state = {"table": {"revision": 2, "rows": [
            {"id": "east", "cells": {"qty": 23}},
            {"id": "west", "cells": {"qty": 29}},
        ]}}
        self.assertTrue(table_matches(state, 2))
        self.assertFalse(table_matches(state, 0))
        state["table"]["rows"][1]["id"] = "copy"
        self.assertFalse(table_matches(state, 2))
        trial = report("discovery")
        trial["turns"][1]["lookups"] = ["success", "error"]
        with self.assertRaisesRegex(ValueError, "lookup"):
            check_report(trial)

    def test_controlled_pair_and_history(self):
        base, new = report(), report("discovery")
        self.assertEqual(compare(base, new)["failures"], [])
        later = dict(new, binary="new")
        self.assertEqual(compare(new, later)["failures"], [])
        for change in [
            {"binary": "other"},
            {"route": "unknown"},
            {"registered": True},
            {"rates": [1, 0, 0, 0]},
            {"complete": False},
            {"fixture": "drift"},
            {"mode": "hinted"},
            {"window": 131072},
            {"effort": "low"},
        ]:
            with self.assertRaises(ValueError):
                compare(base, dict(new, **change))

    def test_capability_continuity_and_usage_integrity(self):
        for bad in [
            {"writes": 2},
            {"observed": []},
            {"replies": 2},
            {"passed": False},
        ]:
            case = report()
            case["turns"][2].update(bad)
            with self.assertRaises(ValueError):
                check_report(case)
        for bad in [
            {"id": "0"},
            {"cache_key": "changed"},
            {"schema": "other"},
            {"host": "none"},
            {"posture": "chat"},
            {"stream_complete": False},
            {"output": 5555},
            {"native": "other"},
        ]:
            case = report()
            case["turns"][2]["attempts"][0].update(bad)
            with self.assertRaises(ValueError):
                check_report(case)
        case = report()
        for turn in case["turns"]:
            turn["attempts"][0]["matched"] = 0
        with self.assertRaises(ValueError):
            check_report(case)

    def test_archived_rescue_keeps_its_separate_key_and_all_charges(self):
        case = report("discovery")
        rescue = case["turns"][2]["attempts"][0]
        rescue.update(
            reason="critical_projection", retry=True, delta=False, cache_key="rescue"
        )
        updated = update(case)
        data, _ = check_report(updated)
        self.assertEqual(data["all"]["critical"], 1)
        self.assertEqual(data["all"]["requests"], 6)
        self.assertTrue(compare(report(), updated)["failures"])
        case["turns"][3]["attempts"][0]["cache_key"] = "rescue"
        with self.assertRaises(ValueError):
            check_report(case)

    def test_preflight_maintenance_shares_key_without_persisting_a_seed(self):
        case = report("discovery")
        rescue = case["turns"][2]["attempts"][0]
        rescue.update(
            reason="critical_projection", retry=False, delta=False,
            admission={"full": 231_000, "encoded": 223_000},
        )
        data, _ = check_report(update(case))
        self.assertEqual(data["all"]["critical"], 1)
        self.assertEqual(data["all"]["requests"], 6)
        self.assertEqual(data["all"]["retries"], 0)
        for change in ({"cache_key": "rescue"}, {"seed": True}, {"delta": True}):
            old = rescue.copy()
            rescue.update(change)
            with self.assertRaises(ValueError):
                check_report(update(case))
            rescue.update(old)

    def test_regression_is_checked_after_first_too(self):
        after = report("discovery")
        after["turns"][0]["attempts"][0]["cached"] = 100
        after["turns"][2]["attempts"][0]["cached"] = 5
        costs = compare(report(), update(after))["failures"]
        self.assertTrue(any("after_first cost" in f for f in costs))
        self.assertTrue(any("after_first cache" in f for f in costs))
        self.assertFalse(any(f.startswith("all ") for f in costs))

    def test_account_for_each_component_and_surface_the_expensive_turn(self):
        before, after = report(), report("discovery")
        r = after["turns"][3]["attempts"][0]
        r.update(
            input=210, cached=140, output=10, write=10, reasoning=9, reason="budget"
        )
        changes = compare(before, update(after))["changes"]
        delta = changes["all"]["cost_delta"]
        self.assertEqual(
            delta, {"uncached": 40, "cached": 3, "output": 35, "write": 10}
        )
        self.assertEqual(
            sum(delta.values()), after["all"]["cost"] - before["all"]["cost"]
        )
        top = changes["turns"][0]
        self.assertEqual(top["turn"], TASKS[3][0])
        self.assertEqual(top["cost_delta"], 88)
        self.assertEqual(top["reasons"][1], ["budget"])

    def test_one_lost_seed_or_missing_route_is_detected(self):
        for bad in [
            {"reason": "reuse", "matched": 1},
            {"reason": "append_mind", "matched": 0},
            {"cache_key": digest(None)},
        ]:
            bad_case = report()
            bad_case["turns"][3]["attempts"][0].update(bad)
            with self.assertRaises(ValueError):
                check_report(bad_case)

    def test_previous_release_catches_a_common_regression(self):
        with TemporaryDirectory() as temp:
            baseline, current = [Path(temp) / p for p in ("base", "candidate")]
            for directory in (baseline, current):
                directory.mkdir()
            for view, mode in [
                ("full", "work"),
                ("full", "auto"),
                ("full", "hinted"),
                ("discovery", "work"),
                ("discovery", "hinted"),
                ("discovery", "auto"),
            ]:
                name = f"{MODEL}-apps-{view}-{mode}.json"
                old = report(view, mode)
                record(baseline / name, old)
                trial = copy.deepcopy(old)
                trial["turns"][2]["attempts"][0]["input"] = 260
                record(current / name, update(trial))
            self.assertFalse(matrix([MODEL], current)["failures"])
            failures = matrix([MODEL], current, baseline=baseline)["failures"]
            self.assertTrue(
                any("/historical" in f and "input grew" in f for f in failures)
            )
            (current / name).unlink()
            self.assertTrue(matrix([MODEL], current)["failures"])

    def test_failed_turn_preserves_paid_usage_without_claiming_a_total(self):
        part = failed_turn(
            "audit", [row(0), row(1), {"stream_complete": False}], TimeoutError()
        )
        self.assertEqual(part["observed_requests"], 3)
        self.assertEqual(part["unverified_requests"], 1)
        self.assertEqual(
            part["known_usage"], {"input": 200, "cached": 80, "output": 6, "write": 0}
        )
        self.assertNotIn("cost", part)

    def test_live_and_offline_use_the_same_serialized_receipts(self):
        def capture(_bin, model, view, mode, path, _tasks):
            data = report(view, mode)
            data["rates"] = RATES[model]
            record(path, data)
            return data

        with (
            TemporaryDirectory() as tmp,
            patch.dict(
                "os.environ",
                MORPHZ_EVAL_KEY="fixture",
                MORPHZ_EVAL_BASE_URL="http://localhost",
            ),
            patch("work_cost_matrix.run", capture),
        ):
            root = Path(tmp) / "cells"
            live = matrix([MODEL], root, binary=Path(__file__))
            self.assertFalse(live["failures"])
            self.assertEqual(len(live["cells"]), 6)
            self.assertEqual(len(live["comparisons"]), 3)
            self.assertEqual(live, matrix([MODEL], root))
            preview = "\n".join(comparison_summary(live))
            self.assertIn("Passed all 6", preview)
            self.assertIn("Paired checks only", preview)
            self.assertIn("Cost after first", preview)
            live["failures"].append("arbitrary exception from provider")
            preview = "\n".join(comparison_summary(live))
            self.assertIn("Failed checks", preview)
            self.assertNotIn("arbitrary exception", preview)

    def test_live_component_drift_is_blocking(self):
        with TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            for view, mode in [
                ("full", "work"),
                ("full", "auto"),
                ("full", "hinted"),
                ("discovery", "work"),
                ("discovery", "hinted"),
                ("discovery", "auto"),
            ]:
                body = report(view, mode)
                if mode == "auto":
                    for t in body["turns"]:
                        for a in t["attempts"]:
                            if a["posture"] == "work":
                                a["schema"] = "changed"
                record(tmp / f"{MODEL}-apps-{view}-{mode}.json", body)
            self.assertTrue(
                any(
                    "between cells" in error
                    for error in matrix([MODEL], tmp)["failures"]
                )
            )

    def test_long_fixture_is_pinned_and_contains_corrections(self):
        tasks = long_tasks()
        self.assertEqual(len(tasks), 37)
        self.assertEqual(sum("补充复核" in t[1] for t in tasks), 2)
        self.assertIn("审计收尾", tasks[-1][1])


class CacheContinuityTests(unittest.TestCase):
    def test_proxy_can_normalize_roles_without_changing_boundaries(self):
        first = {
            "input": [{"role": "system", "content": "private"}],
            "tools": [],
            "prompt_cache_key": "private",
        }
        second = dict(first, input=first["input"] + [{"role": "user"}])
        before = [first, second]
        after = copy.deepcopy(before)
        for item in after:
            item["input"][0]["role"] = "developer"
            item["tools"] = [{"type": "image_generation"}]
        result = audit(before, after)
        self.assertEqual(result[1]["common"], result[1]["forwarded_common"])
        self.assertTrue(all(p["system_to_developer"] and p["same_key"] for p in result))
        self.assertNotIn("private", json.dumps(result))
        after[1]["input"][0] = {"role": "user"}
        after[1]["prompt_cache_key"] = "different"
        changed = audit(before, after)[1]
        self.assertFalse(changed["same_key"])
        self.assertFalse(changed["stable_properties"])
        self.assertEqual(changed["forwarded_common"], 0)

    @staticmethod
    def point(index, items, **overrides):
        q = {"input": items, "prompt_cache_key": "private", "tools": ["private-tool"]}
        return {
            "index": index,
            "input": 1000 + 50 * index,
            "cached": 900,
            "route": "pinned",
            "reason": "reuse",
            "cache_wire": received(dict(q, **overrides)),
        }

    def test_plateau_and_local_changes_are_independent(self):
        a = self.point(1, [1, 2])
        b = self.point(2, [1, 2, 3])
        c = self.point(3, [1, 4, 3], tools=[])
        d = self.point(4, [1, 4, 3], tools=[], prompt_cache_key="private2")
        r = analyze([a, b, c, d])
        self.assertEqual(r["flat_on_growth"], 3)
        append, edit, rotate = r["pairs"]
        self.assertEqual(append["common_items"], [2, 2])
        self.assertTrue(append["same_properties"])
        self.assertEqual(edit["common_items"], [1, 1])
        self.assertFalse(edit["same_properties"])
        self.assertTrue(edit["same_key"])
        self.assertFalse(rotate["same_key"])
        self.assertEqual(append["boundary"], "strict_append")
        self.assertEqual(edit["boundary"], "other_properties_changed")
        self.assertEqual(rotate["boundary"], "key_changed")
        self.assertEqual(
            r["reuse_on_growth_with_prior_hits"]["strict_append"]["flat"], 1
        )
        self.assertNotIn("private", json.dumps(r))
        self.assertNotIn(a["cache_wire"]["key"], json.dumps(r))

    def test_distinguish_terminal_item_from_other_prefix_losses(self):
        a = self.point(1, [1, 2, 3])
        b = self.point(2, [1, 2, 4, 5])
        c = self.point(3, [1, 8, 4, 5])
        d = self.point(4, [1, 8, 4])
        e = dict(d, route="other", index=5)
        pairs = analyze([a, b, c, d, e])["pairs"]
        self.assertEqual(
            [p["boundary"] for p in pairs],
            ["last_item_changed", "earlier_change", "shortened", "route_changed"],
        )

    def test_cost_gate_reconciles_new_receipts_without_rewriting_history(self):
        x = report()
        self.assertNotIn("continuity", check_report(x)[0])
        for i, turn in enumerate(x["turns"]):
            r = turn["attempts"][0]
            r.update(
                items=i + 2,
                prior=i + 1 if i else 0,
                matched=i + 1 if i else 0,
                cache_wire=self.point(i, list(range(i + 2)))["cache_wire"],
            )
        self.assertEqual(check_report(x)[0]["continuity"]["pairs_with_receipts"], 5)
        del x["turns"][2]["attempts"][0]["cache_wire"]
        with self.assertRaisesRegex(ValueError, "wire receipt"):
            check_report(x)

    def test_sparse_proofs_bound_prefix_and_fail_on_meter_disagreement(self):
        a = self.point(1, list(range(127)))
        b = self.point(2, list(range(258)))
        self.assertEqual(analyze([a, b])["pairs"][0]["common_items"], [124, 127])
        b.update(matched=127, prior=127)
        self.assertEqual(analyze([a, b])["pairs"][0]["receiver_common_items"], 127)
        b.update(matched=123)
        with self.assertRaisesRegex(ValueError, "disagrees"):
            analyze([a, b])
        b["cache_wire"]["prefixes"].pop()
        self.assertIsNone(analyze([a, b])["pairs"][0]["common_items"])

    def test_historical_rows_have_unknown_prefix_and_reject_mixed_threads(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "events.sqlite"
            with closing(sqlite3.connect(path)) as db:
                db.execute("CREATE TABLE events(topic, payload)")
                for thread in ["x", "x", "y"]:
                    p = {
                        "thread_id": thread,
                        "thread_generation": 1,
                        "principal_id": "owner",
                        "context_id": "context",
                        "session_id": "session",
                        "root_turn_id": "root",
                        "usage": {"input_tokens": 12},
                    }
                    db.execute(
                        "INSERT INTO events VALUES ('runtime/model_usage', ?)",
                        (json.dumps(p),),
                    )
                db.commit()
            pair = analyze(list(selected(path, [1, 2])))["pairs"][0]
            self.assertEqual(pair["input"], [12, 12])
            self.assertIsNone(pair["common_items"])
            self.assertIsNone(pair["flat_on_growth"])
            with self.assertRaisesRegex(ValueError, "scope"):
                list(selected(path, [1, 3]))
            with self.assertRaisesRegex(ValueError, "increasing"):
                list(selected(path, [2, 1]))


class ImageProbeTests(unittest.TestCase):
    def test_swapping_a_card_changes_only_the_chosen_image(self):
        items = []
        for i in range(30):
            items += [
                {"role": "user", "content": f"delta {i}"},
                {
                    "role": "user",
                    "content": [{"type": "input_image", "image_url": str(i)}],
                },
            ]
        items.append({"role": "user", "content": "status"})
        q = {"model": MODEL, "input": items, "prompt_cache_key": "test", "tools": []}
        original = copy.deepcopy(q)
        results = dict(variants(q, list(range(1, 60, 2)), ["RGBY"] * 30))
        self.assertEqual(q, original)
        self.assertEqual(results["original"], original)
        for n in (30, 15, 1):
            variant = copy.deepcopy(results[f"change_{n}"])
            slot = variant["input"][2 * n - 1]["content"][0]
            self.assertTrue(slot["image_url"].startswith("data:image/png;base64,"))
            slot["image_url"] = str(n - 1)
            self.assertEqual(variant, original)
        self.assertEqual(results["text_only"], {**q, "input": items[::2]})


class MatrixCliFormattingTests(unittest.TestCase):
    def test_main_formats_none_hit_and_unavailable_period_without_crashing(self):
        import io
        from contextlib import redirect_stdout
        import work_cost_matrix

        sample = {
            "has_baseline": False,
            "cells": {
                "zero-cell": {
                    "all": {
                        "requests": 1,
                        "input": 0,
                        "cached": 0,
                        "hit": None,
                        "zero": 1,
                        "output": 0,
                        "cost": 0.0,
                    },
                    "after_first": None,
                }
            },
            "comparisons": {},
            "failures": [],
        }
        buf = io.StringIO()
        with (
            patch.object(work_cost_matrix, "matrix", return_value=sample) as execute,
            patch("sys.argv", ["work_cost_matrix.py", "--recheck", "--out", "/tmp/unused"]),
            redirect_stdout(buf),
        ):
            work_cost_matrix.main()
        self.assertEqual(execute.call_args.args[0], [MODEL, "deepseek-flash"])
        output = buf.getvalue()
        self.assertIn("hit=n/a", output)
        self.assertIn("zero-cell after_first unavailable", output)


if __name__ == "__main__":
    unittest.main()
