"""Read a closed Harbor trial locally on the node. Export no text, arguments or IDs."""
from collections import Counter, defaultdict
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import sys

from .tool_inventory import indexed

RANKS = (40, 41, 45, 48, 52, 55, 59, 63)
FIELDS = (
    "cache_wire.request", "model_attempt_id", "thread_id", "root_turn_id", "session_id",
    "thread_kind", "trigger_event_id", "context_token_budget.effective_hard_token_limit",
    "usage.input_tokens", "usage.cached_input_tokens", "usage.output_tokens",
    "usage.reasoning_tokens", "model", "effective_reasoning_effort",
    "context_shadow.view.delta_reason", "context_shadow.view.new_seed",
)
TRIGGERS = {"chat/tool_output", "chat/user_message", "runtime/action_group_settled",
            "runtime/thread_waiting", "runtime/thread_result", "runtime/thread_terminal"}


def columns(*names):
    return ",".join(f"json_extract(payload,'$.{s}')" for s in names)


def read_threads(db):
    aliases = defaultdict(dict)

    def alias(kind, value):
        if not value:
            return None
        table = aliases[kind]
        return table.setdefault(value, len(table) + 1)

    waits, calls = Counter(), Counter()
    for attempt, in indexed(db, "runtime/thread_waiting", columns("model_attempt_id")):
        waits[attempt] += 1
    for attempt, count in indexed(db, "runtime/tool_calls_selected", columns("model_attempt_id") +
            ",(SELECT count(*) FROM json_each(events.payload,'$.calls') c "
            "WHERE json_extract(c.value,'$.name')='delegate')"):
        calls[attempt] += count

    delivery = db.execute("""
        WITH first AS (SELECT session_id,root_turn_id,context_id FROM events
            WHERE topic='chat/user_message' ORDER BY rowid LIMIT 1)
        SELECT t.status,t.delivery_status,
          coalesce(r.topic='chat/reply' AND r.context_id=i.context_id AND r.session_id=i.session_id,0)
        FROM first i LEFT JOIN threads t ON t.session_id=i.session_id
          AND t.root_turn_id=i.root_turn_id AND t.context_id=i.context_id
          LEFT JOIN events r ON r.id=t.delivery_event_id LIMIT 1""").fetchone()
    rows = []
    for values in indexed(db, "runtime/model_usage",
                          "thread_id,root_turn_id,session_id," + columns(*FIELDS)):
        (et, er, es, sig, attempt, thread, root, session, kind, trigger, window,
         inp, cached, out, reasoning, model, effort, delta, seed) = values
        assert not sig or re.fullmatch(r"[a-zA-Z0-9_-]{22}", sig)
        topic = db.execute("SELECT topic FROM events WHERE id=?", (trigger,)).fetchone()
        name = topic[0] if topic else None
        rows.append(dict(signature=sig, thread=alias("thread", thread), root=alias("root", root),
                         session=alias("session", session), identity_ok=(et, er, es) == (thread, root, session),
                         kind=kind if kind in ("dialogue_turn", "execution") else "other",
                         trigger=name if name in TRIGGERS else "other",
                         window=window, input=inp, cached=cached, output=out, reasoning=reasoning,
                         route_ok=model == "gpt-6.3-astra" and effort == "high",
                         delta=delta if re.fullmatch("[a-z_]{1,45}", delta or "") else None,
                         seed=seed if isinstance(seed, bool) or seed in (0, 1) else None,
                         waits=waits.pop(attempt, 0), delegates=calls.pop(attempt, 0)))
    return dict(rows=rows, unmatched_waits=sum(waits.values()), unmatched_delegates=sum(calls.values()),
                delivery=delivery)


def export(label):
    if label not in {f"{prefix}-{n}-morphz" for n in RANKS
                     for prefix in ("app", "fix1" if n == 52 else "p1")}:
        raise ValueError("unexpected trial")
    root = Path("trials") / label
    if not (root / "result.json").is_file():
        raise ValueError("unfinished trial")
    path = root / "agent/morphz.db"
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        return dict(label=label, **read_threads(db))


if __name__ == "__main__":
    print(json.dumps(export(sys.argv[1]), separators=(",", ":")))
