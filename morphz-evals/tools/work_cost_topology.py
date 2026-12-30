"""Offline interaction tests for the real Application -> Runtime -> Responses path.

Compare A to its own preceding request, never just to whichever sibling completed
last. Keep only message digests and synthetic canaries. No inference or pricing.
"""

import argparse
import hashlib
import json
import re
import sqlite3
import threading
import time
from contextlib import closing, contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import digest, environment, offline_exec_without_service, require, run_turn
from work_cost_wire import respond

READ = ("read", {"path": "ledger.txt"})
CANARY = "COBALT_981_ONLY_IN_THE_FILE"
PEER = "VIOLET_461_ONLY_IN_PEER_INPUT"
MODEL = "gpt-6.3-astra"
LIMIT = 16


def inspect(request, meta):
    items = request["input"]
    body = json.dumps(items)
    meta["file"] = CANARY in body
    meta["peer"] = PEER in body
    meta["history"] = "TESTHISTORY_717" in body
    meta["mind"] = "TESTFRAME_998" in body
    meta["tools_seen"] = sorted(tool["name"] for tool in request["tools"])
    meta["effort"] = request["reasoning"]["effort"]
    meta["parts"] = [digest(item) for item in items]
    # Only a terminal state update / current receipt is replaceable here.
    # Do not discount evaluation information baked into the Seed itself.
    stable = len(items)
    for item in reversed(items):
        content = item.get("content", [])
        text = (
            content
            if isinstance(content, str)
            else "".join(part.get("text", "") for part in content)
        ).lstrip()
        if not (
            text.startswith("(current-response-annotations ")
            or (
                text.startswith("(context-delta ")
                and "(operation set-active-evaluation)" in text
            )
        ):
            break
        stable -= 1
    require(stable > 0, "missing stable input")
    meta["stable"] = stable


def correlate(conn, sent):
    # Completion order can differ from dispatch order. Reconcile *all* calls,
    # including a peer that finishes outside run_turn's polling interval.
    events = conn.execute(
        "SELECT payload FROM events INDEXED BY idx_events_topic "
        "WHERE topic='runtime/model_usage' ORDER BY rowid DESC LIMIT ?",
        (LIMIT + 1,),
    ).fetchall()
    require(len(events) == len(sent) <= LIMIT, "incomplete usage")
    usage = {}
    for (body,) in events:
        row = json.loads(body)
        rid = row["cache_wire"]["request"]
        require(rid not in usage, "ambiguous wire evidence")
        usage[rid] = row
    for wire in sent:
        proof = wire["received"]
        row = usage.pop(proof["request"])
        require(
            proof == {k: v for k, v in row["cache_wire"].items() if k != "sequence"},
            "request mismatch",
        )
        require(
            wire["effort"] == row["effective_reasoning_effort"], "wrong effort on wire"
        )
        wire["reason"] = row["context_shadow"]["view"]["delta_reason"]
        wire["thread"] = row["thread_id"]
        wire["session"] = row["session_id"]
        wire["version"] = row["context_snapshot_version"]
    require(not usage, "missing physical requests")


def continuity(name, before, after, expected="reuse"):
    require(before["session"] == after["session"], name + " mixed sessions")
    require(
        before["received"]["properties"] == after["received"]["properties"],
        name + " changed request properties including key, tools or effort",
    )
    n = before["stable"]
    matched = 0
    for a, b in zip(before["parts"][:n], after["parts"]):
        if a != b:
            break
        matched += 1
    reason = after["reason"]
    label = f"{name}: {reason}, {matched}/{n} stable items"
    accepted = (expected,) if isinstance(expected, str) else expected
    require(matched == n and n > 0 and reason in accepted, label)
    print("PASS", label)


class Fixture:
    def __init__(self, env, temp, sharing):
        self.env = env
        self.meter, self.ipc, self.conn, self.api, self.a = env
        self.meter.before_forward = inspect
        self.b = self.a
        if sharing:
            self.b = "peer-session"
            context = self.conn.execute(
                "SELECT context_id FROM sessions WHERE id=?", (self.a,)
            ).fetchone()[0]
            self.api(
                "sessions",
                {
                    "id": self.b,
                    "title": "Peer",
                    "agent_id": self.api("admin/status")["agent_id"],
                    "mount": {"type": "existing_context", "context_id": context},
                    "context_sharing": sharing,
                },
            )
        (temp / "work" / "ledger.txt").write_text(CANARY, encoding="utf-8")

    def message(self, label, effort):
        self.meter.expected_effort = effort
        msg = self.ipc(
            {"text": PEER if label == "peer" else label, "id": label, "posture": "work"}
        )
        msg["activation"].update(dispatch_mode="parallel", reasoning_effort=effort)
        return msg

    def turn(self, label, *plan, other=False, effort="high", commits=0):
        self.meter.plan = list(plan)
        sid = self.b if other else self.a
        _, replies, wire, state = run_turn(
            (*self.env[:4], sid), self.message(label, effort), timeout=35
        )
        require(
            replies
            and not self.meter.plan
            and not state["writes"]
            and state["maintenance"] == commits,
            label + " incomplete or unexpected side effect",
        )
        return wire

    @contextmanager
    def overlap(self, effort, spawn=False, *, label="peer"):
        # Hold actual model calls on the local endpoint. No fabricated thread
        # rows, clock sleeps for ordering, or guessed completion sequence.
        entered = threading.Barrier(3 if spawn else 2, timeout=25)
        release = threading.Event()

        def hold():
            entered.wait()
            require(release.wait(90), "held peer timed out")
            return "done"

        index = len(self.meter.rows)
        self.meter.plan = [hold]
        if spawn:
            call = (
                "schedule_tx",
                {
                    "operations": [
                        {
                            "op": "spawn",
                            "client_id": "A",
                            "intent": "Inventory",
                            "lifetime": "attached",
                        }
                    ],
                    "_morphz": {
                        "intent": "Count",
                        "execution": {"title": "Count", "progress": "Counting"},
                    },
                },
            )
            self.meter.plan = [call, hold, hold]
        try:
            msg = self.api(
                f"sessions/{self.b}/io/messages", self.message(label, effort)
            )
            entered.wait()
            yield self.meter.rows[index:]
        finally:
            release.set()
        for _ in range(250):
            if self.conn.execute(
                "SELECT 1 FROM threads WHERE root_turn_id=? AND status='completed' LIMIT 1",
                (msg["event_id"],),
            ).fetchone():
                return
            time.sleep(0.1)
        raise TimeoutError("late peer did not settle")

    def baseline(self, name, *, note=False):
        (first,) = self.turn("TESTHISTORY_717")
        if note:
            tx = (
                "context_tx",
                {
                    "transaction": "(context-tx (base-version 0) (reason audit) (create audit-sky (note TESTFRAME_998)))"
                },
            )
            writer, committed = self.turn("note", tx, commits=1)
        (base,) = self.turn("baseline")
        correlate(self.conn, self.meter.rows)
        require(
            first["reason"] == "initial" and first["session"] == self.a,
            name + " contaminated seed",
        )
        if note:
            continuity(name + "/note", first, writer)
            continuity(name + "/commit", writer, committed, "append_mind")
            continuity(name + "/baseline", committed, base)
        else:
            continuity(name + "/baseline", first, base)
        return base

    def finish(self, name):
        (resumed,) = self.turn("resumed")
        (following,) = self.turn("following")
        correlate(self.conn, self.meter.rows)
        continuity(name + "/following", resumed, following)
        return resumed, following


def peer_case(f, name, case, sharing):
    base = f.baseline(name)
    if case == "effort":
        (peer,) = f.turn("peer", other=True, effort="low")
        previous = base
    else:
        with f.overlap("low" if case == "late-low" else "high") as held:
            (peer,) = held
            during, previous = f.turn("while-running", READ)

    resumed, _ = f.finish(name)
    require(
        peer["session"] == f.b and peer["peer"] and resumed["peer"],
        "peer event missing",
    )
    if case != "effort":
        require(
            during["peer"] and previous["file"], "parallel continuation not exercised"
        )
        continuity(name + "/active", base, during)
        continuity(name + "/tool", during, previous)
    if case != "parallel":
        require(
            peer["effort"] == "low" and resumed["effort"] == "high",
            "effort not applied",
        )
    return continuity(
        name + "/resume",
        previous,
        resumed,
    )


def check_shared_input_steps(f, name, shared):
    """The whole previous input must survive a peer starting and finishing."""
    def capture(q, meta):
        inspect(q, meta)
        body = json.dumps(q["input"])
        meta["snapshots"] = body.count("(peer-state ")
        meta["first"] = "ACTIVE_PEER_71" in body
        meta["second"] = "ACTIVE_PEER_72" in body

    f.meter.before_forward = capture
    base = f.baseline(name)
    with f.overlap("high", label="ACTIVE_PEER_71"):
        (running,) = f.turn("first-overlap")
    with f.overlap("high", label="ACTIVE_PEER_72"):
        (changed,) = f.turn("second-overlap")
    (idle,) = f.turn("after-completion")
    f.meter.restart_runtime()
    (resumed,) = f.turn("after-restart")
    correlate(f.conn, f.meter.rows)
    require(
        running["first"] == shared and not running["second"]
        and changed["first"] == shared and changed["second"] == shared
        and resumed["first"] == shared and resumed["second"] == shared,
        name + " visibility changed",
    )
    if shared:
        require(running["snapshots"] == 1 and changed["snapshots"] == 2,
                name + " concurrent branches not exercised")
    else:
        require(resumed["snapshots"] == 0, name + " exposed isolated activity")
    before = base
    for after in (running, changed, idle, resumed):
        continuity(name, before, after)
        require(after["parts"][:len(before["parts"])] == before["parts"],
                name + " replaced last item")
        before = after


def split_family(family):
    start, continuation = [w for w in family if w["thread"] == family[0]["thread"]]
    (child,) = [w for w in family if w["thread"] != start["thread"]]
    require(start["peer"] and continuation["peer"], "missing parent input")
    return start, child, continuation


