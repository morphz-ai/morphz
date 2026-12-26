"""Factorial test of a maintenance-frequency cue and rolling cache feedback."""

import argparse
from pathlib import Path

from work_cost import received, require
from work_cost_autonomy import study as audit_study
from work_cost_autonomy import treatment
from work_cost_autonomy_report import SCENARIOS, STUDY_MODELS
from work_cost_feedback import Feedback, append_fact, fact
from work_cost_urgent import study as urgent_study

# D and E preserve the earlier controls. H is the proposed combination.
ARMS = ("D", "E", "I", "H")
CUE = "请留意上下文维护频率与输入缓存命中率之间的关系。"
STUDY = "maintenance-frequency-v1"


def message(arm, history):
    require(arm in ARMS, "unknown frequency treatment")
    rate = fact("E", history, None) if arm in ("E", "H") else None
    cue = CUE if arm in ("I", "H") else None
    return "\n".join(filter(None, (rate, cue))) or None


class Frequency(Feedback):
    def __init__(self, arm):
        require(arm in ARMS, "unknown frequency treatment")
        super().__init__("D")
        self.arm = arm

    def bind(self, directory, report):
        super().bind(directory, report)
        report.update(study=STUDY)

    def __call__(self, q, meta):
        self.observe_previous()
        base = treatment(q, "D", meta)
        text = message(self.arm, self.history)
        # Only the current note is added, in its own item. Even a capped
        # attempt keeps redacted evidence for the unchanged base request.
        original = received(base)
        meta.update(
            feedback=text,
            before_feedback=original["request"],
            original=original,
        )
        self.previous = meta
        return append_fact(base, text)

    def record(self, events, rows, wire, replies, expected):
        super().record(events, rows, wire, replies, expected)
        for row, meta in zip(rows, wire, strict=True):
            base, sent = meta["original"], meta["study_wire"]
            n = base["items"]
            require(
                base["properties"] == sent["properties"]
                and base["stride"] == sent["stride"] == 1
                and sent["items"] == n + int(bool(row["feedback"]))
                and base["prefixes"] == sent["prefixes"][:n],
                "rewritten input or route",
            )
            row.update(
                base_items=n,
                sent_items=sent["items"],
                base_prefix=base["prefixes"][-1],
                sent_prefix=sent["prefixes"][n - 1],
            )


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--arm", choices=ARMS, required=True)
    p.add_argument("--model", choices=STUDY_MODELS, required=True)
    p.add_argument("--scenario", choices=SCENARIOS, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--live", action="store_true")
    a = p.parse_args()
    require(a.live, "use --live to authorize paid model requests")
    args = (a.bin.resolve(), a.model, "D", a.out, True)
    signal = Frequency(a.arm)
    if a.scenario == "audit":
        audit_study(*args, feedback=signal)
    else:
        urgent_study(*args, a.scenario, feedback=signal)


if __name__ == "__main__":
    main()
