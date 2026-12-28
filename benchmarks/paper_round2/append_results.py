"""Standalone ME-08 thread-append diagnostic. Never rewrite either historical arm."""
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import sys

from .append_export import RANKS
from .formal_resume import NEW_WAIT, WAITER, account, reconcile
from .usage_events import signature

REVISION = "89074357db0e37dc8e955ef07bd68254940f603a"
TREE = "49d76f8c4db50f8b8f1d8aca37513dd9dc32613b"
KEYS = ("input", "cached", "output", "reasoning")


def read(path):
    return json.loads(path.read_bytes())


def fingerprint(path):
    return sha256(path.read_bytes()).hexdigest()


def compare_items(previous, current):
    for i, (a, b) in enumerate(zip(previous, current)):
        if a != b:
            return i, False
    return min(len(previous), len(current)), bool(previous) and len(current) >= len(previous)


def correlate(shapes, wire, export=None):
    """Preserve dispatch order. Never infer an identity from a seed or usage equality."""
    assert len(wire) == len(shapes)
    assert [r["ordinal"] for r in wire] == sorted({r["ordinal"] for r in wire})
    events = defaultdict(list)
    for row in (export or {}).get("rows", []):
        events[row["signature"]].append(row)
    signatures = Counter(map(signature, wire))
    last, times, records = {}, {}, []
    roots = {}
    for i, (msg, w) in enumerate(zip(shapes, wire, strict=True), 1):
        assert (msg["started"], msg["digest"]) == (w["started"], w["digest"])
        items = msg["items"]
        assert items and all(len(t) == 4 and len(t[0]) == 64 and t[1] > 0 for t in items)
        sig = signature(w)
        record = dict(ordinal=i, digest=w["digest"], count=len(items), **{k:w.get(k) for k in KEYS})
        records.append(record)
        if export is not None:
            if signatures[sig] != 1 or len(events[sig]) != 1:
                record["issue"] = "ambiguous" if events[sig] else "missing"
                continue
            e = events.pop(sig)[0]
            if not (e["identity_ok"] and e["thread"] and e["root"] and e["session"]):
                record["issue"] = "identity"
                continue
            assert e["window"] == 262144 and e["route_ok"]
            assert all(e[k] == w.get(k) for k in KEYS)
            thread = e["thread"]
            assert roots.setdefault(thread, (e["root"], e["session"])) == (e["root"], e["session"])
            record.update({k:e[k] for k in ("thread", "root", "session", "kind", "trigger",
                                            "waits", "delegates", "delta", "seed")})
        else:
            # Codex has only an observed per-task stream. Do not invent Runtime threads.
            thread = "stream"
        if thread in last:
            j, old = last[thread]
            retained, full = compare_items(old, items)
            record.update(previous=j, previous_count=len(old), retained=retained, full=full,
                          overlapping_same_thread=times[thread] > w["started"])
            if export is not None:
                record["after_wait"] = bool(records[j - 1]["waits"])
        last[thread] = i, items
        times[thread] = w["started"] + w["elapsed"]
    counts = dict(issues=sum("issue" in r for r in records),
                  extra_events=sum(map(len, events.values())),
                  overlaps=sum(r.get("overlapping_same_thread", False) for r in records))
    if export is not None:
        counts.update(unmatched_waits=export["unmatched_waits"],
                      unmatched_delegates=export["unmatched_delegates"])
    comparable = [r for r in records if "full" in r]
    resumes = [r for r in comparable if r.get("after_wait")]
    result = dict(association=counts, first=len(last), full=sum(r["full"] for r in comparable),
                  comparisons=len(comparable), changed=[r["ordinal"] for r in comparable if not r["full"]])
    if export is not None:
        result.update(threads=len(last), roots=len({r[0] for r in roots.values()}),
                      waits=sum(r.get("waits", 0) for r in records), resumed=len(resumes),
                      resumed_full=sum(r["full"] for r in resumes),
                      delegates=sum(r.get("delegates", 0) for r in records), delivery=export["delivery"])
    return result, records


def streams(folder, tags):
    from .reconcile_live import lines
    def select(name):
        out = defaultdict(list)
        for r in lines(folder/name):
            if r["trial"] in tags:
                out[r["trial"]].append(r)
        return out
    return select("wire.jsonl"), select("messages.jsonl")


