"""Reconcile a finished single-arm diagnosis to original task hashes and two usage sources."""
import json
from pathlib import Path
import sys
from .diagnostic_meter import RANKS
from .reconcile_live import lines, read, save
from .trace_costs import fixed_hits, usage


def totals(rows):
    detail = usage(rows)
    detail["reasoning"] = sum(r["reasoning"] for r in rows) if all(
        r.get("reasoning") is not None for r in rows) else None
    return detail


def verify(root, docs, n):
    assert n in RANKS
    data = read(root / f"evidence-{n}.json")
    plan = read(root/"plan.json")
    tag = f"d-{n}-morphz"
    if plan.get("variant") in ("b293","b293-recovery","b293-parallel"):
        assert plan["commit"]=="b293de2176c2eef68254dbe439aee8ef8bf1037a"
        prefix = "r293" if plan["variant"]=="b293" else "r293b"
        assert plan["transport"]=="unmodified" and plan["labels"]==prefix and "arm" not in plan
        assert n in plan["ranks"] and (prefix=="r293" or n in (17,13))
        tag = f"{prefix}-{n}-morphz"
    arm = plan.get("arm")
    if arm is not None:
        assert arm in ("B","C") and n==18 and plan["phase"]=="transport-only"
    old = read(docs/"terminal-pause.json")["tasks"][str(n)]
    assert data["trial_name"] == tag
    assert data["task_checksum"] == old["task_checksum"]
    assert data["sha256"]["agent/instruction.md"] == old["instruction_sha256"]
    assert data["setup_rc"] == 0 and plan["commit"] in data["version"]
    wire = [r for r in lines(root/"wire.jsonl") if r["trial"] == tag]
    starts = [r for r in wire if r["phase"] == "start"]
    ends = {r["request"]:r for r in wire if r["phase"] == "end"}
    shape = [r for r in lines(root/"messages.jsonl") if r["trial"] == tag]
    assert len(starts) == len(ends) == len(shape) == len(data["receipts"]) > 0
    assert len(wire) == 2*len(starts) and shape[0]["expected_profile"]
    records = []
    measurements = ("input", "cached", "output", "reasoning")
    for j, (r, req, meta) in enumerate(zip(data["receipts"], starts, shape), 1):
        w = ends[req["request"]]
        assert req["digest"] == meta["digest"] == w["digest"]
        if arm is None:
            assert r["sha"] == w["digest"]
            assert not {"runtime_digest","native18"}.intersection(req.keys() | w.keys())
        else:
            assert r["sha"] == req["runtime_digest"] == w["runtime_digest"]
            assert req["native18"]["arm"] == w["native18"]["arm"] == arm
            if w["native18"]["mode"] != "native":
                assert w["digest"] == r["sha"]
        assert r["status"] == w["http"] and r["tool_count"] == meta["tool_count"]
        assert all(r[k] == w.get(k) for k in measurements)
        assert r["model"] == w.get("model") and r["effort"] == plan["effort"]
        records.append(dict(ordinal=j, http=r["status"], digest=r["sha"],
                      started=req["started"], tool_input=r["tool_input"],
                      **{k:r[k] for k in measurements}, tool_count=r["tool_count"],
                      retained=meta["retained"], previous_count=meta["previous_count"],
                      full_previous=meta["full_previous"], changed_at=meta["first_changed_index"]))
        if arm is not None:
            records[-1].update(outbound_digest=w["digest"],native18=w["native18"])
    complete = [r for r in records if all(r.get(k) is not None for k in measurements[:3])]
    info = dict(rank=n, task=old["task"], trial=tag, commit=plan["commit"], historical=False,
                attempts=len(records), missing_usage=len(records)-len(complete),
                reward=data["reward"], reward_valid=data["reward_valid"], exception=data["error"],
                agent_rc=data["agent_rc"], tests=data["tests"], subscores=data["subscores"],
                first=totals(complete[:1]) if records[0] in complete else None, full=totals(complete),
                ex_first=totals([r for r in complete if r["ordinal"]>1]),
                tools=shape[0]["known_tools"], profile_match_count=sum(r["expected_profile"] for r in shape),
                retained_all=sum(r["full_previous"] is True for r in records),
                adjacent=len(records)-1, events_verified=False)
    if arm is not None:
        info["arm"] = arm
    if len(complete)==len(records):
        assert all(w.get("model")==plan["model"] and w.get("effort")==plan["effort"] for w in ends.values())
        for kind, field in (("input","n_input_tokens"),("cached","n_cache_tokens"),("output","n_output_tokens")):
            assert info["full"][kind] == data["tokens"][field]
        info["fixed"] = list(fixed_hits(complete, 5))
    if data.get("events"):
        events = data["events"]
        info.update(reads=events["reads"], commands=events["commands"], retired=events["retired"])
        assert len(events["requests"]) == len(records)
        for r,u in zip(records,events["requests"]):
            assert r["digest"] == u["digest"] and r["ordinal"] == u["ordinal"]
            assert all(r[k] == u["usage"][v] for k,v in (("input","input_tokens"),
                       ("cached","cached_input_tokens"),("output","output_tokens")))
            r.update(view=u["view"], selected=[s["name"] for s in u["selected"]])
        info["events_verified"] = True
    save(root/f"joined-{n}.jsonl", records, jsonl=True)
    return info


if __name__ == "__main__":
    root, docs = map(Path, sys.argv[1:3])
    rank = int(sys.argv[3])
    result = verify(root, docs, rank)
    save(root/f"result-{rank}.json", result)
    print(json.dumps({k:v for k,v in result.items() if k not in ("tools","subscores","commands","fixed","reads")}))
