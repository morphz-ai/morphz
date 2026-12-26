import copy
import json
import unittest
from unittest.mock import patch

from work_cost import received
from work_cost_frequency import ARMS, CUE, Frequency, message
from work_cost_frequency_report import (
    PREVIOUS,
    behavior,
    observed_cost,
    paired,
    signal,
    stable_rebuilds,
    validate,
    verify_limit,
)


class FrequencyTests(unittest.TestCase):
    def test_first_request_has_no_imaginary_cache_rate(self):
        self.assertEqual(CUE, "请留意上下文维护频率与输入缓存命中率之间的关系。")
        self.assertEqual(
            {a: message(a, []) for a in ARMS},
            {"D": None, "E": None, "I": CUE, "H": CUE},
        )

    def test_cue_and_rate_are_independent(self):
        history = [(100, 0), (900, 900)]
        rate = "(cache (recent-hit-rate 90.00%))"
        self.assertEqual(message("D", history), None)
        self.assertEqual(message("E", history), rate)
        self.assertEqual(message("I", history), CUE)
        self.assertEqual(message("H", history), rate + "\n" + CUE)
        with self.assertRaisesRegex(ValueError, "unknown"):
            Frequency("F")

    def test_offline_reconstruction_ignores_current_and_older_usage(self):
        rows = [{"input": 50000, "cached": 0}] + [{"input": 100, "cached": 80}] * 5
        expected = "(cache (recent-hit-rate 80.00%))\n" + CUE
        self.assertEqual(signal("H", rows, {"input": 9999, "cached": 0}), expected)
        self.assertEqual(signal("E", rows[-1:], {}), expected.splitlines()[0])
        self.assertEqual(signal("I", rows, {}), CUE)

    def test_diagnostic_does_not_skip_missing_records_or_route_changes(self):
        r = {
            "seed": True,
            "reason": "retired",
            "runtime_pair": {"key": "k", "properties": "p", "through_second": "c"},
        }
        changed = {**r, "runtime_pair": {**r["runtime_pair"], "key": "other"}}
        d = {"turns": [{"rows": [r, r, {}, r, changed, r]}]}
        self.assertEqual(list(stable_rebuilds(d)), [r])

    def test_never_appends_to_an_existing_message(self):
        q = {
            "input": [
                {"role": "system", "content": "fixed"},
                {"role": "user", "content": [{"type": "input_text", "text": "turn"}]},
            ],
            "tools": [{"name": "read"}],
            "prompt_cache_key": "test",
        }
        original = copy.deepcopy(q)
        for arm in ARMS:
            gate = Frequency(arm)
            gate.history.append((65, 0))
            m = {}
            with patch("work_cost_frequency.treatment", return_value=q):
                result = gate(q, m)
            self.assertEqual(received(result)["properties"], received(q)["properties"])
            self.assertEqual(q, original)
            self.assertEqual(result["input"][:2], original["input"])
            self.assertEqual(len(result["input"]), 2 + int(arm != "D"))
            self.assertEqual(m["before_feedback"], received(original)["request"])
            if arm != "D":
                self.assertEqual(
                    result["input"][-1]["content"][0]["text"], m["feedback"]
                )
            if arm in ("H", "E"):
                self.assertIn("0.00%", m["feedback"])


class PublishedFrequency(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = json.loads(
            PREVIOUS.with_name("long_term_maintenance_stage6.json").read_text()
        )

    def test_all_real_arms_and_exposures(self):
        validate(self.data)
        for d in self.data:
            c, b, t = behavior([d])
            self.assertEqual(c["cue"], b["requests"] if d["arm"] in ("I", "H") else 0)
            self.assertEqual(
                c["rate"], b["requests"] - 1 if d["arm"] in ("E", "H") else 0
            )
            self.assertEqual(c["explanation"], 0)
            self.assertEqual(b["input"] - t["input"], d["turns"][0]["rows"][0]["input"])

    def test_rejects_omitted_cue_or_altered_feedback(self):
        for text in ["(cache (recent-hit-rate 0.00%))", CUE]:
            data = copy.deepcopy(self.data)
            trial = next(s for s in data if s["arm"] == "H")
            trial["turns"][1]["rows"][0]["feedback"] = text
            with self.assertRaisesRegex(ValueError, "unexpected cache signal"):
                validate(data)

    def test_rejects_edited_prefix_and_extra_message(self):
        for k, v in (("base_prefix", "wrong"), ("sent_items", 1000)):
            data = copy.deepcopy(self.data)
            data[0]["turns"][0]["rows"][0][k] = v
            with self.assertRaisesRegex(ValueError, "rewritten base"):
                validate(data)

    def test_rejects_audit_bound_to_another_receipt(self):
        data = copy.deepcopy(self.data)
        audited = [
            r
            for d in data
            for t in d["turns"]
            for r in t["rows"]
            if "runtime_pair" in r
        ]
        audited[0]["runtime_pair"] = audited[1]["runtime_pair"]
        with self.assertRaisesRegex(ValueError, "unmatched pre-intervention audit"):
            validate(data)

    def test_complete_pairing_keeps_incorrect_answers(self):
        tasks = [
            {"model": "m", "scenario": "audit", "turns": [{"correct": False}] * n}
            for n in (12, 13, 14, 14)
        ]
        filtered = paired(tasks)
        self.assertEqual([len(t["turns"]) for t in filtered], [12] * 4)
        self.assertFalse(filtered[-1]["turns"][0]["correct"])
        self.assertEqual(len(tasks[-1]["turns"]), 14)

    def test_count_actual_turns_once(self):
        for trial in self.data:
            b = observed_cost([trial], verify_limit)
            c = behavior([trial])[1]
            extra = trial.get("failed", {}).get("known_usage", {})
            for k in ("input", "cached", "output", "write"):
                self.assertEqual(b[k], c[k] + extra.get(k, 0))

    def test_cannot_reuse_prior_usage(self):
        data = copy.deepcopy(self.data)
        old = json.loads(PREVIOUS.read_text())
        data[0]["turns"][0]["rows"][0]["receipt"] = old[0]["turns"][0]["rows"][0][
            "receipt"
        ]
        with self.assertRaisesRegex(ValueError, "recycled measurement"):
            validate(data)