def history(base, lock, work):
    plan = read(work/"frozen.json")
    assert fingerprint(lock) == plan["baseline_sha256"] == (
        "d1f9a6583d7a4639f37d7838a0a4dd8fe7e214355eeab0c8ba0925d362993900"
    )
    tasks = read(lock)["tasks"]
    tags = {tasks[str(n)][a]["label"] for n in RANKS for a in ("morphz", "codex")}
    out = {}
    for folder in (base, base/"wait470"):
        wire, shapes = streams(folder, tags)
        for tag, calls in wire.items():
            assert tag not in out
            n, arm = tag.split("-")[1:]
            t = tasks[n][arm]
            f = folder/"evidence"/(tag + ".json")
            assert fingerprint(f) == t["evidence_sha256"] == plan["baseline"][n][arm]
            regular, probes, local = reconcile(read(f)["receipts"], calls, shapes[tag], plan, arm)
            assert not local and not probes and all(w["matched"] for w in regular)
            assert account(regular) == t["usage"] and account(regular[1:]) == t["ex_first"]
            export = read(work/"threads"/(tag+".json")) if arm == "morphz" else None
            if export:
                assert export["label"] == tag and export["delivery"] == ["completed", "delivered", 1]
            prefix, records = correlate(shapes[tag], regular, export)
            assert not any(prefix["association"].values())
            if export:
                assert prefix["delegates"] == t["events"]["selected"].get("delegate", 0)
            out[tag] = (t, prefix, regular, records)
    assert set(out) == tags
    old = [v[1] for k, v in out.items() if k.endswith("-morphz")]
    assert [sum(r[k] for r in old) for k in ("threads", "full", "comparisons")] == [22, 241, 354]
    return out


BINARY = "e24ab734dc3e3324118e3847ade8f44806f64277b62d555f4549134588870ade"


def release(work):
    plan = read(work/"frozen.json")
    lock = read(work/"release.lock.json")
    assert lock["commit"] == plan["commit"] == REVISION
    assert lock["tree"] == plan["tree"] == TREE
    assert lock["source"] == plan["source"]
    assert lock["binary"] == BINARY and lock["waiter"] == NEW_WAIT
    assert plan["waiter"] == WAITER and REVISION in (work/"version.txt").read_text()
    assert plan["model"] == "gpt-6.3-astra" and plan["effort"] == "high" and plan["window"] == 262144
    assert plan["live_arms"] == ["morphz"] and plan["labels"] == "app" and not plan["prewarm"]
    assert tuple(plan["ranks"]) == RANKS and plan["attempts_per_arm"] == 1
    assert plan["transport"] == "unmodified"
    for k, digest in lock["config"].items():
        assert digest == fingerprint(work/k)
    formal = {line.split()[1]:line.split()[0] for line in (work/"formal.sha256").read_text().splitlines()}
    assert formal["portable/morphz"] == BINARY and formal["watcher-v3/morphz-harbor-wait"] == NEW_WAIT
    for name in ("trial.sh", "frozen.json", "dispatch.py", "formal_agent.py"):
        assert formal[name] == fingerprint(work/name)
    return plan


def align_concurrent(receipts, calls, export):
    """Allow interleaving across threads only. Leave the original receipts untouched."""
    keys = [r["digest"] for r in calls if r["phase"] == "start"]
    original = [r["sha"] for r in receipts]
    if keys == original:
        return receipts, []
    if Counter(keys) != Counter(original) or len(set(keys)) != len(keys):
        raise ValueError("non-unique or incomplete receipt mapping")
    threads = {r["signature"]:r["thread"] for r in export["rows"]}
    if len(threads) != len(export["rows"]):
        raise ValueError("ambiguous event mapping")

    def split(digests):
        by_thread = defaultdict(list)
        for key in digests:
            thread = threads[signature({"digest":key})]
            if thread is None:
                raise ValueError("missing thread")
            by_thread[thread].append(key)
        return by_thread

    if split(keys) != split(original):
        raise ValueError("within-thread order mismatch")
    order = {key:i for i,key in enumerate(original, 1)}
    mapped = [dict(outbound=i, relay=order[key]) for i,key in enumerate(keys, 1) if i != order[key]]
    return [receipts[order[key]-1] for key in keys], mapped


