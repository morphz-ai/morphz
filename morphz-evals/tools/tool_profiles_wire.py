"""Offline application-tool regression. Drive the real CLI and its tool executor.
Only synthetic files are used. No external provider or billable usage.
"""

import argparse
import hashlib
import http.server
import json
import os
import re
import sqlite3
import subprocess
import tempfile
import threading
import time
from contextlib import closing
from pathlib import Path

from work_cost import Meter, clean_env, environment, require, run_turn
from work_cost_media import chart, image_items
from work_cost_wire import RawArguments, respond

MODEL = "gpt-6.3-astra"
MINI = {"read", "write", "search", "edit", "exec", "recall", "context_tx", "list_skills"}
CORE = MINI | {"delegate", "schedule_tx", "thread_control"}
EVALUATION = MINI | {"delegate"}
BODY = "read-body-confirmation-65112"
SKILL = "agent-browser"
ROOT = ".agents/skills"
HEADER = "---\nname: agent-browser\ndescription: short-description-95132\n---\n"
ANSWER = "COMPLETED-923258"
OLD = "one\n"
GUARD = hashlib.sha256(OLD.encode()).hexdigest()


def config(port):
    return f"""[llm]
model="{MODEL}"
reasoning_effort="high"
max_retries=0
[services.evaluation]
adapter="protocol-compatible"
protocol="openai-responses"
base_url="http://127.0.0.1:{port}/v1"
accounts=["bench"]
[services.evaluation.models."{MODEL}"]
[accounts.bench]
provider="evaluation"
auth_adapter="credential"
credential_ref="bench"
[credentials.bench]
source="env"
name="MORPHZ_PROVIDER_API_KEY"
[models."{MODEL}"]
service="evaluation"
physical_model="{MODEL}"
account="bench"
capabilities=["native-json-schema"]
[orchestrator]
context_hard_token_limit=262144
[orchestrator.session_posture]
enabled=false
[storage]
backend="sqlite"
cognitive_store="context_db"
[permissions]
mode="full_access"
shell_environment_policy="remove_sensitive"
"""


def size(tools):
    raw = json.dumps(tools, ensure_ascii=False, separators=(",", ":"))
    return len(raw.encode())


def check_image_order(db, requests):
    # A repeat puts A after B in Full but at its first visible location
    # in Delta. Follow with a batch whose completion order may also differ.
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        reasons = [row[0] for row in conn.execute(
            "SELECT json_extract(payload, '$.context_shadow.view.delta_reason') "
            "FROM events INDEXED BY idx_events_topic WHERE topic='runtime/model_usage' "
            "ORDER BY rowid LIMIT 11"
        )]
    require(reasons == ["initial"] + ["reuse"] * 9, f"image placement broke Delta: {reasons}")
    images = [[url for _, url in image_items(q)] for q in requests]
    require([len(row) for row in images] == [0, 1, 2, 2, 4, 4, 4, 4, 4, 4]
            and len(set(images[-1])) == 4, "lost or duplicated visible images")
    for i, (prev, curr) in enumerate(zip(requests, requests[1:]), 2):
        require(curr["input"][:len(prev["input"])] == prev["input"],
                "image placement changed the previously sent input")
        added = curr["input"][len(prev["input"]):]
        calls = [v["call_id"] for v in added if v.get("type") == "function_call"]
        outputs = [v for v in added if v.get("type") == "function_call_output"]
        require(len(calls) == (2 if i == 5 else 1)
                and sorted(calls) == sorted(v["call_id"] for v in outputs)
                and any(v.get("encrypted_content") == f"opaque-{i-1}" for v in added),
                f"image step {i} lost native continuation")
        if i != 8:
            require(any("(tool-step " in v["output"] for v in outputs),
                    f"image step {i} lost its binding")
        if i == 10:
            require("image-follow-up" in outputs[0]["output"], "missing command result")
        # Only inspect new items. The failed read's explicit evaluation
        # survives as history after a later verified step supersedes it.
        evaluations = [part for v in added if v.get("role") == "user"
                       for part in v["content"] if part["type"] == "input_text"
                       and "(operation set-active-evaluation)" in part["text"]]
        require(len(evaluations) == int(i == 8), f"incorrect evaluation on image step {i}")


def read_budget_fixture(work):
    # Each file has unique line tags. A previous successful read cannot make
    # the next assertion pass if the new result was cut in the middle.
    for tag in ("LINE", "CROP", "TINY", "EXEC"):
        (work / f"{tag}.py").write_text("".join(
            f"#{tag}_{i:04} " + "a" * 49 + "\n" for i in range(1, 401)
        ))
    return [
        ("read", {"path": "LINE.py"}),
        [("read", {"path": "CROP.py", "start_line": 60, "end_line": 190}),
         ("read", {"path": "TINY.py", "limit": 122})],
        ("exec", {"command": "cat EXEC.py"}),
    ]


def check_read_budget(db, bodies):
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        events = [json.loads(row[0]) for row in conn.execute(
            "SELECT payload FROM events INDEXED BY idx_events_topic "
            "WHERE topic='chat/tool_output' ORDER BY rowid LIMIT 5"
        )]
    require(len(events) == 4 and all(e["tool_status"] == "success" for e in events),
            "expected three reads and a command")
    grants = [e["result_preview_chars"] for e in events]
    require(grants[1] == grants[2] and 0 < grants[1] <= grants[0] // 2,
            f"parallel readers did not share capacity: {grants}")
    for tag, start, stop, first in (("LINE", 1, 401, 1), ("CROP", 60, 191, 2),
                                    ("TINY", 1, 3, 2), ("EXEC", 1, 401, 3)):
        for index, body in enumerate(bodies):
            visible = set(map(int, re.findall(rf"#{tag}_(\d+)", body)))
            expected = set(range(start, stop)) if index >= first else set()
            require(visible == expected, f"{tag}, request {index}: {len(visible)} visible lines")
    require("next_offset=122, complete=false" in bodies[2], "explicit page size lost")
    require("lines=60..190, total-lines=400" in bodies[2] and "60 | #CROP" not in bodies[2]
            and any("60 | #CROP" in e["text"] for e in events), "range projection lost its original page")
    require("original text has" not in bodies[-1], "second preview silently cut a page")


def exec_receipt_fixture(work):
    stack = "  stack in file.py\n" + ("evidence-7934: expected B, got A\n" * 9) + "\n"
    (work / "errors.txt").write_text("".join(
        f"failed case {n}\n{stack}" for n in range(5)) + "5 failures\n")
    (work / "long.txt").write_text("LOG-HEAD\n" + "中文\n" * 500 + "HIDDEN-257\n"
                                   + "a" * 1600 + "LOG-TAIL\n")
    return [
        ("exec", {"command": "cat errors.txt; exit 1"}),
        ("exec", {"command": "cat long.txt; exit 7", "max_output_tokens": 100}),
        ("exec", {"command": "cat long.txt"}),
    ]


