"""Metadata-only observation of ME-08 Responses inputs. Does not edit request bytes."""
import hashlib
import json
import os
from pathlib import Path
import sys

if __package__:
    from . import round2_meter
else:
    import round2_meter

RANKS = (11, 18, 13, 17)
TOOLS = frozenset("read write search edit exec recall context_tx list_skills delegate no_reply deliver_message".split())


def digest(item):
    raw = json.dumps(item, ensure_ascii=False, separators=(",", ":")).encode()
    return [hashlib.sha256(raw).hexdigest(), len(raw)]


def describe(item):
    tag, role = None, None
    if isinstance(item, dict):
        if item.get("type") in ("message", "function_call", "function_call_output", "reasoning",
                                "item_reference", "custom_tool_call", "custom_tool_call_output"):
            tag = item["type"]
        if item.get("role") in ("system", "developer", "assistant", "user", "tool"):
            role = item["role"]
    return [*digest(item), tag, role]


class Observer:
    def __init__(self, stream):
        self.stream = stream
        self.previous = {}

    def record(self, request, headers, row):
        trial = row.get("trial")
        if trial not in {f"d-{n}-morphz" for n in RANKS}:
            return False
        prev = self.previous.get(trial)
        tools = request.get("tools") or []
        names = [t.get("name") for t in tools]
        matches = len(names) == len(TOOLS) and set(names) == TOOLS
        source = request.get("input", [])
        items = [describe(v) for v in (source if isinstance(source, list) else [source])]
        common = None
        if prev is not None:
            common = 0
            for old, new in zip(prev, items):
                if old != new:
                    break
                common += 1
        system = [i for i in items if i[3] in ("system", "developer")]
        detail = dict(trial=trial, started=row["started"], digest=row["digest"],
            model=row["requested"], effort=row["requested_effort"],
            tools=digest(tools), tool_count=len(names), expected_profile=matches,
            known_tools=[v for v in names if v in TOOLS],
            instructions=digest(request.get("instructions")), system_items=digest(system),
            route={k: digest(request[k]) for k in ("prompt_cache_key", "prompt_cache_retention",
                   "previous_response_id", "service_tier") if k in request},
            headers={k: digest(headers[k]) for k in ("session_id", "conversation_id",
                     "x-client-request-id") if headers.get(k)},
            items=items, previous_count=None if prev is None else len(prev), retained=common,
            first_changed_index=common if prev is not None and common < min(len(prev), len(items)) else None,
            full_previous=None if prev is None else common == len(prev))
        self.stream.write(json.dumps(detail, separators=(",", ":"))+"\n")
        if prev is None and not matches:
            return False
        self.previous[trial] = items
        return True


if __name__ == "__main__":
    os.umask(0o077)
    with Path(sys.argv[2]).with_name("messages.jsonl").open("x", buffering=1) as stream:
        round2_meter.run(Observer(stream))
