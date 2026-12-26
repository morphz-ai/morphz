"""Offline invariants for the archived-dialogue measurements."""
import copy
import json
import unittest

from work_cost_recall_report import DEFAULT, check, metrics


class ArchiveStudy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = json.loads(DEFAULT.read_text())

    def test_ledger_and_frontiers(self):
        groups = check(self.data)
        for model in ("deepseek-flash", "gpt-6.3-astra"):
            for variant in ("before", "description", "parallel", "stable"):
                if model == "deepseek-flash" and variant == "stable":
                    continue
                runs = groups[model, "archived", variant]
                self.assertEqual(sorted(run["repeat"] for run in runs), [1, 2])
                self.assertEqual(len(groups[model, "audit", variant]), 1)
        self.assertIn(("deepseek-flash", "audit", "reproduction"), groups)

    def test_same_search_with_and_without_urgent_projection(self):
        groups = check(self.data)
        probes = self.data["offline_probes"]
        final = groups["gpt-6.3-astra", "archived", "stable"][0]["binary"]
        old = groups["deepseek-flash", "archived", "before"][0]
        self.assertEqual({p["model"] for p in probes
                          if "tools_hash" in p and p["binary"] == final},
                         {"deepseek-flash", "gpt-6.3-astra"})
        for binary, expected in ((old["binary"], False), (final, True)):
            cases = [p for p in probes if p["binary"] == binary and "views" in p
                     and p["model"] == "deepseek-flash"]
            self.assertCountEqual([p["views"][-1]["urgent"] for p in cases], [False, True])
            for p in cases:
                before, after = p["views"]
                self.assertEqual(p["fixture"], old["fixture"])
                self.assertEqual(before["evidence"], [False, True, True, False])
                self.assertFalse(before["prior_answer"])
                self.assertEqual(p["tools"]["search"], 1)
                self.assertEqual(p["tools"].get("event", 0), 22 if after["urgent"] else 0)
                self.assertEqual(p["tools"]["errors"], 0)
                self.assertEqual(after["prior_answer"], expected)
                self.assertEqual(after["paired"], expected)

    def test_no_hidden_warmup(self):
        def sample(rows):
            return {
                "rates": [1, 0.05, 5, 1],
                "turns": [dict(requests=rows, correct=True, recalls=0)],
            }
        cold = [100, 0, 20, 0, False, "a"]
        warm = [300, 280, 40, 12, True, "b"]
        trials = [sample([cold, warm]), sample([cold, warm])]
        self.assertEqual(metrics(trials)["hit"], 70)
        self.assertEqual(metrics(trials)["cost"], 892)
        self.assertEqual(metrics(trials, skip_first=True)["cost"], 492)

    def test_cannot_change_schema_or_preload_answer(self):
        for field in ("tools_hash", "answer"):
            data = copy.deepcopy(self.data)
            run = next(r for r in data["runs"]
                       if r["variant"] == "stable" and r["scenario"] == "archived")
            if field == "tools_hash":
                run[field] = "changed"
            else:
                run["views"][0]["evidence"][0] = True
            with self.assertRaises(ValueError):
                check(data)