def check_ordered_edits(db, work, requests, tools):
    schema = next(t["parameters"] for t in tools if t["name"] == "exec")
    require(schema["properties"]["after_edits"]["type"] == "boolean"
            and "after_edits" not in schema["required"], "missing optional edit dependency")
    require((work / "verified").read_text() == "two\ncreatedok\n",
            "command did not observe every committed change")
    require(not (work / "unexpected").exists(), "unmet dependency executed a command")
    require((work / "independent").read_text() == "ok", "independent command was blocked")
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        rows = [json.loads(x[0]) for x in conn.execute(
            "SELECT payload FROM events INDEXED BY idx_events_topic "
            "WHERE topic='chat/tool_output' ORDER BY rowid LIMIT 16")]
        jobs = conn.execute("SELECT tool_name,request_json FROM execution_jobs ORDER BY rowid LIMIT 16").fetchall()
    checks = [r for r in rows if r["tool_name"] == "exec"]
    require(len(checks) == 6 and checks[0]["tool_status"] == "success"
            and [r["tool_name"] for r in rows[:3]].count("exec") == 1
            and rows[2] == checks[0], "exec must follow both file receipts")
    skipped = [r for r in checks if r["tool_status"] == "skipped"]
    require((work / "standalone").read_text() == "ok", "no writers should mean no wait")
    require(len(skipped) == 3 and all(r["executed"] is False for r in skipped),
            "failed edit, preview or invalid flag not reported")
    require(not (work / "preview.txt").exists()
            and any("dry run" in r["text"] for r in skipped),
            "a patch preview was treated as a committed change")
    commands = [job for name, job in jobs if name == "exec"]
    require(len(commands) == 3 and all("after_edits" not in job for job in commands),
            "skipped command created a Job or schedule metadata leaked to execution")
    for before, after in zip(requests[:2], requests[1:3]):
        prefix = before["input"]
        require(after["input"][:len(prefix)] == prefix, "ordered batch changed an earlier message")
    successful = json.dumps(requests[1]["input"])
    # A multi-file operation cannot share one unambiguous local commit.
    changes = successful.count("(kind file_change)") + successful.count("(file-change (ref ")
    require("(settled-outputs " in successful and changes == 3,
            "missing diffs or unstable successful batch wake")
    require("exec not run:" in json.dumps(requests[-1]["input"]), "missing skip explanation")


def check_argument_layout(db, work, requests, original):
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        def field(topic, path):
            result = conn.execute(
                "SELECT json_extract(payload,?) FROM events INDEXED BY idx_events_topic "
                "WHERE topic=? ORDER BY rowid LIMIT 2", (path, topic)).fetchall()
            return [row[0] for row in result]

        require(field("chat/assistant_call", "$.tool_calls[0].function.arguments")[0] == original,
                "the raw call must remain available for recovery and audit")
        require("missing field `new_text`" in field("chat/tool_output", "$.text")[0]
                and (work / "one.txt").read_text() == OLD, "malformed edit was not rejected")
        view = json.loads(field("runtime/model_usage", "$.context_shadow.view")[1])
        require(view["encoded"] < view["critical_at"] and view["full"] < view["critical_at"]
                and not view.get("maintenance_assignment"), "layout triggered false maintenance")
    before, after = (q["input"] for q in requests)
    require(after[:len(before)] == before, "changed immutable prefix")
    calls = [x for x in after if x.get("type") == "function_call"]
    replies = [x for x in after if x.get("type") == "function_call_output"]
    require(len(calls) == len(replies) == 1 and calls[0]["call_id"] == replies[0]["call_id"]
            and any(x.get("encrypted_content") == "opaque-1" for x in after),
            "padded edit broke native continuation")
    require(json.loads(calls[0]["arguments"]) == json.loads(original)
            and " " * 1024 not in json.dumps(after), "argument changed or padding leaked")


def check_exec_receipts(db, bodies, tools):
    params = next(t["parameters"] for t in tools if t["name"] == "exec")
    require(params["properties"]["max_output_tokens"]["minimum"] == 1
            and "max_output_tokens" not in params["required"], "missing optional output budget")
    require("repeat_part_1based" in bodies[1] and bodies[1].count("evidence-7934") == 9
            and all(f"failed case {n}" in bodies[1] for n in range(5))
            and "5 failures" in bodies[1], "repeated log lost case details")
    require("LOG-HEAD" in bodies[2] and "LOG-TAIL" in bodies[2]
            and "output preview" in bodies[2] and "HIDDEN-257" not in bodies[2],
            "per-command output was not bounded at both ends")
    require("HIDDEN-257" in bodies[3], "a per-command budget leaked into a later call")
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        events = [json.loads(v[0]) for v in conn.execute(
            "SELECT payload FROM events INDEXED BY idx_events_topic "
            "WHERE topic='chat/tool_output' ORDER BY rowid LIMIT 4")]
    require([e.get("exec_preview_tokens") for e in events] == [None, 100, None],
            "budget missing from command evidence")
    for index, (event, code) in enumerate(zip(events, [1, 7, 0]), 1):
        raw = json.loads(event["text"])
        require(raw["exit_code"] == code and raw["artifact_path"] in bodies[index]
                and Path(raw["artifact_path"]).read_text() == raw["output"],
                "receipt or original log was changed")
    require(events[0]["text"].count("evidence-7934") == 45 and "HIDDEN-257" in events[1]["text"],
            "model preview replaced recallable evidence")


def change_fixture_nodes(db, request, context="tool-profile-test"):
    """Change only the isolated fixture's node records, after its first local read."""
    if not 2 <= request <= 6:
        return
    with closing(sqlite3.connect(db)) as conn, conn:
        if request == 2:
            cursor = conn.execute("""
                INSERT INTO execution_targets
                  (id,owner_principal_id,kind,name,status,platform,capabilities_json,
                   policy_digest,created_at,updated_at)
                SELECT 'mobile-ios-fixture','principal-default','edge_node','phone','online',
                       'ios','["edit","list_files","mobile_compute","mobile_sensors","read","search","transfer","write"]',
                       policy_digest,created_at,updated_at
                FROM execution_targets WHERE id='target-default'""")
        elif request in (3, 4):
            cursor = conn.execute(
                "UPDATE execution_targets SET status=?,revision=revision+1 WHERE id='mobile-ios-fixture'",
                ("offline" if request == 3 else "online",))
        elif request == 5:
            cursor = conn.execute("""
                INSERT INTO execution_target_authorizations
                    (id,target_id,owner_principal_id,scope,scope_id,status,created_at,updated_at,revoked_at)
                SELECT 'permission-fixture',id,owner_principal_id,'context',?,
                       'revoked',created_at,updated_at,updated_at
                FROM execution_targets WHERE id='mobile-ios-fixture'""", (context,))
        else:
            cursor = conn.execute(
                "UPDATE execution_targets SET platform='fixture-updated',revision=revision+1 "
                "WHERE id='target-default'")
        require(cursor.rowcount == 1, f"missing fixture node on request {request}")


