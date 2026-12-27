"""Read-only audit of the two rank-18 traces. Emit labels and lengths only."""
from collections import defaultdict
from contextlib import closing
import hashlib
import json
from pathlib import Path
import re
import sqlite3

from .trace_overlap import blocks, outputs, read_lines

# One-based action annotations from the frozen traces. Distinguish author tests from verifier.
CX = {
    1:"inventory search",2:"inventory read",3:"environment read search",4:"read search",
    5:"read search",6:"environment read search",7:"read search",8:"probe search read",
    10:"read search",12:"read search",13:"read search",14:"write_tests unittest",
    16:"read search",17:"edit_source",18:"read search",19:"patch_source",20:"read",
    21:"edit_source unittest",23:"edit_source environment",24:"read search",
    25:"edit_source unittest diff",26:"read search",28:"read search",29:"read search environment",
    31:"read search",32:"read search",33:"read",34:"edit_source",36:"read search",
    37:"write_tests unittest",39:"format_check diff",40:"probe assert",42:"read",
    43:"read search",44:"edit_source",45:"edit_tests format unittest",47:"read",
    48:"edit_source probe",49:"read",51:"read search check",52:"edit_source probe",
    54:"read search",55:"edit_source edit_tests format unittest compile",56:"read",58:"probe check",
}
MZ = {
    1:"inventory",4:"environment",8:"probe",22:"probe",24:"environment",28:"probe",39:"probe assert",
    41:"import_check",49:"probe",50:"inspect",52:"probe",53:"inspect",57:"unittest",
    62:"unittest",70:"probe",72:"unittest",76:"unittest compile",77:"compile",78:"probe",
    82:"unittest",83:"probe",85:"unittest compile",86:"probe",89:"inspect",106:"unittest compile",
    109:"probe assert",111:"unittest compile",
}
EDITS = {i:"edit_source" for i in (27,32,36,38,43,46,51,75,84,104,110)}
EDITS.update({56:"write_tests",105:"edit_source edit_tests"})


def tests(text):
    match = re.search(r"Ran (\d+) tests? in ",text)
    if not match:
        return None
    status = "ok" if re.search("^OK",text,re.M) else "failed" if re.search("^FAILED",text,re.M) else "unknown"
    return dict(count=int(match[1]),status=status)


def codex(file):
    outer = None
    started = {}
    records, commands, messages = [], [], []
    with file.open() as source:
        for entry in map(json.loads, source):
            item = entry.get("item",{})
            kind = item.get("type")
            if entry["type"] == "item.started" and kind == "tool_call":
                assert outer is None and item["tool"] == "exec"
                outer = item["id"]
                records.append(dict(tool_ordinal=len(records)+1, actions=["exec_unresolved"]))
            elif entry["type"] == "item.completed" and kind == "tool_call":
                assert outer == item["id"]
                outer = None
            elif entry["type"] == "item.started" and kind in ("command_execution","file_change"):
                assert outer is not None
                started[item["id"]] = len(records)
            elif entry["type"] == "item.completed" and kind in ("command_execution","file_change"):
                i = started.pop(item["id"])
                row = records[i-1]
                assert row["actions"] == ["exec_unresolved"]
                row.update(actions=CX[i].split(), completed_by_tool_ordinal=len(records))
                if kind == "command_execution":
                    output = item["aggregated_output"]
                    commands.append((i,output))
                    row.update(exit_code=item["exit_code"], tests=tests(output))
                else:
                    row["file_change"] = len(item["changes"])
            elif kind == "agent_message" and entry["type"] == "item.completed":
                messages.append(len(records))
    assert not started and outer is None and len(records)==59 and len(commands)==44
    assert {t["tool_ordinal"] for t in records if "exec_unresolved" not in t["actions"]} == set(CX)
    for i,chars,seen,_ in blocks(sorted(commands),{}):
        records[i-1].update(command_chars=chars, repeated_block_chars=seen)
    return dict(log_sha256=hashlib.sha256(file.read_bytes()).hexdigest(), after_tools=messages, actions=records)


def morphz(db, receipts):
    tools, retired = outputs(db,receipts)
    rows = [dict(ordinal=i,tools={},actions=[],pages=[]) for i in range(1,len(receipts)+1)]
    history = defaultdict(list)
    files = {}
    for i,tool,event,text in tools:
        row = rows[i-1]
        row["tools"][tool] = row["tools"].get(tool,0)+1
        if tool == "exec":
            row["actions"].extend(MZ[i].split())
            row["tests"] = tests(text)
        elif tool in ("edit","write"):
            row["actions"].extend(EDITS[i].split())
        elif tool not in row["actions"]:
            row["actions"].append(tool)
        if tool != "read":
            continue
        try:
            keys = read_lines(text)
        except ValueError:
            row["pages"].append(dict(unknown=True))
            continue
        old = set()
        seen = size = expired = 0
        for k in keys:
            sources = [(j,e) for j,e in history[k] if j<i]
            if sources:
                old.update(j for j,e in sources)
                seen += 1
                size += len(k[-1])
                if all(retired.get(e,float("inf")) < i for j,e in sources):
                    expired += len(k[-1])
            history[k].append((i,event))
        rev = files.setdefault(keys[0][:2],len(files)+1) if keys else None
        row["pages"].append(dict(revision=rev, lines=len(keys), seen=seen, seen_chars=size,
                                  retired_only_chars=expired, prior=sorted(old)))
    assert {r["ordinal"] for r in rows if "exec" in r["tools"]} == set(MZ)
    assert {r["ordinal"] for r in rows if set(r["tools"]) & {"edit","write"}} == set(EDITS)
    return rows


if __name__ == "__main__":
    trial = Path("trials/d-18-morphz")
    assert (trial/"result.json").is_file()
    with Path("receipts/d-18-morphz.jsonl").open() as f:
        rows = sorted(map(json.loads,f),key=lambda r:r["t"])
    with closing(sqlite3.connect((trial/"agent/morphz.db").resolve().as_uri()+"?mode=ro",uri=True)) as db:
        live = morphz(db,rows)
    old = codex(Path("../run-b613/trials/p1-18-codex/agent/codex.jsonl"))
    print(json.dumps(dict(morphz=live,codex=old),separators=(",",":")))