def inspect_parent_calls(request, meta):
    """Keep the verified receipt digest, never its arguments, in the test meter."""
    inspect(request, meta)
    items = request["input"]
    for pos, call in enumerate(items):
        if call.get("type") != "function_call" or call["name"] not in ("schedule_tx", "delegate"):
            continue
        name = call["name"]
        require("native_parent" not in meta and pos + 1 < len(items), "unexpected native batch")
        output = items[pos + 1]
        require(output.get("type") == "function_call_output"
                and output["call_id"] == call["call_id"], "wrong parent receipt")
        anchor = f'(tool-call (id {call["call_id"]}) (name {name}))'
        source = f'{anchor[:-1]} (arguments {json.dumps(call["arguments"])}))'
        canonical = output["output"]
        # Reconstruct exactly what a new root must see after losing access
        # to the native pair. The following turn must match this whole digest.
        if anchor in canonical:
            require(canonical.count(anchor) == 1 and source not in canonical,
                    "ambiguous native parent source")
            canonical = canonical.replace(anchor, source)
        require(canonical.count(source) == 1, "receipt lacks exact original invocation")
        # digest is order-sensitive. Use the Runtime's wire key order.
        receipt = digest({
            "content": [{"text": canonical, "type": "input_text"}], "role": "user"
        })
        meta["native_parent"] = name, pos, receipt
        if name == "delegate":
            require(pos + 2 < len(items) and "(topic chat/delegate)" in json.dumps(items[pos+2]),
                    "missing delegation request event")


def check_parent_followup(name, before, after, tool, *, waiting=None):
    """A user followup must see the same evidence, without inheriting native calls."""
    require(before["thread"] != after["thread"], "followup must be a new root")
    seen, pos, receipt = before["native_parent"]
    require(seen == tool and "native_parent" not in after and pos + 2 < before["stable"],
            "native call crossed roots or group result missing")
    require(before["received"]["properties"] == after["received"]["properties"]
            and before["session"] == after["session"] and after["reason"] == "reuse",
            "followup changed route, session or seed")
    # Native rendering puts call/output together. In the original Inbox the
    # delegation request precedes the tool receipt and the child's return.
    suffix = before["parts"][pos+2:before["stable"]]
    if tool == "delegate":
        require(len(suffix) == 2, "missing delegation request or child result")
        suffix = [suffix[0], receipt, suffix[1]]
    else:
        # The previous live evaluation belongs to the old parent alone.
        # Verify it survived the wake in full, then keep only the receipt
        # and the exact group result across the new user root.
        require(waiting["stable"] == pos + 2 and len(waiting["parts"]) == pos + 3
                and before["parts"][:pos+3] == waiting["parts"] and len(suffix) == 2,
                "parent lost its running state or the completed group")
        suffix = [receipt, suffix[1]]
    canonical = before["parts"][:pos] + suffix
    require(after["parts"][:len(canonical)] == canonical,
            name + " changed the tool receipt or reordered its wake")
    print(f"{name} across roots: {pos}/{before['stable']} physical items, "
          f"{len(canonical)}/{len(canonical)} canonical items")


def delegate_case(f, name, scope):
    f.meter.before_forward = inspect_parent_calls
    base = f.baseline(name, note=True)
    family = f.turn(
        "peer",
        ("delegate", {"task": "Inventory", "mode": "attached", "context_scope": scope}),
    )
    resumed, _ = f.finish(name)
    start, child, continuation = split_family(family)
    require(
        child["session"] != f.a and child["reason"] == "initial",
        "delegation reused a parent seed",
    )
    require(
        start["history"]
        and start["mind"]
        and continuation["history"]
        and continuation["mind"],
        "missing parent control data",
    )
    require(
        child["peer"] == child["history"] == (scope == "current_session")
        and child["mind"] == (scope != "blank"),
        "wrong delegation projection",
    )
    saved = f.conn.execute(
        "SELECT context_scope FROM delegations WHERE child_session_id=? LIMIT 1",
        (child["session"],),
    ).fetchone()
    require(saved == (scope,), "wrong delegation boundary")
    continuity(name + "/entry", base, start)
    continuity(name + "/return", start, continuation)
    return check_parent_followup(name + "/resume", continuation, resumed, "delegate")


def spawn_case(f, name, warm):
    # A parent can create its own Seed or have previously adopted one. The
    # two monitoring turns have the same role, tool definitions and effort.
    base = f.baseline(name) if warm else None
    with f.overlap("high", spawn=True) as family:
        (monitor,) = f.turn("monitor")
        (again,) = f.turn("monitor-again")
    f.finish(name)
    start, child, continuation = split_family(family)
    parent = f.conn.execute(
        "SELECT parent_thread_id,status FROM threads WHERE id=?", (child["thread"],)
    ).fetchone()
    require(
        child["session"] == f.a and parent == (start["thread"], "completed"),
        "spawn did not share parent session",
    )
    require(
        monitor["peer"] and again["peer"] and monitor["thread"] != again["thread"],
        "missing independent turns",
    )
    if warm:
        continuity(name + "/entry", base, start)
    else:
        require(start["reason"] == "initial", "missing cold control")
    continuity(name + "/return", start, continuation)
    continuity(name + "/monitor", start, monitor)
    continuity(name + "/monitor-again", monitor, again)


def cooling_case(f, name, *, mind_first):
    """Check the closed prefix and all six retiring frames in both layouts."""

    def tx(version, ops):
        return (
            "context_tx",
            {"transaction": f"(context-tx (base-version {version}) (reason organize) {ops})"},
        )

    # Large setup calls can outweigh the Mind. Retire those calls in one
    # variant to exercise Mind-first as well as the canonical Inbox-first.
    create = " ".join(f"(create phase-{i} (fact test{i}))" for i in range(6))
    padding = "stable " * 1750
    for i in range(3):
        ops = f'{create} (create fixed-{i} (note "{padding}"))'
        f.turn(f"setup-{i}", tx(i, ops), other=True, commits=1)
        create = ""

    def inspect_cooling(request, meta):
        inspect(request, meta)
        block = request["input"][1 if mind_first else 2]["content"][0]["text"]
        meta["cooling"] = block.count("(state retiring)")
        meta["frames"] = re.findall(
            r"\(frame \(id phase-\d\).*?\(body \(fact test\d\)\)\)", block, re.S
        )
        meta["present"] = json.dumps(request["input"]).count("(id phase-")

    f.meter.before_forward = inspect_cooling
    retire = " ".join(f"(retire phase-{i})" for i in range(6))
    if mind_first:
        calls = f.conn.execute(
            "SELECT e.rowid FROM events e JOIN session_projections p ON p.event_id=e.id "
            "WHERE e.topic='chat/assistant_call' AND p.session_id=? ORDER BY e.rowid LIMIT 4",
            (f.b,),
        ).fetchall()
        require(len(calls) == 3, "missing setup calls")
        retire += " (retire " + " ".join(f"@e{i}" for i, in calls) + ")"
    _, started = f.turn("cool", tx(3, retire), other=True, commits=1)
    a = f.turn("read-a", READ, READ)
    b = f.turn("read-b", READ, other=True)
    c = f.turn("read-c", READ)
    (expired,) = f.turn("due", commits=1)
    correlate(f.conn, f.meter.rows)
    cooling = [started, *a, *b, *c]
    require(len(cooling) == 8, "missing cooling step")
    require(len({m["thread"] for m in cooling}) == 4, "missing thread transition")
    require(all(m["cooling"] == m["present"] == 6 for m in cooling), "lost cooling frame")
    require(len({m["parts"][1] for m in cooling}) == 1, "moving prefix during cooling")
    require(len(started["frames"]) == 6 and all(
        m["frames"] == started["frames"] for m in cooling
    ), "moving Mind during cooling")
    require(
        expired["version"] == 5 and expired["present"] == 0, "stale frame after expiry"
    )
    continuity(name + "/read", a[0], a[1])
    continuity(name + "/repeat", a[1], a[2])
    continuity(name + "/peer", b[0], b[1])
    continuity(name + "/return", c[0], c[1])


def maintenance_case(f, name, case, sharing):
    base = f.baseline(name)
    _, output = f.turn("peer", READ, other=True)
    require(output["file"], "peer did not see file")
    if case == "seen-retire":
        (previous,) = f.turn("before-retirement")
        require(previous["file"], "missing overlap control")
    target = f.conn.execute(
        "SELECT rowid FROM events INDEXED BY idx_events_topic WHERE topic='chat/tool_output' "
        "AND payload->>'tool_name'='read' ORDER BY rowid DESC LIMIT 1"
    ).fetchone()[0]
    op = "(checkpoint sealed)" if case == "checkpoint" else f"(retire @e{target})"
    tx = (
        "context_tx",
        {"transaction": f"(context-tx (base-version 0) (reason done) {op})"},
    )
    writer, committed = f.turn("maintenance", tx, other=True, commits=1)
    resumed, following = f.finish(name)
    require(
        writer["session"] == committed["session"] == f.b
        and writer["version"] == 0
        and committed["version"] == resumed["version"] == 1,
        "incorrect reader frontier",
    )
    if sharing == "isolated":
        require(
            all(
                not w["file"] and not w["peer"]
                for w in f.meter.rows
                if w["session"] == f.a
            ),
            "isolated session evidence on reader wire",
        )
    else:
        require(resumed["peer"], "lost shared history")
    if case == "checkpoint":
        require(
            committed["file"] and resumed["file"] == (sharing == "shared"),
            "wrong projected record",
        )
        continuity(name + "/writer", writer, committed, "append_mind")
        return continuity(
            name + "/reader",
            base,
            resumed,
            "append_mind",
        )
    require(
        writer["file"] and not any(w["file"] for w in (committed, resumed, following)),
        "retired output was replayed",
    )
    if case == "seen-retire":
        continuity(name + "/before", base, previous)
        print("PASS", name, "removed visible file")
        return
    return continuity(
        name + "/reader",
        base,
        resumed,
        ("reuse", "append_mind"),
    )


def restart_case(binary, *, retired=False):
    with (
        TemporaryDirectory() as tmp,
        environment(
            binary, MODEL, "registered", Path(tmp), respond, max_requests=10
        ) as env,
    ):
        f = Fixture(env, Path(tmp), "shared" if retired else None)

        def send(label, *actions, posture=None):
            f.meter.plan = list(actions)
            msg = f.ipc({"text": label, "id": label, "posture": posture})
            _, replies, wire, state = run_turn(env, msg, timeout=35)
            require(
                len(replies) == 1 and not f.meter.plan and not state["writes"],
                label + " unexpected side effect",
            )
            if retired and label != "TESTHISTORY_717":
                require(not any(m["history"] for m in wire), "retired input leaked")
            return [m["posture"] for m in wire]

        require(
            send(
                "TESTHISTORY_717" if retired else "start",
                (
                    "morph",
                    {
                        "to": "work",
                        "reason": "read",
                        "_morphz": {
                            "intent": "Check",
                            "execution": {"title": "Review", "progress": "Reading"},
                        },
                    },
                ),
                READ,
            )
            == ["chat", "work", "work"],
            "display metadata retried or bypassed the work transition",
        )
        if retired:
            target = f.conn.execute(
                "SELECT rowid FROM events WHERE session_id=? AND topic='chat/user_message' "
                "ORDER BY rowid DESC LIMIT 1",
                (f.a,),
            ).fetchone()[0]
            f.turn(
                "retire-peer",
                (
                    "context_tx",
                    {
                        "transaction": f"(context-tx (base-version 0) (reason done) (retire @e{target}))"
                    },
                ),
                other=True,
                commits=1,
            )
        f.meter.restart_runtime()
        require(send("restart") == ["work"], "lost work hint across restart")
        f.meter.restart_runtime()
        require(send("continue") == ["work"], "lost cached work across restart")
        f.meter.restart_runtime()
        require(
            send("manual", posture="chat") == ["chat"], "explicit choice overwritten"
        )
        f.meter.restart_runtime()
        require(send("stay") == ["chat"], "reused older work past a chat decision")
        print(
            "PASS restart, same work branch and explicit chat",
            "retired" if retired else "visible",
            len(f.meter.rows),
        )
        return len(f.meter.rows)


