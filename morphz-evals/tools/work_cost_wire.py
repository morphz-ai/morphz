"""Deterministic wire checks. This fixture never reports a provider price or hit."""

import argparse
import copy
import json
import re
import threading
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.error import HTTPError

from work_cost import PLATFORM_TOOLS, digest, environment, require, run_turn


class RawArguments(str):
    """Exact JSON supplied by a fixture, including any token-significant layout."""


def output_item(step, index):
    if isinstance(step, str):
        return {
            "type": "message",
            "id": f"msg_{index}",
            "status": "completed",
            "role": "assistant",
            "content": [{"type": "output_text", "text": step}],
        }
    name, args = step
    return {
        "type": "function_call",
        "id": f"fc_{index}",
        "status": "completed",
        "call_id": f"call_{index}",
        "name": name,
        "arguments": args if isinstance(args, RawArguments) else json.dumps(args),
    }


def respond(handler, q, meta, *, step=None, index=None, opaque=False, fixture_usage=None):
    state = handler.server
    if index is None:
        index = len(state.rows)
    if step is None:
        step = state.plan.pop(0) if state.plan else "ACK"
    if callable(step):
        step = step()
    items = (
        [output_item(s, f"{index}_{i}") for i, s in enumerate(step)]
        if isinstance(step, list)
        else [output_item(step, index)]
    )
    if opaque and not isinstance(step, str):
        items.insert(0, {"type": "reasoning", "id": f"rs_{index}",
                         "encrypted_content": f"opaque-{index}", "summary": []})
    meta["typed"] = "morphz.application.input" in json.dumps(q["input"])
    response = {
        "id": f"resp_{index}",
        "object": "response",
        "model": q["model"],
        "status": "completed",
        "output": items,
        # Exercise the usage event without inventing a billable measurement.
        "usage": fixture_usage or {"input_tokens": 0, "output_tokens": 0},
    }
    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream")
    handler.end_headers()
    for obj in [
        *(
            {"type": "response.output_item.done", "output_index": i, "item": item}
            for i, item in enumerate(items)
        ),
        {"type": "response.completed", "response": response},
    ]:
        handler.wfile.write(("data: " + json.dumps(obj) + "\n\n").encode())


def rejected(api, path, body):
    try:
        api(path, body)
    except HTTPError as exc:
        require(400 <= exc.code < 500, "expected admission rejection")
        return
    raise AssertionError("unexpected acceptance")


def domain_receipts(state):
    # Work projects the enabled search sources through Host IPC. Verify those
    # reads too, but keep them separate from the model's business calls.
    require(all(x["ok"] for x in state["observed"]), "failed Host request")
    return [x["op"] for x in state["observed"] if x["op"] != "native-search-sources"]


