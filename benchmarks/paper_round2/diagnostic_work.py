"""Per-step task and version evidence, read-only from finished Morphz 11/18 archives."""
from bisect import bisect_right
from collections import defaultdict
from contextlib import closing
from datetime import datetime
import json
from pathlib import Path
import re
import sqlite3
import sys

from .tool_inventory import indexed
from .usage_events import signature


def parsed(text):
    try:
        d = json.loads(text)
    except ValueError:
        return {}
    return d if isinstance(d,dict) else {}


def execution(args, output):
    command = parsed(args).get("command","")
    tags = {
        "suite": r"\bpython[.0-9]*\s+-m\s+(unittest|pytest)\b|(?:^|[;&|]\s*)pytest\s",
        "assertion": r"\bassert\s|\bassert\(",
        "compile": r"\b(?:compileall|py_compile)\b",
        "quality": r"\b(?:ruff|mypy|flake8)\b",
        "probe": r"\bpython[.0-9]*\s+(?:-|/)",
        "inspect": r"\b(?:rg|grep|sed|cat|ls|find|head|tail|git diff|git status|wc|pwd)\b",
        "possible_write": r"\b(?:write_text|write_bytes|apply_patch|sed -i|mkdir|cp|mv|tee)\b|cat\s*>>?",
    }
    flags = [k for k,p in tags.items() if re.search(p,command)]
    text = str(output.get("output",""))
    cases = re.search(r"Ran (\d+) tests? in ",text)
    status = "ok" if re.search("^OK",text,re.M) else "failed" if re.search("^FAILED",text,re.M) else None
    return dict(flags=flags, exit_code=output.get("exit_code"),
                pending=output.get("task_status")=="running" and output.get("completion_pending") is True,
                suite_size=int(cases[1]) if cases else None,suite_status=status if cases else None)


def receipts(tool,text):
    if tool=="read":
        m = re.match(r"\[path=(.*), bytes=\d+, sha256=([a-f0-9]{64})\]",text)
        return [(m[1],m[2],"read")] if m else []
    if tool not in ("edit","write"):
        return []
    m = re.match(r"File (?:edit|write) succeeded: (?:operation=([a-z_]+) )?path=(.*?) "
                 r"(?:replacements=\d+ )?bytes=\d+ sha256=([0-9a-f]{64})",text)
    if m:
        return [(m[2],m[3],m[1] or "edit")]
    out = parsed(text)
    if out.get("dry_run") is False:
        return [(f["path"],f.get("sha256"),f["op"]) for f in out.get("files",[])]
    return []


def barrier(args, text):
    obj = parsed(args)
    flag = "absent"
    if "after_edits" in obj:
        flag = obj["after_edits"] if type(obj["after_edits"]) is bool else "invalid"
    for fragment, reason in (("after_edits requires an edit", "no_write"),
                             ("Missing action group", "missing_group"),
                             ("edit or write did not succeed", "write_unconfirmed"),
                             ("An edit was a dry run", "preview"),
                             ("after_edits must be a boolean", "invalid_flag")):
        if fragment in text:
            return flag, reason
    return flag, None


