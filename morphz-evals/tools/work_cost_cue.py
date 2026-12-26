"""GPT control using the intact A prompt. Delivery and frozen-history probes are separate.

Only the original disposable audit creates replay inputs. No provider answers are
executed during replay. Keep full messages in memory, never in the ledger.
"""

import argparse
import copy
import http.client
import json
import os
from pathlib import Path
from urllib.parse import urlsplit

from work_cost import digest, received, record, require
from work_cost_autonomy import study as audit_study
from work_cost_autonomy import treatment
from work_cost_branches import MODEL
from work_cost_feedback import Feedback, append_fact
from work_cost_frequency import CUE
from work_cost_urgent import study as urgent_study

# The second audit pair reverses the order. Do not count this repeat twice in
# the four-workload bill. D is only a diagnostic for the earlier experiment.
AUDIT = ("A", "cue", "cue", "A")
OTHER = {"MIM": ("cue", "A"), "IMI": ("A", "cue"), "join": ("cue", "A")}
CHAINS = (
    ("A", "00110", "sststt"),
    ("D", "11001", "ststst"),
    ("D", "00110", "tsstst"),
    ("A", "11001", "tstsst"),
)
# Follow-up, all with the same reminder. p = a final text part in item 3.
PLACEMENTS = (("A", "11p11", "ssttst"), ("A", "ppppp", "ttstss"))
FRESH = {"A": "stsstt", "part": "tssstt"}
STUDY = "maintenance-A-v1"


class Control(Feedback):
    """Append the cue only after Runtime serialization. Match each physical send."""

    def __init__(self, arm, keep=False):
        require(arm in AUDIT, "unknown treatment")
        self.arm = arm
        self.order = 0
        self.keep = keep
        self.samples = []

    def bind(self, directory, report):
        super().bind(directory, report)
        report.update(study=STUDY)

    def __call__(self, q, meta):
        original = received(q)
        base = treatment(q, "A", meta)
        require(original == received(base), "A must be unchanged")
        note = CUE if self.arm == "cue" else None
        self.order += 1
        meta.update(
            feedback=note,
            before_feedback=original["request"],
            changed=bool(note),
            order=self.order,
        )
        if self.keep and len(q["input"]) == 3:
            meta["capture"] = q
        return append_fact(base, note)

    def record(self, events, rows, wire, replies, expected):
        super().record(events, rows, wire, replies, expected)
        for row, meta in zip(rows, wire, strict=True):
            before, after = meta["received"], meta["study_wire"]
            require(
                before["stride"] == after["stride"] == 1
                and before["properties"] == after["properties"]
                and before["key"] == after["key"]
                and after["items"] == before["items"] + int(bool(row["feedback"]))
                and before["prefixes"] == after["prefixes"][: before["items"]],
                "cue changed the original request",
            )
            row.update(wire_in=before, wire_out=after, order=meta["order"])
            q = meta.pop("capture", None)
            if (
                q
                and row["seed"]
                and row["reason"] == "retired"
                and len(self.samples) < 5
            ):
                self.samples.append(q)


def place(base, pad, mode):
    """Test-only layout. Always attach p to the original Seed, even on reuse."""
    require(
        len(base["input"]) >= 3 and base["input"][2]["role"] == "user",
        "missing seed tail",
    )
    padded = copy.deepcopy(base)
    if pad is not None:
        isolate_prefix(padded, pad)
    require(mode in ("0", "1", "p"), "unknown placement")
    if mode == "p":
        candidate = copy.deepcopy(padded)
        candidate["input"][2]["content"].append({"type": "input_text", "text": CUE})
    else:
        candidate = append_fact(padded, CUE if mode == "1" else None)
    return padded, candidate


def isolate_prefix(padded, pad):
    part = padded["input"][1]["content"][0]
    # Different space/tab permutations before the same expression give each
    # chain its own prefix. No changes to the key or to any Mind/Inbox data.
    sep = "\n(context (protocol "
    spaces = pad.replace("s", " ").replace("t", "\t")
    require(part["text"].count(sep) == 1 and sorted(spaces) == list("\t\t\t   "), "pad")
    part["text"] = part["text"].replace(sep, "\n" + spaces + sep[1:], 1)


class Fresh(Control):
    """Separate initial prefixes, then keep each Seed immutable across Deltas."""

    def __init__(self, arm, *, isolate=True):
        require(arm in FRESH and (isolate or arm == "part"), "unknown placement arm")
        self.pad = FRESH[arm] if isolate else None
        super().__init__("A")
        self.arm = arm
        self.seen = {}

    def __call__(self, q, meta):
        base = super().__call__(q, meta)
        enabled = self.arm == "part"
        padded, out = place(base, self.pad, "p" if enabled else "0")
        meta.update(
            changed=True,
            feedback=CUE if enabled else None,
            before_feedback=received(padded)["request"],
            padded=received(padded),
        )
        return out

    def record(self, events, rows, wire, replies, expected):
        Feedback.record(self, events, rows, wire, replies, expected)
        for r, m in zip(rows, wire, strict=True):
            before, after = m["received"], m["study_wire"]
            require(
                before["items"] == after["items"]
                and before["key"] == after["key"]
                and before["properties"] == after["properties"],
                "unexpected fresh envelope",
            )
            # A given original seed must always map to the same complete message prefix.
            src, dst = before["prefixes"][2], after["prefixes"][2]
            require(self.seen.setdefault(src, dst) == dst, "seed mutated on reuse")
            r.update(
                wire_in=before, padded=m["padded"], wire_out=after, order=m["order"]
            )