def check(binary, view, model="gpt-6.3-astra", *, registered=False, catalog=None):
    def check_view(handler, request, meta):
        native = {t["name"]: t for t in request["tools"]}
        if meta["posture"] == "chat" or view == "full":
            require("tool_schema" not in native, "unrequested discovery")
        if meta["posture"] == "work" and view == "full" and catalog is not None:
            for name in PLATFORM_TOOLS:
                tool = native[name]
                parameters = copy.deepcopy(tool["parameters"])
                parameters["properties"].pop("_morphz", None)
                catalog[name] = {
                    "name": name, "parameters": parameters, "description": tool["description"]
                }
        if meta["posture"] == "work" and view == "discovery":
            lookup = native["tool_schema"]["parameters"]
            require(
                set(lookup["properties"]["name"]["enum"]) == PLATFORM_TOOLS
                and PLATFORM_TOOLS <= native.keys()
                and lookup["required"] == ["name"]
                and lookup["additionalProperties"] is False,
                "lost a native entry or exposed an unscoped lookup",
            )
            require(
                "shortcut_input" not in native["mobile_system"]["parameters"]["properties"]
                and "menu_path" not in native["computer_use"]["parameters"]["properties"]
                and all(native[n]["parameters"]["additionalProperties"] for n in PLATFORM_TOOLS),
                "lost compact direct-call support",
            )
            limits = native["mobile_system"]["parameters"]["properties"]["max_results"]
            require(
                "maximum" not in limits
                and {b["description"]: b["maximum"] for b in limits["anyOf"]}
                == {"contacts_search": 20, "calendar_read": 50, "reminders_read": 50}
                and all("tool_schema" in native[n]["description"] for n in PLATFORM_TOOLS),
                "lost action-specific limits or a tool's discovery path",
            )
            if catalog is not None:
                for item in request["input"]:
                    if item.get("type") != "function_call_output":
                        continue
                    payload = item["output"]
                    if "(name tool_schema)" not in payload:
                        continue
                    data = payload.split("(text ", 1)[1]
                    text, _ = json.JSONDecoder().raw_decode(data)
                    # Negative probes return errors, never a catalog entry.
                    # Their exact count and status are checked by the caller.
                    if text.startswith("Tool execution failed:"):
                        continue
                    definition = json.loads(text)
                    require(catalog[definition["name"]] == definition, "native lookup incomplete")
                    meta.setdefault("inspected", []).append(definition["name"])
            host = next(t for t in request["tools"] if t["name"] == "host_morphz")
            properties = host["parameters"]["properties"]
            folded = {
                "reader",
                "workTask",
                "profile",
                "applications",
                "cognitive",
                "collaborators",
                "conversationSearch",
            }
            require(folded.isdisjoint(properties), "folded branch back on the wire")
            deferred = {"script", "browser", "management", "bookmarks", "cursor"}
            for field in deferred:
                shape = properties[field]
                require(
                    shape["type"] == "object"
                    and shape.get("description")
                    and "properties" not in shape
                    and "oneOf" not in shape,
                    "direct action lost its compact signature",
                )
            lookup = next(
                shape
                for shape in properties["operations"]["oneOf"]
                if shape["properties"]["action"].get("const") == "schema"
            )
            require(
                set(lookup["properties"]["field"]["enum"]) == deferred | {"rowOperations"}
                and properties["interactive"]["properties"]["columns"]["type"] == "array"
                and "create-interactive(title,interactive)" in host["description"]
                and properties["rowOperations"]["type"] == "array"
                and properties["rowOperations"]["items"] == {"type": "object", "additionalProperties": True}
                and properties["rowOperations"]["maxItems"] == 100,
                "missing typed signature lookup",
            )
        return respond(handler, request, meta)

    with (
        TemporaryDirectory() as temp,
        environment(
            binary, model, "registered" if registered else view, Path(temp), check_view
        ) as env,
    ):
        meter, ipc, conn, api, sid = env
        path = "sessions/" + sid + "/io/messages"
        require(
            api("session-io/capabilities")["initial_postures"] == ["chat", "work"],
            "capabilities",
        )

        def turn(msg, expected, plan=None):
            meter.plan = list(plan or [])
            events, replies, wire, state = run_turn(env, msg, timeout=40)
            usage = [
                p.get("cache_wire") for k, p in events if k == "runtime/model_usage"
            ]
            require(len(usage) == len(wire), "absent physical usage")
            for evidence, m in zip(usage, wire, strict=True):
                if evidence:
                    evidence = {k: v for k, v in evidence.items() if k != "sequence"}
                require(
                    evidence == m["received"],
                    "stored wire proof differs from HTTP receiver",
                )
            queued = [
                p
                for k, p in events
                if k == "runtime/model_attempt_state" and p.get("state") == "queued"
            ]
            require(
                [m["posture"] for m in wire] == expected and not meter.plan,
                "wrong provider route",
            )
            require(
                [m["posture"] for m in queued] == expected,
                "telemetry disagrees with wire",
            )
            require(
                len({(p["root_turn_id"], p["thread_id"]) for p in queued}) == 1,
                "extra thread",
            )
            require(
                len(replies) == 1 and replies[0]["text"] == "ACK",
                "duplicate or missing reply",
            )
            require(
                all(
                    m["host"] == ("none" if m["posture"] == "chat" else view)
                    for m in wire
                ),
                "tool projection",
            )
            require(
                [p["tool_view"] for p in queued]
                == [
                    "chat"
                    if m["posture"] == "chat"
                    else "discovery-v1"
                    if view == "discovery"
                    else "full"
                    for m in wire
                ],
                "telemetry disagrees with tool projection",
            )
            checkpoints = conn.execute(
                "SELECT json_extract(payload,'$.posture') FROM events WHERE topic='runtime/turn_posture' AND root_turn_id=? ORDER BY rowid",
                (queued[0]["root_turn_id"],),
            ).fetchall()
            require(
                [v for (v,) in checkpoints] == list(dict.fromkeys(expected)),
                "wrong durable posture boundaries",
            )
            return wire, state

        # Hold an admitted Work call in flight while an unrelated parallel
        # input arrives on the same Session. Exercise ordinary HTTP through
        # Rust SDK and typed Session IO together. Neither may take over.
        entered = threading.Event()
        release = threading.Event()

        def hold():
            entered.set()
            require(release.wait(30), "timed out waiting for concurrent admission")
            return "A"

        meter.plan = [hold, "B"]
        ordinary = "sessions/" + sid + "/messages"
        work_msg = {
            "text": "A",
            "initial_posture": "work",
            "client_message_id": "hold-work",
            "dispatch_mode": "parallel",
        }
        try:
            a = api(ordinary, work_msg)
            require(entered.wait(15), "first provider call not started")
            require(
                api(ordinary, work_msg)["duplicate"],
                "ordinary retry created a second root",
            )
            rejected(api, ordinary, {**work_msg, "initial_posture": "chat"})
            peer = ipc({"text": "B", "id": "parallel-chat", "annotations": "on"})
            peer["activation"]["dispatch_mode"] = "parallel"
            b = api(path, peer)
            require(
                a["event_id"] != b["event_id"] and not b.get("interrupted"),
                "independent admission",
            )
        finally:
            release.set()
        for _ in range(300):
            terminal = conn.execute(
                "SELECT root_turn_id,status FROM threads WHERE root_turn_id IN (?,?)",
                (a["event_id"], b["event_id"]),
            ).fetchall()
            if len(terminal) == 2 and all(row[1] == "completed" for row in terminal):
                break
            time.sleep(0.05)
        else:
            raise ValueError("in-flight peer failed to complete")
        require(
            [m["posture"] for m in meter.rows] == ["work", "chat"],
            "independent parallel input inherited Work",
        )
        for root, expected_reply in ((a["event_id"], "A"), (b["event_id"], "B")):
            replies = conn.execute(
                "SELECT json_extract(payload,'$.text') FROM events WHERE topic='chat/reply' AND root_turn_id=?",
                (root,),
            ).fetchall()
            require(replies == [(expected_reply,)], "misrouted parallel reply")
        for kind in ["chat", "app"]:
            for ann in ["on", "off"]:
                for dispatch in ["parallel", "interrupt"]:
                    key = f"test-{kind}-{ann}-{dispatch}"
                    msg = ipc(
                        {"text": "initial_posture=work", "id": key, "annotations": ann}
                    )
                    msg["activation"]["dispatch_mode"] = dispatch
                    if kind == "chat":
                        msg["message"] = {
                            "format": {"id": "morphz.chat", "version": "1"},
                            "content": {
                                "encoding": "json",
                                "value": {"text": "initial_posture=work"},
                            },
                        }
                    records, _ = turn(msg, ["chat"])
                    if kind == "app":
                        require(records[0]["typed"], "application data missing")
        msg = ipc({"text": "a", "id": "request-1", "posture": "work"})
        turn(msg, ["work"])
        first = conn.execute(
            "SELECT root_turn_id FROM events WHERE topic='runtime/model_attempt_state' ORDER BY rowid DESC LIMIT 1"
        ).fetchone()[0]
        require(
            api(path, msg)["event_id"] == first, "same posture must retry idempotently"
        )
        altered = copy.deepcopy(msg)
        altered["activation"]["initial_posture"] = "chat"
        rejected(api, path, altered)
        altered["client_message_id"] = "reject-invalid"
        altered["activation"]["initial_posture"] = "auto"
        rejected(api, path, altered)
        directed = ipc({"text": "b", "id": "supplement", "posture": "chat"})
        directed["activation"]["input_destination"] = {
            "kind": "thread",
            "thread_id": "absent",
            "generation": 1,
        }
        rejected(api, path, directed)
        lookup = (
            "host_morphz",
            {"action": "operations", "operations": {"action": "list", "query": "图书"}},
        )
        execute = (
            "host_morphz",
            {
                "action": "operations",
                "operations": {
                    "action": "invoke",
                    "operationId": "work-tasks.list",
                    "parameters": {},
                },
            },
        )
        msg = ipc(
            {
                "text": "check",
                "id": "request-2",
                "posture": "chat",
                "annotations": "off",
            }
        )
        wire, state = turn(
            msg,
            ["chat", "work", "work", "work"],
            [("morph", {"to": "work", "reason": "query"}), lookup, execute],
        )
        require(
            domain_receipts(state) == ["lookup.list", "work-tasks.list"],
            "domain receipts",
        )
        require(
            len({(m["schema"], m["cache_key"]) for m in wire[1:]}) == 1,
            "discovery changed tools or routing",
        )
        # The switch includes the native morph call/result after the Work
        # seed. After the first lookup this single-thread Responses fixture
        # must preserve the entire prior input, including its evaluation.
        require(
            wire[2]["matched"] == 2
            and wire[3]["matched"] == wire[3]["prior"]
            and wire[3]["matched"] > 2,
            "seed or observation changed after lookup",
        )
        # A known field omitted from the short signature must still get to
        # the real local resolver. Neither call is preceded by a schema request.
        direct, state = turn(
            ipc({"text": "known inputs", "id": "direct-inputs", "posture": "work"}),
            ["work"] * 3,
            [
                ("resolve_target", {"kind": "in_process_local", "allow_offline_queue": False}),
                ("host_morphz", {"action": "projects", "management": {"action": "list", "limit": 1}}),
            ],
        )
        require(
            state["tool_statuses"] == [
                {"name": "resolve_target", "status": "success"},
                {"name": "host_morphz", "status": "success"},
            ]
            and domain_receipts(state) == ["projects"]
            and all(r["schema"] == wire[1]["schema"] for r in direct),
            "known native or Host inputs cannot be used directly",
        )
        requests = [
            (
                "host_morphz",
                {
                    "action": "operations",
                    "operations": {
                        "action": "schema",
                        **args,
                    },
                },
            )
            for args in (
                {"field": "script"},
                {"field": "script", "variant": "command.create-item"},
                {"field": "browser"},
                {"field": "management"},
                {"field": "bookmarks"},
                {"field": "rowOperations"},
                {"field": "cursor"},
            )
        ]
        detail, state = turn(
            ipc({"text": "inspect inputs", "id": "signatures", "posture": "work"}),
            ["work"] * (len(requests) + 1),
            requests,
        )
        require(
            domain_receipts(state) == ["lookup.schema"] * len(requests)
            and state["total"] == 0,
            "unavailable signature or unexpected write",
        )
        require(
            {m["schema"] for m in detail} == {wire[1]["schema"]}
            and len({m["cache_key"] for m in detail}) == 1,
            "inspecting inputs changed the registered contract or its cache identity",
        )
        if view == "discovery":
            calls = [("tool_schema", {"name": n}) for n in sorted(PLATFORM_TOOLS)]
            inspected, state = turn(
                ipc({"text": "inspect only", "id": "native-parameters", "posture": "work"}),
                ["work"] * (len(calls) + 1),
                calls,
            )
            require(
                state["lookups"] == ["success"] * len(calls)
                and not domain_receipts(state)
                and state["total"] == 0
                and all(m["schema"] == wire[1]["schema"] for m in inspected)
                and len({m["cache_key"] for m in inspected}) == 1
                and all(m["matched"] == m["prior"] for m in inspected[1:]),
                "native lookup changed prefix, executed a business operation or failed",
            )
            if catalog is not None:
                require(
                    {n for m in inspected for n in m.get("inspected", [])} == PLATFORM_TOOLS,
                    "missing native result on wire",
                )
            _, denied = turn(
                ipc({"text": "refuse misuse", "id": "invalid-query", "posture": "work"}),
                ["work"] * 3,
                [
                    ("tool_schema", {"name": "read"}),
                    ("tool_schema", {"name": "mobile_system", "action": "contacts_search"}),
                ],
            )
            require(
                denied["tool_statuses"] == [{"name": "tool_schema", "status": "error"}] * 2
                and not domain_receipts(denied),
                "schema lookup accepted an out-of-scope tool or execution arguments",
            )
        turn(ipc({"text": "plain", "id": "request-3", "posture": "chat"}), ["chat"])
        require(wire[1]["received"] is not None, "missing Work cache identity")
        return wire[1]


