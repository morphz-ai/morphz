import unittest

from prefix_cost import boundary, phases


def chain(*items):
    return dict(items=items, model="m", effort="high", tools=["exec"],
                instructions=[], route={}, previous_count=None)


class PrefixCostTest(unittest.TestCase):
    def test_detects_last_replacement_and_earlier_divergence(self):
        old = chain("a", "b", "c")
        self.assertEqual(boundary(None, old), "first")
        for text, n, expected in [("abcd", 3, "preserved"), ("abx", 2, "last"),
                                  ("ab", 2, "last"), ("axy", 1, "earlier")]:
            new = dict(chain(*text), previous_count=3, retained=n, full_previous=n == 3)
            self.assertEqual(boundary(old, new), expected)
            self.assertEqual(boundary(old, dict(new, tools=[])), "configuration")
            with self.assertRaises(ValueError):
                boundary(old, dict(new, retained=n+1))

    def test_jobs_overlap_without_double_counting(self):
        steps = dict(count=6, jobs=[dict(ordinal=1, completion=3), dict(ordinal=2, completion=4)])
        self.assertEqual(phases(steps, False),
                         ["outside", "active", "active", "active", "next", "outside"])
        self.assertEqual(phases(steps, True), ["delegated_task"] * 6)
        steps["jobs"][1]["completion"] = None
        with self.assertRaises(ValueError):
            phases(steps, False)

    def test_incomplete_ledger_is_rejected(self):
        from prefix_cost import measure
        with self.assertRaises(ValueError):
            measure(dict(complete=False), None)
