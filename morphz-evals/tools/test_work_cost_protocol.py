"""Offline tests for the Protocol experiment. No provider or live Runtime."""

import copy
import json
import unittest

from test_work_cost_autonomy import message
from work_cost import received
from work_cost_autonomy import PROTOCOL, treatment
from work_cost_feedback_report import observed_cost
from work_cost_protocol import BASE, CAPACITY, CUE, WITH_CUE, Protocol, variant
from work_cost_protocol_report import (
    LEDGER,
    behavior,
    components,
    trials,
    validate,
    verify_limit,
)


def fixture(emergency=False):
    q = message(emergency)
    text = q["input"][1]["content"][0]
    text["text"] = (
        "The Runtime provides\n(context (protocol (context-tx-contract "
        "(frame-retirement-policy "
        + CAPACITY.replace("Preserve", PROTOCOL[1][0] + "Preserve")
        + "))) "
        + PROTOCOL[0][0]
        + PROTOCOL[2][0]
    )
    return q


class ProtocolTrials(unittest.TestCase):
    def test_exact_single_difference(self):
        for emergency in (False, True):
            q = fixture(emergency)
            saved = copy.deepcopy(q)
            a, d, changed = (variant(q, k, {}) for k in BASE)
            self.assertEqual(a, saved)
            self.assertEqual(d, treatment(q, "D", {}))
            self.assertEqual(q, saved)
            part = changed["input"][1]["content"][0]
            self.assertIn(WITH_CUE, part["text"])
            self.assertEqual(json.dumps(changed, ensure_ascii=False).count(CUE), 1)
            part["text"] = part["text"].replace(" " + CUE, "")
            self.assertEqual(changed, d)

    def test_append_and_rebuild_do_not_move_or_accumulate_the_cue(self):
        transform = Protocol("D+", 1)
        original = fixture()
        first = transform(original, {})
        follow = copy.deepcopy(original)
        follow["input"].append({"role": "user", "content": [{"text": "delta"}]})
        next_request = transform(follow, {})
        self.assertEqual(next_request["input"][:-1], first["input"])
        self.assertEqual(next_request["input"][-1], follow["input"][-1])
        new_seed = fixture(True)
        new_seed["input"][2]["content"][0]["text"] = "replaced"
        changed = transform(new_seed, {})
        self.assertEqual(changed["input"][:2], first["input"][:2])
        self.assertEqual(received(changed)["items"], len(new_seed["input"]))

    def test_no_fallback_to_other_fields(self):
        for replacement in ("", CAPACITY * 2, WITH_CUE):
            q = fixture()
            p = q["input"][1]["content"][0]
            p["text"] = p["text"].replace(
                CAPACITY.replace("Preserve", PROTOCOL[1][0] + "Preserve"),
                PROTOCOL[1][0] + replacement,
            )
            q["input"][-1]["content"][0]["text"] = CAPACITY
            with self.assertRaises(ValueError):
                variant(q, "D+", {})

    def test_full_report_and_alternate_audit(self):
        data = json.loads(LEDGER.read_text())
        self.assertEqual(len(data), 30)
        n = sum(len(t["rows"]) for d in data for t in d["turns"])
        n += sum(d.get("failed", {}).get("observed_requests", 0) for d in data)
        self.assertEqual(validate(data), n)
        stopped = next(d for d in data if not d["complete"])
        self.assertEqual(
            observed_cost([stopped], verify_limit)["requests"],
            sum(len(t["rows"]) for t in stopped["turns"]) + 10,
        )
        tampered = copy.deepcopy(stopped)
        tampered["failed"]["known_usage"]["cached"] += 1
        with self.assertRaisesRegex(ValueError, "cutoff"):
            verify_limit(tampered)
        for m in {d["model"] for d in data}:
            for a in BASE:
                for scope in ("all", "swap"):
                    group = trials(data, m, a, scope)
                    c, b, t = behavior(group)
                    limit = min(
                        len(d["turns"])
                        for d in data
                        if d["model"] == m and d["repeat"] == 2
                    )
                    self.assertEqual(c["turns"], 29 if scope == "all" else 15 + limit)
                    self.assertEqual(b["requests"] - t["requests"], 4)
                    self.assertAlmostEqual(
                        sum(components(b, group[0]["rates"])), b["cost"]
                    )
                    self.assertEqual(
                        [d["repeat"] for d in group if d["scenario"] == "audit"],
                        [1 if scope == "all" else 2],
                    )
        with self.assertRaises(ValueError):
            validate(data[:-1])
        row = next(d for d in data if d["arm"] == "D+")["turns"][0]["rows"][0]
        row["runtime_items"] += 1
        with self.assertRaisesRegex(ValueError, "boundaries"):
            validate(data)


if __name__ == "__main__":
    unittest.main()