def analyze(db, rows):
    starts = [r["t"] for r in rows]
    wire = {signature(dict(digest=r["sha"])):i for i,r in enumerate(rows,1)}
    fields = "json_extract(payload,'$.model_attempt_id'),json_extract(payload,'$.cache_wire.request')"
    attempts = {a:wire[k] for a,k in indexed(db,"runtime/model_usage",fields)}
    assert len(rows)==len(attempts)
    original = {}
    fields = "json_extract(payload,'$.model_attempt_id'),json_extract(payload,'$.tool_calls')"
    for model_attempt, calls in indexed(db,"chat/assistant_call",fields):
        for c in json.loads(calls or "[]"):
            key = model_attempt,c["id"]
            assert key not in original
            original[key] = c["function"]
    selected = {}
    for p, in indexed(db,"runtime/tool_calls_selected","payload"):
        u = json.loads(p)
        for c in u["calls"]:
            selected[u["model_attempt_id"],c["id"]] = c
    report = [dict(ordinal=i,calls=[]) for i in range(1,len(rows)+1)]
    by_hash = defaultdict(list)
    pending = {}
    unknown = 0
    aliases = {}
    for stamp,p in indexed(db,"chat/tool_output","timestamp,payload"):
        u = json.loads(p)
        if not u.get("model_attempt_id"):
            key = u.get("task_id")
            if key in pending:
                t = datetime.fromisoformat(stamp.replace("Z","+00:00")).timestamp()
                pending.pop(key).update(completion_after_start=bisect_right(starts,t),
                                        completion_exit=u.get("exit_code"))
            else:
                unknown += 1
            continue
        i = attempts[u["model_attempt_id"]]
        key = (u["model_attempt_id"],u["tool_call_id"])
        call = selected.pop(key)
        raw = original.pop(key,None)
        tool, args, text = call["name"],call["arguments"],u["text"]
        item = dict(tool=tool,ok=u["tool_status"]=="success",args_truncated=call["truncated"])
        item["original_arguments"] = raw is not None
        if raw is not None:
            assert raw["name"] == tool
            if not call["truncated"]:
                item["preview_matches"] = parsed(raw["arguments"]) == parsed(args)
            args = raw["arguments"]
        item["args_incomplete"] = bool(call["truncated"] and raw is None)
        report[i-1]["calls"].append(item)
        if tool=="exec":
            output = parsed(text)
            item.update(execution(args,output))
            flag, skipped = barrier(args,text)
            item["after_edits"] = flag if not item["args_incomplete"] else "unknown"
            item["skip"] = skipped if not item["ok"] or u.get("executed") is False else None
            item["executed"] = u.get("executed")
            if item["pending"]:
                pending[output["task_id"]] = item
        results = receipts(tool,text) if item["ok"] else []
        if tool in ("edit","write"):
            item["conflict"] = "version conflict" in text.lower() and not item["ok"]
            item["dry_run"] = parsed(text).get("dry_run")
            item["expected"] = []
            for h in re.findall(r'(?<!\\)"expected_sha256"\s*:\s*"([0-9a-f]{64})"',args):
                prior = [(j,k,path) for j,k,path in by_hash[h] if j<i]
                same = [(j,k) for j,k,path in prior if any(path==r[0] for r in results)]
                item["expected"].append(dict(any_prior=bool(prior),same_path_last=same[-1] if same else None))
        for path,h,op in results:
            if op not in ("read","edit","update","create","delete","rename","overwrite","write"):
                op="other"
            item.setdefault("files",[]).append(dict(file=aliases.setdefault(path,len(aliases)+1),op=op,
                    test=bool(re.search(r"(?:^|/)(?:tests?|test_[^/]+|[^/]+_test\.py)(?:/|$)",path))))
            if h:
                by_hash[h].append((i,tool,path))
    assert not selected and not original
    return dict(requests=report,unmatched_completions=unknown,pending=len(pending))


def audit(root,n):
    assert n in (11,18,13)
    tag = f"d-{n}-morphz"
    trial = root/"trials"/tag
    assert (trial/"result.json").exists()
    with (root/"receipts"/(tag+".jsonl")).open() as src:
        rows = sorted(map(json.loads,src),key=lambda r:r["t"])
    with closing(sqlite3.connect((trial/"agent/morphz.db").resolve().as_uri()+"?mode=ro",uri=True)) as db:
        return analyze(db,rows)


if __name__ == "__main__":
    base = Path("../diag-eaa2-VBaVFazS") if len(sys.argv)==3 and sys.argv[2]=="previous" else Path(".")
    print(json.dumps(audit(base,int(sys.argv[1])),separators=(",",":")))
