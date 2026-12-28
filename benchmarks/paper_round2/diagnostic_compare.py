"""Offline ME-08 diagnostic. Only release aggregates, ordinals and integrity hashes."""
from collections import Counter
import hashlib
import json
from pathlib import Path
import sys

from .diagnostic_meter import RANKS
from .reconcile_live import fingerprint, lines, read, save
from .trace_costs import fixed_hits, load_rows, usage
from .usage_events import signature


def series(rows):
    return dict(full=usage(rows), first=usage(rows[:1]), ex_first=usage(rows[1:]),
                fixed=list(fixed_hits(rows, 5)))


def common_items(shapes):
    first = shapes[0]["items"]
    count = min(len(s["items"]) for s in shapes)
    for k in range(count):
        if any(s["items"][k] != first[k] for s in shapes[1:]):
            count = k
            break
    return dict(items=count, bytes=sum(item[1] for item in first[:count]))


def cache_transitions(rows, prefix, shapes=None):
    """Observed relationships only. An absent attribution field does not identify a backend."""
    assert len(rows) == len(prefix) and (shapes is None or len(shapes) == len(rows))
    groups = {}
    latest = {}
    for i, (r, meta) in enumerate(zip(rows,prefix)):
        key = meta["cohort"]
        previous = latest.get(key) if key is not None else None
        latest[key] = i
        if not i:
            continue
        retained = (prefix if shapes is None else shapes)[i]["full_previous"]
        group = ("attributed" if meta["attribution"] else "absent") + "_" + {
            True: "full", False: "changed", None: "unknown"}[retained]
        bucket = groups.setdefault(group, dict(count=0, uncached=0, prior_input_minus_three=0,
                       same_hits=0, earlier_cohort_return=0, unexplained=[]))
        bucket["count"] += 1
        bucket["uncached"] += r["input"] - r["cached"]
        if r["cached"] == rows[i-1]["input"] - 3:
            bucket["prior_input_minus_three"] += 1
        elif r["cached"] == rows[i-1]["cached"]:
            bucket["same_hits"] += 1
        elif previous is not None and previous < i-1 and r["cached"] == rows[previous]["input"] - 3:
            bucket["earlier_cohort_return"] += 1
        elif not meta["attribution"]:
            bucket["unexplained"].append(i+1)
    return groups


def inspect(rows, events, prefix, transactions, revisits, shapes=None):
    requests = events["requests"]
    assert len(rows) == len(requests) == len(prefix)
    for i, (row, r, snapshot) in enumerate(zip(rows, requests, prefix), 1):
        assert r["ordinal"] == snapshot["ordinal"] == i
        assert r["digest"] == snapshot["digest"]
        assert signature(r) == row["key"]
        assert (row["input"], row["cached"], row["output"]) == tuple(
            r["usage"][k] for k in ("input_tokens", "cached_input_tokens", "output_tokens"))
    tools = Counter(s["name"] for r in requests for s in r["selected"])
    detail = dict(selected=dict(tools), single=sum(len(r["selected"]) == 1 for r in requests),
                  multi=sum(len(r["selected"]) > 1 for r in requests),
                  reads=events["reads"], commands=events["commands"], retired=events["retired"])
    detail["delta"] = dict(Counter(r["view"]["delta_reason"] or "unknown" for r in requests))
    detail["maintenance"] = [r["ordinal"] for r in requests if r["view"]["maintenance_space"] is not None]
    detail["retirements"] = {str(r["ordinal"]): sum(v.get("operations", {}).get("retire", 0)
                             for v in r.get("results", [])) for r in requests
                             if any(v.get("operations", {}).get("retire") for v in r.get("results", []))}
    detail["rebuilds"] = {str(r["ordinal"]): r["view"]["delta_reason"] for r in requests
                          if r["view"]["delta_reason"] not in ("initial", "reuse")}
    assert tools["context_tx"] == len(transactions)
    for tx in transactions:
        record = requests[tx["ordinal"]-1]
        results = [v for v in record.get("results",[]) if v["tool"] == "context_tx"]
        assert results
        if tx["status"] == "committed" and tx["operations"].get("retire"):
            assert any(tx["reason"] in v.get("reason_hashes",[]) for v in results)
    assert tools["recall"] == len(revisits["recall"])
    assert sum(x["repeated_chars"] for x in revisits["pages"]) == (
        events["reads"]["counts"].get("retired_only_chars",0))
    detail["revisits"] = revisits
    detail["transactions"] = transactions
    detail["phases"] = {str(t["ordinal"]):t["phase"] for t in prefix if t["phase"] != "work"}
    detail["transitions"] = cache_transitions(rows, prefix, shapes)
    detail["adjacent"] = len(prefix)-1
    detail["sampled_full"] = sum(t["full_previous"] is True for t in prefix[1:])
    detail["sampled_unknown"] = sum(t["full_previous"] is None for t in prefix[1:])
    for name in ("cohort", "properties"):
        detail[name+"_changes"] = [b["ordinal"] for a,b in zip(prefix, prefix[1:]) if a[name] != b[name]]
    detail["attributed"] = sum(r["attribution"] for r in prefix)
    detail["attributed_unaligned"] = sum(r["attribution"] and row["cached"] % 128 != 0
                                         for row, r in zip(rows, prefix))
    if shapes is not None:
        assert len(shapes) == len(prefix)
        for s,t in zip(shapes,prefix):
            assert t["digest"] == s["digest"] and t["items"] == len(s["items"])
            if t["ordinal"] > 1:
                assert t["lower"] <= s["retained"] <= t["upper"]
        detail["retained_all"] = sum(s["full_previous"] is True for s in shapes)
        detail["last_changed"] = sum(s["first_changed_index"] == s["previous_count"]-1
                                     for s in shapes[1:])
        detail["other"] = [i for i,s in enumerate(shapes[1:],2) if not s["full_previous"]
                           and s["first_changed_index"] != s["previous_count"]-1]
        detail["variants"] = {k: len({json.dumps(s[k],sort_keys=True) for s in shapes})
                              for k in ("tools", "system_items", "instructions", "route")}
        detail["route_fields"] = sorted(set().union(*(s["route"] for s in shapes)))
    fixed = []
    for run in fixed_hits(rows, 5):
        a, b = run["first"]-1, run["last"]
        item = dict(first=a+1, last=b, attributed=sum(r["attribution"] for r in prefix[a:b]))
        if shapes is not None:
            item.update(common=common_items(shapes[a:b]),
                        retained_all=sum(s["full_previous"] is True for s in shapes[a:b]))
        fixed.append(item)
    detail["fixed_detail"] = fixed
    return detail


