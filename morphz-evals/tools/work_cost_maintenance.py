"""Read-only, content-free evaluation of capacity maintenance, by causal reader.

No network, writes, background scans or model calls. A short observed interval
is evidence of pressure, NOT a label that a particular memory can be removed.
"""

import argparse
import json
import sqlite3
from collections import Counter, defaultdict, deque
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from statistics import median


@dataclass(frozen=True)
class Space:
    full: int
    encoded: int
    soft: int
    critical: int

    def __post_init__(self):
        if not (min(self.full, self.encoded) > 0 and 0 < self.soft < self.critical):
            raise ValueError("invalid or incomparable counts")

    def forecast(self, growth):
        if not growth or growth <= 0:
            return None
        return max(0, self.critical - self.encoded) // growth

    def source(
        self, *, inbox=None, mind=None, protected=None, partial=False, total=None
    ):
        """Optimistic bound. Even entirely removing Inbox cannot prove savings."""
        if self.full < self.soft:
            return "encoding" if self.encoded >= self.soft else "room"
        if partial:
            return "incomplete"
        if None in (inbox, mind, protected, total):
            return "unattributed"
        if not (0 <= protected <= mind and 0 <= inbox <= total - mind):
            return "unattributed"
        # The full-view component count predates final packing. Abstain
        # when the two estimates lead to a different diagnosis.
        if (total - inbox < self.soft) != (self.full - inbox < self.soft):
            return "incomparable"
        if total - inbox < self.soft:
            return "review_inbox"
        if max(total, self.full) - inbox - (mind - protected) >= self.soft:
            return "insufficient_scope"
        return "review_mind"


@dataclass
class Watch:
    # Confirm on a subsequent independent capacity commit, not a retry or
    # another reader of the same commit. A healthy measurement clears demand.
    previous: int | None = None
    previous_reason: str | None = None

    def observe(self, version, space, **parts):
        if self.previous is not None and version <= self.previous:
            return "duplicate"
        reason = space.source(**parts)
        prior = self.previous
        matched = reason == self.previous_reason
        self.previous = version
        self.previous_reason = reason
        if reason not in ("unattributed", "review_mind"):
            return reason
        if prior is None or not matched:
            return "watch"
        return reason


# Indexed half-open UTC intervals. Bound each topic explicitly and fail loudly
# on overflow; never silently exclude a commit or use another Context's data.
def window(db, context, topic, start, end, fields, limit=20000):
    query = f"""SELECT rowid, json_extract(payload,'$.model_attempt_id'), {fields}
        FROM events INDEXED BY idx_events_context_topic_time
        WHERE context_id=? AND topic=? AND timestamp>=? AND timestamp<?
        ORDER BY timestamp, rowid LIMIT ?"""
    for n, row in enumerate(db.execute(query, (context, topic, start, end, limit + 1))):
        if n == limit:
            raise ValueError(f"narrow the time range for {topic}")
        yield row


