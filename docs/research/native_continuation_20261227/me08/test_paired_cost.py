import unittest

from paired_cost import read_usage, summary


def block(n, cached, output=0):
    used = dict(count=1, input=n, cached=cached, uncached=n-cached, output=output,
                weighted=n - .95 * cached + 5 * output)
    return dict(known=used, requests=1, unknown=0)


def pair(x, y, score):
    return {s: dict(usage=u, ex_first=block(0, 0), score=score)
            for s, u in (("morphz", x), ("codex", y))}


class AttributionTest(unittest.TestCase):
    def test_pooled_totals_include_cold_requests_and_failed_tasks(self):
        rows = [pair(block(100, 0), block(100, 100), 0),
                pair(block(900, 900), block(900, 0), 1)]
        r = summary(rows)
        self.assertEqual(r["hits"], [.9, .1])
        self.assertEqual(r["passed"], [1, 1])
        self.assertAlmostEqual(r["ratio"], 145 / 905)
        self.assertEqual(r["gap"], [0, -760, 0])
        self.assertIsNone(r["ex_first_ratio"])

    def test_perfect_caching_may_be_insufficient(self):
        r = summary([pair(block(100, 100, 8), block(100, 100), 0)])
        self.assertEqual(r["gap"], [0, 0, 40])
        self.assertGreater(r["equal_cost_hit"], 1)
        self.assertIsNone(r["per_pass_ratio"])

    def test_refuse_missing_or_inconsistent_counts(self):
        for state in ("unknown", "pieces", "weights"):
            u = block(100, 40)
            if state == "unknown":
                u["unknown"] = 1
            elif state == "pieces":
                u["known"]["cached"] += 1
            else:
                u["known"]["weighted"] += 1
            with self.assertRaises(ValueError):
                read_usage(u)