def desktop_nodes(binary):
    """Measure seed decisions separately from the model tool contract and routing hint."""
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        requests = []

        def capture(handler, req, meta):
            requests.append(req)
            change_fixture_nodes(home / "eval.sqlite", len(requests), context)
            return respond(handler, req, meta, opaque=True)

        with environment(binary, MODEL, "registered", home, capture, max_requests=8) as env:
            meter, ipc, conn, _, sid = env
            context, = conn.execute("SELECT context_id FROM sessions WHERE id=?", (sid,)).fetchone()
            (home / "work" / "one.txt").write_text(OLD)
            meter.plan = [("read", {"path": "one.txt"})] * 6 + [ANSWER]
            msg = ipc({"id": "local", "text": "Inspect one.txt on the default node.", "posture": "work"})
            events, replies, rows, _ = run_turn(env, msg, timeout=30)
            require(len(rows) == 7 and [r["text"] for r in replies] == [ANSWER], "work interrupted")
            require(all(r["tools"] == requests[0]["tools"] for r in requests), "device changed catalog")
            require(requests[0].get("prompt_cache_key") and len({r["cache_key"] for r in rows}) == 1,
                    "device changed routing hint")
            outputs = [p for k, p in events if k == "chat/tool_output"]
            require(len(outputs) == 6 and all(o["target_id"] == "target-default" and
                    o["tool_status"] == "success" for o in outputs), "device changed local route")
            require("mobile-ios-fixture" not in json.dumps(requests[5]["input"]),
                    "revoked device still in the prompt")
            views = [p["context_shadow"]["view"] for k, p in events if k == "runtime/model_usage"]
            bodies = [json.dumps(r["input"]) for r in requests]
            require(any(t["name"] == "list_targets" for t in requests[0]["tools"]),
                    "Desktop no longer offers device discovery")
            check_fixture_nodes(home / "eval.sqlite", requests, bodies, keep_directory=False)
            for label, row, view in zip(("initial", "steady", "join", "offline", "reconnect",
                                         "revoke", "local-change"), rows, views, strict=True):
                print(f"desktop {label}: {row['tools']} entries, new_seed={view['new_seed']} "
                      f"{view['delta_reason']}, prefix={row['matched']}/{row['prior']}")


def desktop_device_discovery(binary):
    """A lookup, unlike an unrelated local read, depends on live phone access."""
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        requests = []
        phone = "mobile-ios-fixture"
        target = {"target_id": phone}
        db = home / "eval.sqlite"

        def capture(handler, req, meta):
            requests.append(req)
            n = len(requests)
            if n <= 5:
                change_fixture_nodes(db, n, context)
            if n == 5:
                # Newer grants for a different phone must not make an older
                # revoked node appear owner-wide in a bounded snapshot.
                with closing(sqlite3.connect(db)) as fixture, fixture:
                    fixture.execute("""
                        INSERT INTO execution_targets (id,owner_principal_id,kind,name,status,platform,
                            capabilities_json,policy_digest,created_at,updated_at)
                        SELECT 'mobile-android-other','principal-default','edge_node','other',
                               'offline','android','["mobile_sensors"]',policy_digest,created_at,updated_at
                        FROM execution_targets WHERE id='target-default'""")
                    fixture.executemany("""
                        INSERT INTO execution_target_authorizations
                          (id,target_id,owner_principal_id,scope,scope_id,status,created_at,updated_at,revoked_at)
                        VALUES (?,'mobile-android-other','principal-default','thread',?,'revoked',
                                '2099-01-01T00:00:00Z','2099-01-01T00:00:00Z','2099-01-01T00:00:00Z')""",
                        [(f"archive-{i}", f"other-{i}") for i in range(1100)])
            if n in (8, 9):
                with closing(sqlite3.connect(db)) as fixture, fixture:
                    scope = "unrelated-thread" if n == 8 else fixture.execute(
                        "SELECT json_extract(payload,'$.thread_id') FROM events INDEXED BY idx_events_topic "
                        "WHERE topic='chat/tool_output' ORDER BY rowid LIMIT 1").fetchone()[0]
                    changed = fixture.execute(
                        "UPDATE execution_target_authorizations SET status='active',scope='thread',"
                        "scope_id=?,revoked_at=NULL,revision=revision+1 WHERE target_id=?", (scope, phone))
                    require(changed.rowcount == 1, "fixture grant missing")
            return respond(handler, req, meta, opaque=True)

        with environment(binary, MODEL, "registered", home, capture, max_requests=12) as env:
            meter, ipc, conn, _, sid = env
            context, = conn.execute("SELECT context_id FROM sessions WHERE id=?", (sid,)).fetchone()
            (home / "work" / "one.txt").write_text(OLD)
            meter.plan = [("read", {"path": "one.txt"}), ("list_targets", {}),
                          ("inspect_target", target), ("resolve_target", target),
                          ("list_targets", {}), ("inspect_target", target), ("resolve_target", target),
                          ("list_targets", {}), ("list_targets", {}), ANSWER]
            msg = ipc({"id": "lookup", "text": "Read one.txt and check the phone.", "posture": "work"})
            events, replies, rows, _ = run_turn(env, msg, timeout=50)
            require(len(rows) == 10 and [r["text"] for r in replies] == [ANSWER],
                    "device discovery interrupted")
            require(all(r["tools"] == requests[0]["tools"] for r in requests)
                    and len({r["cache_key"] for r in rows}) == 1, "lookup changed tools or routing")
            outputs = [p for k, p in events if k == "chat/tool_output"]
            require(len(outputs) == 9, "lost a discovery receipt")

            def phones(i):
                out = outputs[i]
                require(out["tool_status"] == "success", "list_targets failed")
                return [t["status"] for t in json.loads(out["text"])["targets"] if t["target_id"] == phone]

            require(phones(1) == ["online"] and json.loads(outputs[2]["text"])["status"] == "offline"
                    and json.loads(outputs[3]["text"])["target_id"] == phone, "lost live phone")
            require(not phones(4) and not phones(7) and phones(8) == ["online"],
                    "discovery ignored revocation or Thread scope")
            require(all(o["tool_status"] != "success" and "unavailable" in o["text"]
                        for o in outputs[5:7]), "direct lookup bypassed revocation")
            # Earlier user and tool receipts are historical evidence. Only the
            # current, authoritative directory should change on revocation.
            marker = f"(target (id {phone}) (status "
            bodies = [json.dumps(r["input"]) for r in requests]
            require(all(marker + status in body for status, body in
                        zip(("online", "offline", "online"), bodies[2:5], strict=True))
                    and all(marker not in body for body in bodies[5:9])
                    and marker + "online" in bodies[9], "incorrect live directory")
            print("desktop discovery: join, offline, reconnect, revoke, peer grant, own grant OK")


def desktop_browser_pages(binary):
    """A browser belongs to one session. Live pages and exact inspection differ."""
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        db = home / "eval.sqlite"
        browser, peer = "browser-edge-fixture", "browser-edge-peer"

        def capture(handler, req, meta):
            if len(handler.server.rows) == 2:
                with closing(sqlite3.connect(db)) as fixture, fixture:
                    fixture.execute("UPDATE execution_targets SET status='offline',revision=revision+1 WHERE id=?",
                                    (browser,))
            return respond(handler, req, meta, opaque=True)

        def next_page():
            with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as current:
                raw, = current.execute(
                    "SELECT json_extract(payload,'$.text') FROM events INDEXED BY idx_events_topic "
                    "WHERE topic='chat/tool_output' ORDER BY rowid LIMIT 1").fetchone()
            first = json.loads(raw)
            require(first["has_more"] and first["next_cursor"]
                    and [t["target_id"] for t in first["targets"]] == [browser], "lost the paired browser")
            return "list_targets", {"limit": 1, "cursor": first["next_cursor"]}

        with environment(binary, MODEL, "registered", home, capture, max_requests=6) as env:
            meter, ipc, _, _, sid = env
            with closing(sqlite3.connect(db)) as fixture, fixture:
                for node, session in [(browser, sid), (peer, "not-current")]:
                    fixture.execute("""
                        INSERT INTO execution_targets (id,owner_principal_id,provider_node_id,kind,name,status,
                            platform,capabilities_json,metadata_json,policy_digest,created_at,updated_at,last_seen_at)
                        SELECT ?,'principal-default',?,'edge_node','browser','online','web','["read"]',
                               ?,policy_digest,created_at,updated_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')
                        FROM execution_targets WHERE id='target-default'""",
                        (node, node, json.dumps({"session_id": session})))
            meter.plan = [("list_targets", {"limit": 1}), next_page,
                          ("inspect_target", {"target_id": browser}), ("inspect_target", {"target_id": peer}),
                          ("list_targets", {}), ANSWER]
            msg = ipc({"id": "sessions", "text": "Check my paired browser.", "posture": "work"})
            events, replies, rows, _ = run_turn(env, msg, timeout=30)
            outputs = [p for k, p in events if k == "chat/tool_output"]
            require(len(rows) == 6 and len(outputs) == 5 and [r["text"] for r in replies] == [ANSWER],
                    "browser test interrupted")
            for i in (1, 4):
                page = json.loads(outputs[i]["text"])
                require(not page["has_more"] and page["next_cursor"] is None
                        and [t["target_id"] for t in page["targets"]] == ["target-default"], "wrong live page")
            require(json.loads(outputs[2]["text"])["status"] == "offline"
                    and outputs[3]["tool_status"] != "success" and "unavailable" in outputs[3]["text"],
                    "lost the own offline browser or exposed another session")
            print("desktop browser: cursor, same-session offline inspection, peer denial OK")


