"""Aggregate presence flags from completed trials. No model data or request identifiers returned."""
from collections import Counter
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys


def assistant_counts(db):
    # Each range seeks through the existing topic/rowid index in pages of 16.
    sql = """
        WITH page AS MATERIALIZED (
            SELECT rowid AS pos,
                coalesce(json_array_length(payload,'$.tool_calls') > 0,0) AS has_tools,
                coalesce(json_type(payload,'$.provider_continuation') NOT IN ('null'),0) AS has_state,
                coalesce(json_extract(payload,'$.provider_continuation.protocol') = 'openai-responses'
                  AND json_array_length(payload,'$.provider_continuation.reasoning_items') > 0,0) AS has_reasoning,
                EXISTS(
                    SELECT 1 FROM json_each(events.payload,'$.provider_continuation.reasoning_items') AS item
                    WHERE json_type(item.value,'$.encrypted_content') = 'text'
                      AND length(json_extract(item.value,'$.encrypted_content')) > 0
                ) AS nonempty
            FROM events INDEXED BY idx_events_topic
            WHERE topic='chat/assistant_call' AND rowid > ? ORDER BY rowid LIMIT 16
        )
        SELECT max(pos),count(*),sum(has_tools),sum(has_tools*has_state),
               sum(has_tools*has_reasoning),sum(has_tools*has_reasoning*nonempty) FROM page
    """
    after = 0
    total = [0]*4
    while True:
        after,n,*counts = db.execute(sql,(after,)).fetchone()
        if not n:
            break
        total = [x+y for x,y in zip(total,counts)]
    return dict(zip(("tool_responses","provider_continuation","responses_reasoning_items",
                     "with_nonempty_encrypted_content"),total))


def wire_counts(ledger):
    query = """
        SELECT max(json_extract(value,'$[2]')='reasoning'),
               max(json_extract(value,'$[2]')='function_call'),
               max(json_extract(value,'$[2]')='function_call_output'),
               json_type(?1,'$.route.previous_response_id') IS NOT NULL
        FROM json_each(?1,'$.items')
        HAVING json_extract(?1,'$.trial')='d-18-morphz'
    """
    result = Counter()
    fields = ("reasoning","function_call","function_call_output","previous_response_id_present")
    n = 0
    with closing(sqlite3.connect(":memory:")) as db, ledger.open() as src:
        for line in src:
            flags = db.execute(query,(line,)).fetchone()
            if flags is None:
                continue
            n += 1
            if n>1:
                for name,value in zip(fields,flags):
                    result[name] += int(bool(value))
    if n<2:
        raise ValueError("adjacent requests missing")
    return dict(adjacent=n-1,**result)


if __name__ == "__main__":
    if len(sys.argv)==2:
        print(json.dumps(wire_counts(Path(sys.argv[1]))))
    else:
        base = Path("trials/d-18-morphz")
        assert (base/"result.json").exists()
        with closing(sqlite3.connect((base/"agent/morphz.db").resolve().as_uri()+"?mode=ro",uri=True)) as db:
            db.execute("PRAGMA query_only=ON")
            print(json.dumps(assistant_counts(db)))
