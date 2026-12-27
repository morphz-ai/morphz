"""Verify original, post-adapter and provider records. Output aggregates only.

python3 compare18.py A B C [terminal-pause.json harbor-evidence]
Uses the observer's exact-version matching. No inference or fixture access.
"""
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import sys

from native18 import PROFILE

TAG = "d-18-morphz"
COMMIT = "13bb9154d72296617edb3a6f95dcc7e8d9ba53b4"
BIN = "5e177889288ea8cc74999f079367a05f780a9187810534588c1bebd5297dc3ea"


def read(path):
    return json.loads(path.read_bytes())


def lines(path):
    with path.open() as f:
        for line in f:
            yield json.loads(line)


def totals(rows):
    i, h, o, r = (sum(x[k] for x in rows) for k in ("input","cached","output","reasoning"))
    return dict(count=len(rows), input=i, cached=h, misses=i-h, output=o, reasoning=r,
                hit_pct=round(100*h/i, 4) if i else None, weighted=(20*(i-h)+h+100*o)/20)


def verify(arm, root):
    plan = read(root/"plan.json")
    assert plan.get("arm", "A") == arm and not plan["prewarm"] and plan["ranks"] == [18]
    assert plan["commit"] == COMMIT and plan["jobs"][0]["task"] == "vllm-deepseek-streaming"
    assert (root/"bin.sha256").read_text().split()[0] == BIN
    assert (plan["model"], plan["effort"], plan["window"]) == ("gpt-6.3-astra", "high", 262144)
    if arm == "B" and (root/"interrupted-evidence-18.json").exists():
        return truncated_b(root, plan)
    e = read(root/"evidence-18.json")
    assert e["trial_name"] == TAG and e["setup_rc"] == 0 and COMMIT in e["version"]
    ev = e["events"]
    items = list(lines(root/"messages.jsonl"))
    wire = list(lines(root/"wire.jsonl"))
    starts = [r for r in wire if r["phase"] == "start"]
    by_id = {r["request"]:r for r in wire if r["phase"] == "end"}
    assert len(wire) == len(starts)*2 and len(starts)==len({s["request"] for s in starts})
    assert len(starts) == len(ev["requests"]) == len(e["receipts"]) == len(items) == len(by_id) > 0
    rows, modes, counts, contexts, tools = [], Counter(), Counter(), Counter(), Counter()
    seeds, txs, edits, failures = [], [], [], []
    only_read, native_resets = [], []
    paired = read(root/"continuation-counts.json")
    assert paired["adjacent"] == len(starts)-1 and paired["previous_response_id_present"] == 0
    for j, (s, meta, rc, act) in enumerate(zip(starts,items,e["receipts"],ev["requests"]),1):
        r = by_id[s["request"]]
        assert s["ordinal"] == r["ordinal"] == act["ordinal"] == j
        assert s["trial"] == r["trial"] == meta["trial"] == TAG
        assert s["digest"] == r["digest"] == meta["digest"]
        assert s.get("runtime_digest",s["digest"]) == r.get("runtime_digest",r["digest"]) == rc["sha"] == act["digest"]
        assert r["http"] == rc["status"] == 200 and r["status"] == "completed"
        assert r["model"] == rc["model"] == plan["model"] and r["effort"] == rc["effort"] == plan["effort"]
        assert meta["tools"][0] == PROFILE and meta["expected_profile"]
        for key, field in [("input","input_tokens"), ("cached","cached_input_tokens"),
                           ("output","output_tokens"), ("reasoning","reasoning_tokens")]:
            assert isinstance(r[key],int) and r[key] == rc[key] == act["usage"][field]
        assert 0 <= r["cached"] <= r["input"] and 0 <= r["reasoning"] <= r["output"]
        if j > 1 and act["view"]["new_seed"]:
            seeds.append([j,act["view"]["delta_reason"]])
        names = {v["name"] for v in act["selected"]}
        tools.update(v["name"] for v in act["selected"])
        if names == {"read"}:
            only_read.append(j)
        if "context_tx" in names:
            txs.append(j)
        if names & {"edit","write"}:
            edits.append(j)
        if act["view"]["retry"]:
            failures.append(j)
        t = Counter(i[2] for i in meta["items"])
        if arm == "A":
            assert not (t["reasoning"] or t["function_call"] or t["function_call_output"])
            assert "previous_response_id" not in meta["route"]
        else:
            a = r["native18"]
            assert a["complete"] and a["arm"] == arm and a["items"] == len(meta["items"])
            modes[a["mode"]] += 1
            contexts[str(a["context"])] += 1
            assert t["function_call"] == t["function_call_output"]
            if a["mode"] == "native":
                p = rows[-1]["native18"]
                assert meta["full_previous"] and p["returned_calls"] == a["added_calls"] > 0
                assert (a["added_encrypted"] == (p["returned_encrypted"] if arm=="C" else 0))
                assert a["carried_encrypted"] == p["carried_encrypted"] + a["added_encrypted"]
                assert t["reasoning"] >= a["carried_encrypted"]
                if arm == "B":
                    assert t["reasoning"] == 0
                counts["eligible_with_encrypted"] += int(p["returned_encrypted"]>0)
                counts["replayed_with_encrypted"] += int(a["added_encrypted"]>0)
                counts["steps_with_encrypted"] += int(a["carried_encrypted"]>0)
                counts["paired_calls"] += a["added_calls"]
                counts["new_encrypted_items"] += a["added_encrypted"]
            else:
                assert r["digest"] == r["runtime_digest"] and not (t["reasoning"] or t["function_call"])
                if j > 1:
                    native_resets.append([j, a["mode"], r["input"] - r["cached"]])
        rows.append(r)
    full = totals(rows)
    assert [full[k] for k in ("input","cached","output")] == [
        e["tokens"][k] for k in ("n_input_tokens","n_cache_tokens","n_output_tokens")]
    reads = ev["reads"]
    repeat = set(reads["all_seen"])
    retired = set(reads["retired_only"])
    assert retired <= repeat and not repeat.intersection(reads["unknown_pages"])
    first_reset = seeds[0][0] if seeds else len(rows)+1
    first_tx = txs[0] if txs else len(rows)+1
    before = {i for i in repeat if i < min(first_reset, first_tx)}
    has_encrypted = sum(rows[i-1].get("native18",{}).get("carried_encrypted",0)>0 for i in repeat)
    assert repeat <= set(only_read)
    work = read(root/"work-comparison-18.json")["new"]
    assert not work["unmatched"] and not work["pending"]
    assert paired["function_call"] == paired["function_call_output"] == modes["native"]
    assert paired["reasoning"] == counts["steps_with_encrypted"]
    result = dict(passed=e["tests"]["passed"], total=e["tests"]["tests"], subscores=e["subscores"],
                  reward=e["reward"], reward_valid=e["reward_valid"], exception=e["error"], rc=e["agent_rc"],
                  full=full, ex_first=totals(rows[1:]), repeated=totals([rows[i-1] for i in sorted(repeat)]),
                  repeated_before_first_tx_or_reset=len(before), repeated_retired_only=len(retired),
                  repeat_with_encrypted=has_encrypted, read_counts=reads["counts"],
                  unknown_pages=len(reads["unknown_pages"]), exec80=len(ev["commands"]["seen80"]),
                  read_only_rounds=len(only_read), repeat_indices=sorted(repeat),
                  before_reset_indices=sorted(before), resets=native_resets,
                  first_suite=work["suites"][0]["request"] if work["suites"] else None,
                  dependencies=len(work["dependencies"]), upstream=paired,
                  tool_counts=dict(tools), first_edit=edits[0] if edits else None,
                  seeds=seeds, tx_requests=txs, retries=failures,
                  full_previous=sum(m["full_previous"] is True for m in items), zero=sum(r["cached"]==0 for r in rows),
                  modes=dict(modes), context=dict(contexts), continuation=dict(counts))
    result["actions"] = dict(Counter(category(req,repeat) for req in ev["requests"]))
    result["first56"] = totals(rows[:56])
    result["after56"] = totals(rows[56:])
    result["first45"] = totals(rows[:45])
    result["first45"]["repeat"] = sum(i <= 45 for i in repeat)
    tc = read(root/"ctrf-18.json")
    assert tc["sha"] == e["sha256"]["verifier/ctrf.json"]
    assert len(tc["names"]) == len(set(tc["names"])) == len(e["subscores"]) == e["tests"]["tests"]
    by_name = dict(zip(tc["names"],e["subscores"]))
    frozen = {k:v for k,v in plan.items() if k not in ("arm","phase")}
    return (frozen, e["sha256"]["agent/instruction.md"], e["task_checksum"]), by_name, result