def check_session_scope(binary, private, *, gateway=False):
    """Hold B on the wire while A advances its own seed and tool history."""
    owner, peer = ("wire-alice", "wire-bob") if gateway else (None, None)
    with (
        TemporaryDirectory() as d,
        environment(
            binary,
            "gpt-6.3-astra",
            "registered",
            Path(d),
            respond,
            max_requests=12,
            gateway_principal=owner,
        ) as env,
    ):
        meter, ipc, conn, api, sid = env
        ctx = conn.execute(
            "SELECT context_id FROM sessions WHERE id=?", (sid,)
        ).fetchone()[0]
        other = "wire-sibling-bluebook"
        marker = "UNIQUE_BLUEBOOK_PARALLEL_INPUT"
        api(
            "sessions",
            {
                "id": other,
                "title": "Bluebook",
                "agent_id": api("admin/status")["agent_id"],
                "mount": {"type": "existing_context", "context_id": ctx},
                "context_sharing": "isolated" if private == "peer" else "shared",
            },
            principal=peer,
        )
        if gateway:
            bindings = conn.execute(
                "SELECT session_id,principal_id FROM session_principal_bindings "
                "WHERE session_id IN (?,?) AND unbound_at IS NULL",
                (sid, other),
            ).fetchall()
            require(
                set(bindings) == {(sid, owner), (other, peer)}, "wrong session owners"
            )

        def isolate(session):
            policy = api(
                f"sessions/{session}/policy",
                {"context_sharing": "isolated"},
                method="PATCH",
                principal=peer if session == other else owner,
            )
            require(policy["context_sharing"] == "isolated", "scope change rejected")

        if private == "current":
            isolate(sid)
        previous = []
        forbidden = [other, marker, "[event unavailable]"]
        if gateway:
            forbidden.append(peer)

        def inspect(request, meta):
            body = json.dumps(request["input"])
            meta["parts"] = [digest(item) for item in request["input"]]
            # The gateway's first-encounter state can require a replaceable
            # final evaluation. Never discount an immutable input/tool step.
            meta["tail"] = "(operation set-active-evaluation)" in json.dumps(
                request["input"][-1]
            )
            meta["reader_session"] = sid in body or (gateway and owner in body)
            meta["foreign"] = any(token in body for token in forbidden)
            meta["active_peer"] = "(concurrent-activations (activation " in body
            meta["peer_input"] = marker in body

        meter.before_forward = inspect

        def message(key, text):
            msg = ipc({"id": key, "text": text, "posture": "work"})
            msg["activation"]["dispatch_mode"] = "parallel"
            return msg

        def turn(n, plan, *, visible=False, rebase=False):
            nonlocal previous
            count = len(plan)
            meter.plan = plan
            events, replies, wire, state = run_turn(
                env, message(f"a-{n}", f"Inventory {n}"), timeout=25
            )
            usage = [p for k, p in events if k == "runtime/model_usage"]
            require(
                len(wire) == len(usage) == count
                and len(replies) == 1
                and not state["writes"],
                "unexpected peer or tool effects",
            )
            for index, (sent, row) in enumerate(zip(wire, usage)):
                view = row["context_shadow"]["view"]
                proof = {k: v for k, v in row["cache_wire"].items() if k != "sequence"}
                require(sent["received"] == proof, "peer request differs from receipt")
                require(
                    sent["active_peer"] == visible and sent["peer_input"] == visible,
                    f"wrong work visibility in {private} turn {n}",
                )
                if not shared:
                    require(
                        not sent["foreign"],
                        "private work survived in a physical input item",
                    )
                if rebase and index == 0:
                    require(view["new_seed"], "revocation retained a shared seed")
                elif previous:
                    require(
                        view["delta_reason"] == "reuse",
                        f"unexpected rebase in {private} turn {n}",
                    )
                    if n == 3 and index == 0:
                        require(
                            sent["parts"][: len(previous)] == previous,
                            "peer changed a previously immutable message",
                        )
                previous = sent["parts"][:-1] if sent["tail"] else sent["parts"]

        shared = private is None
        turn(1, ["ok"])
        turn(2, ["ok"])
        entered, release = threading.Event(), threading.Event()

        def hold():
            entered.set()
            require(release.wait(45), "peer wait timed out")
            return "done"

        meter.plan = [hold]
        try:
            root = api(
                f"sessions/{other}/io/messages", message("b", marker), principal=peer
            )["event_id"]
            require(entered.wait(15), "peer never reached provider")
            require(
                meter.rows[-1]["reader_session"] == shared,
                "scope must also apply when B reads A",
            )
            thread = conn.execute(
                "SELECT id FROM threads WHERE root_turn_id=?", (root,)
            ).fetchone()[0]
            forbidden.extend([root, thread])
            tool = (
                "host_morphz",
                {
                    "action": "operations",
                    "operations": {
                        "action": "invoke",
                        "operationId": "work-tasks.list",
                        "parameters": {},
                    },
                },
            )
            turn(3, [tool, "ok"], visible=shared)
            turn(4, ["ok"], visible=shared)
            if shared:
                isolate(other)
                shared = False
                turn(5, ["ok"], rebase=True)
            turn(6, ["ok"])
        finally:
            release.set()
        for _ in range(150):
            if (
                conn.execute(
                    "SELECT status FROM threads WHERE id=?", (thread,)
                ).fetchone()[0]
                == "completed"
            ):
                break
            time.sleep(0.1)
        else:
            raise AssertionError("peer failed to finish independently")
        turn(7, ["ok"])