def compare(root, m, docs, ranks):
    variant = read(root/"plan.json").get("variant")
    locks = {None: (docs/"diagnostic-eaa2.lock.json", RANKS),
             "3104": (root/"diagnostic-3104.lock.json", RANKS[:3]),
             "b293": (root/"diagnostic-b293.lock.json", RANKS),
             "b293-recovery": (root/"diagnostic-b293.lock.json", (17,13)),
             "b293-parallel": (root/"diagnostic-b293.lock.json", (13,)),
             "13bb": (root/"diagnostic-13bb.lock.json", (18,))}
    lock_file, allowed = locks[variant]
    lock = read(lock_file)
    assert fingerprint(docs/"terminal-pause.json") == lock["historical_fixture_sha256"]
    assert tuple(lock["ranks"]) == allowed and tuple(ranks) == allowed[:len(ranks)]
    cp = read(docs/"terminal-pause.json")["tasks"]
    history = read(root/"historical.json")
    old = read(root/"old-events.json")
    out = {}
    for n in ranks:
        k = str(n)
        new = read(root/f"result-{n}.json")
        data = read(root/f"evidence-{n}.json")
        assert cp[k]["commit"] == lock["historical_morphz"] and new["commit"] == lock["commit"]
        assert new["events_verified"] and new["reward_valid"] and not new["missing_usage"]
        assert new["attempts"] == new["profile_match_count"] and not new["exception"]
        assert data["sha256"]["agent/instruction.md"] == cp[k]["instruction_sha256"]
        assert data["task_checksum"] == cp[k]["task_checksum"]
        entry = dict(task=new["task"])
        tests = read(root/f"ctrf-{n}.json")
        assert tests["sha"] == data["sha256"]["verifier/ctrf.json"]
        assert len(tests["names"]) == len(new["subscores"]) == new["tests"]["tests"]
        duplicates = len(tests["names"]) - len(set(tests["names"]))
        entry["repeated_test_names"] = duplicates
        if duplicates:
            assert len(set(zip(tests["names"], new["subscores"]))) == len(set(tests["names"]))
        for arm in ("codex","morphz"):
            rows = load_rows(m, cp, n, arm)
            record = history[k][arm]
            assert record["sha"] == cp[k][arm]["receipt_sha256"]
            assert record["reward"] == cp[k][arm]["reward"]
            assert record["checks"] == [cp[k][arm]["tests"][t] for t in ("passed","tests")]
            assert all(record[f] == v for f,v in series(rows).items())
            ctrf = "verifier/ctrf.json"
            path = m/"analysis"/"harbor-evidence"/"trials"/cp[k][arm]["label"]/ctrf
            assert fingerprint(path) == cp[k][arm]["files"][ctrf]
            checks = read(path)["results"]["tests"]
            names = [hashlib.sha256(t["name"].encode()).hexdigest() for t in checks]
            assert Counter(names) == Counter(tests["names"])
            if duplicates:
                # No attempt to identify same-named cases with divergent outcomes.
                assert names == tests["names"]
                assert len(set(zip(names,[t["status"] for t in checks]))) == len(set(names))
            statuses = {name:t["status"] for name,t in zip(names,checks)}
            record["subscores"] = [statuses[name] for name in tests["names"]]
            if arm == "morphz":
                record["evidence"] = inspect(rows, old[k], read(root/f"old-prefix-{n}.json"),
                                             read(root/f"old-maintenance-{n}.json"),
                                             read(root/f"old-revisits-{n}.json"))
            entry["historical_"+arm] = record
        rows = [dict(r, key=signature(r)) for r in lines(root/f"joined-{n}.jsonl")]
        assert len(rows) == new["attempts"] and all(r["http"] == 200 for r in rows)
        shapes = [s for s in lines(root/"messages.jsonl") if s["trial"] == new["trial"]]
        assert shapes[0]["tools"][0] == lock["first_request_tools_sha256"]
        live = series(rows)
        for f in ("full","first","ex_first"):
            assert all(new[f][name] == v for name,v in live[f].items())
        assert new["fixed"] == live["fixed"]
        live.update(historical=False, reward=new["reward"], checks=[new["tests"]["passed"],new["tests"]["tests"]],
                    subscores=new["subscores"], sha=data["sha256"]["receipts"],
                    tool_input_first=rows[0]["tool_input"], timings=data["timings"],
                    evidence=inspect(rows,data["events"],read(root/f"new-prefix-{n}.json"),
                                     read(root/f"new-maintenance-{n}.json"),
                                     read(root/f"new-revisits-{n}.json"),shapes))
        entry["diagnostic"] = live
        out[k] = entry
    return out