def check_fixture_nodes(db, requests, bodies, keep_directory):
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        def events(topic):
            return [json.loads(row[0]) for row in conn.execute(
                "SELECT payload FROM events INDEXED BY idx_events_topic WHERE topic=? "
                "ORDER BY rowid LIMIT ?", (topic, len(requests) + 1))]
        views = [v["context_shadow"]["view"] for v in events("runtime/model_usage")]
        outputs = events("chat/tool_output")
    require(len(outputs) == 6 and all(o["target_id"] == "target-default"
            and o["tool_status"] == "success" for o in outputs), "phone changed the route")
    require(len(views) == 7 and views[0]["new_seed"] and views[-1]["new_seed"]
            and "fixture-updated" in bodies[-1], "active node change was hidden")
    if keep_directory:
        require(all("mobile-ios-fixture" in b for b in bodies[2:5])
                and "mobile-ios-fixture" not in bodies[5]
                and all(v["new_seed"] for v in views[2:6]), "lost the selectable node directory")
    else:
        require(all("mobile-ios-fixture" not in b for b in bodies)
                and all(v["delta_reason"] == "reuse" and not v["new_seed"] for v in views[1:6]),
                "unrelated device changed a bound thread's seed")
        for previous, current in zip(requests, requests[1:6]):
            prefix = previous["input"]
            require(current["input"][:len(prefix)] == prefix, "device churn rewrote history")


def maintenance_steps(db, first, ordinary, before):
    """Retire one actual observation, then request that exact evidence again."""
    def first_output():
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
            row = conn.execute("SELECT rowid FROM events INDEXED BY idx_events_topic "
                               "WHERE topic='chat/tool_output' ORDER BY rowid LIMIT 1").fetchone()
            require(row is not None, "missing first tool output")
            return f"@e{row[0]}"

    def retire():
        tx = f"(context-tx (base-version 0) (reason tidy) (retire {first_output()}))"
        return "context_tx", {"transaction": tx}

    def recall():
        return "recall", {"event_id": first_output()}

    return [first] + [ordinary] * (before - 1) + [retire, ordinary, ordinary, recall,
                                               ordinary, ordinary, ordinary]


def check_maintenance(requests, bodies, before):
    # The transaction is selected on request before+1. Only the request
    # immediately after that retirement may replace the old input.
    rebuilt = before + 1
    changes = []
    for i, (old, new) in enumerate(zip(requests, requests[1:]), start=1):
        prefix = old["input"]
        if new["input"][:len(prefix)] != prefix:
            changes.append(i)
    require(changes == [rebuilt], f"unexpected prefix changes at requests {[i+1 for i in changes]}")
    require(len({q.get("prompt_cache_key") for q in requests}) == 1 and
            requests[0].get("prompt_cache_key"), "unstable or missing cache key")
    require(all("soft-checkpoint" not in body and "attempts-until-checkpoint" not in body
                for body in bodies), "periodic work directive leaked")
    require(BODY in bodies[1] and BODY not in bodies[rebuilt]
            and BODY not in bodies[rebuilt + 2] and BODY in bodies[rebuilt + 3],
            "retired evidence should only return on explicit recall")
    require("(context-tx-available false)" in bodies[rebuilt], "missing transaction cooldown")
    for i, req in enumerate(requests[rebuilt + 1:], start=rebuilt + 1):
        suffix = json.dumps(req["input"][len(requests[i-1]["input"]):])
        require("(tool-step " in suffix and "(operation set-active-evaluation)" not in suffix,
                f"ordinary step {i+1} after retirement did not resume appending")
        if i == rebuilt + 1:
            require("(context-transactions-used 1) (context-tx-available true)" in suffix,
                    "first step did not restore availability with the actual budget")


def settle_command(work, db, request):
    """Release this fixture's command only after two intervening native reads."""
    match = re.search(r"\(background-tasks \(task \(id (job_[a-z0-9]+)\)", json.dumps(request["input"][-1]))
    require(match, "the running job was not visible to its own thread")
    (work / "finish-job").touch()
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            row = conn.execute("SELECT status FROM execution_jobs WHERE id=?", (match[1],)).fetchone()
            if row == ("succeeded",):
                return
            time.sleep(0.05)
    raise AssertionError("background command did not settle")


def release_waiting_job(work, db):
    # Let the real event wake the thread only after its wait is durable.
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if conn.execute("SELECT 1 FROM events INDEXED BY idx_events_topic "
                            "WHERE topic='runtime/thread_waiting' LIMIT 1").fetchone():
                (work / "finish-job").touch()
                return
            time.sleep(0.05)


def check_wait_steps(requests, db, timer):
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        waits = conn.execute("SELECT json_extract(payload,'$.attempt_id'),"
                             "json_extract(payload,'$.prompt_cache_lineage_step.activation_id') "
                             "FROM events INDEXED BY idx_events_topic "
                             "WHERE topic='runtime/thread_waiting' LIMIT 2").fetchall()
    require(len(waits) == 1 and waits[0][0] and waits[0][0] == waits[0][1], "missing wait step")
    for i, (previous, current) in enumerate(zip(requests, requests[1:]), 1):
        prefix = previous["input"]
        require(current["input"][:len(prefix)] == prefix, f"wait changed step {i}")
        extra = current["input"][len(prefix):]
        calls = [v["call_id"] for v in extra if v.get("type") == "function_call"]
        outputs = [v["call_id"] for v in extra if v.get("type") == "function_call_output"]
        opaque = [v["encrypted_content"] for v in extra if v.get("type") == "reasoning"]
        if i == 4:
            require(not calls and not outputs and not opaque, "replayed unpaired wait")
            require(("System-ThreadWait" if timer else "job-done") in json.dumps(extra),
                    "wrong wake source")
        else:
            require(calls == outputs == [f"call_{i}"] and opaque == [f"opaque-{i}"],
                    f"lost native history around wait at {i}")
    require("job-done" in json.dumps(requests[-1]["input"]), "missing command result")


