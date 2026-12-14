"""Regression checks for the offline layout comparison, without a tokenizer or API."""

import unittest
from hashlib import sha256

from delta_layout import BLOCK, INBOX, MIND, Planner, Sketch, Snapshot, blocks, common
from delta_layout_eval import replay
from delta_layout_fixture import FRAME_COUNT, STEPS, cases, lifecycle, split_snapshot


class LayoutTest(unittest.TestCase):
    def test_bytes_and_section_boundaries(self):
        view = Snapshot("协议", " 事件😀", " 认知", " 当前")
        self.assertEqual(view.render(INBOX), "协议 事件😀 认知 当前")
        self.assertEqual(view.render(MIND), "协议 认知 事件😀 当前")
        with self.assertRaises(ValueError):
            view.render("partial")
        body = "语" * (BLOCK // 3 + 1)
        raw = body.encode()
        self.assertEqual(blocks(body), (sha256(raw[:BLOCK]).digest(), sha256(raw[BLOCK:]).digest()))
        self.assertEqual(common(blocks(body), blocks(body + "新")), 1)
        self.assertEqual(common(blocks(""), blocks("x")), 0)
        self.assertEqual(common(blocks(body), blocks(body)), 2)
        self.assertIsNone(Sketch.from_snapshot(view).compare(
            Sketch.from_snapshot(Snapshot("other", view.inbox, view.mind, view.suffix)), INBOX
        ))

    def test_predict_only_from_earlier_differences(self):
        views = [
            Snapshot("p", "a" * 4096 + obs, "m" * 8192, "end")
            for obs in ("one", "two")
        ]
        views.append(Snapshot("p", "b" * 2048, "m" * 8192, "end"))
        planner = Planner(history=2)
        first, second, third = [planner.rebuild(v) for v in views]
        self.assertEqual((first.order, second.order, third.order), (INBOX, INBOX, MIND))
        self.assertEqual(second.forecast, 0)
        self.assertEqual(second.immediate, -4)
        self.assertEqual(third.forecast, 8)  # 12 shared blocks vs 4
        self.assertEqual(third.immediate, 0)
        rows = list(replay(zip(("first", "second", "third"), views), str.encode, history=2))
        self.assertEqual(rows[-1]["matches"]["adaptive"], 1)
        self.assertEqual(rows[-1]["matches"][MIND], 8193)
        self.assertEqual(rows[-1]["matches"][INBOX], rows[-1]["matches"]["greedy"])
        planner.gap()
        after = planner.rebuild(views[0])
        self.assertEqual(after.immediate, 0)
        self.assertLess(after.forecast, 0)
        self.assertEqual(Planner().rebuild(views[0]).order, INBOX)
        with self.assertRaises(ValueError):
            Planner(history=0)

    def test_separate_messages_preserve_body_and_hold_valid_boundaries(self):
        def question(text):
            return f" (observation (ref @e301) (text {text}))"

        samples = list(cases("prefix", question, lambda q, n: q, seed="large-round1"))
        planner = Planner()
        picks = [planner.rebuild(case.view).order for case in samples]
        self.assertEqual(picks, [INBOX, INBOX, MIND, MIND, MIND])
        for orders, unchanged in [
            ([INBOX] * 5, [1, 3, 4]),
            ([MIND] * 5, [1, 2, 3]),
            (picks, [1, 3]),
        ]:
            prev, tail = "", ""
            for idx, (case, order) in enumerate(zip(samples, orders)):
                frozen, changed = split_snapshot(case.view, order, prev)
                self.assertEqual(frozen + changed, case.view.render(order))
                self.assertEqual(frozen == prev, idx in unchanged)
                self.assertNotEqual(changed, tail)
                prev, tail = frozen, changed

    def test_large_fixture_and_lifecycle(self):
        series = list(cases("p", lambda q: q, lambda q, n: q, seed="test"))
        self.assertEqual(tuple(c.step for c in series), STEPS)
        for case in series:
            left, right = case.answer.split("-")
            self.assertEqual(case.view.mind.count("(frame (id "), FRAME_COUNT)
            self.assertIn(f"(stamp {left})", case.view.mind)
            self.assertIn(f"核验标记 {right}。", case.view.inbox)
        self.assertNotIn(" (observation (ref @e1)", series[2].view.inbox)
        self.assertIn("(id f008) (revision 2)", series[-1].view.mind)
        stream = iter(lifecycle("test"))
        self.assertEqual(next(stream)[1].mind, " (mind)")
        for _ in range(3):
            growing = next(stream)[1]
        self.assertEqual(growing.inbox.count("(observation "), 120)
        _, saved = next(stream)
        self.assertEqual(saved.inbox.count("(observation "), 12)
        self.assertEqual(saved.mind.count("(frame "), 20)
        self.assertEqual(sum(1 for _ in stream), 44)


if __name__ == "__main__":
    unittest.main()