def check_application_write(binary, *, read_first):
    """Exercise long session aliases and the loss of native state at a new root."""
    marker = "APP-FILE-START-306"
    end = "APP-FILE-END-855"
    content = marker + "\n" + "复核中文字行\n" * 200 + end + "\n"
    write = ("write", {"path": "check.txt", "mode": "create", "content": content})
    note = "APP-NOTE-726"
    inputs = []

    def answer(h, request, meta):
        inputs.append(request["input"])
        return respond(h, request, meta, opaque=True)

    with (
        TemporaryDirectory() as tmp,
        environment(binary, MODEL, "registered", Path(tmp), answer, max_requests=10) as env,
    ):
        f = Fixture(env, Path(tmp), None)

        def turn(label, plan):
            f.meter.plan = plan
            msg = f.ipc({"text": label, "id": label, "posture": "work", "annotations": "off"})
            msg["activation"].update(dispatch_mode="parallel", reasoning_effort="high")
            _, replies, _, _ = run_turn(env, msg, timeout=35)
            require(len(replies) == 1 and not f.meter.plan, "incomplete file turn")

        turn("create", [READ, [note, write], READ] if read_first else [write, READ])
        require((Path(tmp) / "work/check.txt").read_text() == content,
                "application write did not commit")
        require(len(inputs) == 3 + read_first
                and all(b[:len(a)] == a for a, b in zip(inputs, inputs[1:])),
                "appended read changed the preceding write")
        items = inputs[-2][len(inputs[-3]):]
        text = json.dumps(items)
        calls = [i for i in items if i.get("type") == "function_call"]
        require(len(calls) == 1 and json.loads(calls[0]["arguments"]) == write[1]
                and "encrypted_content" in text and text.count(marker) == 1
                and f'tool-call {calls[0]["call_id"]}] content' in text
                and ("(session (same-as " in text) and text.count(note) == int(read_first),
                "missing native proof, unverified alias or repeated file")
        for label in ("continue", "restarted"):
            if label == "restarted":
                f.meter.restart_runtime()
            turn(label, [])
            text = json.dumps(inputs[-1])
            require(text.count(marker) == text.count(end) == 1
                    and text.count(note) == int(read_first)
                    and f'(tool-call (id {calls[0]["call_id"]}) (name write) (arguments ' in text
                    and f'tool-call {calls[0]["call_id"]}] content' in text
                    and "encrypted_content" not in text, "cross-root dangling native reference")
        print(f"PASS application file, read_first={read_first}, new root and restart")


def check_file_retirement(binary, retired):
    """A retired endpoint cannot be referenced by the surviving evidence."""
    marker, end = "FILE-RETIRE-167", "FILE-END-280"
    content = marker + "\n" + "复核中文字行\n" * 200 + end + "\n"
    write = ("write", {"path": "check.txt", "mode": "create", "content": content})
    inputs = []
    refs = {}

    def answer(h, request, meta):
        inputs.append(request["input"])
        return respond(h, request, meta, opaque=True)

    def retire():
        # Use only references available to the model at this point.
        first = inputs[1][len(inputs[0]):]
        receipt, = [q["output"] for q in first if q.get("type") == "function_call_output"]
        refs["tool_output"] = re.search(r"\(observation \(ref (@e\d+)\)", receipt)[1]
        refs["file_change"] = re.search(r"\[file change (@e\d+)\]", receipt)[1]
        return ("context_tx", {"transaction": (
            f"(context-tx (base-version 0) (reason done) (retire {refs[retired]}))"
        )})

    with (
        TemporaryDirectory() as tmp,
        environment(binary, MODEL, "registered", Path(tmp), answer, max_requests=8) as env,
    ):
        f = Fixture(env, Path(tmp), None)
        f.meter.plan = [write, READ, retire, READ, "done"]
        msg = f.ipc({"id": "tidy", "text": "file task", "posture": "work", "annotations": "off"})
        msg["activation"].update(dispatch_mode="parallel", reasoning_effort="high")
        _, replies, _, state = run_turn(env, msg, timeout=45)
        require(len(replies) == 1 and state["maintenance"] == 1 and len(inputs) == 5,
                "incomplete write, maintenance or delivery")
        require((Path(tmp) / "work/check.txt").read_text() == content, "lost committed bytes")
        keep = refs["tool_output" if retired == "file_change" else "file_change"]
        for items in inputs[3:]:
            wire = json.dumps(items)
            require(wire.count(marker) == wire.count(end) == 1 and "opaque-1" not in wire
                    and f"(ref {keep})" in wire and f"(ref {refs[retired]})" not in wire
                    and f"[file change {refs[retired]}]" not in wire
                    and f"[body in {refs[retired]} " not in wire, "invalid evidence after retirement")
            owner = re.search(r"\[body in (@e\d+) tool-call call_1\] content", wire)
            require(owner and f"(ref {owner[1]})" in wire and "(topic chat/assistant_call)" in wire,
                    "missing call owner after retirement")
        require(inputs[4][:len(inputs[3])] == inputs[3], "changed the rebuilt prefix")
        print(f"PASS retired {retired}, surviving receipt and visible arguments")


def check_exec_retirement(binary, annotations):
    """A boundary alias must not outlive its literal Observation."""
    inputs = []
    # This offline wire test issues only the four fixed printf calls below.
    # The Application job has no registered Linux sandbox service.
    without_service = offline_exec_without_service()
    expected_status = "disabled" if without_service else "enforced"

    def answer(h, request, meta):
        inputs.append(request["input"])
        return respond(h, request, meta, opaque=True)

    def literal(items):
        # A prior call can be a structured observation after a rebase.
        wire = json.dumps(items)
        row = wire.split("(exec-completed ", 1)[0].rsplit("(observation ", 1)[-1]
        ref = re.match(r"\(ref (@e\d+)\)", row)
        require(ref and f"(effective_boundary (sandbox_status {expected_status})" in wire,
                f"missing original execution boundary ({expected_status})")
        return ref[1]

    def retire():
        ref = literal(inputs[1])
        return ("context_tx", {"transaction": (
            f"(context-tx (base-version 0) (reason done) (retire {ref}))"
        )})

    with (
        TemporaryDirectory() as tmp,
        environment(binary, MODEL, "registered", Path(tmp), answer, max_requests=8,
                    allow_unsandboxed_exec=without_service) as env,
    ):
        f = Fixture(env, Path(tmp), None)
        commands = [("exec", {"command": f"printf 'sample-{n}\\n'"}) for n in range(4)]
        f.meter.plan = [*commands[:2], retire, *commands[2:], "done"]
        msg = f.ipc({"id": "verify", "text": "exec", "posture": "work", "annotations": annotations})
        msg["activation"].update(dispatch_mode="parallel", reasoning_effort="high")
        _, replies, _, state = run_turn(env, msg, timeout=45)
        require(len(replies) == 1 and state["maintenance"] == 1 and len(inputs) == 6,
                "unexpected command, maintenance or reply count")
        old, fresh = literal(inputs[1]), literal(inputs[4])
        require(old != fresh, "reused retired reference")
        for i, ref in [(2, old), (5, fresh)]:
            wire = json.dumps(inputs[i])
            require(f"(effective_boundary (same-as {ref}))" in wire
                    and wire.count("(exec-completed (exit_code 0)") == 2
                    and f"(effective_boundary (sandbox_status {expected_status})" in wire,
                    "lost boundary owner")
        for items in inputs[3:]:
            wire = json.dumps(items)
            require(f"(same-as {old})" not in wire and f"(ref {old})" not in wire
                    and "opaque-1" not in wire, "replayed retired command or boundary alias")
        print(f"PASS exec permission references after retirement, annotations={annotations}")


def check_assistant_retirement(binary, annotations, also=None):
    """Exercise a maintenance transaction independent of the reader's annotation settings."""
    note = "RETIRED-PROGRESS-483"
    start, end = "MUTATION-START-463", "MUTATION-END-386"
    content = start + "\n" + "保留仍然有效的修改\n" * 80 + end + "\n"
    write = ("write", {"path": "keep.txt", "mode": "create", "content": content})
    inputs, retired = [], []

    def answer(h, request, meta):
        inputs.append(request["input"])
        return respond(h, request, meta, opaque=True)

    def retire():
        # The source ref is intentionally absent from a folded receipt when
        # annotations are off. Use the fixture's actual committed event ID.
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
            for topic in ("chat/assistant_call", also):
                if topic:
                    ref, = conn.execute(
                        "SELECT rowid FROM events INDEXED BY idx_events_topic "
                        "WHERE topic=? ORDER BY rowid LIMIT 1", (topic,)
                    ).fetchone()
                    retired.append(f"@e{ref}")
        ops = " ".join(f"(retire {ref})" for ref in retired)
        return ("context_tx", {"transaction": f"(context-tx (base-version 0) (reason done) {ops})"})

    with (
        TemporaryDirectory() as tmp,
        environment(binary, MODEL, "registered", Path(tmp), answer, max_requests=8) as env,
    ):
        f = Fixture(env, Path(tmp), None)
        db = Path(f.conn.execute("PRAGMA database_list").fetchone()[2])
        f.meter.plan = [[note, write], READ, retire, READ, "done"]
        msg = f.ipc({"id": "tidy", "text": "file task", "posture": "work",
                     "annotations": annotations})
        msg["activation"].update(dispatch_mode="parallel", reasoning_effort="high")
        _, replies, _, state = run_turn(env, msg, timeout=45)
        require(len(replies) == 1 and state["maintenance"] == 1 and len(inputs) == 5
                and (Path(tmp) / "work/keep.txt").read_text() == content, "lost file or reply")
        old = json.dumps(inputs[1])
        require(old.count(note) == 1 and "opaque-1" in old and old.count(start) == 1,
                "missing native items or repeated assistant text before retirement")
        for batch in inputs[3:]:
            text = json.dumps(batch)
            require(note not in text and "opaque-1" not in text and "[body in " not in text
                    and not any(f"(ref {ref})" in text for ref in retired)
                    and text.count(start) == text.count(end) == 1,
                    "replayed retired assistant source or lost surviving mutation evidence")
        correlate(f.conn, f.meter.rows)
        continuity("after assistant retirement", f.meter.rows[3], f.meter.rows[4])
        # Only the per-call annotation tail may expire here. The full
        # annotation-free request must remain an exact physical prefix.
        tail = inputs[3][f.meter.rows[3]["stable"]:]
        require(not tail or (annotations == "on" and len(tail) == 1 and
                tail[0]["content"][0]["text"].lstrip().startswith("(current-response-annotations ")),
                "unexpected tail after assistant retirement")
        print(f"PASS retired assistant, annotations={annotations}, also={also}")