def check_background_steps(requests):
    for i, (previous, current) in enumerate(zip(requests, requests[1:]), 1):
        prefix = previous["input"]
        require(current["input"][:len(prefix)] == prefix, f"job transition changed step {i}")
        extra = current["input"][len(prefix):]
        calls = [v["call_id"] for v in extra if v.get("type") == "function_call"]
        outputs = [v["call_id"] for v in extra if v.get("type") == "function_call_output"]
        opaque = [v["encrypted_content"] for v in extra if v.get("type") == "reasoning"]
        require(calls == outputs == [f"call_{i}"] and opaque == [f"opaque-{i}"],
                f"job transition lost or duplicated native output {i}")
        if i in (1, 2, 3):
            require("(background-tasks (task " in json.dumps(extra[-1]), "missing live command")
    require("job-done" in json.dumps(requests[-1]["input"][len(requests[3]["input"]):]),
            "missing job completion")
    check_resumed_steps(requests[-3:])


def check_resumed_steps(requests):
    # An old explicit evaluation remains in the immutable history. The new
    # tool-step must replace it without reissuing any live state.
    for previous, current in zip(requests, requests[1:]):
        prefix = previous["input"]
        require(current["input"][:len(prefix)] == prefix, "lost a previously sent message")
        delta = current["input"][len(prefix):]
        require([v.get("type") for v in delta] in (
            ["function_call", "function_call_output"],
            ["reasoning", "function_call", "function_call_output"],
        ), "expected only a native continuation after settlement")
        require(delta[-1]["call_id"] == delta[-2]["call_id"] and "(tool-step " in delta[-1]["output"]
                and "(operation set-active-evaluation)" not in json.dumps(delta)
                and "(background-tasks " not in json.dumps(delta), "stale live state after settlement")


def check_restart_directory(requests):
    seed, before, restored, after = [q["input"] for q in requests]
    require("mobile-ios-fixture" not in json.dumps(after), "restart injected an unrelated phone")
    require(before[:len(seed)] == restored[:len(seed)] == seed
            and after[:len(restored)] == restored, "restart changed the directory or seed")
    # The provider's proof is volatile and bound to the old root. Check the
    # complete canonical observation after restart, including its original
    # call and result, without moving a provider item into a different root.
    proof, call, receipt = before[len(seed):]
    require(proof["encrypted_content"] == "opaque-1" and "opaque-1" not in json.dumps(after)
            and call["name"] == "read" and call["call_id"] == receipt["call_id"] == "call_1"
            and json.loads(call["arguments"]) == {"path": "one.txt"}, "unexpected native history")
    inline = f'(tool-call (id call_1) (name read) (arguments {json.dumps(call["arguments"])}))'
    require(receipt["output"].count("(caused-by call_1)") == 1, "missing native read reference")
    restored_text = receipt["output"].replace("(caused-by call_1)", inline)
    require(restored[len(seed)] == {"role": "user", "content": [
        {"type": "input_text", "text": restored_text}
    ]}, "restart rewrote the prior read observation")
    require(after[-1].get("type") == "function_call_output" and after[-1]["call_id"] == "call_3",
            "native continuation did not resume on the new root")


def check_large_receipts(work, db, requests, plans, content):
    """Both files have the same preview. Match each to its own receipt."""
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        changes = conn.execute(
            "SELECT rowid, payload FROM events INDEXED BY idx_events_topic "
            "WHERE topic='chat/file_change' ORDER BY rowid LIMIT 3"
        ).fetchall()
        results = conn.execute(
            "SELECT rowid, payload FROM events INDEXED BY idx_events_topic "
            "WHERE topic='chat/tool_output' ORDER BY rowid LIMIT 3"
        ).fetchall()
    require(len(changes) == len(results) == 2, "expected one durable change and result per file")
    for j, (path, (event, raw)) in enumerate(zip(("one.txt", "new.txt"), changes), 1):
        payload = json.loads(raw)
        require((work / path).read_text() == content and payload["path"] == path
                and "END-6F60" in payload["diff"] and "END-6F60" not in payload["text"]
                and "diff truncated" in payload["text"], "the full durable diff was lost")
        previous = requests[j - 1]["input"]
        current = requests[j]["input"]
        require(current[:len(previous)] == previous, "changed a previous file receipt")
        additions = current[len(previous):]
        calls = [v for v in additions if v.get("type") == "function_call"]
        outputs = [v for v in additions if v.get("type") == "function_call_output"]
        plan = plans[j - 1]
        progress = None
        if isinstance(plan, list):
            progress, plan = plan
        require(len(calls) == len(outputs) == 1 and calls[0]["call_id"] == outputs[0]["call_id"]
                and calls[0]["name"] == plan[0]
                and json.loads(calls[0]["arguments"]) == plan[1],
                "cannot borrow arguments from partial hunks")
        receipt = outputs[0]["output"]
        if progress:
            anchor = f'(tool-call (id {calls[0]["call_id"]}) (name {plan[0]}))'
            cause = f'(caused-by {calls[0]["call_id"]}) (tool {plan[0]})'
            require(json.dumps(additions).count(progress) == 1 and progress not in receipt
                    and anchor in receipt
                    and (cause in receipt or "(result-of source.tool-call)" in receipt),
                    "lost or duplicated progress or lost the reference to its original call")
        result_ref, raw_result = results[j - 1]
        result = json.loads(raw_result)
        origin = payload["file_commit_v1"]
        require(origin == result["file_commit_v1"] and origin["job"] == result["execution_job_id"]
                and origin["call"] == result["tool_call_id"] == calls[0]["call_id"]
                and origin["attempt"] == result["attempt_id"]
                and f"[file change @e{event}]" in receipt and "arguments-from-diff" not in receipt
                and "diff truncated" in result["text"] and "START-AF45" in result["text"],
                "missing durable proof or misdirected change reference")
        shown = json.dumps([v for v in additions if v.get("type") != "function_call"])
        field = "content" if j == 2 else "edits[0]"
        link = f'[body in @e{result_ref} tool-call {calls[0]["call_id"]}] {field}'
        require("START-AF45" not in shown and "END-6F60" not in shown
                and shown.count(link) == 1 and f"(file-change (ref @e{event})" in receipt
                and shown.count(f"(ref @e{event})") == 1
                and f"ref @e{result_ref})" in shown and f"path={path}" in shown
                and "file_commit_v1" not in shown and origin["job"] not in shown
                and payload["diff"].splitlines()[2] in shown
                and shown.count(hashlib.sha256(content.encode()).hexdigest()) == 1,
                "missing metadata, duplicate hunk or wrong native reference")