def candidate(work, job, plan, calls, shapes):
    n = job["rank"]
    tag = f"app-{n}-morphz"
    ev = work/"evidence"/(tag+".json")
    e = read(ev)
    assert e["source_instruction"] == job["instruction"] and e["rank"] == n
    assert e["trial_name"] == tag and e["setup_rc"] == 0 and REVISION in e["version"]
    assert all(r["trial"] == tag for r in calls + shapes)
    exp = read(work/"threads"/(tag+".json"))
    aligned, mapping = align_concurrent(e["receipts"], calls, exp)
    regular, probes, local = reconcile(aligned, calls, shapes, plan, "morphz")
    assert regular and all(r["matched"] for r in regular + probes)
    if e["reward_valid"]:
        if e.get("reward_file") is not None:
            assert e["reward"] == e["reward_file"]
        else:
            texts = (str(e["reward"]), format(e["reward"], "g"))
            assert e["sha256"]["verifier/reward.txt"] in {
                sha256((text + ending).encode()).hexdigest() for text in texts for ending in ("", "\n")
            }
    tests = e["tests"]
    if tests["tests"] is not None:
        assert tests["tests"] == len(e["subscores"]) and tests["passed"] == e["subscores"].count("passed")
    all_usage = account(regular + probes)
    if not all_usage["unknown"]:
        for k, dest in (("input", "n_input_tokens"), ("cached", "n_cache_tokens"), ("output", "n_output_tokens")):
            if e["tokens"][dest] is not None:
                assert all_usage["known"][k] == e["tokens"][dest]
    assert exp["label"] == tag and exp["delivery"] == ["completed", "delivered", 1]
    prefix, records = correlate(shapes, regular, exp)
    prefix["relay_reordered"] = mapping
    if e.get("events"):
        assert prefix["delegates"] == e["events"]["selected"].get("delegate", 0)
    trial = dict(label=tag, revision=REVISION, binary_sha256=BINARY, waiter_sha256=NEW_WAIT,
                 score=e["reward"], tests=tests, valid=e["reward_valid"], error=e["error"],
                 agent_rc=e["agent_rc"], usage=account(regular), ex_first=account(regular[1:]),
                 probes=account(probes), relay_only_statuses=local, events=e.get("events"),
                 evidence_sha256=fingerprint(ev), result_sha256=e["sha256"]["result.json"],
                 receipt_sha256=e["sha256"]["receipts"],
                 noncompleted=sum(w.get("status") != "completed" for w in regular))
    return trial, prefix, regular, records


def usage_for(trials, skip_first):
    """One leading request per trial, regardless of the number of threads."""
    rows = [r for _, _, calls, _ in trials for r in calls[int(skip_first):]]
    return account(rows)


def totals(trials):
    count = len(trials)
    prefixes = [p for _, p, _, _ in trials]
    issues = sum((Counter(p["association"]) for p in prefixes), Counter())
    stats = {k:sum(p[k] for p in prefixes) for k in
             ("full", "comparisons", "first", "threads", "roots", "waits", "resumed", "resumed_full",
              "delegates") if prefixes and all(k in p for p in prefixes)}
    if issues:
        stats["incomplete"] = dict(issues)
    scores = [t["score"] for t, *_ in trials if t["valid"] and t["error"] is None]
    return dict(trials=count, passed=sum(s == 1 for s in scores), scored=len(scores),
                usage=usage_for(trials, False), ex_first=usage_for(trials, True), prefix=stats,
                noncompleted=sum(t["noncompleted"] for t, *_ in trials),
                health_probes=sum(t["probes"]["requests"] for t, *_ in trials),
                relay_only=sum(len(t["relay_only_statuses"]) for t, *_ in trials))


def describe(trial):
    t, p, _, _ = trial
    keys = ("label", "revision", "binary_sha256", "waiter_sha256", "score", "tests", "valid",
            "error", "agent_rc", "usage", "ex_first", "probes", "relay_only_statuses", "noncompleted",
            "evidence_sha256", "result_sha256", "receipt_sha256")
    return dict(prefix=p, **{k:t.get(k) for k in keys})


def public_rows(group, n, trial, shapes):
    """Give every distinct complete wire item a local code. Equal codes mean exact equality."""
    _, _, calls, records = trial
    codes = {}
    for record, call, shape in zip(records, calls, shapes, strict=True):
        vector = [codes.setdefault(tuple(item), len(codes) + 1) for item in shape["items"]]
        yield dict(group=group, rank=n, **record, items=vector,
                   start_ms=round(1000*(call["started"]-calls[0]["started"])),
                   elapsed_ms=round(1000*call["elapsed"]))