def check_edit_evidence(binary, case):
    """Prove exact edit positions and keep the diff if the arguments are insufficient."""
    original = "A-ONLY-BEFORE\nthree\nZ-ONLY-BEFORE\nthree\n"
    args = {"path": "changed.txt", "expected_sha256": hashlib.sha256(original.encode()).hexdigest()}
    if case == "reversed":
        expected = "AA-ONLY-AFTER\n追加\nthree\nZZ-ONLY-AFTER\nthree\n"
        args["edits"] = [{"old_text": "Z-ONLY-BEFORE\n", "new_text": "ZZ-ONLY-AFTER\n"},
                         {"old_text": "A-ONLY-BEFORE\n", "new_text": "AA-ONLY-AFTER\n追加\n"}]
    elif case == "repeat":
        expected = original.replace("three", "FOUR")
        args["edits"] = [{"old_text": "three", "new_text": "FOUR", "replace_all": True}]
    else:
        expected = "CHANGED-ENTIRELY\n"
        args.update(mode="overwrite", content=expected)
    inputs = []

    def answer(h, request, meta):
        inputs.append(request["input"])
        return respond(h, request, meta, opaque=True)

    with (
        TemporaryDirectory() as tmp,
        environment(binary, MODEL, "registered", Path(tmp), answer, max_requests=6) as env,
    ):
        f = Fixture(env, Path(tmp), None)
        path = Path(tmp) / "work" / args["path"]
        path.write_text(original)
        f.meter.plan = [("write" if case == "overwrite" else "edit", args), READ, "done"]
        msg = f.ipc({"id": "test", "text": "edit", "posture": "work", "annotations": "off"})
        msg["activation"].update(dispatch_mode="parallel", reasoning_effort="high")
        _, replies, _, _ = run_turn(env, msg, timeout=45)
        require(len(replies) == 1 and path.read_text() == expected and len(inputs) == 3
                and all(b[:len(a)] == a for a, b in zip(inputs, inputs[1:])),
                "unexpected result or changed prefix")
        items = inputs[1][len(inputs[0]):]
        shown = json.dumps(items)
        require([json.loads(r["arguments"]) for r in items if r.get("type") == "function_call"]
                == [args] and shown.count("[file change @e") == 1, "lost original call or receipt")
        if case == "reversed":
            require(shown.count("ZZ-ONLY-AFTER") == 1 and "edits[1] @@ -1,1 +1,2 @@" in shown
                    and "edits[0] @@ -3,1 +4,1 @@" in shown, "wrong multi-edit mapping")
        else:
            require("[body in " not in shown and
                    ("A-ONLY-BEFORE" in shown if case == "overwrite" else shown.count("FOUR") == 3),
                    "argument projection lost necessary diff")
        print(f"PASS edit evidence, {case}")


def check_restart_replies(session, resumed, replies, callbacks):
    # run_turn sees every chat/reply since submission. A delivery timer for
    # the preceding turn can fire on either side of the new turn's reply.
    pending = dict(callbacks)
    turns = []
    for reply in replies:
        require(reply.get("session_id") == session, "unexpected reply session")
        if reply.get("delivery_kind") == "turn_reply":
            turns.append((reply.get("thread_id"), reply.get("text")))
            continue
        covers = reply.get("covers", [])
        results = reply.get("result_event_ids", [])
        require(
            reply.get("delivery_kind") == "thread_delivery"
            and reply.get("thread_kind") == "delivery"
            and reply.get("attempt_id")
            and covers
            and len(covers) == len(results),
            "unexpected delivery during follow-up",
        )
        for thread, result in zip(covers, results):
            require(
                result and pending.get(thread) == (result, reply["attempt_id"]),
                "unrelated or duplicate callback delivery",
            )
            del pending[thread]
    require(turns == [(resumed, "ACK")], "expected exactly one resumed turn reply")


def restart_after_callbacks(binary):
    """Two later detached receipts must not replace the user's Work decision."""
    children = threading.Barrier(2, timeout=20)
    settled = threading.Event()
    tasks = [
        ("delegate", {"task": task, "mode": "detached", "context_scope": "blank"})
        for task in ("Review inventory", "Review invoices")
    ]

    def answer(handler, request, meta):
        index = len(handler.server.rows)
        if index == 1:
            step = ("morph", {"to": "work", "reason": "review"})
        elif index == 2:
            step = tasks
        else:
            if meta["posture"] == "chat" and not handler.server.restarted:
                children.wait()
                require(settled.wait(15), "original parent never settled")
            step = "ACK"
        return respond(handler, request, meta, step=step, index=index)

    with (
        TemporaryDirectory() as tmp,
        environment(binary, MODEL, "registered", Path(tmp), answer, max_requests=LIMIT) as env,
    ):
        f = Fixture(env, Path(tmp), None)
        f.meter.restarted = False
        msg = f.ipc({"id": "assign", "text": "Run both reviews", "posture": None})
        _, _, start, _ = run_turn(env, msg, timeout=40)
        settled.set()
        require([m["posture"] for m in start[:2]] == ["chat", "work"], "no promotion")
        for _ in range(300):
            decisions = f.conn.execute(
                "SELECT thread_id,json_extract(payload,'$.reason') FROM events "
                "WHERE session_id=? AND topic='runtime/turn_posture' ORDER BY rowid DESC LIMIT 3",
                (f.a,),
            ).fetchall()
            if [reason for _, reason in decisions] == [
                "execution_thread", "execution_thread", "explicit_morph"
            ]:
                if not f.conn.execute(
                    "SELECT 1 FROM threads WHERE status!='completed' LIMIT 1"
                ).fetchone():
                    break
            time.sleep(0.1)
        else:
            raise AssertionError("detached callbacks did not finish")

        f.meter.restarted = True
        f.meter.restart_runtime()
        follow = f.ipc({"id": "follow", "text": "Summarize both reviews", "posture": None})
        _, replies, wire, state = run_turn(env, follow, timeout=35)
        require(len(wire) == 1 and not state["writes"], "extra attempt or write")
        correlate(f.conn, f.meter.rows)
        (resumed,) = wire
        require(resumed["session"] == f.a, "follow-up ran in another session")
        callbacks = {
            thread: (result, delivery)
            for thread, result, delivery in f.conn.execute(
                "SELECT id,result_event_id,delivery_event_id FROM threads "
                "WHERE session_id=? AND id IN (?, ?) LIMIT 2",
                (f.a, decisions[0][0], decisions[1][0]),
            )
        }
        require(len(callbacks) == 2, "missing detached callbacks")
        check_restart_replies(f.a, resumed["thread"], replies, callbacks)
        require(resumed["posture"] == "work", "callback masked Work after restart")
        require(len({r["session"] for r in f.meter.rows}) == 3, "expected two children")
        # The immediately preceding physical request can belong to a callback.
        # Compare only with the most recent request in the original user root.
        previous = next(
            r for r in reversed(f.meter.rows[:-1]) if r["thread"] == start[0]["thread"]
        )
        continuity("restart after detached callbacks", previous, resumed)


def schedule_case(binary):
    with (
        TemporaryDirectory() as tmp,
        environment(
            binary, MODEL, "registered", Path(tmp), respond, max_requests=10
        ) as env,
    ):
        f = Fixture(env, Path(tmp), None)

        def capture(q, meta):
            inspect(q, meta)
            last = json.dumps(q["input"][-1])
            meta["step"] = "(tool-step " in last
            meta["evaluation"] = "(operation set-active-evaluation)" in last
            meta["changed"] = "(every-seconds 43200)" in last
            meta["empty"] = "(queue)" in last
            meta["weekly"] = "UPCOMING" in json.dumps(q["input"])

        f.meter.before_forward = capture
        path = f"sessions/{f.a}/schedules"
        due = datetime.now(UTC) + timedelta(days=1)
        item = f.api(
            path,
            {
                "id": "weekly",
                "intent": "UPCOMING",
                "not_before": due.isoformat(),
                "interval_seconds": 86400,
            },
        )
        path += "/" + item["id"]
        annotated = (
            "read",
            {
                "path": "ledger.txt",
                "_morphz": {
                    "intent": "Check",
                    "execution": {"title": "Review", "progress": "Reading"},
                },
            },
        )
        seed, first, second = f.turn("work1", annotated, annotated)
        follow, third = f.turn("work2", annotated)
        require(
            all(r["weekly"] for r in (seed, first, second, follow, third)),
            "waiting schedule disappeared",
        )
        require(second["step"] and third["step"], "unchanged schedule blocked append")
        _, missing = f.turn("no-annotation", READ)
        require(missing["evaluation"], "an absent receipt must not be inferred")
        changed = f.api(
            path,
            {
                "action": "reschedule",
                "expected_revision": item["revision"],
                "not_before": (due + timedelta(days=1)).isoformat(),
                "interval_seconds": 43200,
            },
        )
        (updated,) = f.turn("changed")
        require(updated["evaluation"] and updated["changed"], "lost reschedule")
        f.api(path, {"action": "cancel", "expected_revision": changed["revision"]})
        (cancelled,) = f.turn("cleared")
        require(cancelled["evaluation"] and cancelled["empty"], "lost clear")
        correlate(f.conn, f.meter.rows)
        print("PASS unchanged schedule, reschedule and cancellation", len(f.meter.rows))


def add_frame(version):
    return (
        "context_tx",
        {
            "transaction": f"(context-tx (base-version {version}) (reason audit) (create bench{version} (note TESTFRAME_{998 + version})))"
        },
    )