def check_recall_promotion(binary, annotations):
    """Adopt the pending batch exactly once, without importing a Chat lineage."""
    markers = ("FIRST_SOURCE_71435", "SECOND_SOURCE_62835")

    def capture(handler, request, meta):
        body = json.dumps(request["input"])
        meta["sources"] = [body.count(marker) for marker in markers]
        meta["source_order"] = [
            marker for item in request["input"][2:4] for marker in markers
            if marker in json.dumps(item)
        ]
        respond(handler, request, meta)

    with (
        TemporaryDirectory() as temp,
        environment(binary, "gpt-6.3-astra", "registered", Path(temp), capture) as env,
    ):
        meter, ipc, conn, _, _ = env
        recalls = []
        for i, text in enumerate(markers):
            meter.plan = ["ok"]
            msg = ipc({"id": f"source-{i}", "text": text, "annotations": annotations})
            run_turn(env, msg, timeout=40)
            seq = conn.execute(
                "SELECT rowid FROM events WHERE topic='chat/user_message' ORDER BY rowid DESC LIMIT 1"
            ).fetchone()[0]
            recalls.append(("recall", {"event_id": f"@e{seq}"}))

        # Keep one earlier completed batch in the canonical view and return a
        # second batch immediately before morph. Only the latter is pending.
        meter.plan = [
            recalls[0],
            recalls,
            ("morph", {"to": "work", "reason": "read tasks"}),
            (
                "host_morphz",
                {
                    "action": "operations",
                    "operations": {
                        "action": "invoke",
                        "operationId": "work-tasks.list",
                        "parameters": {},
                    },
                },
            ),
            "done",
        ]
        msg = ipc({"id": "promote", "text": "read tasks", "annotations": annotations})
        events, replies, wire, state = run_turn(env, msg, timeout=40)
        require(len(replies) == 1 and not meter.plan, "missing promotion delivery")
        require(
            [r["posture"] for r in wire] == ["chat"] * 3 + ["work"] * 2
            and domain_receipts(state) == ["work-tasks.list"],
            "unexpected route or duplicate work",
        )
        promoted, resumed = wire[-2:]
        require(
            promoted["sources"] == resumed["sources"] == [3, 2]
            and promoted["source_order"] == list(markers)
            and promoted["schema"] == resumed["schema"]
            and promoted["cache_key"] == resumed["cache_key"]
            and resumed["matched"] >= 4,
            "Work must retain the system, seed and both recalled sources",
        )
        views = [
            p["context_shadow"]["view"] for k, p in events if k == "runtime/model_usage"
        ]
        require(
            views[-2]["delta"]
            and views[-2]["new_seed"]
            and views[-2]["delta_reason"] == "work_escalation"
            and views[-1]["delta"]
            and not views[-1]["new_seed"]
            and views[-1]["delta_reason"] == "reuse",
            "promotion and continuation should share a single Work seed",
        )
        calls = [p for k, p in events if k == "chat/assistant_call"]
        seed = calls[-2]["prompt_cache_transport_seed"]
        outputs = conn.execute(
            """SELECT id FROM events WHERE topic='chat/tool_output'
               AND payload->>'tool_name'='recall' ORDER BY rowid"""
        ).fetchall()
        # Concurrent tools may finish in either order. The model must see the
        # call order (checked above), not the order of database commits.
        require(
            len(outputs) == 3
            and sorted(d["observation_id"] for d in seed["initial_deltas"])
            == sorted(row[0] for row in outputs[1:]),
            "Work seed must start with exactly the latest complete receipt batch",
        )