def truncated_b(root, plan):
    e = read(root/"interrupted-evidence-18.json")
    requests = e["events"]["requests"]
    paid = [r for r in e["attempts"] if r["usage"]]
    rows = [r for r in lines(root/"wire.jsonl") if r["phase"] == "end"]
    messages = list(lines(root/"messages.jsonl"))
    assert len(requests) == len(paid) == len(rows) == len(messages) > 0
    for j,(act,rc,r,meta) in enumerate(zip(requests,paid,rows,messages),1):
        assert act["ordinal"] == r["ordinal"] == j and r["trial"] == TAG
        assert act["digest"] == rc["sha"] == r["runtime_digest"] and meta["digest"] == r["digest"]
        assert rc["status"] == r["http"] == 200 and r["status"] == "completed"
        assert r["model"] == plan["model"] and r["effort"] == plan["effort"]
        assert meta["tools"][0] == PROFILE and meta["expected_profile"]
        treatment = r["native18"]
        assert treatment["arm"] == "B" and treatment["complete"] and not treatment["carried_encrypted"]
        counts = Counter(i[2] for i in meta["items"])
        assert not counts["reasoning"] and counts["function_call"] == counts["function_call_output"]
        if treatment["mode"] == "native":
            assert meta["full_previous"] and treatment["added_calls"] == rows[j-2]["native18"]["returned_calls"] > 0
        for k, field in zip(("input","cached","output","reasoning"),
                            ("input_tokens","cached_input_tokens","output_tokens","reasoning_tokens")):
            assert r[k] == rc[k] == act["usage"][field]
    result = dict(truncated=True, observed=totals(rows), first56=totals(rows[:56]),
                  attempts_without_usage=len(e["attempts"])-len(rows),
                  all_seen=len(e["events"]["reads"]["all_seen"]), upstream=e["continuation"],
                  modes=dict(Counter(r["native18"]["mode"] for r in rows)))
    frozen = {k:v for k,v in plan.items() if k not in ("arm","phase")}
    return (frozen, e["files"]["agent/instruction.md"], None), None, result