def maintenance_inheritance_case(f, name):
    # Seed A contains a nonzero context transaction count. The next root must
    # see attempt 1 again. B retires a file A never saw and then adds a note.
    def capture(q, meta):
        inspect(q, meta)
        body = json.dumps(q["input"])
        # The visible peer tool call also contains the note as an argument.
        meta["latest"] = body.count("(body (note TESTFRAME_1000))")
        meta["resets"] = body.count("(turn-start-rule ")

    f.meter.before_forward = capture
    f.baseline(name)

    def read_retire(peer, version):
        _, read = f.turn("read-file", READ, other=peer)
        require(read["file"], name + " missing file before cleanup")
        target = f.conn.execute(
            "SELECT rowid FROM events INDEXED BY idx_events_topic WHERE topic='chat/tool_output' "
            "AND payload->>'tool_name'='read' ORDER BY rowid DESC LIMIT 1"
        ).fetchone()[0]
        _, retired = f.turn(
            "retire-file",
            (
                "context_tx",
                {
                    "transaction": f"(context-tx (base-version {version}) (reason done) (retire @e{target}))"
                },
            ),
            other=peer,
            commits=1,
        )
        require(not retired["file"], name + " file still visible after retirement")
        return retired

    clean = read_retire(False, 0)
    (fresh,) = f.turn("fresh")
    read_retire(True, 1)
    f.turn("peer-note", add_frame(2), other=True, commits=1)
    (review,) = f.turn("review")
    resumed, following = f.finish(name)
    require(
        clean["version"] == fresh["version"] == 1 and fresh["latest"] == 0,
        name + " invalid base",
    )
    for row in (fresh, review, resumed, following):
        require(
            row["resets"] == 1
            and row["stable"] == len(row["parts"])
            and not row["file"],
            name + " incorrect fresh-root projection",
        )
    for row in (review, resumed, following):
        require(
            row["version"] == 3 and row["latest"] == 1,
            name + " duplicate or missing note",
        )
    continuity(name + "/review", fresh, review, "append_mind")
    continuity(name + "/full-prefix", review, resumed)


def inheritance_case(f, name, shared):
    def capture(q, meta):
        inspect(q, meta)
        body = json.dumps(q["input"])
        meta["updates"] = body.count("(peer-times ")
        meta["mind_updates"] = body.count("(operation append-mind)")
        meta["latest"] = "TESTFRAME_999" in body

    f.meter.before_forward = capture
    previous = f.baseline(name)
    for version in range(2):
        _, committed = f.turn(
            f"write-{version}", add_frame(version), other=shared, commits=1
        )
        (first,) = f.turn(f"review-{version}")
        (second,) = f.turn(f"next-{version}")
        (third,) = f.turn(f"again-{version}")
        correlate(f.conn, f.meter.rows)
        require(
            committed["version"] == version + 1
            and committed["reason"] == "append_mind",
            "failed to append cognition",
        )
        continuity(
            name + "/review",
            previous if shared else committed,
            first,
            "append_mind" if shared else "reuse",
        )
        if shared:
            require(
                first["parts"][: len(previous["parts"])] == previous["parts"],
                name + " overwrote earlier peer update",
            )
        for r in (first, second, third):
            require(
                r["mind"]
                and r["latest"] == bool(version)
                and r["version"] == version + 1
                and r["mind_updates"] == version + 1
                and r["updates"] == (version + 1 if shared else 0),
                name + " stale or duplicated state",
            )
            require(len(r["parts"]) == r["stable"], name + " redundant evaluation tail")
        for prev, row in ((first, second), (second, third)):
            continuity(name + "/full-prefix", prev, row)
        previous = third


def derive_case(f, name, sharing):
    base = f.baseline(name)
    _, source = f.turn("peer", READ, other=True)
    target = f.conn.execute(
        "SELECT rowid FROM events INDEXED BY idx_events_topic WHERE topic='chat/tool_output' "
        "AND payload->>'tool_name'='read' ORDER BY rowid DESC LIMIT 1"
    ).fetchone()[0]
    tx = (
        "context_tx",
        {
            "transaction": f"(context-tx (base-version 0) (reason evidence) (derive derived (from @e{target}) (note TESTFRAME_998)))"
        },
    )
    writer, committed = f.turn("derive", tx, other=True, commits=1)
    first, second = f.finish(name)
    require(
        source["file"] and committed["mind"] and first["mind"] and second["mind"],
        name + " missing evidence",
    )
    require(
        first["file"] == (sharing == "shared") and second["file"] == first["file"],
        name + " scope mismatch",
    )
    continuity(name + "/writer", writer, committed, "append_mind")
    continuity(name + "/reader", base, first, "append_mind")
    require(len(first["parts"]) == first["stable"], name + " repeated derived state")


def inflight_case(f, name):
    # Freeze a reader after it captured a snapshot, but before the seed
    # is persisted. The writer commits inside this interval.
    with f.overlap("high") as held:
        (reader,) = held
        _, committed = f.turn("new-frame", add_frame(0), commits=1)
    (current,) = f.turn("confirm", other=True)
    (next_step,) = f.turn("follow", other=True)
    correlate(f.conn, f.meter.rows)
    require(
        reader["session"] == f.b
        and not reader["mind"]
        and current["mind"]
        and current["version"] == 1
        and committed["version"] == 1,
        "missing in-flight Mind change",
    )
    continuity(name + "/commit-during-first-request", reader, current, "append_mind")
    continuity(name + "/again", current, next_step)


def run(binary, case, scope=None):
    name = case + ("/" + scope if scope else "")
    with (
        TemporaryDirectory() as tmp,
        environment(
            binary, MODEL, "registered", Path(tmp), respond, max_requests=LIMIT
        ) as env,
    ):
        sharing = scope if scope in ("shared", "isolated") else None
        f = Fixture(env, Path(tmp), sharing)
        if case == "input-steps":
            check_shared_input_steps(f, name, sharing == "shared")
        elif case == "inherit":
            inheritance_case(f, name, sharing == "shared")
        elif case == "maintenance-inherit":
            maintenance_inheritance_case(f, name)
        elif case == "inflight":
            inflight_case(f, name)
        elif case == "derive":
            derive_case(f, name, sharing)
        elif case == "delegate":
            delegate_case(f, name, scope)
        elif case == "spawn":
            spawn_case(f, name, scope == "warm")
        elif case in ("cooling", "cooling-mind"):
            cooling_case(f, name, mind_first=case == "cooling-mind")
        elif case in ("retire", "seen-retire", "checkpoint"):
            maintenance_case(f, name, case, sharing)
        elif case in ("parallel", "late-low", "effort"):
            peer_case(f, name, case, sharing)
        else:
            raise ValueError(name)
        return len(f.meter.rows)


CASES = (
    ("parallel",),
    ("late-low",),
    ("effort",),
    ("effort", "shared"),
    ("input-steps", "shared"),
    ("input-steps", "isolated"),
    ("delegate", "blank"),
    ("delegate", "mind_only"),
    ("delegate", "current_session"),
    ("spawn", "cold"),
    ("spawn", "warm"),
    ("checkpoint", "isolated"),
    ("checkpoint", "shared"),
    ("retire", "isolated"),
    ("retire", "shared"),
    ("seen-retire", "shared"),
)


def reviewed_members():
    """The feature register is a review checklist, never a runtime allowlist."""
    doc = (
        Path(__file__).resolve().parents[2] / "docs/architecture/cache_feature_audit.md"
    )
    section = (
        doc.read_text(encoding="utf-8")
        .split("<!-- cache-inventory -->", 1)[1]
        .split("<!-- /cache-inventory -->", 1)[0]
    )
    entries = {}
    for line in section.splitlines():
        if line.startswith("| `"):
            key, names, effect = (x.strip() for x in line[1:-1].split("|"))
            require(effect and names, "unclassified cache dependency")
            entries.setdefault(key.strip("`"), []).extend(names.split())
    return entries


def check_surface(binary):
    """Account for tool names exposed by the registered desktop harness."""
    reviewed = reviewed_members()
    with (
        TemporaryDirectory() as tmp,
        environment(
            binary, MODEL, "registered", Path(tmp), respond, max_requests=5
        ) as env,
    ):
        meter, ipc, _, _, _ = env
        meter.before_forward = inspect
        calls = []
        for n, posture in enumerate(("chat", "work", "work")):
            meter.plan = []
            msg = ipc({"text": "test", "id": f"mode-{n}", "posture": posture})
            _, replies, wire, state = run_turn(env, msg, timeout=35)
            (call,) = wire
            require(
                len(replies) == 1
                and not state["writes"]
                and call["posture"] == posture,
                "unexpected route",
            )
            expected = reviewed[posture.title() + "Tools"]
            require(
                sorted(expected) == call["tools_seen"],
                f"review {posture} tools: {set(expected) ^ set(call['tools_seen'])}",
            )
            calls.append(call)
        correlate(env[2], meter.rows)
        chat, work, again = calls
        require(chat["schema"] != work["schema"], "expected distinct tool views")
        continuity("posture/stable-work", work, again)
        return len(calls)


def require_thread_append(previous, current):
    """Compare whole input items, including the final status, on one route."""
    prefix = previous["parts"]
    require(
        previous["thread"] == current["thread"]
        and previous["session"] == current["session"]
        and previous["received"]["properties"] == current["received"]["properties"],
        "changed thread, session or request properties",
    )
    require(
        len(current["parts"]) > len(prefix) and current["parts"][:len(prefix)] == prefix,
        "expected a strict extension of the previous request",
    )


def check_selective_retirement(binary, annotations, retire):
    """Same file reads, two optional retirements. Resolve refs only from provider input."""
    keep, first, second = ("KEEP-296770", "TEMP-172343", "TEMP-321678")
    files = {f"part{i}.txt": value for i, value in enumerate((keep, first, second))}
    refs, calls, active = {}, {}, set()
    plan = ["part0.txt", "part1.txt", READ]
    if retire:
        plan.append((0, first))
    plan.extend([READ, "part2.txt", READ])
    if retire:
        plan.append((1, second))
    plan.extend([READ, "done"])

    def answer(handler, request, meta):
        items = request["input"]
        body = json.dumps(items)
        native = [v["call_id"] for v in items if v.get("type") == "function_call"]
        outputs = [v for v in items if v.get("type") == "function_call_output"]
        require(sorted(native) == sorted(v["call_id"] for v in outputs), "unpaired calls")
        for value in files.values():
            require((value in body) == (value in active), "incorrect selective visibility")
            if value not in active and value in calls:
                require(calls[value] not in native, "retired call replayed")
        for output in outputs:
            for value in (first, second):
                if value in output["output"]:
                    refs[value] = re.search(r"\(observation \(ref (@e[0-9]+)\)", output["output"])[1]
                    calls[value] = output["call_id"]
        step = plan.pop(0)
        if isinstance(step, str) and step in files:
            active.add(files[step])
            step = ("read", {"path": step})
        elif step != READ and isinstance(step, tuple):
            version, value = step
            active.remove(value)
            step = ("context_tx", {
                "transaction": f"(context-tx (base-version {version}) (reason done) (retire {refs[value]}))"
            })
        meta["annotation_tail"] = "current-response-annotations" in json.dumps(items[-1])
        return respond(handler, request, meta, step=step, opaque=True)

    with TemporaryDirectory() as tmp, environment(
        binary, MODEL, "registered", Path(tmp), answer, max_requests=LIMIT
    ) as env:
        f = Fixture(env, Path(tmp), None)
        for path, value in files.items():
            (Path(tmp) / "work" / path).write_text(value, encoding="utf-8")
        msg = f.ipc({"id": "maintain", "text": "maintain", "posture": "work", "annotations": annotations})
        msg["activation"].update(dispatch_mode="parallel", reasoning_effort="high")
        _, replies, wire, state = run_turn(env, msg, timeout=35)
        correlate(f.conn, wire)
        require(len(replies) == 1 and not plan and state["maintenance"] == (2 if retire else 0),
                "unexpected completion or maintenance count")
        resets = [i for i, r in enumerate(wire, 1) if r["reason"] == "retired"]
        require(resets == ([5, 9] if retire else []), "unexpected retirement boundaries")
        changes = []
        for i, (a, b) in enumerate(zip(wire, wire[1:]), 2):
            if i in resets:
                continue
            if b["parts"][:len(a["parts"])] != a["parts"]:
                require(i-1 in resets and annotations == "on" and a["annotation_tail"]
                        and b["parts"][:len(a["parts"])-1] == a["parts"][:-1],
                        "lost more than the replaceable post-retirement annotation")
                changes.append(i)
            else:
                require_thread_append(a, b)
        print(f"PASS annotations={annotations}, retirements={resets}, other tail changes={changes}")