def fresh_pair(binary, directory):
    for arm in FRESH:
        audit_study(
            binary,
            MODEL,
            "A",
            directory / f"fresh-{arm}.json",
            True,
            feedback=Fresh(arm),
        )


def pressure_part(binary, directory):
    for scenario in OTHER:
        urgent_study(
            binary,
            MODEL,
            "A",
            directory / f"part-{scenario}.json",
            True,
            scenario,
            feedback=Fresh("part", isolate=False),
        )


def probe_request(source, policy, pad, mode):
    """Cross previous/current cue with fixed decisions and separate cache histories."""
    base = treatment(source, policy, {})
    require(len(base["input"]) == 3, "need a three-item rebuilt seed")
    padded, candidate = place(base, pad, mode)
    info = {
        "source": received(source)["request"],
        "policy_request": received(base)["request"],
        "third": digest(base["input"][2]),
        "padded": received(padded),
        "wire": received(candidate),
    }
    return candidate, info


def probe_matrix(samples, chains=CHAINS):
    require(len(samples) == 5, "need five retired snapshots")
    for policy, pattern, pad in chains:
        seen = set()
        first = None
        for n, sample in enumerate(samples):
            q, info = probe_request(sample, policy, pad, pattern[n])
            here = q["input"][:2]
            if first is None:
                first = here
            require(
                here == first and info["third"] not in seen,
                "need a fixed head and fresh tail in each probe",
            )
            seen.add(info["third"])
            yield q, dict(info, policy=policy, pattern=pattern, step=n + 1, pad=pad)


def usage_only(q):
    """Use only the local evaluation proxy. Never execute or save generated actions."""
    endpoint = urlsplit(os.environ["MORPHZ_EVAL_BASE_URL"])
    require(
        endpoint.scheme == "http"
        and endpoint.hostname in ("127.0.0.1", "localhost", "::1"),
        "replay requires loopback",
    )
    require(
        q["model"] == MODEL and q["stream"] and q["reasoning"]["effort"] == "high",
        "wrong replay configuration",
    )
    conn = http.client.HTTPConnection(endpoint.hostname, endpoint.port, timeout=360)
    try:
        body = json.dumps(q, ensure_ascii=False, separators=(",", ":")).encode()
        conn.request(
            "POST",
            endpoint.path.rstrip("/") + "/responses",
            body,
            {
                "Content-Type": "application/json",
                "Accept": "*/*",
                "Authorization": "Bearer " + os.environ["MORPHZ_EVAL_KEY"],
                "Accept-Encoding": "identity",
            },
        )
        response = conn.getresponse()
        require(response.status == 200, "probe HTTP " + str(response.status))
        usage = None
        while line := response.readline():
            if not line.startswith(b"data:") or b"[DONE]" in line:
                continue
            event = json.loads(line[5:])
            if event["type"] == "response.completed":
                result = event["response"]
                require(result["model"] == MODEL and usage is None, "wrong response")
                u = result["usage"]
                usage = {
                    "input": u["input_tokens"],
                    "cached": u["input_tokens_details"]["cached_tokens"],
                    "output": u["output_tokens"],
                    "write": u["input_tokens_details"].get("cache_write_tokens") or 0,
                }
        require(usage is not None, "missing metered response")
        return usage
    finally:
        conn.close()


def replay(samples, out, chains=CHAINS):
    require(not out.exists(), "never overwrite evidence")
    probes = list(probe_matrix(samples, chains))
    data = []
    for q, variant in probes:
        item = {**variant, **usage_only(q)}
        data.append(item)
        record(out, data)
        print(
            item["policy"],
            item["pattern"],
            item["step"],
            item["input"],
            item["cached"],
            flush=True,
        )


def run(binary, directory, with_probe, placement=False):
    directory.mkdir(mode=0o700)
    samples = []
    for scenario, arms in {"audit": AUDIT, **OTHER}.items():
        for index, arm in enumerate(arms, 1):
            output = directory / f"{scenario}-{index}-{arm}.json"
            control = Control(
                arm, keep=with_probe and scenario == "audit" and index == 1
            )
            args = (binary, MODEL, "A", output, True)
            if scenario == "audit":
                audit_study(*args, feedback=control)
            else:
                urgent_study(*args, scenario, feedback=control)
            samples.extend(control.samples)
        if scenario == "audit" and with_probe:
            replay(samples, directory / "probe.json")
            if placement:
                replay(samples, directory / "placement.json", PLACEMENTS)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--live", action="store_true")
    p.add_argument(
        "--probe", action="store_true", help="also make 20 metered diagnostic requests"
    )
    p.add_argument(
        "--placement",
        action="store_true",
        help="after --probe, make 10 additional metered placement probes",
    )
    p.add_argument(
        "--fresh",
        action="store_true",
        help="add two real 14-turn delivery tasks on fresh prefixes",
    )
    p.add_argument(
        "--pressure-part",
        action="store_true",
        help="add three real high-pressure tasks using a fixed part",
    )
    args = p.parse_args()
    require(not args.placement or args.probe, "--placement requires --probe")
    require(args.live, "pass --live for paid requests")
    run(args.bin.resolve(), args.out, args.probe, args.placement)
    if args.fresh:
        fresh_pair(args.bin.resolve(), args.out)
    if args.pressure_part:
        pressure_part(args.bin.resolve(), args.out)
