"""Offline reconstruction of the two code-reading audits from a paused private node.

Run in the directory containing trials/ and receipts/. Emits only counts and
one-based request ordinals. Never runs commands found in the evidence.
"""
from collections import Counter, defaultdict
from contextlib import closing
from itertools import groupby
import json
from pathlib import Path
import re
import sqlite3

from .tool_inventory import indexed
from .usage_events import signature


def outputs(db, receipts):
    wire = {signature({"digest": r["sha"]}): i for i, r in enumerate(receipts, 1)}
    attempts = {}
    for (payload,) in indexed(db, "runtime/model_usage", "payload"):
        usage = json.loads(payload)
        attempts[usage["model_attempt_id"]] = wire[usage["cache_wire"]["request"]]
    if sorted(attempts.values()) != list(range(1, len(receipts)+1)):
        raise ValueError("incomplete or ambiguous request join")
    selected = {}
    for (payload,) in indexed(db, "runtime/tool_calls_selected", "payload"):
        selection = json.loads(payload)
        for call in selection["calls"]:
            key = (selection["model_attempt_id"], call["id"])
            if key in selected:
                raise ValueError("duplicate tool identity")
            selected[key] = call["name"]
    rows, retired = [], {}
    for event, payload in indexed(db, "chat/tool_output", "id, payload"):
        result = json.loads(payload)
        if not result.get("model_attempt_id"):  # separate background completion
            continue
        attempt = result["model_attempt_id"]
        tool = selected.pop((attempt, result["tool_call_id"]))
        i, text = attempts[attempt], result["text"]
        if tool == "context_tx" and result["tool_status"] == "success":
            for change in json.loads(text)["changes"]:
                if change["operation"] == "retire":
                    retired.setdefault(change["target"], i)
        if tool == "exec":
            try:
                obj = json.loads(text)
            except ValueError:
                obj = None
            if isinstance(obj, dict) and "output" in obj:
                text = str(obj["output"])
        rows.append((i, tool, event, text))
    if selected:
        raise ValueError("missing tool outputs")
    return sorted(rows, key=lambda x: x[0]), retired


def blocks(rows, retired, *, by_event=False):
    """Match exact sequences in recorded output, not inferred file identities."""
    history = defaultdict(dict)
    for row in rows:
        if by_event:
            i, event, text = row
        else:
            i, text = row
            event = i
        if text.startswith("[path=") and "[offset=" in text:
            text = text.split("\n", 2)[2]
        cleaned = (re.sub(r"^\s*\d+ \| ", "", line) for line in text.splitlines()
                   if not line.startswith(("[lines=", "[query=")))
        body = [line for line in cleaned if line.strip()]
        old, kept = set(), set()
        for j in range(len(body)-4):
            key = tuple(body[j:j+5])
            if sum(map(len, key)) < 120:
                continue
            for (previous, _), expiry in history[key].items():
                if previous < i:
                    old.update(range(j, j+5))
                    if expiry >= i:
                        kept.update(range(j, j+5))
            history[key][i, event] = retired.get(event, float("inf"))
        yield (i, sum(map(len, body)), sum(len(body[j]) for j in old),
               sum(len(body[j]) for j in old-kept))


def read_lines(text):
    """Use actual returned lines, including partial pages, never requested bounds."""
    head, page, body = text.split("\n", 2)
    match = re.fullmatch(r"\[path=(.*), bytes=\d+, sha256=([0-9a-f]{64})\]", head)
    if not match or not page.startswith("[offset=0,"):
        raise ValueError("unexpected read page")
    if body.startswith(("[lines=", "[query=")):
        pairs = ((int(m[1]), m[2]) for m in re.finditer(r"^ *([0-9]+) \| (.*)$", body, re.M))
    else:
        pairs = enumerate(body.splitlines(), 1)
    return [(match[1], match[2], line, s) for line, s in pairs if s.strip()]


def reads(rows, retired):
    history = defaultdict(list)
    counts = Counter()
    repeated = []
    retired_only = []
    for i, group in groupby(rows, key=lambda x: x[0]):
        batch = list(group)
        only = all(tool == "read" for _, tool, _, _ in batch)
        counts["only_read"] += only
        all_seen = all_retired = only
        pending = []
        for _, tool, event, text in batch:
            if tool != "read":
                continue
            keys = read_lines(text)
            counts["reads"] += 1
            if not keys:
                counts["empty"] += 1
                all_seen = all_retired = False
            for key in keys:
                size = len(key[-1])
                counts["chars"] += size
                earlier = history[key]
                if earlier:
                    counts["seen_chars"] += size
                else:
                    all_seen = False
                if earlier and all(retired.get(e, float("inf")) < i for e in earlier):
                    counts["retired_only_chars"] += size
                else:
                    all_retired = False
                pending.append((key, event))
        if all_seen:
            repeated.append(i)
        if all_retired:
            retired_only.append(i)
        # Calls from the same model response have no opportunity to see each other.
        for key, event in pending:
            history[key].append(event)
    return dict(counts=counts, all_seen=repeated, retired_only=retired_only)


def summarize(matches):
    matches = list(matches)
    return dict(count=len(matches), chars=sum(x[1] for x in matches),
                seen=sum(x[2] for x in matches), retired_only=sum(x[3] for x in matches),
                seen80=[i for i, n, s, _ in matches if n and 5*s >= 4*n],
                retired50=[i for i, n, _, r in matches if n and 2*r >= n],
                retired80=[i for i, n, _, r in matches if n and 5*r >= 4*n])


def coding_trial(n):
    if n not in (13, 18):
        raise ValueError("expected a reviewed coding trial")
    tag = f"p1-{n:02d}-morphz"
    path = Path("trials")/tag/"agent"/"morphz.db"
    with (Path("receipts")/(tag+".jsonl")).open() as f:
        receipts = sorted((json.loads(line) for line in f), key=lambda r: r["t"])
    with closing(sqlite3.connect(path.resolve().as_uri()+"?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=1")
        rows, retired = outputs(db, receipts)
    if n == 18:
        return reads(rows, retired)
    commands = [(i, text) for i, tool, _, text in rows if tool == "exec"]
    if len({i for i, _ in commands}) != len(commands):
        raise ValueError("expected one exec per request for rank 13")
    expired = {i: retired[e] for i, tool, e, _ in rows if tool == "exec" and e in retired}
    with Path("trials/p1-13-codex/agent/codex.jsonl").open() as f:
        other = (a["item"]["aggregated_output"] for a in map(json.loads, f)
                 if a["type"] == "item.completed" and a["item"]["type"] == "command_execution")
        codex = summarize(blocks(enumerate(other, 1), {}))
    return dict(morphz=summarize(blocks(commands, expired)), codex_command_order=codex)


if __name__ == "__main__":
    print(json.dumps({n: coding_trial(n) for n in (13, 18)}, indent=2))
