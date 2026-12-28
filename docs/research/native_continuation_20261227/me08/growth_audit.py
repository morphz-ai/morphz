"""Audit six unbranched ME-08 traces, optionally P0 and its mixed sensitivity sample.

python3 growth_audit.py path/to/me08-append... path/to/me08-release.../formal
No model calls. Output includes byte counts by wire type, never prompt bodies.
"""
import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path


RANKS = (40, 41, 45, 55, 59, 63)


def check(condition, detail):
    if not condition:
        raise ValueError(detail)


def cost(usage):
    # Integer twentieths of an uncached input token, not currency. Output
    # includes the provider's reported reasoning usage already.
    parts = dict(misses=20 * usage["uncached"], reads=usage["cached"],
                 output=100 * usage["output"])
    parts["total"] = sum(parts.values())
    return {k: value / 20 for k, value in parts.items()}


def audit(rows, messages, arm):
    """Fail closed on partial receipts, tool changes or non-append transitions."""
    totals = Counter()
    sizes = Counter()
    counts = Counter()
    steps = []
    previous = None
    base = None
    for number, row in enumerate(rows, 1):
        wire = messages[arm["label"], row["digest"]]
        items = wire["items"]
        check(number == row["ordinal"] and len(items) == row["count"], "incomplete ordinal")
        check(wire["model"] == "gpt-6.3-astra" and wire["effort"] == "high", "model drift")
        check(not row.get("delegates") and row.get("thread", 1) == 1 and
              row.get("session", 1) == 1, "branched run")
        check(0 <= row["cached"] <= row["input"] and row["output"] >= 0, "invalid usage")
        totals.update(requests=1, input=row["input"], output=row["output"],
                      cached=row["cached"], uncached=row["input"] - row["cached"])
        if previous is None:
            base = row["input"]
            totals["first_misses"] = row["input"] - row["cached"]
        else:
            prior, old = previous
            cut = len(old["items"])
            check(all(old[k] == wire[k] for k in ("tools", "instructions")), "changed contract")
            check(len(items) > cut and items[:cut] == old["items"], "prefix changed")
            growth = row["input"] - prior["input"]
            totals.update(pairs=1, growth=growth)
            # This is the numerical gap, not proof of which positions hit.
            gap = prior["input"] - row["cached"]
            totals.update(prior_minus_cached=gap, gap_of_three=int(gap == 3))
            step = Counter()
            for _, size, kind, role in items[cut:]:
                key = role or kind or "other"
                step[key] += size
                counts[key] += 1
            sizes.update(step)
            steps.append(dict(ordinal=number, growth=growth, prior_output=prior["output"],
                              bytes=step))
        totals.update(repeated_base=base, above_base=row["input"] - base)
        previous = row, wire
    known = arm["usage"]["known"]
    check(arm["valid"] and arm["usage"]["unknown"] == 0 and
          len(rows) == known["count"] == arm["usage"]["requests"], "incomplete trial")
    check(all(totals[k] == known[k] for k in ("input", "output", "cached", "uncached")),
          "totals disagree with receipts")
    check(totals["uncached"] == totals["first_misses"] + totals["growth"] +
          totals["prior_minus_cached"], "input decomposition mismatch")
    check(arm["score"] == 1, "achievement changed")
    return totals, sizes, counts, sorted(steps, key=lambda s: -s["growth"])[:3]


def contributions(rows):
    """Price net growth by the preceding action, not by individual field.

    Each delta contributes once at full price and then at the read price for
    each remaining request. The old input minus the next hit quantity has
    its own correction. This is an identity, not a claim of avoidable cost.
    """
    n = len(rows)
    first = rows[0]
    base = first["input"] * n + 19 * (first["input"] - first["cached"])
    gaps = 0
    actions = defaultdict(Counter)
    for j, (a, b) in enumerate(zip(rows, rows[1:]), 2):
        calls = a.get("tool_calls") or [c["tool"] for c in a.get("cli_calls", [])]
        name = "+".join(calls) or "other"
        growth = b["input"] - a["input"]
        check(growth >= 0, "input shrank")
        gaps += 19 * (a["input"] - b["cached"])
        actions[name].update(steps=1, growth=growth, carried=growth * (n-j))
    output = 100 * sum(r["output"] for r in rows)
    growth_total = 0
    for stats in actions.values():
        amount = 20 * stats["growth"] + stats["carried"]
        stats["weight"] = amount / 20
        growth_total += amount
    measured = sum(20*r["input"] - 19*r["cached"] + 100*r["output"] for r in rows)
    check(base + gaps + output + growth_total == measured, "incomplete allocation")
    return dict(first_and_repeats=base/20, hit_correction=gaps/20, actions=actions,
                growth_weight=growth_total/20, output=output/20, total=measured/20)