def fixture(binary, *, scenario, settings="", evaluation=True, task_root=ROOT, one_shot=False):
    with tempfile.TemporaryDirectory() as temp, http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), Meter
    ) as server:
        base = Path(temp).resolve()
        work = base / "work"
        home = base / "home"
        skill = work / task_root / SKILL / "SKILL.md"
        skill.parent.mkdir(parents=True)
        skill.write_text(HEADER + BODY)
        private = home / ROOT / "private" / "SKILL.md"
        private.parent.mkdir(parents=True)
        private.write_text("---\nname: HOST-PRIVATE-10029\n---\n")
        (work / task_root / "escape").symlink_to(private.parent, target_is_directory=True)
        (work / "one.txt").write_text(OLD)
        (work / "src").mkdir()
        (work / "src" / "discovery-proof.rs").write_text("proof")
        (work / ".hidden.rs").write_text("private")
        (base / "artifacts").mkdir()
        cfg = base / "runtime.toml"
        cfg.write_text(config(server.server_port) + settings)
        env = dict(clean_env(), HOME=str(home), TMPDIR=str(base),
                   MORPHZ_PROVIDER_API_KEY="offline", MORPHZ_SESSION_ID="test-session",
                   MORPHZ_CONTEXT_ID="tool-profile-test", MORPHZ_WORKSPACE_ROOT=str(work),
                   MORPHZ_STORAGE_SQLITE_PATH=str(base / "trial.db"),
                   MORPHZ_ARTIFACT_DIR=str(base / "artifacts"),
                   MORPHZ_BUNDLED_SKILLS_DIR=str(home / ROOT),
                   MORPHZ_CODING_EVAL_MODE=str(evaluation).lower(),
                   MORPHZ_PERMISSION_MODE="full_access")
        edit = ("edit", {"operations": [
            {"op": "update", "path": "one.txt", "expected_sha256": GUARD,
             "hunks": [{"old_text": "one", "new_text": "two"}]},
            {"op": "create", "path": "created.txt", "content": "created"},
        ]})
        read = ("read", {"path": str(skill)})
        replacement = "preserve the exact committed bytes " * 12
        plans = {
            "legacy": [read],
            "skill": [("list_skills", {}), read, edit],
            "delegate": [("delegate", {"task": "Check one.txt", "mode": "attached",
                                       "context_scope": "blank"}), "CHILD-OK-19043"],
            "scoped": [("diagnostics", {})],
            "directory": [("read", {"path": ".", "view":"entries",
                                    "select": {"recursive":True, "glob":"**/*.rs"}})],
            "edit-receipt": [
                ("edit", {"path": "one.txt", "expected_sha256": GUARD,
                          "edits": [{"old_text": OLD, "new_text": replacement}]}),
                ("write", {"path": "new.txt", "mode": "create", "content": "written\n"}),
            ],
            "ordered-edits": [
                [("exec", {"after_edits": True, "command": "cat one.txt created.txt extra.txt > verified"}),
                 edit, ("write", {"path": "extra.txt", "mode": "create", "content": "ok\n"})],
                ("read", {"path": "one.txt"}),
                [edit, ("exec", {"after_edits": True, "command": "touch unexpected"}),
                 ("exec", {"after_edits": False, "command": "printf ok > independent"})],
                ("exec", {"after_edits": True, "command": "printf ok > standalone"}),
                ("exec", {"after_edits": "true", "command": "touch unexpected"}),
                [("edit", {"dry_run": True, "operations": [
                    {"op": "create", "path": "preview.txt", "content": "proposed"}]}),
                 ("exec", {"after_edits": True, "command": "touch unexpected"})],
            ],
            "search": [("search", {"help": True}),
                       ("search", {"query": "proof", "paths": ["."], "glob": "**/*.rs"})],
            "read-batch": [
                ("read", {"path": "."}),
                [("read", {"path": "one.txt"}),
                 ("search", {"query": "proof", "paths": ["src"]})],
                [("read", {"path": "src/discovery-proof.rs"}),
                 ("read", {"path": "one.txt"})],
                ("read", {"path": "src"}),
                [("read", {"path": "one.txt"}), ("read", {"path": "unavailable.txt"})],
                ("read", {"path": "one.txt"}),
                ("read", {"path": "src"}),
            ],
            "first-batch": [
                [("read", {"path": "one.txt"}), ("read", {"path": "src"}),
                 ("read", {"path": "src/discovery-proof.rs"}), ("exec", {"command": "cat one.txt"})],
                ("exec", {"command": "cat one.txt"}),
                ("exec", {"command": "cat one.txt"}),
                [("read", {"path": "one.txt"}), ("exec", {"command": "exit 1"})],
                ("read", {"path": "src"}),
                ("exec", {"command": "cat one.txt"}),
            ],
            "first-reads": [
                [("read", {"path": "one.txt"}), ("read", {"path": "src"})],
                ("read", {"path": "src/discovery-proof.rs"}),
            ],
        }
        if scenario in ("large-receipts", "large-receipts-progress"):
            content = ("START-AF45\n" + "".join(
                f'v_{i:05} = "item {i:05} has value"\n' for i in range(255)) + "END-6F60\n")
            plans[scenario] = [
                ("edit", {"path": "one.txt", "expected_sha256": GUARD,
                          "edits": [{"old_text": OLD, "new_text": content}]}),
                ("write", {"path": "new.txt", "mode": "create", "content": content}),
            ]
            if scenario == "large-receipts-progress":
                plans[scenario][1] = ["PROGRESS-7A64", plans[scenario][1]]
        if scenario == "read-budget":
            plans[scenario] = read_budget_fixture(work)
        if scenario == "work-budget":
            plans[scenario] = []
            for i in range(12):
                name = f"step-{i}.txt"
                (work / name).write_text(f"receipt-{i}")
                plans[scenario].append(("read", {"path": name}))
        if scenario == "image-order":
            for i, name in enumerate("ABCD", 1):
                (work / f"{name}.png").write_bytes(chart("RBGY", height=96 * i))
            plans[scenario] = [
                ("read", {"path": f"{name}.png"}) for name in "ABA"
            ] + [[("read", {"path": "C.png"}), ("read", {"path": "D.png"})],
                 ("read", {"path": "one.txt"}), ("read", {"path": "src/discovery-proof.rs"}),
                 ("read", {"path": "missing.png"}), ("read", {"path": "C.png"}),
                 ("exec", {"command": "printf image-follow-up"})]
        if scenario == "argument-layout":
            # A malformed edit, with layout before a colon as in ME-08 #48.
            arg = ('{"path":"one.txt","edits":[{"old_text":"one","bad  field"'
                   + " " * 713456 + ':[{"new_text":"  two  "}]}]}')
            plans[scenario] = [("edit", RawArguments(arg))]
        if scenario == "exec-receipt":
            plans[scenario] = exec_receipt_fixture(work)
        waiting = scenario in ("wait-timer", "wait-completion")
        if scenario == "background-steps" or waiting:
            command = ("i=0; while [ ! -f finish-job ] && [ $i -lt 200 ]; do "
                       "sleep 0.1; i=$((i+1)); done; test -f finish-job && printf job-done")
            plans[scenario] = [("exec", {"command": command, "background": True})]
            for i in range(2, 8):
                (work / f"step{i}.txt").write_text(f"result {i}")
                plans[scenario].append(("read", {"path": f"step{i}.txt"}))
            if waiting:
                plans[scenario].insert(0, ("read", {"path": "one.txt"}))
                plans[scenario][3] = ("no_reply", {"mode": "wait", "wait_secs": 1 if scenario == "wait-timer" else 12})
        maintenance = scenario in ("after-retirement", "long-retirement")
        if maintenance:
            before = 90 if scenario == "long-retirement" else 2
            plans[scenario] = maintenance_steps(base / "trial.db", read,
                                                ("read", {"path": "one.txt"}), before)
        node_test = scenario in ("device-churn", "device-directory")
        if node_test:
            plans[scenario] = [("read", {"path": "one.txt"})] * 6
        if scenario == "device-restart":
            plans[scenario] = [("read", {"path": "one.txt"}), ANSWER,
                               ("read", {"path": "one.txt"})]
        if scenario == "device-resource":
            plans[scenario] = [
                ("read", {"path": "one.txt"}),
                ("read", {"ref": {"source": "workspace:mobile-ios-fixture", "id": "/workspace/out.txt"}}),
                ("read", {"path": "one.txt"}),
            ]
        server.plan = list(plans.get(scenario, [])) + [ANSWER]
        server.offline_gemini = False
        server.model, server.token = MODEL, "offline"
        server.rows, server.previous = [], []
        server.max_requests = len(server.plan) + 1
        requests = []
        workers = []

        def capture(handler, req, meta):
            requests.append(req)
            if scenario == "argument-layout":
                return respond(handler, req, meta, opaque=True,
                               fixture_usage={"input_tokens": 60000, "output_tokens": 9201})
            if scenario == "work-budget" and len(requests) <= 12:
                # Synthetic usage only. The prior input already counts its
                # history. Adding all past outputs again would evict step 10.
                usage = {"input_tokens": 146000 + (len(requests) - 1) * 4700,
                         "output_tokens": 4600, "output_tokens_details": {"reasoning_tokens": 4500}}
                return respond(handler, req, meta, opaque=True, fixture_usage=usage)
            if scenario == "background-steps" and len(requests) == 4:
                settle_command(work, base / "trial.db", req)
            if scenario == "wait-completion" and len(requests) == 4:
                worker = threading.Thread(target=release_waiting_job, args=(work, base / "trial.db"))
                workers.append(worker)
                worker.start()
            if scenario == "wait-timer" and len(requests) == 5:
                settle_command(work, base / "trial.db", req)
            if node_test:
                change_fixture_nodes(base / "trial.db", len(requests))
            if scenario == "device-restart" and len(requests) == 2:
                change_fixture_nodes(base / "trial.db", 2)
            if scenario == "device-resource":
                db = base / "trial.db"
                if len(requests) == 1:
                    change_fixture_nodes(db, 2)
                    with closing(sqlite3.connect(db)) as conn, conn:
                        conn.execute("UPDATE execution_targets SET status='disabled' "
                                     "WHERE id='mobile-ios-fixture'")
                elif len(requests) == 3:
                    change_fixture_nodes(db, 5)
            respond(handler, req, meta, opaque=waiting or scenario in (
                "background-steps", "device-restart", "image-order"))

        server.script = capture
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for _ in range(2 if scenario == "device-restart" else 1):
                argv = ([binary, "exec", "--config-file", cfg, "--", "Check the project"]
                        if one_shot else [binary, "--config-file", cfg, "--plain"])
                result = subprocess.run(
                    argv, cwd=work, env=env,
                    input="" if one_shot else "/multi\nCheck the project\n/send\n",
                    timeout=300 if scenario == "long-retirement" else 35,
                    capture_output=True, text=True,
                )
                require(result.returncode == 0 and requests and ANSWER in result.stdout,
                        f"{scenario} received {len(requests)} requests: {(result.stdout + result.stderr)[-1100:]}")
                if one_shot or waiting:
                    require(result.stdout.count(ANSWER) == 1, "duplicate scheduled reply")
        finally:
            server.shutdown()
            thread.join()
            for worker in workers:
                worker.join()
        tools = requests[0]["tools"]
        names = [t["name"] for t in tools]
        bodies = [json.dumps(q["input"]) for q in requests]
        require(all(t["tools"] == tools for t in requests), f"{scenario} unstable schemas")
        require(not server.plan and len(requests) == server.max_requests - 1,
                f"{scenario} unexpected continuation count: {len(requests)}")
        if scenario == "legacy":
            require("list_skills" not in names and "read" in names, "unexpected baseline")
            require(BODY in bodies[1], "legacy explicit read failed")
        else:
            work_tools = EVALUATION if evaluation else MINI
            if maintenance:
                check_maintenance(requests, bodies, before)
            if scenario == "background-steps":
                check_background_steps(requests)
            if waiting:
                check_wait_steps(requests, base / "trial.db", scenario == "wait-timer")
            if node_test:
                check_fixture_nodes(base / "trial.db", requests, bodies,
                                    keep_directory=scenario == "device-directory")
            if scenario == "device-restart":
                check_restart_directory(requests)
            if scenario == "device-resource":
                entry = "(target (id mobile-ios-fixture) "
                require(entry not in bodies[1] and entry + "(status disabled)" in bodies[2]
                        and "(tool-status rejected)" in bodies[2] and entry not in bodies[3],
                        "workspace read lost its node, changed route or retained a revoked grant")
                with closing(sqlite3.connect((base / "trial.db").as_uri() + "?mode=ro", uri=True)) as conn:
                    routes = conn.execute(
                        "SELECT json_extract(payload,'$.target_id'),json_extract(payload,'$.tool_status') "
                        "FROM events INDEXED BY idx_events_topic WHERE topic='chat/tool_output' "
                        "ORDER BY rowid LIMIT 4").fetchall()
                require(routes == [("target-default", "success"), ("mobile-ios-fixture", "rejected"),
                                   ("target-default", "success")], "cross-node read silently changed routes")
            if scenario in ("core", "device-directory"):
                work_tools = CORE
            elif scenario == "scoped":
                work_tools = (CORE - {"delegate"}) | {"list_secrets", "request_secret", "browser_use", "run_program"}
                require("diagnostics" in bodies[1] and "(tool-status rejected)" in bodies[1]
                        and "System-ToolPolicy" in bodies[1], "disabled tool was not rejected")
            elif scenario == "directory":
                require("discovery-proof.rs" in bodies[1] and ".hidden.rs" not in bodies[1],
                        "recursive directory selection failed")
                require("entry_columns" in bodies[1], "directory repeated child metadata")
            elif scenario == "edit-receipt":
                require((work / "one.txt").read_text() == replacement, "wrong committed bytes")
                # One original call and one committed receipt. Preserve hunk
                # coordinates and the new digest without copying the body.
                first = requests[1]["input"]
                calls = [v for v in first if v.get("type") == "function_call"]
                require(len(calls) == 1 and calls[0]["name"] == "edit"
                        and json.loads(calls[0]["arguments"]) == plans[scenario][0][1],
                        "native edit arguments changed or repeated")
                outputs = [v for v in first if v.get("type") == "function_call_output"]
                receipts = json.dumps([v for v in first if v.get("type") != "function_call"])
                require(len(outputs) == 1 and calls[0]["call_id"] == outputs[0]["call_id"]
                        and replacement not in receipts and receipts.count("path=one.txt") == 1
                        and f'tool-call {calls[0]["call_id"]}] edits[0]' in receipts
                        and "@@ -1,1 +1,1 @@" in receipts
                        and "arguments-from-diff" not in outputs[0]["output"]
                        and "[file change @e" in outputs[0]["output"]
                        and "(file-change (ref @e" in outputs[0]["output"]
                        and receipts.count("(kind file_change)") == 0
                        and receipts.count(hashlib.sha256(replacement.encode()).hexdigest()) == 1
                        and "(tool-output (original-chars " in outputs[0]["output"],
                        "edit did not preserve a unique, noncircular reference to the committed bytes")
                prefix = requests[1]["input"]
                require(requests[2]["input"][:len(prefix)] == prefix, "edit prefix changed")
                require((work / "new.txt").read_text() == "written\n"
                        and bodies[2].count("path=new.txt") == 1
                        and "written" in bodies[2]
                        and bodies[2].count("[file change @e") == 2
                        and bodies[2].count("(file-change (ref @e") == 2,
                        "write must reference only its own preceding change")
                db = base / "trial.db"
                with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
                    for topic in ("chat/file_change", "chat/tool_output"):
                        event = conn.execute(
                            "SELECT payload FROM events INDEXED BY idx_events_topic WHERE topic=? "
                            "ORDER BY rowid LIMIT 1", (topic,),
                        ).fetchone()
                        require(event and replacement in json.loads(event[0])["text"],
                                f"missing full original diff in {topic}")
            elif scenario in ("large-receipts", "large-receipts-progress"):
                check_large_receipts(work, base / "trial.db", requests, plans[scenario], content)
            elif scenario == "argument-layout":
                check_argument_layout(base / "trial.db", work, requests, arg)
            elif scenario == "ordered-edits":
                check_ordered_edits(base / "trial.db", work, requests, tools)
            elif scenario == "exec-receipt":
                check_exec_receipts(base / "trial.db", bodies, tools)
                for previous, current in zip(requests, requests[1:]):
                    prefix = previous["input"]
                    require(current["input"][:len(prefix)] == prefix, "command prefix changed")
            elif scenario == "search":
                params = next(t["parameters"] for t in tools if t["name"] == "search")
                paths = params["properties"]["paths"]
                require("paths" not in params.get("required", []) and paths["minItems"] == 1,
                        "search must allow help alone and require nonempty file scopes")
                hint = paths.get("description", "")
                require("requires query and paths" in hint and '["."]' in hint,
                        "file search must explain the required paths on the first request")
                require("search --help" in bodies[1] and "discovery-proof.rs" in bodies[2],
                        "search help or explicitly scoped workspace search failed")
            elif scenario == "image-order":
                check_image_order(base / "trial.db", requests)
            elif scenario == "work-budget":
                for i, (prev, curr) in enumerate(zip(requests, requests[1:]), 1):
                    sent = curr["input"]
                    require(sent[:len(prev["input"])] == prev["input"],
                            f"step {i} dropped calibrated history")
                    for kind in ("reasoning", "function_call", "function_call_output"):
                        require(sum(item.get("type") == kind for item in sent) == i,
                                f"step {i} has incorrect count for {kind}")
            elif scenario == "read-budget":
                check_read_budget(base / "trial.db", bodies)
                require(requests[3]["input"][:len(requests[2]["input"])] == requests[2]["input"],
                        "bounded batch changed the next command's prefix")
            elif scenario == "read-batch":
                for previous, current in zip(requests, requests[1:5]):
                    prefix = previous["input"]
                    require(current["input"][:len(prefix)] == prefix, "lost an immutable item")
                require(bodies[4].count("(tool-step (settled-outputs ") == 2
                        and "(operation set-active-evaluation)" not in bodies[4],
                        "successful batches need durable, append-only steps")
                require("(operation set-active-evaluation)" in bodies[5]
                        and "unavailable.txt" in bodies[5], "a failed batch lost its live state")
                check_resumed_steps(requests[5:])
            elif scenario in ("first-batch", "first-reads"):
                require("(tick same-as-seed)" in bodies[1]
                        and "(tool-step (settled-outputs " in bodies[1],
                        "first settled batch did not inherit the seed clock")
                for i, (previous, current) in enumerate(zip(requests, requests[1:5])):
                    prefix = previous["input"]
                    require(current["input"][:len(prefix)] == prefix, f"{scenario}: changed step {i}")
                if scenario == "first-batch":
                    require(bodies[4].count("(operation set-active-evaluation)") == 1,
                            "nonzero process exit needs one explicit evaluation")
                    check_resumed_steps(requests[4:])
                else:
                    require("(operation set-active-evaluation)" not in bodies[-1],
                            "unexpected live evaluation after first reads")
            expected = work_tools | {"no_reply", "deliver_message"}
            if not evaluation:
                expected.add("request_user_input")
            for stale in ("list_files", "apply_patch", "git_status", "git_diff", "git_log", "schedule_tx", "request_secret"):
                if stale not in expected:
                    require(stale not in bodies[0] + json.dumps(tools), f"{scenario}: stale {stale}")
            require(set(names) == expected and len(names) == len(expected), str(names))
            if "eval" not in names:
                require("(language-card " not in bodies[0], "unexpected Yao Language Card in native profile")
            if scenario == "skill":
                require("short-description-95132" in bodies[1] and str(skill) in bodies[1],
                        "missing directory entry")
                require("HOST-PRIVATE-10029" not in bodies[1] and BODY not in bodies[1],
                        "private or full Skill leaked in discovery")
                require(BODY in bodies[2], "selected Skill body not delivered")
                require((work / "one.txt").read_text() == "two\n"
                        and (work / "created.txt").read_text() == "created", "edit failed")
            if scenario == "delegate":
                require("CHILD-OK-19043" in bodies[2], "child result not returned")
        mode = " (exec)" if one_shot else ""
        print(f"{scenario}{mode}: {len(tools)} functions, {size(tools)} compact JSON bytes")
        return tools


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--desktop-nodes", action="store_true", help="only trace Desktop node changes (needs application dependencies)")
    parser.add_argument("--baseline", type=Path)
    parser.add_argument("--long", action="store_true", help="also cross the former 90-attempt boundary")
    args = parser.parse_args()
    binary = args.binary.resolve()
    if args.desktop_nodes:
        desktop_nodes(binary)
        desktop_device_discovery(binary)
        return desktop_browser_pages(binary)
    if args.baseline:
        fixture(args.baseline.resolve(), scenario="legacy")
    first = fixture(binary, scenario="skill")
    nested = "barber-shop-site/.agents/skills"
    second = fixture(binary, scenario="skill", task_root=nested,
                     settings=f'[tools]\nprofile="mini"\ninclude=["delegate"]\ntask_skills_dir="{nested}"\n')
    require(first == second, "task Skill installation changed stable tool definitions")
    fixture(binary, scenario="interactive", evaluation=False)
    fixture(binary, scenario="delegate")
    fixture(binary, scenario="directory")
    fixture(binary, scenario="edit-receipt")
    fixture(binary, scenario="large-receipts")
    fixture(binary, scenario="large-receipts-progress")
    fixture(binary, scenario="ordered-edits")
    fixture(binary, scenario="argument-layout")
    fixture(binary, scenario="exec-receipt")
    fixture(binary, scenario="background-steps")
    fixture(binary, scenario="wait-completion")
    fixture(binary, scenario="wait-completion", one_shot=True)
    fixture(binary, scenario="wait-timer")
    fixture(binary, scenario="search")
    fixture(binary, scenario="read-budget")
    fixture(binary, scenario="image-order")
    fixture(binary, scenario="work-budget")
    fixture(binary, scenario="read-batch")
    fixture(binary, scenario="first-batch")
    fixture(binary, scenario="first-reads")
    fixture(binary, scenario="after-retirement")
    if args.long:
        fixture(binary, scenario="long-retirement")
    fixture(binary, scenario="device-churn")
    fixture(binary, scenario="device-churn", settings='[tools]\nprofile="mini"\n', evaluation=False)
    fixture(binary, scenario="device-directory", settings='[tools]\nprofile="core"\n', evaluation=False)
    fixture(binary, scenario="device-restart")
    fixture(binary, scenario="device-resource")
    fixture(binary, scenario="scoped",
            settings='[tools]\nprofile="core"\ninclude=["browser","secrets"]\nexclude=["delegate"]\n')
    fixture(binary, scenario="core", settings='[tools]\nprofile="core"\n', evaluation=False)


if __name__ == "__main__":
    main()
