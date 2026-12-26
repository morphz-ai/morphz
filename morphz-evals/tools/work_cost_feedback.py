"""Isolated D/E/F runs on the stage-three tasks. Paid requests require --live."""

import argparse
import json
import re
import sqlite3
from collections import deque
from contextlib import closing
from pathlib import Path

from work_cost import received, require
from work_cost_autonomy import study as audit_study
from work_cost_autonomy import treatment
from work_cost_autonomy_report import SCENARIOS, STUDY_MODELS
from work_cost_branches import clean
from work_cost_urgent import study as urgent_study

ARMS = "DEF"
CACHE_WORD = re.compile(
    r"cache|caching|hit[- ]?rate|prefix|seed|缓存|命中|前缀|基线", re.IGNORECASE
)


def fact(arm, history, last_rebuild):
    """Only completed paid requests from this disposable task, oldest first."""
    require(arm in tuple(ARMS), "unknown arm")
    if arm == "D" or not history:
        return None
    require(
        len(history) <= 5 and all(0 <= h <= i and i > 0 for i, h in history),
        "bad window",
    )
    rate = sum(h for _, h in history) / sum(i for i, _ in history)
    extra = ""
    if arm == "F" and last_rebuild:
        require(re.fullmatch("[a-z0-9_]+", last_rebuild), "invalid reason")
        extra = f" (last-seed-rebuild {last_rebuild})"
    return f"(cache (recent-hit-rate {rate:.2%}){extra})"


def append_fact(base, text):
    if not text:
        return base
    # Never append to a previously transmitted message or alter the control data.
    item = {"role": "user", "content": [{"type": "input_text", "text": text}]}
    return {**base, "input": [*base["input"], item]}


class Feedback:
    """One per isolated session. Provider usage and Runtime receipts must agree."""

    def __init__(self, arm):
        require(arm in tuple(ARMS), "unknown treatment")
        self.arm = arm
        self.history = deque(maxlen=5)
        self.rebuild = None
        self.previous = None

    def bind(self, directory, report):
        self.database = (directory / "eval.sqlite").as_uri() + "?mode=ro"
        report.update(arm=self.arm, study="maintenance-feedback-v1")

    def observe_previous(self):
        if self.previous is None:
            return
        # A combined tool intake can intervene between paid model calls. Never
        # count its scripted zero-usage response as a cache miss or a rebuild.
        prev = self.previous
        with closing(sqlite3.connect(self.database, uri=True)) as db:
            rows = db.execute(
                """SELECT payload FROM events INDEXED BY idx_events_topic
                   WHERE topic='runtime/model_usage' ORDER BY rowid DESC LIMIT 3"""
            ).fetchall()
        matches = [
            p
            for (x,) in rows
            if (p := json.loads(x)).get("cache_wire", {}).get("request")
            == prev["received"]["request"]
        ]
        require(
            len(matches) == 1 and prev.get("stream_complete"),
            "cannot verify preceding request",
        )
        u = matches[0]["usage"]
        pair = u["input_tokens"], u["cached_input_tokens"]
        require(
            pair == (prev["input"], prev["cached"]) and pair[0] > 0,
            "invalid preceding usage",
        )
        self.history.append(pair)
        view = matches[0]["context_shadow"]["view"]
        if view.get("new_seed") and view.get("delta_reason") not in (None, "initial"):
            self.rebuild = view["delta_reason"]

    def __call__(self, q, meta):
        self.observe_previous()
        base = treatment(q, "D", meta)
        text = fact(self.arm, self.history, self.rebuild)
        candidate = append_fact(base, text)
        meta["feedback"] = text
        meta["before_feedback"] = received(base)["request"]
        self.previous = meta
        return candidate

    def record(self, events, rows, wire, replies, expected):
        # Public transaction reasons only. Never request or inspect reasoning.
        reasons = {
            p["model_attempt_id"]: p.get("reason") or ""
            for k, p in events
            if k == "chat/context_tx_committed"
        }
        by_id = {
            p["cache_wire"]["request"]: p["model_attempt_id"]
            for k, p in events
            if k == "runtime/model_usage"
        }
        for r, meta in zip(rows, wire, strict=True):
            require(r["receipt"] == meta["received"]["request"], "wrong send order")
            why = reasons.get(by_id[r["receipt"]]) or ""
            r.update(
                feedback=meta["feedback"],
                before_feedback=meta["before_feedback"],
                has_reason=bool(why),
                mentions_cache=bool(CACHE_WORD.search(why)),
            )
            if r["mentions_cache"]:
                # No actual user content in these public/generated tasks.
                r["excerpt"] = why[:240]
        if len(replies) == 1 and clean(replies[0].get("text", "")) != clean(expected):
            rows[-1]["answer_mismatch"] = True


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--arm", choices=list(ARMS), required=True)
    p.add_argument("--model", choices=STUDY_MODELS, required=True)
    p.add_argument("--scenario", choices=SCENARIOS, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--live", action="store_true")
    a = p.parse_args()
    args = (a.bin.resolve(), a.model, "D", a.out, a.live)
    feedback = Feedback(a.arm)
    if a.scenario == "audit":
        audit_study(*args, feedback=feedback)
    else:
        urgent_study(*args, a.scenario, feedback=feedback)


if __name__ == "__main__":
    main()