def category(req, repeated):
    names = {c["name"] for c in req["selected"]}
    if names == {"read"}:
        return "all_seen" if req["ordinal"] in repeated else "other_read"
    for label, subset in [("write_or_edit", {"write","edit"}),
                          ("maintenance_or_recall", {"context_tx","recall"}),
                          ("exec", {"exec"}), ("search", {"search"})]:
        if names & subset:
            return label
    return "other"


def historical(index, archive, frozen):
    manifest = read(index)
    entry = manifest["tasks"]["18"]
    arm = entry["codex"]
    assert entry["instruction_sha256"] == frozen[1] and entry["task_checksum"] == frozen[2]
    assert arm["valid"] and arm["returned_model_and_effort"]
    assert (manifest["model"],manifest["effort"]) == (frozen[0]["model"],frozen[0]["effort"])
    tag = arm["label"]
    receipts = archive/"receipts"/(tag+".jsonl")
    checks = archive/"trials"/tag/"verifier/ctrf.json"
    assert sha256(receipts.read_bytes()).hexdigest() == arm["receipt_sha256"]
    assert sha256(checks.read_bytes()).hexdigest() == arm["files"]["verifier/ctrf.json"]
    cases = read(checks)["results"]["tests"]
    by_name = {sha256(x["name"].encode()).hexdigest(): x["status"] for x in cases}
    assert len(by_name) == len(cases) == arm["tests"]["tests"]
    rows = []
    for r in sorted(lines(receipts),key=lambda v:v["t"]):
        assert r["status"] == 200 and r["model"] == r["returned"] == manifest["model"]
        assert r["effort"] == manifest["effort"]
        u = r["usage"]
        rows.append(dict(input=u["input_tokens"],cached=u["input_tokens_details"]["cached_tokens"],
                         output=u["output_tokens"],reasoning=u["output_tokens_details"]["reasoning_tokens"]))
    full = totals(rows)
    assert full["count"] == arm["usage"]["requests"]
    assert all(full[k] == arm["usage"][k] for k in ["input","cached","output","reasoning","weighted"])
    return by_name, dict(version=manifest["codex"], full=full, ex_first=totals(rows[1:]),
                         passed=arm["tests"]["passed"], total=len(cases), reward=arm["reward"])


if __name__ == "__main__":
    if not __debug__ or len(sys.argv) not in (4,6):
        raise SystemExit("Run without -O. Arguments: A B C [terminal-pause.json harbor-evidence]")
    inputs, tests, results = zip(*(verify(arm, Path(path)) for arm, path in zip("ABC",sys.argv[1:4])))
    assert inputs[0] == inputs[2] and inputs[0][:2] == inputs[1][:2]
    if tests[1] is not None:
        assert inputs[0] == inputs[1]
    report = dict(zip("ABC",results))
    if len(sys.argv)==6:
        cases, report["Codex"] = historical(Path(sys.argv[4]),Path(sys.argv[5]),inputs[0])
        tests += (cases,)
    report["checks_compared"] = [arm for arm,test in zip(("A","B","C","Codex"),tests) if test is not None]
    report["same_check_results"] = all(t==tests[0] for t in tests if t is not None)
    print(json.dumps(report,indent=2,ensure_ascii=False))