def read(db, context, start, end, model, effort, size):
    def rows(topic, fields):
        return window(db, context, topic, start, end, fields)

    committed = {}
    for seq, aid, v, relief in rows(
        "chat/context_tx_committed",
        """
        json_extract(payload,'$.after_version'),
        json_extract(payload,'$.token_effect.estimated_immediate_relief')""",
    ):
        if aid:
            if aid in committed:
                raise ValueError("ambiguous commit")
            committed[aid] = (seq, v, relief)
    actions = {}
    for _, aid, calls in rows(
        "runtime/tool_calls_selected",
        """
        (select json_group_array(json_extract(value,'$.name'))
          from json_each(payload,'$.calls'))""",
    ):
        if aid:
            actions.setdefault(aid, set()).update(json.loads(calls))
    reply = {a for _, a, _ in rows("chat/reply", "1") if a}
    seen = set()
    history = defaultdict(list)
    for (
        seq,
        aid,
        session,
        thread,
        generation,
        version,
        route,
        actual,
        level,
        hard,
        soft,
        kind,
        view,
        inp,
        hit,
    ) in rows(
        "runtime/model_usage",
        """session_id,thread_id,
        json_extract(payload,'$.thread_generation'),json_extract(payload,'$.context_snapshot_version'),
        json_extract(payload,'$.model_route_id'),json_extract(payload,'$.model'),
        json_extract(payload,'$.effective_reasoning_effort'),
        json_extract(payload,'$.context_token_budget.effective_hard_token_limit'),
        json_extract(payload,'$.context_token_budget.soft_token_limit'),
        json_extract(payload,'$.thread_kind'),json_extract(payload,'$.context_shadow.view'),json_extract(payload,'$.usage.input_tokens'),
        json_extract(payload,'$.usage.cached_input_tokens')""",
    ):
        v = json.loads(view or "{}")
        lane = (session, thread, generation, kind)
        if (actual, level, hard, v.get("work")) != (model, effort, size, True):
            # Do not jump over an incomparable model/posture.
            history[lane].append((seq, None))
            continue
        if not aid or aid in seen or not session or not thread:
            raise ValueError("unidentified or repeated request")
        seen.add(aid)
        if None in (
            inp,
            hit,
            version,
            soft,
            v.get("full"),
            v.get("encoded"),
            v.get("critical_at"),
        ):
            raise ValueError("missing measurement")
        space = Space(v["full"], v["encoded"], soft, v["critical_at"])
        # Work proxy only. A selected physical call is not proof it succeeded.
        tools = actions.get(aid, set()) - {"context_tx", "no_reply", "recall"}
        work = bool(aid in reply or tools) and not v.get("retry")
        history[lane].append(
            (
                seq,
                (
                    (route, soft, space.critical),
                    version,
                    space,
                    v.get("maintenance_assignment"),
                    committed.get(aid),
                    work,
                    inp,
                    hit,
                    v.get("maintenance_space") or {},
                ),
            )
        )
    return history


