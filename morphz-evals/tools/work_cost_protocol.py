"""A vs D vs D plus ONE sentence in the existing static Protocol. No new messages."""

import argparse
from pathlib import Path

from work_cost import digest, received, require
from work_cost_autonomy import study as audit_study
from work_cost_autonomy import treatment
from work_cost_autonomy_report import SCENARIOS, STUDY_MODELS
from work_cost_feedback import Feedback
from work_cost_frequency import CUE
from work_cost_urgent import study as urgent_study

STUDY = "maintenance-protocol-v1"
BASE = {"A": "A", "D": "D", "D+": "D"}
CAPACITY = (
    '(capacity-policy "space-estimate gives approximate tokens. aim-if-safe is advisory. '
    'Preserve unique facts and active work.")'
)
WITH_CUE = CAPACITY[:-2] + " " + CUE + '")'


def variant(q, arm, meta):
    require(arm in BASE, "unknown policy")
    out = treatment(q, BASE[arm], meta)
    part = out["input"][1]["content"][0]
    original = part["text"]
    require(CUE not in original, "unexpected existing reminder")
    before = received(out)
    if arm == "D+":
        require(
            original.count(CAPACITY) == 1
            and original.index("(context (protocol ") < original.index(CAPACITY)
            and original.index("(frame-retirement-policy ") < original.index(CAPACITY),
            "capacity policy template drift",
        )
        part["text"] = original.replace(CAPACITY, WITH_CUE, 1)
        require(
            part["text"].count(CUE) == 1
            and part["text"].replace(" " + CUE, "", 1) == original,
            "unexpected edit",
        )
    after = received(out)
    require(
        before["items"] == after["items"] == len(q["input"])
        and before["properties"] == after["properties"]
        and before["key"] == after["key"]
        and before["prefixes"][0] == after["prefixes"][0]
        and (before["request"] != after["request"]) == (arm == "D+"),
        "provider envelope drift",
    )
    meta.update(
        before_feedback=before["request"],
        feedback=CUE if arm == "D+" else None,
        expected_wire=after,
        base_head=before["prefixes"][1],
        base_text=digest(original),
        sent_text=digest(part["text"]),
    )
    return out


class Protocol(Feedback):
    def __init__(self, arm, repeat):
        require(arm in BASE and repeat in (1, 2), "unknown protocol run")
        super().__init__("D")
        self.arm = arm
        self.repeat = repeat

    def bind(self, directory, report):
        super().bind(directory, report)
        report.update(study=STUDY, repeat=self.repeat)

    def __call__(self, q, meta):
        return variant(q, self.arm, meta)

    def record(self, events, rows, wire, replies, expected):
        super().record(events, rows, wire, replies, expected)
        for r, m in zip(rows, wire, strict=True):
            w = m["study_wire"]
            require(
                w == m["expected_wire"]
                and w["stride"] == 1
                and w["key"] == m["received"]["key"]
                and w["items"] == m["received"]["items"],
                "wire does not match treatment",
            )
            r.update(
                wire=w,
                base_head=m["base_head"],
                base_text=m["base_text"],
                sent_text=m["sent_text"],
                runtime_items=m["received"]["items"],
            )


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--arm", choices=BASE, required=True)
    p.add_argument("--scenario", choices=SCENARIOS, required=True)
    p.add_argument("--model", choices=STUDY_MODELS, required=True)
    p.add_argument("--repeat", type=int, default=1, choices=[1, 2])
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--live", action="store_true")
    a = p.parse_args()
    require(a.live, "paid experiment requires --live")
    require(a.repeat == 1 or a.scenario == "audit", "only repeat audit")
    args = (a.bin.resolve(), a.model, BASE[a.arm], a.out, True)
    signal = Protocol(a.arm, a.repeat)
    if a.scenario == "audit":
        audit_study(*args, feedback=signal)
    else:
        urgent_study(*args, a.scenario, feedback=signal)


if __name__ == "__main__":
    main()
