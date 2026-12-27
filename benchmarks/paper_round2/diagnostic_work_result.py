"""Join deidentified native tool receipts to confirmed model requests for two ME-08 runs."""
from collections import Counter
from pathlib import Path
import sys

from .reconcile_live import read, lines, save
from .trace_costs import usage


def summarize(rows, work):
    steps = work["requests"]
    assert len(steps)==len(rows)
    out = {"unmatched":work["unmatched_completions"],"pending":work["pending"]}
    groups = {k:[] for k in ("inspect","read_only","writes","source","test_files","failed_write",
               "suite","probe","assert","direct_test","parallel","background","unparsed_command")}
    transitions, jobs, suites, dependencies = [], [], [], []
    counts = Counter()
    for i,(step,row) in enumerate(zip(steps,rows),1):
        assert i==step["ordinal"]==row["ordinal"]
        calls = step["calls"]
        assert Counter(row["selected"])==Counter(c["tool"] for c in calls)
        selected = set(row["selected"])
        if selected and selected <= {"read","search"}:
            groups["inspect"].append(i)
        if selected == {"read"}:
            groups["read_only"].append(i)
        if len(calls)>1:
            groups["parallel"].append(i)
        flags = set()
        for c in calls:
            if c["tool"]=="exec":
                if c["pending"]:
                    jobs.append(dict(request=i, after_start=c.get("completion_after_start"),
                                     exit_code=c.get("completion_exit")))
                    flags.add("background")
                if c.get("suite_size") or "suite" in c.get("flags",[]):
                    flags.add("suite")
                    suites.append(dict(request=i, size=c["suite_size"], status=c["suite_status"],
                                       exit_code=c["exit_code"]))
                if "assertion" in c["flags"]:
                    flags.add("assert")
                if "probe" in c["flags"] and "suite" not in c["flags"]:
                    flags.add("probe")
                if selected & {"write","edit"} or c.get("after_edits") not in (None,"absent"):
                    dependencies.append(dict(ordinal=i,same_response_write=bool(selected & {"write","edit"}),
                            declared=c.get("after_edits"),skip=c.get("skip"),exit_code=c["exit_code"],
                            success=c.get("ok"),executed=c.get("executed"),pending=c.get("pending")))
                if c.get("args_incomplete",c["args_truncated"]) or not c["flags"]:
                    flags.add("unparsed_command")
            if c["tool"] not in ("edit","write"):
                continue
            counts["native_calls"] += 1
            counts["conflicts"] += int(c["conflict"])
            if not c["ok"]:
                flags.add("failed_write")
                continue
            if c.get("dry_run"):
                counts["dry_run"] += 1
                continue
            counts["ok"] += 1
            counts["preview_truncated"] += int(c["args_truncated"])
            counts["args_truncated"] += int(c.get("args_incomplete",c["args_truncated"]))
            files = c.get("files",[])
            if files:
                flags.add("writes")
            else:
                counts["unparsed_success"] += 1
            for f in files:
                counts["file_receipts"] += 1
                counts[f["op"]] += 1
                flags.add("test_files" if f["test"] else "source")
            for r in c["expected"]:
                counts["expected_visible"] += 1
                if r["same_path_last"]:
                    counts["linked_to_"+r["same_path_last"][1]] += 1
                else:
                    counts["prior_unknown"] += 1
        for k in flags:
            groups[k].append(i)
    for i in groups["writes"]:
        test = next((j for j in groups["suite"] if j>i),None)
        if test==i+1:
            groups["direct_test"].append(i)
        transitions.append(dict(write=i,next_suite=test,intervening=None if test is None else test-i-1))
    out.update(cas=dict(counts),dependencies=dependencies,jobs=jobs,suites=suites,transitions=transitions,
               groups={k:dict(ordinals=ids,**usage([rows[j-1]for j in ids])) for k,ids in groups.items()})
    return out


if __name__ == "__main__":
    prev,root = map(Path,sys.argv[1:3])
    for n in map(int,sys.argv[3:]):
        result = {}
        for label,run in (("new",root),("previous",prev)):
            rows = list(lines(run/f"joined-{n}.jsonl"))
            result[label]=summarize(rows,read(root/f"work-{label}-{n}.json"))
        save(root/f"work-comparison-{n}.json",result)
