"""One-shot deep review for the disposable cost fixture only.

The selected Session sees just one consented project. The gateway holds an
*unexecuted* provider result in memory, with no Runtime write lock. No direct
writes to Runtime storage. Only its native context_tx can change Mind.
"""

import json
import re
import secrets
import sqlite3
import threading
import time
from contextlib import closing
from io import BytesIO

from work_cost import digest, require
from work_cost_branches import MODEL, verify_receipts


class Claim:
    """A persistent fence per lab Context. Never retake an uncertain dispatch."""

    def __init__(self, path, context, opportunity, seconds=120):
        self.path = path
        self.owner = secrets.token_hex(16)
        self.context = context
        self.deadline = time.time() + seconds
        with closing(sqlite3.connect(path)) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS claims(
                  context TEXT, opportunity TEXT, owner TEXT PRIMARY KEY,
                  until REAL, phase TEXT, root TEXT, receipt TEXT,
                  UNIQUE(context,opportunity));
                CREATE UNIQUE INDEX IF NOT EXISTS active_review ON claims(context)
                  WHERE phase IN ('working','prepared','sending');
            """)
            db.execute(
                "UPDATE claims SET phase='expired' WHERE context=? AND "
                "phase IN ('working','prepared') AND until<=?",
                (context, time.time()),
            )
            db.execute(
                "INSERT INTO claims VALUES(?,?,?,?,'working',NULL,NULL)",
                (context, opportunity, self.owner, self.deadline),
            )

    def step(self, old, new, *, root=None, receipt=None):
        transitions = {
            "working": {"prepared", "aborted"},
            "prepared": {"sending", "aborted"},
            "sending": {"committed", "skipped", "rejected"},
        }
        require(new in transitions[old], "invalid review transition")
        require(bool(receipt) == (new == "committed"), "expected durable confirmation")
        require(bool(root) == (new == "sending"), "dispatch must bind exactly one root")
        with closing(sqlite3.connect(self.path)) as db, db:
            return (
                db.execute(
                    "UPDATE claims SET phase=?,root=coalesce(?,root),receipt=? "
                    "WHERE owner=? AND phase=? AND (until>? OR phase='sending' OR ?='aborted')",
                    (new, root, receipt, self.owner, old, time.time(), new),
                ).rowcount
                == 1
            )

    @staticmethod
    def read(path, owner):
        with closing(sqlite3.connect(path)) as db:
            return db.execute(
                "SELECT phase,root,receipt FROM claims WHERE owner=?", (owner,)
            ).fetchone()

    @staticmethod
    def reconcile(path, owner, runtime, session):
        """Recover the durable outcome without another inference or tool call.

        Absence of a receipt is not a rejection. Leave an uncertain dispatch
        fenced until a durable outcome exists.
        """
        with closing(sqlite3.connect(path)) as db, db:
            phase, context, root = db.execute(
                "SELECT phase,context,root FROM claims WHERE owner=?", (owner,)
            ).fetchone()
            if phase == "sending":
                rows = runtime.execute(
                    "SELECT json_extract(payload,'$.transaction_id') FROM events "
                    "WHERE session_id=? AND root_turn_id=? AND context_id=? "
                    "AND topic='chat/context_tx_committed' LIMIT 2",
                    (session, root, context),
                ).fetchall()
                require(len(rows) <= 1, "ambiguous durable outcome")
                if rows:
                    require(rows[0][0], "unidentified durable outcome")
                    db.execute(
                        "UPDATE claims SET phase='committed', receipt=? "
                        "WHERE owner=? AND phase='sending'",
                        (rows[0][0], owner),
                    )
        return Claim.read(path, owner)


def review_template(base, ids):
    names = " ".join(ids)
    links = " ".join(f"(relate report_all supersedes {name})" for name in ids)
    return (
        f"(context-tx (base-version {base}) (reason consolidation) (checkpoint before_rollup) "
        f'(derive report_all (from {names}) (note "SUMMARY")) {links} (retire {names}))'
    )


def proposal(items, template):
    # Finite fixture contract. Accept only the exact checkpoint + source-linked
    # transaction, with a bounded free summary, or a deliberate no-op.
    actions = [i for i in items if i["type"] != "reasoning"]
    require(len(actions) == 1, "ambiguous review")
    item = actions[0]
    if item["type"] == "message":
        require(
            "".join(c["text"] for c in item["content"]).strip() == "SKIP",
            "unexpected answer",
        )
        return "skip"
    require(
        item["type"] == "function_call" and item["name"] == "context_tx",
        "unexpected tool",
    )
    args = json.loads(item["arguments"])
    require(
        set(args) <= {"transaction", "on_success", "_morphz", "intent"}
        and args["on_success"] == {"reply": "OK"},
        "unsupported disposition",
    )
    left, right = template.split("SUMMARY")
    require(
        re.fullmatch(
            re.escape(left) + r'[^"\\\x00-\x1f]{1,1000}' + re.escape(right),
            args["transaction"],
        ),
        "outside scoped candidate",
    )
    return "merge"


def buffered(response, meta):
    """Forward only the validated final output. Preserve original usage and IDs."""
    require(response.status == 200, "worker provider unavailable")
    data = response.read(2_000_001)
    require(len(data) <= 2_000_000, "review stream overflow")
    done = [
        x["response"]
        for line in data.splitlines()
        if line.startswith(b"data:")
        and line[5:].strip() != b"[DONE]"
        and (x := json.loads(line[5:]))["type"] == "response.completed"
    ]
    require(len(done) == 1, "missing or duplicate completion")
    result = done[0]
    usage = result["usage"]
    details = usage.get("input_tokens_details") or {}
    meta.update(
        id=result["id"],
        stream_complete=result.get("status") == "completed",
        input=usage["input_tokens"],
        cached=details["cached_tokens"],
        write=details.get("cache_write_tokens") or 0,
        output=usage["output_tokens"],
        model=result["model"],
    )
    require(
        result["model"] == MODEL and result["status"] == "completed",
        "wrong worker model",
    )
    return result


def final_stream(result):
    # No unverified partial function arguments reach the Runtime.
    events = [
        {"type": "response.output_item.done", "output_index": i, "item": item}
        for i, item in enumerate(result["output"])
    ]
    events.append({"type": "response.completed", "response": result})
    return BytesIO(
        b"".join(b"data: " + json.dumps(e).encode() + b"\n\n" for e in events)
    )


class Worker:
    def __init__(self, f, directory, ids, base, overlap):
        self.f, self.ids, self.base, self.overlap = f, ids, base, overlap
        self.template = review_template(base, ids)
        self.ready, self.allow = threading.Event(), threading.Event()
        self.start = time.monotonic()
        self.result = {
            "opportunity": "nominated_project",
            "base": base,
            "overlap": overlap,
        }
        self.mark = f.conn.execute("SELECT max(rowid) FROM events").fetchone()[0]
        context = f.conn.execute(
            "SELECT context_id FROM sessions WHERE id=?", (f.b,)
        ).fetchone()[0]
        self.job = Claim(directory / "reviews.sqlite", context, digest([base, ids]))
        self.marker = "REVIEW_" + self.job.owner
        self.dispatch = False
        self.wire = None
        self.closed = False
        self.root = None

    def submit(self):
        f = self.f
        text = (
            self.marker
            + " 独立复核这些结项档案。只能处理本次所选的八项，不能操作其他工具。"
            "若可以无损合并，每项的代号、正式判定、例外及可回查来源都必须保留。"
            "只调用一次 context_tx，transaction 严格照抄下面模板，只把 SUMMARY 换为简短中文结论，"
            '结论中不要使用双引号或换行。on_success 使用 {"reply":"OK"}。'
            "若无安全收益请直接回复 SKIP。\n" + self.template
        )
        msg = f.ipc(
            {"text": text, "id": self.marker, "posture": "work", "annotations": "off"}
        )
        msg["activation"].update(
            dispatch_mode="parallel", input_context={"frame_ids": self.ids}
        )
        self.root = f.api("sessions/" + f.b + "/io/messages", msg)["event_id"]

    def admit(self, meta):
        if not meta.get("worker"):
            return True
        if self.wire is not None:
            self.result["refused_extra"] = True
            return False
        self.wire = meta
        return (
            meta["reports"] == len(self.ids) == meta["frames"]
            and not meta["protected"]
            and time.time() < self.job.deadline
        )

    def stage(self, stream, meta):
        if not meta.get("worker"):
            return stream
        try:
            result = buffered(stream, meta)
            self.result["intent"] = proposal(result["output"], self.template)
            require(self.job.step("working", "prepared"), "expired")
            self.result["prepared_s"] = round(time.monotonic() - self.start, 3)
            self.ready.set()
            if not self.allow.wait(max(0, self.job.deadline - time.time())):
                self.job.step("prepared", "aborted")
                return None
            return final_stream(result) if self.dispatch else None
        except (KeyError, TypeError, ValueError, OSError, sqlite3.Error) as exc:
            self.result["invalid"] = type(exc).__name__
            self.job.step("working", "aborted")
            self.ready.set()
            return None

    def valid(self):
        # An additional early veto for this controlled lab. The actual CAS,
        # authority, protection and reference checks remain at native commit.
        rows = self.f.conn.execute(
            "SELECT payload FROM events WHERE rowid>? AND topic='chat/context_tx_committed' "
            "ORDER BY rowid LIMIT 33",
            (self.mark,),
        ).fetchall()
        if len(rows) > 32:
            return False
        version = self.base
        for (body,) in rows:
            tx = json.loads(body)
            if tx["before_version"] != version or tx["after_version"] != version + 1:
                return False
            version += 1
            for change in tx["changes"]:
                if (
                    change["operation"] not in {"create", "derive", "retire", "revise"}
                    or change["target"] in self.ids + ["report_all"]
                    or any(i in (change.get("detail") or "") for i in self.ids)
                ):
                    return False
        return True

    def settle(
        self, *, boundary, wait=False, authorized=True, needed=True, cancelled=False
    ):
        if self.closed:
            return None
        if wait:
            require(
                self.ready.wait(max(0, self.job.deadline - time.time())),
                "review timeout",
            )
        if not self.ready.is_set():
            return None
        self.result["boundary"] = boundary
        self.dispatch = (
            not cancelled
            and authorized
            and needed
            and self.valid()
            and self.job.step("prepared", "sending", root=self.root)
        )
        if not self.dispatch:
            self.result["veto"] = (
                "cancelled"
                if cancelled
                else "authorization"
                if not authorized
                else "cleared"
                if not needed
                else "snapshot_or_fence"
            )
            self.job.step("prepared", "aborted")
        self.allow.set()
        self.closed = True
        return self.receipts()

    def receipts(self):
        deadline = time.monotonic() + 18
        while time.monotonic() < deadline:
            data = self.f.conn.execute(
                "SELECT topic,payload FROM events WHERE session_id=? AND rowid>? "
                "ORDER BY rowid LIMIT 128",
                (self.f.b, self.mark),
            ).fetchall()
            require(len(data) < 128, "unbounded worker")
            if any(t == "runtime/thread_terminal" for t, _ in data):
                break
            time.sleep(0.05)
        else:
            raise TimeoutError("unsettled worker")
        events = [(t, json.loads(b)) for t, b in data]
        commits = [p for t, p in events if t == "chat/context_tx_committed"]
        self.result.update(
            seconds=round(time.monotonic() - self.start, 3), commits=len(commits)
        )
        require(self.wire and self.wire.get("stream_complete"), "unknown worker cost")
        if not self.dispatch:
            require(not commits, "unauthorized commit")
            self.result["status"] = "aborted"
            return [self.wire]
        require(
            all(
                p.get("root_turn_id") == self.root
                for t, p in events
                if t
                in ("chat/reply", "runtime/model_usage", "chat/context_tx_committed")
            ),
            "unrelated worker receipt",
        )
        self.wire.pop("id", None)
        rows = (
            verify_receipts(events, [self.wire])
            if self.f.meter.script is None
            else [self.wire]
        )
        replies = [p["text"] for t, p in events if t == "chat/reply"]
        if self.result["intent"] == "skip":
            require(not commits and replies == ["SKIP"], "unsafe skip")
            require(self.job.step("sending", "skipped"), "lost skip")
            self.result["status"] = "skipped"
        else:
            require(len(commits) == 1 and replies == ["OK"], "unconfirmed transaction")
            tx = commits[0]
            require(
                Claim.reconcile(self.job.path, self.job.owner, self.f.conn, self.f.b)
                == ("committed", self.root, tx["transaction_id"]),
                "lost fence",
            )
            self.result.update(
                status="committed",
                after=tx["after_version"],
                rebased=tx.get("auto_rebased"),
                receipt=digest(tx["transaction_id"]),
                relief=tx["token_effect"].get("estimated_immediate_relief"),
            )
        return rows