def check_return_to_owner(binary, variant):
    """Hold a real parent inference open until every detached receipt commits."""
    ready = threading.Event()
    children = 2 if variant == "two" else 1
    tasks = [
        ("delegate", {"task": f"Review item {i}", "mode": "detached", "context_scope": "blank"})
        for i in range(children)
    ]
    markers = [f"EVIDENCE-{i}-74694" for i in range(children)]
    parent_step = 0

    def answer(handler, request, meta):
        nonlocal parent_step
        rows = handler.server.rows
        index = len(rows)
        body = json.dumps(request["input"])
        meta["evidence"] = [body.count(m) for m in markers]
        meta["opaque_count"] = sum(bool(v.get("encrypted_content")) for v in request["input"])
        require("PREMATURE-74694" not in body, "replayed an uncommitted answer")
        if meta["cache_key"] != rows[0]["cache_key"]:
            require(ready.wait(12), "parent never advanced after spawning")
            require(not any(meta["evidence"]), "extra callback or crossed child contexts")
            step = next(m for i, m in enumerate(markers) if f"Review item {i}" in body)
        else:
            parent_step += 1
            if parent_step == 1:
                step = READ
            elif parent_step == 2:
                step = tasks
            elif parent_step == 3:
                ready.set()
                with closing(sqlite3.connect((Path(tmp) / "eval.sqlite").as_uri() +
                                             "?mode=ro", uri=True)) as conn:
                    deadline = time.monotonic() + 10
                    while time.monotonic() < deadline:
                        received = conn.execute(
                            "SELECT result_event_id FROM delegations WHERE parent_session_id=? "
                            "AND result_event_id IS NOT NULL LIMIT ?", (f.a, children + 1)
                        ).fetchall()
                        if len(received) == children:
                            break
                        time.sleep(0.05)
                    else:
                        raise AssertionError("children did not finish during parent inference")
                # A list makes the fixture include an opaque item even when
                # the model tried to return a terminal message without tools.
                step = ["PREMATURE-74694"] if variant == "final" else READ
            else:
                require(meta["evidence"] == [1] * children, "missing or duplicate evidence")
                step = READ if parent_step == 4 else "VERIFIED-74694"
        return respond(handler, request, meta, step=step, index=index, opaque=True)

    with TemporaryDirectory() as tmp, environment(
        binary, MODEL, "registered", Path(tmp), answer, max_requests=LIMIT
    ) as env:
        f = Fixture(env, Path(tmp), None)
        wire = f.turn("review")
        correlate(f.conn, wire)
        owner = wire[0]["thread"]
        parent = [r for r in wire if r["thread"] == owner]
        require(len(parent) == 5 and len(wire) == 5 + children, "unexpected callback or retry")
        expected_history = [0, 1, 2, 2, 3] if variant == "final" else [0, 1, 2, 3, 4]
        require([row["opaque_count"] for row in parent] == expected_history,
                "lost committed reasoning or replayed the superseded response")
        require(len({r["session"] for r in wire}) == 1 + children, "missing private child")
        require(f.conn.execute(
            "SELECT thread_id, payload->>'text' FROM events WHERE session_id=? "
            "AND topic IN ('chat/reply','chat/progress') LIMIT 2", (f.a,),
        ).fetchall() == [(owner, "VERIFIED-74694")], "missing or duplicate public result")
        require(f.conn.execute(
            "SELECT s.thread_id,s.status FROM delegations d JOIN thread_signals s "
            "ON s.event_id=d.result_event_id WHERE d.parent_session_id=? LIMIT ?",
            (f.a, children + 1),
        ).fetchall() == [(owner, "acknowledged")] * children, "unconsumed return")
        for previous, current in zip(parent, parent[1:]):
            require_thread_append(previous, current)
        print(f"PASS {variant}: {children} child results, 1 public reply, 4/4 full prefixes")


def check_callback_history(binary):
    """A detached child of a *finished* turn returns during unrelated work."""
    parent_ready, callback_ready, release = (threading.Event() for _ in range(3))
    settled = threading.Event()
    marker = "CHILD-RESULT-74694"
    count = 0

    def answer(handler, request, meta):
        nonlocal count
        s = handler.server
        index = len(s.rows)
        meta["preview"] = marker in json.dumps(request["input"])
        if index == 1:
            step = ("delegate", {"task": "Independent review", "mode": "detached",
                                 "context_scope": "blank"})
        elif not settled.is_set() and meta["cache_key"] == s.rows[0]["cache_key"]:
            step = "started"
        elif meta["preview"] and not callback_ready.is_set():
            callback_ready.set()
            require(release.wait(12), "parent never made progress")
            step = ("no_reply", {"mode": "silent"})
        elif not settled.is_set():
            child_started.set()
            require(parent_ready.wait(12), "parent never received the delegation receipt")
            step = marker
        else:
            count += 1
            if count == 3:
                parent_ready.set()
                require(callback_ready.wait(12), "child never returned")
            if count == 6:
                release.set()
                # The originating turn has already settled. The second
                # terminal in its Session is the independent callback.
                with closing(sqlite3.connect((Path(tmp) / "eval.sqlite").as_uri() +
                                             "?mode=ro", uri=True)) as conn:
                    deadline = time.monotonic() + 10
                    while time.monotonic() < deadline:
                        if len(conn.execute(
                            "SELECT 1 FROM events INDEXED BY idx_events_session_topic "
                            "WHERE session_id=? AND topic='runtime/thread_terminal' LIMIT 2",
                            (f.a,),
                        ).fetchall()) == 2:
                            break
                        time.sleep(0.05)
                    else:
                        raise AssertionError("callback did not settle")
            step = "done" if count == 7 else READ
        return respond(handler, request, meta, step=step, index=index, opaque=True)

    with TemporaryDirectory() as tmp, environment(
        binary, MODEL, "registered", Path(tmp), answer, max_requests=LIMIT
    ) as env:
        f = Fixture(env, Path(tmp), None)
        child_started = threading.Event()
        f.turn("original")
        require(child_started.wait(10), "independent child never started")
        settled.set()
        wire_start = f.turn("unrelated")[0]
        wire = f.meter.rows
        correlate(f.conn, wire)
        parent = [r for r in wire if r["thread"] == wire_start["thread"]]
        require(len(parent) == 7 and len({r["thread"] for r in wire}) == 4,
                "expected old parent, new turn, detached child and separate callback")
        require([r["preview"] for r in parent] == [False]*3 + [True]*3 + [False],
                "preview missing while visible or replayed after withdrawal")
        for previous, current in zip(parent, parent[1:-1]):
            require_thread_append(previous, current)
        # The callback preview is no longer admitted. Remove it but preserve
        # all local input through the request immediately before it appeared.
        prefix = parent[2]["parts"]
        require(parent[-1]["parts"][:len(prefix)] == prefix,
                "withdrawing a peer discarded earlier local history")


def spawn_pair():
    return (
        "schedule_tx",
        {
            "group": {"policy": "all"},
            "operations": [
                {
                    "op": "spawn",
                    "client_id": label,
                    "intent": "Count " + label,
                    "lifetime": "attached",
                    "completion": {"required": True},
                }
                for label in ("One", "Two")
            ],
            "_morphz": {
                "intent": "Count",
                "execution": {"title": "Count", "progress": "Counting"},
            },
        },
    )


def check_scheduled_tool_history(binary):
    """Two active children, four parent reads, a durable wait and two more reads."""
    ready = threading.Barrier(3, timeout=25)
    issued = threading.Event()
    parent_step = 0

    def answer(handler, request, meta):
        nonlocal parent_step
        rows = handler.server.rows
        n = len(rows)
        items = request["input"]
        meta["opaque_count"] = sum(bool(v.get("encrypted_content")) for v in items)
        meta["satisfied"] = "(status satisfied)" in json.dumps(items[-1])
        if n == 1:
            step = spawn_pair()
        elif meta["cache_key"] != rows[0]["cache_key"]:
            if not meta["file"]:
                ready.wait()
                require(issued.wait(20), "parent did not issue its wait")
                # Complete only after the actual wait was committed.
                with closing(sqlite3.connect((Path(tmp) / "eval.sqlite").as_uri() +
                                             "?mode=ro", uri=True)) as conn:
                    deadline = time.monotonic() + 10
                    while time.monotonic() < deadline:
                        if conn.execute(
                            "SELECT 1 FROM events INDEXED BY idx_events_session_topic "
                            "WHERE session_id=? AND topic='runtime/thread_waiting' LIMIT 1",
                            (f.a,),
                        ).fetchone():
                            break
                        time.sleep(0.05)
                    else:
                        raise AssertionError("wait was not committed")
                step = READ
            else:
                step = "child-return"
        else:
            parent_step += 1
            if parent_step == 1:
                ready.wait()
            if parent_step == 5:
                issued.set()
                step = ("no_reply", {"mode": "wait", "wait_secs": 60})
            else:
                step = "done" if parent_step == 8 else READ
        return respond(handler, request, meta, step=step, index=n, opaque=True)

    with TemporaryDirectory() as tmp, environment(
        binary, MODEL, "registered", Path(tmp), answer, max_requests=LIMIT
    ) as env:
        f = Fixture(env, Path(tmp), None)
        wire = f.turn("review")
        correlate(f.conn, wire)
        by_thread = {}
        for row in wire:
            by_thread.setdefault(row["thread"], []).append(row)
        require(sorted(map(len, by_thread.values())) == [2, 2, 9], "incomplete scheduler fixture")
        parent = by_thread[wire[0]["thread"]]
        require(f.conn.execute(
            "SELECT thread_id FROM events WHERE session_id=? AND topic='chat/reply' LIMIT 2",
            (f.a,),
        ).fetchall() == [(parent[0]["thread"],)], "Scheduler child also delivered publicly")
        require(not parent[5]["satisfied"] and parent[6]["satisfied"], "missing group completion")
        require([p["opaque_count"] for p in parent] == [0, 1, 2, 3, 4, 5, 5, 6, 7],
                "lost a parent step, borrowed a child step or fabricated a wait result")
        for chain in by_thread.values():
            for previous, current in zip(chain, chain[1:]):
                require_thread_append(previous, current)
        print("PASS parent and two children: 10/10 complete same-thread prefixes")
        return len(wire)