def reasoning_48(folder, base, previous, current):
    """The four independent child starts have a user trigger and a new thread."""
    data = read(folder/"threads/reasoning-48.json")
    result = {}
    for key, trial, path in (("original", previous, base), ("fixed", current, folder)):
        tag = trial[0]["label"]
        output = data[tag]
        shapes = streams(path, {tag})[1][tag]
        requests = trial[3]
        assert len(output) == len(requests) == len(shapes)
        grouped = defaultdict(list)
        for m, r in zip(shapes, requests, strict=True):
            assert m["digest"] == r["digest"]
            event = output[signature(r)]
            assert len(event["items"]) == event["encrypted_count"]
            grouped[r["thread"]].append((r, m, event))
        summary = {}
        by_thread = {}
        for thread, entries in grouped.items():
            r = entries[0][0]
            role = ("main" if r["ordinal"] == 1 else
                    "child" if r["trigger"] == "chat/user_message" else "callback")
            if role == "callback":
                assert len(entries) == 1 and r["trigger"] == "chat/tool_output"
            counts = Counter(threads=1, requests=len(entries), with_next=len(entries)-1)
            missing = []
            for i, (row, _, event) in enumerate(entries):
                counts["tools"] += event["tool_calls"]
                counts["assistant_calls"] += event["assistant_calls"]
                counts["returned"] += event["encrypted_count"]
                counts["reasoning_tokens"] += row["reasoning"] or 0
                counts["missing_reasoning_usage"] += int(row["reasoning"] is None)
                counts["output"] += row["output"]
                if i+1 == len(entries):
                    continue
                counts["returned_with_next"] += event["encrypted_count"]
                counts["requests_with_next_and_item"] += int(event["encrypted_count"] > 0)
                counts["without_item_positive_reasoning"] += int(
                    not event["encrypted_count"] and (row["reasoning"] or 0) > 0)
                following = Counter(item[0] for item in entries[i+1][1]["items"] if item[2] == "reasoning")
                for item in event["items"]:
                    if following[item["sha256"]]:
                        counts["matched"] += 1
                        following[item["sha256"]] -= 1
                    else:
                        missing.append(row["ordinal"])
            by_thread[thread] = dict(role=role, missing_at=missing, **counts)
            summary.setdefault(role, Counter()).update(counts)
        assert summary["child"]["threads"] == summary["callback"]["threads"] == trial[1]["delegates"] == 4
        result[key] = dict(by_thread=by_thread, totals=summary)
    return result


def summarize(base, lock, work, *, complete=False):
    from .reconcile_live import lines
    plan = release(work)
    previous = history(base, lock, work)
    jobs = {j["rank"]:j for j in plan["jobs"]}
    tags = {f"app-{n}-morphz" for n in RANKS}
    queue = list(lines(work/"queue.jsonl"))
    starts = [e["label"] for e in queue if e["event"] == "start"]
    ends = [e["label"] for e in queue if e["event"] == "end"]
    assert len(starts) == len(set(starts)) and set(starts) <= tags
    assert len(ends) == len(set(ends)) and set(ends) <= set(starts)
    if complete:
        assert set(ends) == tags and queue[-1]["event"] == "queue_complete"
        for log in ("wire.jsonl", "messages.jsonl"):
            assert {r["trial"] for r in lines(work/log)} == tags
    wire, shapes = streams(work, set(ends))
    _, old_shapes = streams(base, set(previous))
    old_shapes.update(streams(base/"wait470", {"fix1-52-morphz"})[1])
    groups = {"fixed":[], "original":[], "codex":[]}
    details, trace = {}, []
    for n in RANKS:
        tag = f"app-{n}-morphz"
        if tag not in ends:
            continue
        current = candidate(work, jobs[n], plan, wire[tag], shapes[tag])
        old = previous[("fix1" if n == 52 else "p1")+f"-{n}-morphz"]
        codex = previous[f"p1-{n}-codex"]
        details[n] = dict(task=jobs[n]["task"])
        for key, trial in zip(groups, (current, old, codex), strict=True):
            groups[key].append(trial)
            details[n][key] = describe(trial)
            sequence = shapes[tag] if key == "fixed" else old_shapes[trial[0]["label"]]
            trace.extend(public_rows(key, n, trial, sequence))
    report = dict(release=read(work/"release.lock.json"), historical_sha256=plan["baseline_sha256"],
                  complete=complete, tasks=details, totals={k:totals(v) for k,v in groups.items()})
    if 48 in details:
        i = list(details).index(48)
        report["reasoning_48"] = reasoning_48(work, base, groups["original"][i], groups["fixed"][i])
    return report, trace


