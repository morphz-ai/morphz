"""Stage 5. Measure the actual text layout of controlled Responses requests.
Only G appends a description. Live measurement needs tiktoken and --live.
"""

import argparse
import json
import re
from bisect import bisect_right
from pathlib import Path

from work_cost import received, require
from work_cost_autonomy import study as audit_study
from work_cost_autonomy import treatment
from work_cost_autonomy_report import SCENARIOS, STUDY_MODELS
from work_cost_feedback import Feedback, append_fact
from work_cost_urgent import study as urgent_study

ARMS = ("D", "G")
# Match complete quoted strings before delimiters, including escaped quotes.
# A section can cross both content parts and Responses message boundaries.
MARK = re.compile(r'"[^"\\]*(?:\\.[^"\\]*)*"|\(([^()\s"]*)|\)')
FACT = (
    "Measured order of this outgoing input before this note, independent of "
    "the logical layout-contract. m = 1-based input messages. Ranges are "
    "approximate o200k_base text tokens, not provider offsets. Tools are separate. "
    "Prefix caching can reuse a shared beginning. Changing an earlier part "
    "can affect reuse of the suffix."
)


def sections(text):
    """Only identify structural sections, never labels supplied in evidence."""
    start = text.index("(context (protocol ")
    depth = 0
    seed = True
    points = [(0, "protocol+profile")]
    for match in MARK.finditer(text, start):
        head = match[1]
        if head is None:
            if match[0] == ")":
                depth -= 1
                require(depth >= 0, "extra closing delimiter")
                if depth == 0:
                    seed = False
            continue
        if seed and depth == 1:
            if head in ("mind", "inbox"):
                points.append((match.start(), head))
            elif (
                head in ("observation-state", "session-directory", "kernel")
                and points[-1][1] != "seed-state"
            ):
                points.append((match.start(), "seed-state"))
        elif not seed and depth == 0:
            if head == "context-delta":
                name = "delta"
                if re.match(
                    r"\(context-delta\s+\(operation set-active-evaluation\)",
                    text[match.start() : match.start() + 100],
                ):
                    name = "status"
            elif head in ("input-step", "tool-step", "set-active-evaluation"):
                name = "status"
            else:
                name = "other"
            if name != points[-1][1]:
                points.append((match.start(), name))
        depth += 1
    require(depth == 0 and not seed, "unbalanced context")
    require(sum(name == "mind" for _, name in points) == 1, "missing Mind")
    require(sum(name == "inbox" for _, name in points) == 1, "missing Inbox")
    # Past step markers remain part of the history. Describe the Delta
    # sequence as one span, and only break out a final state/step marker.
    i = next(
        (
            i
            for i, (_, kind) in enumerate(points)
            if kind in ("delta", "other", "status")
        ),
        len(points),
    )
    if i < len(points):
        tail = points[i:]
        split = len(tail) - int(tail[-1][1] == "status")
        points = points[:i]
        if split:
            history = (
                "delta-history"
                if any(k == "delta" for _, k in tail[:split])
                else "other"
            )
            points.append((tail[0][0], history))
        points.extend(tail[split:])
    return points


def measure(base, count):
    system, *messages = base["input"]
    require(system["role"] == "system" and isinstance(system["content"], str), "system")
    chunks, boundaries = [], [0]
    for msg in messages:
        require(msg.get("role") == "user", "unexpected input role")
        parts = msg["content"]
        require(all(p["type"] == "input_text" for p in parts), "non-text input")
        chunk = "".join(p["text"] for p in parts)
        require(chunk, "empty message")
        chunks.append(chunk)
        boundaries.append(boundaries[-1] + len(chunk))
    text = "".join(chunks)
    cuts = sections(text)
    sizes = [["system", 1, 1, count(system["content"])]]
    for i, (pos, name) in enumerate(cuts):
        end = cuts[i + 1][0] if i + 1 < len(cuts) else len(text)
        first = 1 + bisect_right(boundaries, pos)
        last = 1 + bisect_right(boundaries, pos + len(text[pos:end].rstrip()) - 1)
        sizes.append([name, first, last, count(text[pos:end])])
    tools = json.dumps(base["tools"], ensure_ascii=False, separators=(",", ":"))
    return {"tool_json": count(tools), "items": len(base["input"]), "blocks": sizes}


def fact(layout):
    blocks = []
    offset = 0
    for name, first, last, size in layout["blocks"]:
        where = f"m{first}" if first == last else f"m{first}-{last}"
        blocks.append(f"{name} {where} [{offset},{offset + size})")
        offset += size
    return f"{FACT}\nTools JSON ~{layout['tool_json']}. Input order: " + " | ".join(
        blocks
    )


class Layout(Feedback):
    def __init__(self, arm):
        import tiktoken

        require(arm in ARMS, "unknown layout variant")
        self.arm = arm
        self.encoder = tiktoken.get_encoding("o200k_base")
        self.version = tiktoken.__version__

    def bind(self, directory, report):
        report.update(
            arm=self.arm, study="maintenance-layout-v1", tiktoken=self.version
        )

    def __call__(self, q, meta):
        base = treatment(q, "D", meta)

        def count(s):
            return len(self.encoder.encode_ordinary(s))

        layout = measure(base, count)
        note = fact(layout) if self.arm == "G" else None
        meta.update(
            layout=layout,
            feedback=note,
            before_feedback=received(base)["request"],
            note_tokens=count(note) if note else 0,
            original=received(base),
        )
        return append_fact(base, note)

    def record(self, events, rows, wire, replies, expected):
        super().record(events, rows, wire, replies, expected)
        for row, meta in zip(rows, wire, strict=True):
            original = meta["original"]
            sent = meta["study_wire"]
            require(
                original["stride"] == sent["stride"] == 1
                and original["properties"] == sent["properties"]
                and sent["items"] == original["items"] + int(self.arm == "G")
                and sent["prefixes"][: original["items"]] == original["prefixes"],
                "layout must not rewrite the D input or tools",
            )
            row.update(
                layout=meta["layout"],
                note_tokens=meta["note_tokens"],
                unchanged_items=original["items"],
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
    signal = Layout(a.arm)
    if a.scenario == "audit":
        audit_study(*args, feedback=signal)
    else:
        urgent_study(*args, a.scenario, feedback=signal)


if __name__ == "__main__":
    main()