def paired_48(folder):
    """Strictly one trace per arm. Keep failed #52 in the separate P0 report."""
    records = json.loads((folder / "analysis/results.json").read_text())["records"]
    result = {}
    for tag in ("solo-48-morphz", "solo-48-codex"):
        arm = records[tag]
        check(arm["disabled"] and not arm["relay_reordered"] and not arm["changes"]
              and not any(arm["prefix"]["association"].values()), "ambiguous P0 trace")
        with (folder / "analysis/requests.jsonl").open() as f:
            rows = [v for v in map(json.loads, f) if v["tag"] == tag]
        with (folder / "messages.jsonl").open() as f:
            wire = sorted((v for v in map(json.loads, f) if v["trial"] == tag),
                          key=lambda w: w["started"])
        with (folder / "wire.jsonl").open() as f:
            ends = sorted((v for v in map(json.loads, f) if v["trial"] == tag
                           and v["phase"] == "end"), key=lambda w: w["started"])
        messages = {(tag, v["digest"]): v for v in wire}
        check(len(messages) == len(rows) == len(wire) == len(ends), "partial P0 run")
        for r, w, u in zip(rows, wire, ends):
            check(w["route"] == wire[0]["route"] and w["digest"] == u["digest"]
                  and u["status"] == "completed" and u["http"] == 200
                  and all(r[k] == u[k] for k in ("input", "output", "cached")), "wire mismatch")
            r.update(digest=w["digest"], count=r["items"])
        totals, sizes, _, peaks = audit(rows, messages, dict(
            label=tag, score=arm["score"], valid=True,
            usage=dict(known=arm["usage"], unknown=0, requests=arm["usage"]["count"])))
        result[tag] = dict(usage=totals, top_growth=peaks, bytes=sizes,
                           weighted=cost(totals), attribution=contributions(rows))
        if tag == "solo-48-morphz":
            # A user-role transport item can carry a status or a different
            # observation. Never label its whole body as duplicate text.
            observed = Counter()
            for previous, current, sent in zip(rows, rows[1:], wire[1:]):
                if previous.get("tool_calls") != ["exec"]:
                    continue
                delta = sent["items"][previous["count"]:]
                user = [size for _, size, _, role in delta if role == "user"]
                observed.update(steps=1, with_user=int(bool(user)), user_items=len(user),
                                user_bytes=sum(user), growth_if_user=(
                                    current["input"] - previous["input"] if user else 0))
            evidence = json.loads((folder / "evidence" / (tag + ".json")).read_text())
            commands = evidence["events"]["commands"]
            check(commands["count"] == observed["steps"], "unmatched command results")
            result[tag].update(exec_wire=observed, exec_overlap=commands)
    return result


def miss_parts(previous, row):
    """Accounting only. The residual does not identify a provider cache boundary."""
    total, hits = row["input"], row["cached"]
    check(0 <= hits <= total, "invalid usage")
    if previous is None:
        return Counter(first=total - hits)
    return Counter(growth=max(0, total - previous), residual=min(previous, total) - hits)


