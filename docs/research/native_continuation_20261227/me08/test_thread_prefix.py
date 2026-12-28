import unittest

from thread_prefix import METERS, assign, common, overlap


class SameThreadTest(unittest.TestCase):
    def test_shared_seed_and_interleaved_returns(self):
        # A new thread can adopt the parent's Seed. Joining on item 2 alone
        # or treating a parent's next dispatch as a continuation of a return
        # would both be wrong.
        cases = METERS[52]
        names = ["main", "child1", "main", "child1", "child1", "return1",
                 "child2", "child3", "return2", "return3"] + ["main"] * 29
        events = {"selected": {"delegate": 3}}
        steps = {"controls": [{"ordinal": i, "decision": "no_reply"}
                              for i, name in enumerate(names, 1) if name.startswith("return")]}
        shapes, rows = [], []
        for i, name in enumerate(names):
            seed = "main" if name.startswith("return") else name
            shapes.append(dict(items=[["system"], [seed]], expected_profile=True, tool_count=11))
            _, inp, cached, out = cases[name]
            first = names.index(name) == i
            rows.append(dict(input=inp if first else 0, cached=cached if first else 0,
                             output=out if first else 0))
        self.assertEqual(assign(52, events, steps, shapes, rows), names)
        rows[0]["input"] += 1
        with self.assertRaises(ValueError):
            assign(52, events, steps, shapes, rows)

    def test_never_infer_an_extra_thread_from_an_unknown_seed(self):
        shapes = [dict(items=[["s"], [i]], expected_profile=True, tool_count=11)
                  for i in (1, 2)]
        with self.assertRaises(ValueError):
            assign(19, {"selected": {}, "delta": {"initial": 1}}, {}, shapes, [{}, {}])

    def test_overlapping_lifetimes_not_merely_neighboring_calls(self):
        rows = [dict(started=i, elapsed=0.5) for i in (1, 2, 3, 4, 5, 6)]
        self.assertEqual(overlap(["main", "child", "main", "child", "return1", "main"], rows),
                         [False, True, True, True, True, False])
        self.assertEqual(common(["a", "b"], ["a", "b", "c"]), 2)
        self.assertEqual(common(["a", "b"], ["a", "bc"]), 1)