def check_independent_delivery(binary):
    """A detached Scheduler task owns its public result even while its creator runs."""
    ready = threading.Event()
    marker = "WORK-RESULT-C1046"
    parent_steps = 0

    def answer(handler, request, meta):
        nonlocal parent_steps
        rows = handler.server.rows
        index = len(rows)
        if meta["cache_key"] != rows[0]["cache_key"]:
            require(ready.wait(12), "creator did not advance")
            step = marker
        else:
            parent_steps += 1
            if parent_steps == 1:
                step = spawn_pair()
                args = step[1]
                del args["group"]
                child = args["operations"][0]
                del child["completion"]
                child["lifetime"] = "detached"
                args["operations"] = [child]
            elif parent_steps == 2:
                ready.set()
                with closing(sqlite3.connect((Path(tmp) / "eval.sqlite").as_uri() +
                                             "?mode=ro", uri=True)) as conn:
                    deadline = time.monotonic() + 10
                    while time.monotonic() < deadline:
                        if conn.execute(
                            "SELECT 1 FROM events WHERE session_id=? AND topic='chat/reply' "
                            "AND payload->>'text'=? LIMIT 1", (f.a, marker)
                        ).fetchone():
                            break
                        time.sleep(0.05)
                    else:
                        raise AssertionError("independent delivery stalled behind creator")
                step = READ
            else:
                require(marker not in json.dumps(request["input"]),
                        "already delivered result presented again for synthesis")
                step = "PARENT-COMPLETED"
        return respond(handler, request, meta, step=step, index=index, opaque=True)

    with TemporaryDirectory() as tmp, environment(
        binary, MODEL, "registered", Path(tmp), answer, max_requests=LIMIT
    ) as env:
        f = Fixture(env, Path(tmp), None)
        wire = f.turn("check")
        require(len(wire) == 4 and parent_steps == 3, "unexpected retry or extra delivery")
        require(f.conn.execute(
            "SELECT payload->>'text' FROM events WHERE session_id=? AND topic='chat/reply' "
            "ORDER BY rowid LIMIT 3", (f.a,),
        ).fetchall() == [(marker,), ("PARENT-COMPLETED",)], "independent delivery lost or repeated")
        print("PASS detached Scheduler: independent result and creator reply each public once")


def check_waiting_parent(binary):
    """Both children read files. Parent waits for their summary in a later activation."""
    ready = threading.Barrier(3, timeout=25)
    waiting = False

    def answer(handler, q, meta):
        nonlocal waiting
        s = handler.server
        n = len(s.rows)
        if n <= 2:
            return respond(handler, q, meta)
        if n == 3:
            step = spawn_pair()
        elif meta["cache_key"] != s.rows[2]["cache_key"]:
            if not meta["file"]:
                ready.wait()
                step = READ
            else:
                step = "child-return"
        elif not waiting:
            waiting = True
            ready.wait()
            step = ("no_reply", {"mode": "wait", "wait_secs": 120})
        else:
            step = "done"
        return respond(handler, q, meta, step=step)

    with (
        TemporaryDirectory() as tmp,
        environment(
            binary, MODEL, "registered", Path(tmp), answer, max_requests=LIMIT
        ) as env,
    ):
        f = Fixture(env, Path(tmp), None)
        f.meter.before_forward = inspect_parent_calls
        f.baseline("waiting")
        family = f.turn("family")
        resumed, following = f.finish("waiting")
        parent = family[0]["thread"]
        start, wait, wake = [r for r in family if r["thread"] == parent]
        require(
            f.conn.execute(
                "SELECT count(*) FROM threads WHERE parent_thread_id=? AND status='completed'",
                (parent,),
            ).fetchone()[0]
            == 2,
            "two completed children required",
        )
        require(
            f.conn.execute(
                "SELECT 1 FROM events WHERE topic='runtime/thread_waiting' AND thread_id=? LIMIT 1",
                (parent,),
            ).fetchone(),
            "parent did not actually wait",
        )
        require(
            len({r["thread"] for r in family if r["file"]}) == 2
            and not wake["file"]
            and resumed["file"],
            "wrong parent/child evidence scope",
        )
        continuity("waiting/before", start, wait)
        continuity("waiting/terminal", start, wake)
        continuity("waiting/wake", wait, wake)
        check_parent_followup("waiting/followup", wake, resumed, "schedule_tx", waiting=wait)
        # The first ordinary input absorbs any late sibling result. Its
        # entire physical message list must survive the next user input.
        require(
            resumed["stable"] == len(resumed["parts"])
            and following["stable"] == len(following["parts"])
            and following["parts"][: len(resumed["parts"])] == resumed["parts"],
            "waiting: replayed append-order or changed a previous insertion",
        )
        return len(f.meter.rows)


def check_final_budget(binary):
    """Calibrate against this build, then bracket the same post-binding estimate."""
    from work_cost_long import long_tasks

    tasks = [task[1] for task in long_tasks()[:5]] + ["Check final " + " A" * 8772]

    def probe(hard):
        with (
            TemporaryDirectory() as tmp,
            environment(
                binary,
                MODEL,
                "registered",
                Path(tmp),
                respond,
                max_requests=len(tasks),
                offline_window=hard,
            ) as env,
        ):

            def capture(q, meta):
                inspect(q, meta)
                meta["warning"] = "(level warning)" in json.dumps(q["input"][-2:])

            meter, ipc, conn, *_ = env
            meter.before_forward = capture
            meter.plan = []
            for i, text in enumerate(tasks):
                msg = ipc({"text": text, "id": f"q-{i}", "posture": "work"})
                msg["activation"]["dispatch_mode"] = "parallel"
                events, replies, wire, state = run_turn(env, msg, timeout=40)
                require(
                    len(wire) == len(replies) == 1 and not state["total"],
                    "extra call or effect at pressure boundary",
                )
            correlate(conn, meter.rows)
            (usage,) = (p for topic, p in events if topic == "runtime/model_usage")
            view = usage["context_shadow"]["view"]
            require(
                usage["context_token_budget"]["effective_hard_token_limit"] == hard,
                "wrong pressure probe window",
            )
            return (
                view,
                usage["context_token_budget"]["soft_token_limit"],
                meter.rows[-2:],
            )

    normal, _, (prev, tail) = probe(131072)
    continuity("budget/normal", prev, tail)
    require(
        not tail["warning"] and not normal.get("final_budget"),
        "unexpected warning in control",
    )
    # Only fixture configuration changes. Use the same input in all three
    # runs. These are actual locally measured counts, not billed tokens.
    threshold = normal["encoded"] - 40
    alarm, soft, (prev, tail) = probe(round(threshold / 0.8))
    continuity("budget/owner", prev, tail)
    require(
        alarm.get("final_budget") == "coordinated"
        and alarm["maintenance_assignment"] == "owner"
        and alarm["full"]
        < soft
        <= alarm["final_candidate_tokens"]
        <= alarm["encoded"]
        < alarm["critical_at"]
        and tail["warning"],
        "missing coordinated post-binding warning",
    )
    denied, _, (_, tail) = probe(
        round((normal["full"] + normal["encoded"]) / 2 / 0.875)
    )
    # Without a usage measurement our fixture must use the local counter.
    # Here the old segment already fails *before* binding, even without
    # the optional tail. Persist a verified replacement while we still can.
    # The final-only crossing has a separate scripted-counter regression.
    require(
        denied.get("initial_budget") == "critical"
        and tail["reason"] == "budget"
        and denied["new_seed"]
        and max(denied["full"], denied["encoded"])
        < denied["critical_at"]
        <= denied["initial_candidate_tokens"]
        and tail["warning"],
        "known oversized segment did not yield to a safe new seed with warning",
    )
    print("PASS budget/critical safe fallback")
    return len(tasks) * 3


