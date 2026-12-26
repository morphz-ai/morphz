"""No model, credentials, or live Runtime required."""

import copy
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from work_cost import received
from work_cost_autonomy import LOCAL, PROTOCOL, SKIP, SYSTEM
from work_cost_cue import CHAINS, CUE, PLACEMENTS, Control, Fresh, probe_matrix, replay
from work_cost_cue_report import (
    LEDGER,
    PLAN,
    behavior,
    compare,
    rows,
    validate_probes,
    validate_trials,
)


def snapshot(n):
    head = (
        "The Runtime provides\n(context (protocol "
        + "".join(x for x, _ in PROTOCOL)
        + "))"
    )
    return {
        "prompt_cache_key": "local-test",
        "tools": [{"name": "context_tx", "description": "Maintenance." + SKIP}],
        "input": [
            {"role": "system", "content": LOCAL + "".join(x for x, _ in SYSTEM)},
            {"role": "user", "content": [{"type": "input_text", "text": head}]},
            {"role": "user", "content": [{"type": "input_text", "text": str(n)}]},
        ],
    }


class CueTests(unittest.TestCase):
    def test_control_leaves_entire_request_intact(self):
        for arm in ("A", "cue"):
            q = snapshot(1)
            before = copy.deepcopy(q)
            m = {}
            result = Control(arm)(q, m)
            self.assertEqual(q, before)
            self.assertEqual(result["input"][:3], q["input"])
            self.assertEqual(m["before_feedback"], received(q)["request"])
            self.assertEqual(m["order"], 1)
            compare(received(q), received(result), arm == "cue")
            if arm == "cue":
                self.assertEqual(
                    result["input"][3],
                    {"role": "user", "content": [{"type": "input_text", "text": CUE}]},
                )
            else:
                self.assertEqual(result, q)
        with self.assertRaisesRegex(ValueError, "unknown"):
            Control("D")

    def test_frozen_chains_cover_all_transitions_and_preserve_source(self):
        original = [snapshot(i) for i in range(5)]
        matrix = list(probe_matrix(original))
        self.assertEqual(original, [snapshot(i) for i in range(5)])
        self.assertEqual(len(matrix), 20)
        self.assertEqual(len({m["wire"]["prefixes"][1] for _, m in matrix}), 4)
        for i, (_, pattern, _) in enumerate(CHAINS):
            self.assertEqual(
                {pattern[j : j + 2] for j in range(4)}, {"00", "01", "10", "11"}
            )
            for j, (q, m) in enumerate(matrix[i * 5 : i * 5 + 5]):
                self.assertEqual(q["input"][2], original[j]["input"][2])
                compare(m["padded"], m["wire"], pattern[j] == "1")
        original[1]["input"][1]["content"][0]["text"] += " drift"
        with self.assertRaisesRegex(ValueError, "fixed head"):
            list(probe_matrix(original))

    def test_only_placement_changes_with_constant_text(self):
        sources = [snapshot(i) for i in range(5)]
        for candidate, meta in probe_matrix(sources, PLACEMENTS):
            parts = candidate["input"]
            index = meta["step"] - 1
            inline = meta["pattern"][index] == "p"
            self.assertEqual(len(parts), 3 if inline else 4)
            self.assertEqual(
                parts[-1]["content"][-1], {"type": "input_text", "text": CUE}
            )
            self.assertEqual(
                parts[2]["content"][0], sources[index]["input"][2]["content"][0]
            )
            self.assertEqual(
                meta["wire"]["prefixes"][:2], meta["padded"]["prefixes"][:2]
            )

    def test_part_persists_in_seed_across_deltas(self):
        for isolate in (False, True):
            f = Fresh("part", isolate=isolate)
            r = snapshot(1)
            q = f(r, {})
            follow = snapshot(1)
            follow["input"].extend(
                [
                    {"role": "user", "content": [{"type": "input_text", "text": m}]}
                    for m in ("delta", "status")
                ]
            )
            updated = f(follow, {})
            self.assertEqual(updated["input"][:3], q["input"])
            self.assertEqual(updated["input"][3:], follow["input"][3:])
            self.assertEqual(updated["input"][2]["content"][-1]["text"], CUE)
            self.assertEqual(updated["input"][:2] == r["input"][:2], not isolate)
            self.assertEqual(
                updated["input"][2]["content"][:-1], r["input"][2]["content"]
            )

    def test_identical_prefix_control_is_not_a_cold_pair(self):
        d = json.loads(LEDGER.read_text())
        validate_trials(d["trials"], d["fresh"], d["pressure"])
        fresh = d["fresh"]
        rows(fresh[1])[0]["wire_out"]["prefixes"][1] = rows(fresh[0])[0]["wire_out"][
            "prefixes"
        ][1]
        with self.assertRaisesRegex(ValueError, "overlapping fresh"):
            validate_trials(d["trials"], fresh)

    def test_preflight_before_paid_replay(self):
        with TemporaryDirectory() as tmp, patch("work_cost_cue.usage_only") as send:
            dest = Path(tmp) / "probe.json"
            with self.assertRaisesRegex(ValueError, "fresh tail"):
                replay([snapshot(0)] * 5, dest)
            dest.touch()
            with self.assertRaisesRegex(ValueError, "overwrite"):
                replay([snapshot(i) for i in range(5)], dest)
            send.assert_not_called()

    def test_real_task_matrix_separates_second_pair_and_probes(self):
        data = json.loads(LEDGER.read_text())
        ds = data["trials"]
        validate_trials(ds)
        self.assertEqual(len(ds), len(PLAN))
        for cohort in (ds[:2] + ds[4:], ds[2:]):
            for arm in ("A", "cue"):
                selected = [d for d in cohort if d["arm"] == arm]
                c, b, t = behavior(selected)
                self.assertEqual(c["turns"], 29)
                self.assertEqual(t["requests"], b["requests"] - 4)
                self.assertEqual(
                    b["input"], sum(r["input"] for d in selected for r in rows(d))
                )
        probes = validate_probes(ds[0], data["probes"], data["proxy"])
        self.assertEqual(probes["requests"], 30)

    def test_reject_prefix_mutation_and_switched_control(self):
        data = json.loads(LEDGER.read_text())
        ds = data["trials"]
        rows(ds[1])[0]["wire_out"]["prefixes"][1] = "different"
        with self.assertRaisesRegex(ValueError, "altered request"):
            validate_trials(ds)
        ds[0]["arm"] = "cue"
        with self.assertRaisesRegex(ValueError, "wrong control"):
            validate_trials(ds)

    def test_reject_wrong_source_or_false_proxy_match(self):
        data = json.loads(LEDGER.read_text())
        p = data["probes"]
        x = data["proxy"]
        x[1]["forwarded_common"] = 1
        with self.assertRaisesRegex(ValueError, "proxy mutation"):
            validate_probes(data["trials"][0], p, x)
        p[1]["third"] = "different"
        with self.assertRaisesRegex(ValueError, "unmatched frozen"):
            validate_probes(data["trials"][0], p)


if __name__ == "__main__":
    unittest.main()