def join_actions(root, m, docs, comparison):
    """Tag phases by observed action order. The historical Codex join is an estimate."""
    data = read(root/"actions-18-base.json")
    live = list(lines(root/"joined-18.jsonl"))
    old = load_rows(m,read(docs/"terminal-pause.json")["tasks"],18,"codex")
    data["codex"]["actions"].append(dict(tool_ordinal=None, actions=["delivery_estimate"]))
    data["codex"]["caveat"] = ("59 serialized exec tool calls plus final response aligned by order only. "
        "No shared request or clock key. 14 calls have no new command or file-change item. No assumption of idle work.")
    data["morphz_caveat"] = ("Exact request identities. Read comparisons use returned nonblank lines on matching "
        "path, revision, number and text. Four unparsed pages. File aliases local to trial. No claim of avoidability.")
    data["groups"] = {}
    for arm, items, rows in (("morphz", data["morphz"], live), ("codex", data["codex"]["actions"], old)):
        assert len(items) == len(rows) == (112 if arm == "morphz" else 60)
        edits = [i for i,r in enumerate(items,1) if set(r["actions"]) & {"edit_source","patch_source"}]
        suite = next(i for i,r in enumerate(items,1) if "unittest" in r["actions"])
        groups = {}
        for i,(item,row) in enumerate(zip(items,rows),1):
            item["usage"] = usage([row])
            if arm == "morphz":
                assert Counter(row["selected"]) == item["tools"] and i == item["ordinal"]
                if not row["selected"] and i == len(rows):
                    item["actions"] = ["delivery"]
                item.update(delta=row["view"]["delta_reason"], prior_items=row["previous_count"],
                            retained=row["retained"])
            else:
                item["inferred_request"] = i
            stage = ("before_first_source_edit" if i < edits[0] else
                     "first_edit_to_last_edit" if i <= edits[-1] else "post_last_edit")
            item["stage"] = stage
            groups.setdefault(stage,[]).append(i)
            actions = set(item["actions"])
            if set(item.get("tools",{})) == {"read"} and all(
                    p.get("lines") and p["seen"] == p["lines"] for p in item["pages"]):
                groups.setdefault("pure_read_seen",[]).append(i)
            if actions and actions <= {"read","search","inventory","environment"}:
                groups.setdefault("inspection",[]).append(i)
            for action,group in (("unittest","unittest"), ("recall","recall"), ("exec_unresolved","unknown")):
                if action in actions:
                    groups.setdefault(group,[]).append(i)
            if item.get("delta") not in (None, "initial","reuse"):
                groups.setdefault("rebuild",[]).append(i)
            if item.get("command_chars",0) > 0 and item["repeated_block_chars"]*5 >= 4*item["command_chars"]:
                groups.setdefault("command_repeat80",[]).append(i)
        if arm == "morphz":
            evidence = comparison["18"]["diagnostic"]["evidence"]
            data["morphz_revisits"] = evidence["revisits"]
            assert groups["pure_read_seen"] == evidence["reads"]["all_seen"]
            groups["recall_retired"] = [r["ordinal"] for r in evidence["revisits"]["recall"]
                                        if r["verified"] and r["retired_at"] and r["retired_at"] < r["ordinal"]]
        groups["before_first_suite"] = list(range(1,suite))
        data["groups"][arm] = {k:dict(ordinals=ids, **usage([rows[i-1] for i in ids])) for k,ids in groups.items()}
        data["groups"][arm]["milestones"] = dict(first_source_edit=edits[0], first_suite=suite, last_source_edit=edits[-1])
    return data


if __name__ == "__main__":
    root, m, docs = map(Path,sys.argv[1:4])
    order = read(root/"plan.json").get("ranks",RANKS)
    ranks = list(map(int,sys.argv[4:])) or [n for n in order if (root/f"result-{n}.json").is_file()]
    assert ranks, "no completed trials"
    comparison = compare(root,m,docs,ranks)
    if 18 in ranks and (root/"actions-18-base.json").exists():
        save(root/"actions-18.json",join_actions(root,m,docs,comparison))
    save(root/"comparison.json",comparison)
