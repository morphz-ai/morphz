import unittest

from growth_audit import audit, contributions, cost, miss_parts


class GrowthAudit(unittest.TestCase):
    def setUp(self):
        known = dict(count=2, input=250, cached=107, uncached=143, output=19)
        self.arm = dict(label="example", valid=True, score=1,
                        usage=dict(unknown=0, known=known, requests=2))
        self.rows = [
            dict(ordinal=1, digest="a", count=1, input=100, cached=10, output=10),
            dict(ordinal=2, digest="b", count=2, input=150, cached=97, output=9),
        ]
        self.wire = {}
        items = [["seed", 1000, "message", "user"], ["out", 240, "function_call_output", None]]
        for row in self.rows:
            self.wire["example", row["digest"]] = dict(
                model="gpt-6.3-astra", effort="high", tools="t", instructions="s",
                items=items[:row["count"]])

    def test_includes_first_miss_separates_bytes_from_tokens(self):
        stats, sizes, _, top = audit(self.rows, self.wire, self.arm)
        self.assertEqual(stats["first_misses"], 90)
        self.assertEqual(stats["prior_minus_cached"], 3)
        self.assertEqual(stats["growth"], 50)
        self.assertEqual(sizes, {"function_call_output": 240})
        self.assertEqual(top[0]["prior_output"], 10)
        self.assertEqual(cost(stats)["total"], 243.35)

    def test_growth_follows_preceding_action_and_counts_later_reads_once(self):
        self.rows[0]["tool_calls"] = ["write"]
        self.rows[1]["tool_calls"] = ["exec", "read"]
        self.rows.append(dict(input=170, cached=147, output=1))
        result = contributions(self.rows)
        self.assertEqual(result["actions"]["write"]["weight"], 52.5)
        self.assertEqual(result["actions"]["exec+read"]["weight"], 20)
        self.assertEqual(result["hit_correction"], 5.70)
        self.assertEqual(result["total"], 278.70)

    def test_no_negative_growth_or_double_count_when_input_shrinks(self):
        self.assertEqual(miss_parts(None, self.rows[0]), {"first": 90})
        self.assertEqual(miss_parts(100, self.rows[1]), {"growth": 50, "residual": 3})
        self.assertEqual(miss_parts(150, self.rows[0]), {"growth": 0, "residual": 90})
        with self.assertRaisesRegex(ValueError, "invalid usage"):
            miss_parts(100, dict(input=90, cached=91))

    def test_does_not_treat_a_similar_sized_item_as_an_append(self):
        self.wire["example", "b"]["items"][0] = ["changed", 1000, "message", "user"]
        with self.assertRaisesRegex(ValueError, "prefix changed"):
            audit(self.rows, self.wire, self.arm)

    def test_rejects_partial_usage_contract_changes_branches_and_failed_work(self):
        for mutate in (
            lambda: self.arm["usage"].update(unknown=1),
            lambda: self.arm.update(score=0),
            lambda: self.rows[1].update(thread=2),
            lambda: self.rows[1].update(delegates=["d"]),
            lambda: self.wire["example", "b"].update(tools="changed"),
            lambda: self.rows[1].update(input=151),
        ):
            with self.subTest(mutate=mutate):
                self.setUp()
                mutate()
                with self.assertRaises(ValueError):
                    audit(self.rows, self.wire, self.arm)


if __name__ == "__main__":
    unittest.main()