def check_native_retirement(binary):
    """A real Runtime and typed Desktop input. The upstream is scripted."""
    previous = []
    observed = []
    reference = None

    def capture(handler, q, meta):
        nonlocal previous, reference
        items = q["input"]
        outputs = [i for i in items if i.get("type") == "function_call_output"]
        native = [i["call_id"] for i in items if i.get("type") == "function_call"]
        require(sorted(native) == sorted(o["call_id"] for o in outputs), "unpaired calls")
        encrypted = [i["encrypted_content"] for i in items if i.get("type") == "reasoning"]
        if len(observed) == 1:
            # Resolve the address exactly as the model must, never via SQLite.
            require(len(outputs) == 1, "expected first native tool result")
            reference = re.search(r"\(observation \(ref (@e[0-9]+)\)", outputs[0]["output"])[1]
        observed.append((items[:len(previous)] == previous, native, encrypted))
        previous = items
        respond(handler, q, meta, opaque=True)

    with (
        TemporaryDirectory() as temp,
        environment(binary, "gpt-6.3-astra", "registered", Path(temp), capture) as env,
    ):
        meter, ipc, _, _, _ = env
        work = (
            "host_morphz",
            {"action": "operations", "operations": {
                "action": "invoke", "operationId": "work-tasks.list", "parameters": {}
            }},
        )

        def retire():
            require(reference, "no model-visible observation reference")
            return ("context_tx", {
                "transaction": f"(context-tx (base-version 0) (reason done) (retire {reference}))"
            })

        meter.plan = [work, work, retire, work, work, "done"]
        msg = ipc({"id": "retire", "text": "read tasks", "posture": "work", "annotations": "on"})
        events, replies, wire, state = run_turn(env, msg, timeout=60)
        require(len(replies) == 1 and state["maintenance"] == 1 and len(wire) == 6, "retirement or delivery")
        require(observed[2] == (True, ["call_1", "call_2"], ["opaque-1", "opaque-2"]), "lost the Desktop tail")
        for _, calls, opaque in observed[3:]:
            require("call_1" not in calls and "opaque-1" not in opaque, "retired result resurfaced")
        require("opaque-5" in observed[-1][2], "native continuation never resumed")
        require("opaque-" not in json.dumps(replies), "private state in delivery")
        # Terminal replies have an assistant_call event with no tool calls.
        issued = [c["id"] for k, body in events if k == "chat/assistant_call"
                  for c in body["tool_calls"]]
        require(issued == [f"call_{i}" for i in range(1, 6)], "unexpected tool batch")
        results = env[2].execute(
            "SELECT rowid FROM events WHERE topic='chat/tool_output' ORDER BY rowid LIMIT 6"
        ).fetchall()
        require(len(results) == 5, "missing or duplicate tool result")