def evaluate(history):
    counts, events = Counter(), defaultdict(list)
    immediate, normal = [], []
    groups = defaultdict(Counter)
    # Both shadow rules are evaluated against the same prospective outcome.
    # Only use the duration of a *previously closed* interval when scoring.
    flags = {"unattributed", "review_mind"}
    prior_stall, after_next, boundary = Counter(), Counter(), Counter()
    for identity, lane in history.items():
        group = groups[identity[-1]]
        last = pending = episode = None
        previous_closed = None
        growth = deque(maxlen=9)
        watch = Watch()
        for seq, row in sorted(lane):
            if row is None or (last and last[0] != row[0]):
                last = pending = episode = None
                previous_closed = None
                growth.clear()
                watch = Watch()
            if row is None:
                continue
            _route, version, space, assigned, commit, business, inp, hit, parts = row
            counts.update(requests=1, total_input=inp, cached=hit)
            group["requests"] += 1
            if not (0 <= hit <= inp):
                raise ValueError("bad usage")
            if last and last[1] == version and last[5] and not last[4]:
                # Actual receipts avoid using recalibration as growth.
                growth.append(inp - last[6])
            if last and not pending and version != last[1]:
                if episode:
                    counts["changed_view"] += 1
                episode = None
                previous_closed = None
                watch = Watch()
                growth.clear()
            last = row
            if pending:
                (cseq, cv, _), opening_work = pending
                pending = None
                if seq > cseq and version == cv:
                    signal = watch.observe(cv, space, **parts)
                    if previous_closed and previous_closed[0] in flags:
                        after_next[space.source(**parts)] += 1
                    counts["post_commit"] += 1
                    counts[signal] += 1
                    group["post_commit"] += 1
                    # No use of future receipts to issue this forecast.
                    forecast = (
                        space.forecast(median(growth)) if len(growth) >= 3 else None
                    )
                    normal.append(abs(inp - space.encoded))
                    prior_was_empty = (
                        previous_closed is not None and previous_closed[1] == 0
                    )
                    episode = [signal, 0, forecast, prior_was_empty, opening_work]
                    if signal == "review_mind":
                        counts["review_only"] += 1
                else:
                    counts["intervening_version_or_overlap"] += 1
                    watch = Watch()
                    growth.clear()
                previous_closed = None
            if assigned in ("owner", "critical"):
                counts[assigned] += 1
                if episode:
                    reason, steps, forecast, stalled, opening_work = episode
                    # A zero-step interval can still include useful work on
                    # either maintenance request. Count intervals, not calls.
                    if not steps:
                        if opening_work and business:
                            boundary["both"] += 1
                        elif opening_work:
                            boundary["opening"] += 1
                        elif business:
                            boundary["closing"] += 1
                        else:
                            boundary["neither"] += 1
                    events[reason].append((steps, forecast))
                    if commit:
                        previous_closed = (reason, steps)
                    selected = stalled and reason in flags
                    prior_stall[
                        ("flag_" if selected else "other_")
                        + ("empty" if steps == 0 else "work")
                    ] += 1
                    if forecast is not None:
                        group["forecasts"] += 1
                        group["absolute_error"] += abs(forecast - steps)
                    group["closed"] += 1
                    group["work"] += episode[1]
                    group["no_work"] += int(episode[1] == 0)
                    episode = None
                if commit:
                    counts["capacity_commits"] += 1
                    pending = (commit, business)
                    if commit[2] is not None:
                        immediate.append(commit[2])
            elif episode and business:
                episode[1] += 1
            # Keep normal step history, but a commit is never a growth sample.
            if commit and not pending:
                if episode:
                    counts["ordinary_write_during_episode"] += 1
                episode = None
                previous_closed = None
                growth.clear()
                watch = Watch()
    closed = sum(map(len, events.values()))
    counts["censored_before_next_assignment"] = counts["post_commit"] - closed
    counts["no_comparable_followup"] = (
        counts["capacity_commits"]
        - counts["post_commit"]
        - counts["intervening_version_or_overlap"]
    )
    by_signal = {}
    for signal, examples in events.items():
        errors = [
            abs(forecast - steps)
            for steps, forecast in examples
            if forecast is not None
        ]
        by_signal[signal] = {
            "closed": len(examples),
            "median_steps": median(n for n, _ in examples),
            "no_work": sum(n == 0 for n, _ in examples),
            "at_least_three": sum(n >= 3 for n, _ in examples),
            "forecasts": len(errors),
            "mae": sum(errors) / len(errors) if errors else None,
        }
    # A falsifiable proxy: another pressure assignment before doing *any*
    # work. No labels for the semantic value or actual compressibility of Mind.
    confusion = Counter()
    for reason, examples in events.items():
        for steps, _ in examples:
            selected = reason in flags
            confusion[
                ("flag_" if selected else "other_")
                + ("empty" if steps == 0 else "work")
            ] += 1
    return {
        "counts": dict(counts),
        "closed": by_signal,
        "zero_step_boundary_work": dict(boundary),
        "repeated_pressure_proxy": dict(confusion),
        "also_require_previous_stall": dict(prior_stall),
        "flag_after_next_capacity_commit": dict(after_next),
        "median_local_relief": median(immediate) if immediate else None,
        "median_abs_input_error": median(normal) if normal else None,
        "by_kind": dict(groups),
    }


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--db", type=Path, required=True)
    p.add_argument(
        "--anchor", type=int, required=True, help="event in the authorized Context"
    )
    p.add_argument("--from-utc", required=True)
    p.add_argument("--to-utc", required=True, help="exclusive")
    p.add_argument("--model", default="gpt-6.3-astra")
    p.add_argument("--effort", default="high")
    p.add_argument("--window", type=int, default=262144)
    a = p.parse_args()
    lo, hi = [datetime.strptime(t, "%Y-%m-%dT%H:%M:%S") for t in (a.from_utc, a.to_utc)]
    if lo >= hi:
        raise ValueError("empty time range")
    with closing(sqlite3.connect(a.db.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        anchor = db.execute(
            "SELECT context_id FROM events WHERE rowid=?", (a.anchor,)
        ).fetchone()
        if not anchor or not anchor[0]:
            raise ValueError("missing Context")
        result = evaluate(
            read(db, anchor[0], a.from_utc, a.to_utc, a.model, a.effort, a.window)
        )
        result["sample"] = {
            "from_utc": a.from_utc,
            "to_utc": a.to_utc,
            "model": a.model,
            "effort": a.effort,
            "window": a.window,
            "posture": "work",
        }
        print(json.dumps(result, indent=2))