def check_critical_layout(binary):
    """Force several physical maintenance projections, then actually free space."""
    from work_cost_long import long_tasks
    from work_cost_retirement import archive

    with (
        TemporaryDirectory() as tmp,
        environment(
            binary, MODEL, "registered", Path(tmp), respond,
            max_requests=32, offline_window=98_304,
        ) as env,
    ):
        f = Fixture(env, Path(tmp), "isolated")
        meter = f.meter
        for i in range(5):
            f.turn(f"archive-{i}", archive(i), other=True, commits=1)

        def capture(q, meta):
            items = q["input"]
            meta["head"] = digest(items[1])
            meta["separate"] = (
                "(mind (frame " in str(items[1])
                and "RAW_BATCH" not in str(items[1])
                and bool(q.get("prompt_cache_key"))
            )
            meta["tail"] = str(items[2:])

        meter.before_forward = capture
        heads, critical, refs = set(), 0, []

        def turn(label, text, marker, tx=None):
            nonlocal critical
            meter.plan = ([("context_tx", {"transaction": tx})] if tx else []) + ["OK"]
            events, replies, wire, state = run_turn(
                env, f.ipc({"id": label, "text": text, "posture": "work"}), timeout=60
            )
            require(len(replies) == 1 and not state["total"], "lost reply or side effect")
            views = {
                p["cache_wire"]["request"]: p["context_shadow"]["view"]
                for k, p in events if k == "runtime/model_usage"
            }
            require(len(views) == len(wire) > 0, "incomplete pressure telemetry")
            for row in wire:
                view = views.pop(row["received"]["request"])
                heads.add((row["head"], row["schema"], row["cache_key"]))
                tail = row.pop("tail")
                require(row["separate"] and len(heads) == 1, "maintenance broke Mind prefix")
                require(marker in tail, "current input clipped before history")
                if view["delta_reason"] == "critical_projection":
                    critical += 1
                    require(
                        not view.get("new_seed") and not view.get("retry")
                        and view["encoded"] < view["critical_at"] <= view["full"],
                        "temporary view replaced a seed, retried, or lost full pressure",
                    )
                if label == "after":
                    require(
                        view["delta_reason"] != "critical_projection"
                        and "RAW_BATCH" not in tail,
                        "retired material leaked or pressure did not recover",
                    )
            if tx:
                require(any(k == "chat/context_tx_committed" for k, _ in events), "no cleanup")

        for i, (label, text, *_) in enumerate(long_tasks()[:5]):
            marker = json.loads(text.splitlines()[len(text.splitlines()) // 2])["captured_at"]
            turn(label, f"RAW_BATCH_{i}\n{text}", marker)
            refs.append(f.conn.execute(
                "SELECT rowid FROM events WHERE session_id=? AND topic='chat/user_message' "
                "ORDER BY rowid DESC LIMIT 1", (f.a,)
            ).fetchone()[0])
            mid = f"ACTIVE_INPUT_{i}"
            turn(f"short-{i}", "收据明细 " * 180 + mid + " 比对附件" * 150, mid)
        require(critical >= 2, "pressure test did not exercise repeated maintenance")
        ops = " ".join(f"(retire @e{ref})" for ref in refs)
        turn("release", "CLEANUP", "CLEANUP", f"(context-tx (base-version 5) (reason done) {ops})")
        turn("after", "FOLLOW_UP", "FOLLOW_UP")
        print(f"PASS stable Mind and current input across {critical} critical views")


def check_turn_progress(binary):
    """Retiring observations must not erase control receipts or prior pages."""
    import re
    import sqlite3

    with TemporaryDirectory() as d, environment(
        binary, MODEL, "registered", Path(d), respond, max_requests=40
    ) as env:
        f = Fixture(env, Path(d), None)
        marker = "indigoorchidcanary"

        def probe(request, meta):
            inspect(request, meta)
            body = json.dumps(request["input"])
            meta["wake"] = re.findall(r"\(wake \(cause ([^() ]+)", body)[-1:]
            meta["available"] = re.findall(r"\(context-tx-available (\w+)\)", body)[-1:]
            # A compact turn-start supersedes the preceding turn's explicit
            # budget, which is still present in the append-only prefix.
            changes = re.findall(r"\((?:turn-start \d+|context-transactions-used (\d+))\)", body)
            meta["used"] = [count or "0" for count in changes[-1:]]

        def tx(version, ops):
            return ("context_tx", {"transaction": f"(context-tx (base-version {version}) (reason tidy) {ops})"})

        f.meter.before_forward = probe
        f.turn(marker, READ)
        db = f.conn.execute("pragma database_list").fetchone()[2]
        source = f.conn.execute("SELECT rowid FROM events WHERE topic='chat/tool_output' ORDER BY rowid DESC LIMIT 1").fetchone()[0]
        old = f.conn.execute("SELECT rowid FROM events WHERE topic IN ('chat/user_message','chat/assistant_call') ORDER BY rowid LIMIT 2").fetchall()
        retire = "(retire " + " ".join("@e" + str(i) for i, in old) + ")"
        first = f.turn("cooldown", tx(0, retire), tx(1, "(create extra (note stray))"), commits=1)
        require(first[1]["wake"] == ["context-transaction-result"]
                and first[1]["available"] == ["false"], "standalone commit not fenced")
        for _ in range(150):
            if not f.conn.execute("SELECT 1 FROM recall_projection_outbox LIMIT 1").fetchone():
                break
            time.sleep(0.1)
        else:
            raise AssertionError("Recall projector did not settle")
        f.turn("index", ("recall", {"query": marker}))
        response = f.conn.execute("SELECT json_extract(payload,'$.text') FROM events WHERE topic='chat/tool_output' ORDER BY rowid DESC LIMIT 1").fetchone()[0]
        ids = [m["document_id"] for m in json.loads(response)["matches"]]
        require(len(ids) == 1 and f.conn.execute("SELECT topic FROM events WHERE id=?", (ids[0],)).fetchone()[0]
                == "chat/user_message", "Recall matched an internal copy of the input")
        lower = f.conn.execute("SELECT MAX(rowid) FROM events").fetchone()[0]

        def clean():
            reader = sqlite3.connect("file:" + db + "?mode=ro", uri=True)
            try:
                version = reader.execute("SELECT json_extract(payload,'$.after_version') FROM events WHERE topic='chat/context_tx_committed' ORDER BY rowid DESC LIMIT 1").fetchone()[0]
                page = reader.execute("SELECT rowid FROM events WHERE topic='chat/tool_output' AND json_extract(payload,'$.tool_name')='recall' ORDER BY rowid DESC LIMIT 1").fetchone()[0]
                calls = reader.execute("SELECT e.rowid FROM events e JOIN session_projections p ON p.event_id=e.id WHERE e.topic='chat/assistant_call' AND e.rowid>? ORDER BY e.rowid LIMIT 24", (lower,))
                return tx(version, f"(retire @e{page}" + "".join(f" @e{i}" for i, in calls) + ")")
            finally:
                reader.close()

        def recall(start):
            return ("recall", {"event_id": f"@e{source}", "offset": start, "limit": 8})

        actions = [step for start in (0, 8, 0, 0, 0, 0, 0, 0) for step in (recall(start), clean)]
        wire = f.turn("retire-history", *actions, READ, commits=6)
        require(len(wire) == 18 and wire[0]["used"] == ["0"] and
                all(wire[2 * i]["used"] == [str(i)] for i in range(1, 7))
                and wire[12]["available"] == ["false"], "retirement reset the turn budget")
        pages = [json.loads(row[0]) for row in f.conn.execute(
            "SELECT json_extract(payload,'$.text') FROM events WHERE rowid>? AND topic='chat/tool_output' AND json_extract(payload,'$.tool_name')='recall' ORDER BY rowid LIMIT 9", (lower,)
        )]
        require(len(pages) == 8 and all("previously_returned" not in p for p in pages[:2])
                and all("previously_returned" in p and p["text"] == pages[0]["text"] for p in pages[2:]),
                "repeat hints must keep the exact page available and skip new ranges")
        require(wire[-1]["file"], "physical work blocked after ordinary maintenance limit")
        again = f.turn("new-thread", recall(0))
        page = f.conn.execute("SELECT json_extract(payload,'$.text') FROM events WHERE topic='chat/tool_output' ORDER BY rowid DESC LIMIT 1").fetchone()[0]
        require(again[0]["used"] == ["0"] and "previously_returned" not in json.loads(page),
                "independent thread inherited read hints or budget")
        print("PASS maintenance receipts, prior-page scope and historical search")


def check_plain_root_at_pressure(binary):
    """For ordinary chat, calibrate a large local estimate below the reserve.

    Use the untyped /messages ingress. The Application IO endpoint has a
    different projection contract and never pages this input in the first place.
    """
    steps = 16

    def offline(handler, request, meta):
        i = len(handler.server.rows)
        text = json.dumps(request["input"])
        meta["root"] = text.count("LIVE-QUESTION")
        meta["reads"] = text.count("FILE-EVIDENCE")
        meta["opaque"] = text.count("opaque-")
        step = ("read", {"path": f"test{i}.txt"}) if i <= steps else "OK"
        respond(
            handler, request, meta, step=step, opaque=True,
            fixture_usage={"input_tokens": 11300 + 1470 * i, "output_tokens": 63},
        )

    with TemporaryDirectory() as tmp, environment(
        binary, MODEL, "registered", Path(tmp), offline,
        max_requests=steps + 1, offline_window=65536,
    ) as env:
        meter, ipc, conn, api, sid = env
        for i in range(1, steps + 1):
            text = f"FILE-EVIDENCE {i} " + f"B{i:03}qxwk" * 2500
            (Path(tmp) / "work" / f"test{i}.txt").write_text(text)

        def send(path, msg):
            require(path == f"sessions/{sid}/io/messages", "unexpected route")
            return api(f"sessions/{sid}/messages", msg)

        msg = {
            "client_message_id": "active", "initial_posture": "work",
            "text": "a" * 940 + "LIVE-QUESTION" + "b" * 933,
        }
        events, replies, wire, _ = run_turn((meter, ipc, conn, send, sid), msg)
        views = [p["context_shadow"]["view"] for k, p in events if k == "runtime/model_usage"]
        require(len(replies) == 1 and len(wire) == len(views) == steps + 1, "unexpected requests")
        for i, (row, view) in enumerate(zip(wire, views)):
            require(view["full"] < view["critical_at"], "fixture exceeded the measured budget")
            require(row["root"] == 1 and row["reads"] == row["opaque"] == i,
                    f"active text, evidence or reasoning lost at step {i}")
            if i:
                require(view["delta_reason"] == "reuse" and row["matched"] == row["prior"] > 0,
                        f"calibration broke the native chain at step {i}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, required=True)
    parser.add_argument(
        "--strict",
        action="store_true",
        help="strict continuity is now always checked",
    )
    args = parser.parse_args()
    binary = args.bin.resolve()
    check_plain_root_at_pressure(binary)
    check_turn_progress(binary)
    check_critical_layout(binary)
    results = [check_surface(binary)]
    results.extend(run(binary, *case) for case in CASES)
    print(f"PASS {len(results)} cases, {sum(results)} physical requests.")
    for case, scope in (
        ("inherit", None),
        ("inherit", "shared"),
        ("inflight", "shared"),
        ("maintenance-inherit", "shared"),
        ("cooling", "shared"),
        ("cooling-mind", "shared"),
    ):
        count = run(binary, case, scope)
        print(f"PASS {case}/{scope or 'local'} {count} physical requests")
    for sharing in ("shared", "isolated"):
        print(
            f"PASS derive/{sharing} {run(binary, 'derive', sharing)} physical requests"
        )
    restart_case(binary)
    restart_case(binary, retired=True)
    for read_first in (False, True):
        check_application_write(binary, read_first=read_first)
    for retired in ("file_change", "tool_output"):
        check_file_retirement(binary, retired)
    for annotations in ("off", "on"):
        check_assistant_retirement(binary, annotations)
        check_exec_retirement(binary, annotations)
    for also in ("chat/file_change", "chat/tool_output"):
        check_assistant_retirement(binary, "off", also)
    for case in ("reversed", "repeat", "overwrite"):
        check_edit_evidence(binary, case)
    restart_after_callbacks(binary)
    schedule_case(binary)
    for annotations in ("off", "on"):
        for retire in (False, True):
            check_selective_retirement(binary, annotations, retire)
    for variant in ("one", "two", "final"):
        check_return_to_owner(binary, variant)
    check_callback_history(binary)
    check_scheduled_tool_history(binary)
    check_independent_delivery(binary)
    family = check_waiting_parent(binary)
    pressure = check_final_budget(binary)
    print(
        f"PASS parallel read/wait and final budget, {family + pressure} additional physical requests. No provider hits or prices measured."
    )


if __name__ == "__main__":
    main()