def verify_public(report, trace):
    """Verify the shareable tables against the item codes without private DBs or providers."""
    indexed = defaultdict(list)
    for r in trace:
        indexed[str(r["rank"]), r["group"]].append(r)
    tasks = {str(n):t for n,t in report["tasks"].items()}
    if report["complete"]:
        assert set(map(int, tasks)) == set(RANKS)
        assert set(report["totals"]) == {"original", "fixed", "codex"}
        assert report["release"]["commit"] == REVISION and report["release"]["binary"] == BINARY
        assert report["release"]["waiter"] == NEW_WAIT
        for task in tasks.values():
            fixed = task["fixed"]
            assert fixed["revision"] == REVISION and fixed["binary_sha256"] == BINARY
            assert fixed["waiter_sha256"] == NEW_WAIT
    for group, total in report["totals"].items():
        trials = []
        for n, task in tasks.items():
            t = task[group]
            rows = indexed.pop((n, group))
            prev = {}
            changed, comparisons, resumed, resumed_full = [], 0, 0, 0
            prefix = t["prefix"]
            assert not any(prefix["association"].values())
            assert len({r["digest"] for r in rows}) == len(rows)
            for i,r in enumerate(rows, 1):
                assert r["ordinal"] == i and len(r["items"]) == r["count"] > 0
                k = r.get("thread", "stream")
                if k in prev:
                    old = prev[k]
                    assert old["ordinal"] == r["previous"] and old["count"] == r["previous_count"]
                    common, full = compare_items(old["items"], r["items"])
                    assert common == r["retained"] and full == r["full"]
                    comparisons += 1
                    if not full:
                        changed.append(i)
                    if group != "codex":
                        assert r["after_wait"] == bool(old["waits"])
                        if old["waits"]:
                            resumed += 1
                            resumed_full += int(full)
                else:
                    assert "previous" not in r and "full" not in r
                prev[k] = r
            assert prefix["first"] == len(prev) and prefix["comparisons"] == comparisons
            assert prefix["full"] == comparisons-len(changed) and prefix["changed"] == changed
            if group != "codex":
                assert prefix["resumed"] == resumed and prefix["resumed_full"] == resumed_full
                assert prefix["threads"] == len(prev) and prefix["roots"] == len({r["root"]for r in rows})
                for key in ("waits", "delegates"):
                    assert sum(r[key] for r in rows) == prefix[key]
            assert t["usage"] == account(rows) and t["ex_first"] == account(rows[1:])
            trials.append((t, prefix, rows, None))
        assert totals(trials) == total
    assert not indexed


def run():
    from .reconcile_live import save, lines
    if not __debug__:
        raise RuntimeError("verification requires enabled assertions")
    if sys.argv[1] == "verify":
        dest = Path(sys.argv[2])
        report = read(dest/"results.json")
        assert fingerprint(dest/"requests.jsonl") == report["requests_sha256"]
        verify_public(report, list(lines(dest/"requests.jsonl")))
    else:
        base, ledger, work = map(Path, sys.argv[1:4])
        complete = len(sys.argv) == 5
        dest = Path(sys.argv[4]) if complete else work/"analysis"
        assert dest.resolve() != ledger.resolve().parent
        report, trace = summarize(base, ledger, work, complete=complete)
        verify_public(report, trace)
        save(dest/"requests.jsonl", trace, jsonl=True)
        report["requests_sha256"] = fingerprint(dest/"requests.jsonl")
        save(dest/"results.json", report)
    print("verified", len(report["tasks"]), "tasks")
    for k, v in report["totals"].items():
        p = v["prefix"]
        print(k, v["passed"], p.get("full"), p.get("comparisons"), v["usage"]["requests"],
              v["usage"]["hit"], v["usage"]["weighted"], v["ex_first"]["weighted"])


if __name__ == "__main__":
    run()