def check_maintenance(binary):
    """A retirement can settle Work only when a new user turn starts."""
    with (
        TemporaryDirectory() as temp,
        environment(
            binary, "gpt-6.3-astra", "registered", Path(temp), respond, short_idle=True
        ) as env,
    ):
        meter, ipc, conn, _, _ = env
        work = (
            "host_morphz",
            {
                "action": "operations",
                "operations": {
                    "action": "invoke",
                    "operationId": "work-tasks.list",
                    "parameters": {},
                },
            },
        )

        def send(label, expected, *calls, posture=None, maintenance=0):
            meter.plan = list(calls)
            msg = ipc({"id": label, "text": label, "posture": posture})
            events, replies, wire, state = run_turn(env, msg, timeout=40)
            require([r["posture"] for r in wire] == expected, label + " route")
            require(len(replies) == 1 and not meter.plan, label + " delivery")
            require(state["maintenance"] == maintenance, label + " transactions")
            require(state["total"] == 0, label + " unexpected write")
            return [
                p["posture_reason"]
                for k, p in events
                if k == "runtime/model_attempt_state" and p["state"] == "queued"
            ]

        def tx(version, operation):
            return (
                "context_tx",
                {
                    "transaction": f"(context-tx (base-version {version}) (reason done) {operation})",
                },
            )

        def target():
            return conn.execute(
                """SELECT rowid FROM events WHERE topic='chat/tool_output'
                   AND payload->>'tool_name'='host_morphz' ORDER BY rowid DESC LIMIT 1"""
            ).fetchone()[0]

        send("initial", ["chat"])
        send(
            "query",
            ["chat", "work", "work"],
            ("morph", {"to": "work", "reason": "read tasks"}),
            work,
        )
        time.sleep(1.1)
        for i in range(4):
            send(f"follow-{i}", ["work"])
        send("append", ["work", "work"], tx(0, "(checkpoint example)"), maintenance=1)
        send("no-retire", ["work"])
        recall = ("recall", {"event_id": f"@e{target()}"})
        reasons = send(
            "retire",
            ["work", "work", "work"],
            recall,
            tx(1, f"(retire @e{target()})"),
            maintenance=1,
        )
        require(reasons[-1] == "resumed_work", "settled in the middle of a turn")
        require(
            send("plain", ["chat"]) == ["context_maintenance"],
            "lost the retirement boundary when the turn finished",
        )
        send("resume", ["work", "work"], work, posture="work")
        for i in range(3):
            send(f"before-work-{i}", ["work"])
        send(
            "active",
            ["work", "work", "work"],
            tx(2, f"(retire @e{target()})"),
            work,
            maintenance=1,
        )
        send("still-working", ["work"])
        send("explicit", ["work", "work"], work, posture="work")
        for i in range(3):
            send(f"still-hot-{i}", ["work"])
        send(
            "pinned",
            ["work", "work"],
            tx(3, f"(retire @e{target()})"),
            posture="work",
            maintenance=1,
        )
        send("force-chat", ["chat"], posture="chat")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, required=True)
    binary = parser.parse_args().bin.resolve()
    for private in ("current", "peer", None):
        check_session_scope(binary, private)
        check_session_scope(binary, private, gateway=True)
    check_maintenance(binary)
    check_native_retirement(binary)
    for annotations in ("on", "off"):
        check_recall_promotion(binary, annotations)
    catalog = {}
    full, lean = [check(binary, v, catalog=catalog) for v in ("full", "discovery")]
    require(
        full["schema"] != lean["schema"] and full["native_contract"] == lean["native_contract"],
        "unexpected schema drift",
    )
    registered = check(binary, "discovery", registered=True)
    require(
        registered["schema"] == lean["schema"],
        "GPT shipped schema differs from evaluated one",
    )
    flash_catalog = {}
    flash_full = check(binary, "full", "deepseek-flash", catalog=flash_catalog)
    flash = check(binary, "discovery", "deepseek-flash", registered=True, catalog=flash_catalog)
    require(
        flash["schema"] != flash_full["schema"]
        and flash["native_contract"] == flash_full["native_contract"],
        "Flash changed core tools or native routing",
    )
    print(
        "Session isolation, concurrent Delta, typed chat, posture, maintenance, idempotency, upgrade, delivery, discovery and stable work prefixes passed"
    )