def mix_audit(p0, historical, append):
    """Reconcile both arms of the 27-task substitution, including failed answers."""
    paired = json.loads((p0 / "analysis/sensitivity-input.json").read_text())
    selected = {}
    successes = defaultdict(Counter)
    for pair in paired.values():
        current = {s: pair.get(s + "_new", pair[s]) for s in ("morphz", "codex")}
        for side in ("morphz", "codex"):
            sample = current[side]
            tag = sample["label"]
            check(tag not in selected and tag.endswith("-" + side), "ambiguous arm")
            selected[tag] = side, sample["usage"]
            if all(arm["score"] == 1 for arm in current.values()):
                successes[side].update(tasks=1)
                successes[side].update(sample["usage"])
    check(len(selected) == 54, "incomplete substitution")
    ends, inputs = {}, {}
    for folder in (p0, historical, historical/"mediafix", historical/"warranty", append):
        for name, store in (("wire", ends), ("messages", inputs)):
            with (folder / (name + ".jsonl")).open() as stream:
                for entry in map(json.loads, stream):
                    if entry["trial"] not in selected or entry.get("health_probe"):
                        continue
                    if name == "wire" and entry["phase"] != "end":
                        continue
                    key = entry["trial"], entry["digest"]
                    check(key not in store, "duplicate trace")
                    store[key] = entry
    check(ends.keys() == inputs.keys(), "missing wire/usage")
    by_tag = defaultdict(list)
    for key, value in inputs.items():
        by_tag[key[0]].append((value, ends[key]))
    report = defaultdict(Counter)
    for tag, (side, expected) in selected.items():
        pairs = sorted(by_tag[tag], key=lambda p: p[0]["started"])
        check(len(pairs) == expected["count"] > 0, "incomplete trial")
        prev = prior = None
        sums = Counter()
        for wire, row in pairs:
            check(row["status"] == "completed" and row["http"] == 200 and
                  row["model"] == "gpt-6.3-astra" and wire["started"] == row["started"],
                  "unexpected response")
            items = wire["items"]
            check(items and all(len(i) == 4 for i in items), "missing items")
            sums.update(count=1, input=row["input"], cached=row["cached"],
                        output=row["output"], uncached=row["input"]-row["cached"],
                        compaction_items=sum(i[2] == "compaction" for i in items))
            parts = miss_parts(prev, row)
            sums.update(parts)
            if prior is not None:
                check(wire["started"] > prior["started"] and
                      all(wire[k] == prior[k] for k in ("route", "tools", "instructions")),
                      "ambiguous order or changed route")
                old = prior["items"]
                same = len(items) > len(old) and items[:len(old)] == old
                kind = "append" if same else "changed"
                sums[kind] += 1
                sums[kind + "_residual"] += parts["residual"]
            prior, prev = wire, row["input"]
        check(all(sums[k] == expected[k] for k in ("count","input","output","cached","uncached"))
              and abs(cost(sums)["total"] - expected["weighted"]) < 1e-5
              and sums["first"] + sums["growth"] + sums["residual"] == sums["uncached"],
              "mixed totals disagree")
        report[side].update(sums)
    return {key: dict(values, weighted=cost(values)["total"],
                      both_passed=dict(successes[key], weighted=cost(successes[key])["total"]))
            for key, values in report.items()}


def summarize(append, historical, p0=None):
    by_task = json.loads((append / "analysis/results.json").read_text())["tasks"]
    requests = defaultdict(list)
    with (append / "analysis/requests.jsonl").open() as f:
        for row in map(json.loads, f):
            if row["rank"] in RANKS and row["group"] in ("fixed", "codex"):
                requests[row["rank"], row["group"]].append(row)
    wanted = {(by_task[str(n)][side]["label"], r["digest"])
              for (n, side), rows in requests.items() for r in rows}
    messages = {}
    for path in (append, historical):
        with (path / "messages.jsonl").open() as f:
            for wire in map(json.loads, f):
                key = wire["trial"], wire["digest"]
                if key in wanted:
                    check(key not in messages, "ambiguous receipt")
                    messages[key] = wire
    report = {}
    for arm in ("fixed", "codex"):
        per_task = {}
        total, sizes, counts = Counter(), Counter(), Counter()
        for n in RANKS:
            task = by_task[str(n)][arm]
            stats, size, count, peak = audit(requests[n, arm], messages, task)
            per_task[n] = dict(usage=stats, bytes=size, items=count, score=task["score"],
                               top_growth=peak, weighted=cost(stats))
            total.update(stats)
            sizes.update(size)
            counts.update(count)
        report[arm] = dict(tasks=per_task, total=total, bytes=sizes, items=counts,
                           weighted=cost(total))
    if p0:
        report["paired_48"] = paired_48(p0)
        report["mixed_27"] = mix_audit(p0, historical, append)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("append", type=Path)
    parser.add_argument("historical", type=Path)
    parser.add_argument("--p0", type=Path)
    print(json.dumps(summarize(**vars(parser.parse_args())), indent=2))
