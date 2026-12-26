"""Read-only diagnostic for successive retirements. Never print evidence text or identities."""

import argparse
import json
import sqlite3
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime
from pathlib import Path

from work_cost import RATES, aggregate
from work_cost_maintenance import window


def targets(db, context, changes):
    """Resolve committed targets via the event primary key, never by ID spelling."""
    ops = Counter(c["operation"] for c in changes)
    kinds = Counter()
    for change in changes:
        if change["operation"] != "retire":
            continue
        row = db.execute(
            "SELECT topic FROM events WHERE id=? AND context_id=?",
            (change["target"], context),
        ).fetchone()
        if not row:
            kinds["unknown"] += 1
        else:
            topic = row[0]
            kinds[
                {
                    "chat/user_message": "input",
                    "chat/reply": "reply",
                    "chat/assistant_call": "call",
                    "chat/tool_output": "result",
                    "chat/tool_result": "result",
                }.get(topic, "other")
            ] += 1
    return ops, kinds


def annotate(db, events, attempts):
    """Attach committed operations to a physical attempt, including continuations."""
    index = {item["id"]: item for item in attempts}
    for topic, receipt in events:
        if topic != "chat/context_tx_committed":
            continue
        row = index[receipt["model_attempt_id"]]
        if "committed_ops" in row:
            raise ValueError("ambiguous commit")
        ops, kinds = targets(db, receipt["context_id"], receipt["changes"])
        row.update(committed_ops=ops, retired_targets=kinds)


def category(view, soft):
    label = view.get("maintenance_assignment")
    if label:
        return (
            label
            if label in {"owner", "headroom", "peer", "critical", "ineligible"}
            else "other"
        )
    full, encoded = view.get("full"), view.get("encoded")
    if not all(type(n) is int and n > 0 for n in (soft, full, encoded)):
        return "missing"
    return "normal" if max(full, encoded) < soft else "unassigned_high"


def streak(counts, length):
    if length:
        counts["runs"] += 1
        counts["longest"] = max(counts["longest"], length)
        if length >= 2:
            counts["repeated_runs"] += 1
            counts["in_repeated_runs"] += length


def check_recent(owners, deliveries, retired, reread, attempts):
    """Rank still-unretired pages using only events before each assignment.

    The rank is within this reader, not across threads. Count retrospective
    outcomes separately. Neither signal establishes actual prompt visibility.
    """
    ranks = {"latest": Counter(), "second": Counter()}
    for lane, items in deliveries.items():
        pending = sorted(items, reverse=True)
        active = []
        for now in owners[lane]:
            while pending and pending[-1][0] < now:
                active.append(pending.pop()[1])
            eligible = []
            while active and len(eligible) < len(ranks):
                eid = active.pop()
                removal = retired.get(eid)
                if removal and removal[0] <= now:
                    continue
                result = ranks["second" if eligible else "latest"]
                eligible.append(eid)
                result["checks"] += 1
                decision = attempts.get(removal[1]) if removal else None
                if decision and decision["seq"] == now:
                    result["removed"] += 1
                    result["removed_then_recalled"] += int(eid in reread)
            active.extend(reversed(eligible))
    return ranks


def repeat_pages(rows, attempts, retired, rates):
    """Count equal successful pages. The source can be older than this window.

    Retire refers to removing an earlier recall *result*, not its source.
    Require the intervening commit to precede the deciding model request.
    Several tool calls can share a single physical charge.
    """
    seen = {}
    counts = Counter()
    touched = set()
    readers = set()
    owners = defaultdict(list)
    for item in attempts.values():
        if item["group"] in {"owner", "critical"}:
            owners[item["lane"]].append(item["seq"])
    for indices in owners.values():
        indices.sort()
    # Compare checking once to keeping a page in the risk set for the same
    # reader. Count all checks up to first removal or the end of the window.
    # A page is eligible based on *past* deliveries. Subsequent removal and
    # re-reading are outcomes, not selection criteria. This does not prove
    # visibility in the final packed request or semantic substitutability.
    candidates = {}
    deliveries = defaultdict(list)
    reread = set()
    opportunities = {"first": Counter(), "seen_before": Counter()}
    for seq, aid, sid, tid, gen, root, eid, span, hint in rows:
        if aid not in attempts:
            continue
        page = json.loads(span)
        lane = (sid, tid, gen, root)
        if (
            None in lane
            or attempts[aid]["lane"] != lane
            or seq <= attempts[aid]["seq"]
            or not isinstance(page, dict)
            or not isinstance(page.get("id"), str)
            or not page["id"]
            or type(page.get("start")) is not int
            or type(page.get("end")) is not int
            or not 0 <= page["start"] < page["end"]
        ):
            counts["incomplete"] += 1
            continue
        key = (*lane, page["id"], page["start"], page["end"])
        counts["successful"] += 1
        deliveries[lane].append((seq, eid))
        prev = seen.get(key)
        seen[key] = (seq, eid)
        indices = owners[lane]
        pos = bisect_right(indices, seq)
        earlier = prev is not None and prev[0] < attempts[aid]["seq"]
        if pos < len(indices):
            removal = retired.get(eid)
            stop = bisect_left(indices, removal[0]) if removal else len(indices)
            if pos < stop:
                cohort = opportunities["seen_before" if earlier else "first"]
                cohort["available_by_order"] += 1
                cohort["page_checks"] += stop - pos
                deciding = attempts.get(removal[1]) if removal else None
                if (
                    deciding
                    and deciding["lane"] == lane
                    and deciding["group"] in {"owner", "critical"}
                    and seq < deciding["seq"] < removal[0]
                ):
                    cohort["removed"] += 1
                    candidates[eid] = (cohort, deciding["seq"] == indices[pos])
        if not earlier:
            continue
        counts["exact_repeat"] += 1
        commit = retired.get(prev[1])
        if not commit or not prev[0] < commit[0] < attempts[aid]["seq"]:
            continue
        counts["after_retire"] += 1
        reread.add(prev[1])
        if prev[1] in candidates:
            cohort, first_check = candidates[prev[1]]
            cohort["removed_then_recalled"] += 1
            if first_check:
                cohort["at_first_check"] += 1
        counts["with_prior_hint"] += int(bool(hint))
        counts["repeat_chars"] += page["end"] - page["start"]
        readers.add(lane)
        touched.add(aid)
        prior = attempts.get(commit[1])
        if prior:
            counts["retired_by_" + prior["group"]] += 1
            counts["same_reader"] += int(prior["lane"] == lane)
            touched.add(commit[1])
        else:
            counts["retired_outside_sample"] += 1
    counts["affected_roots"] = len(readers)
    return {
        "pages": counts,
        "opportunities": opportunities,
        "recent": check_recent(owners, deliveries, retired, reread, attempts),
        "involved": aggregate([attempts[k] for k in touched], rates)["all"],
        "all": aggregate(list(attempts.values()), rates)["all"],
    }


def history(db, context, start, end, model, effort, size):
    def rows(topic, fields):
        return window(db, context, topic, start, end, fields)

    tx = {}
    retired = {}
    for seq, aid, changes in rows(
        "chat/context_tx_committed",
        """(SELECT json_group_array(json_object('operation',value->>'operation','target',value->>'target'))
            FROM json_each(payload,'$.changes'))""",
    ):
        changes = json.loads(changes)
        for change in changes:
            if change["operation"] == "retire":
                retired.setdefault(change["target"], (seq, aid))
        if not aid:
            continue
        if aid in tx:
            raise ValueError("duplicate transaction")
        tx[aid] = (seq, changes)
    out = {}
    runs = Counter()
    reasons = Counter()
    missing = []
    last = {}
    attempts = {}
    for (
        seq,
        aid,
        sid,
        tid,
        gen,
        kind,
        principal,
        route,
        actual,
        level,
        hard,
        soft,
        view,
        root,
        inp,
        hit,
        output,
        write,
    ) in rows(
        "runtime/model_usage",
        """session_id, thread_id, payload->>'thread_generation',payload->>'thread_kind',
        payload->>'principal_id',payload->>'model_route_id',payload->>'model',
        payload->>'effective_reasoning_effort',payload->>'$.context_token_budget.effective_hard_token_limit',
        payload->>'$.context_token_budget.soft_token_limit',payload->>'$.context_shadow.view',
        root_turn_id,payload->>'$.usage.input_tokens',payload->>'$.usage.cached_input_tokens',
        payload->>'$.usage.output_tokens',payload->>'$.usage.cache_write_input_tokens'""",
    ):
        reader = (sid, tid, gen, kind)
        before = last.pop(reader, None)
        v = json.loads(view or "{}")
        if (actual, level, hard, v.get("work")) != (model, effort, size, True):
            streak(runs, before[2] if before else 0)
            continue
        if not sid or not tid or not aid or aid in attempts:
            raise ValueError("unidentified or duplicate usage")
        group = category(v, soft)
        attempts[aid] = {
            "seq": seq,
            "id": aid,
            "lane": (sid, tid, gen, root),
            "group": group,
            "input": inp,
            "cached": hit,
            "output": output,
            "write": write or 0,
            "seed": v.get("new_seed"),
            "retry": v.get("retry"),
        }
        reason = v.get("delta_reason") or "unknown"
        reasons[reason] += 1
        if reason == "mind_receipt_missing":
            missing.append(attempts[aid])
        count = out.setdefault(group, Counter())
        count["requests"] += 1
        key = (principal, route, soft, v.get("critical_at"))
        consecutive = 0
        if before:
            if key == before[0] and before[1] < seq:
                consecutive = before[2]
                if consecutive:
                    runs["followed"] += 1
                    if v.get("new_seed") and v.get("delta_reason") == "retired":
                        runs["followed_retired"] += 1
            else:
                streak(runs, before[2])
        finished = seq
        if aid in tx:
            finished, changes = tx[aid]
            ops, kinds = targets(db, context, changes)
            count["commits"] += 1
            if ops["retire-frame-requested"]:
                count["frame_requests"] += 1
            if ops["retire"]:
                count["observation_commits"] += 1
                count.update({f"targets_{k}": n for k, n in kinds.items()})
                if ops["derive"]:
                    count["with_derive"] += 1
                if ops == {"derive": 1, "retire": 1}:
                    count["one_pair"] += 1
            if group == "normal" and ops["retire"]:
                last[reader] = (key, finished, consecutive + 1)
                continue
        streak(runs, consecutive)
    for _, _, n in last.values():
        streak(runs, n)
    pages = rows(
        "chat/tool_output",
        """session_id,thread_id,payload->>'thread_generation',
        root_turn_id,id,CASE WHEN payload->>'tool_name'='recall' AND payload->>'tool_status'='success'
          THEN payload->>'recall_page' END,
        CASE WHEN payload->>'recall_page' IS NOT NULL AND json_valid(payload->>'text')
          THEN json_type(payload->>'text','$.previously_returned')='object' END""",
    )
    analysis = repeat_pages(
        (r for r in pages if r[-2]), attempts, retired, RATES[model]
    )
    return {
        "from_utc": start,
        "to_utc": end,
        "model": model,
        "effort": effort,
        "window": size,
        "rates": RATES[model],
        "groups": out,
        "delta_reasons": reasons,
        "missing_receipt_usage": aggregate(missing, RATES[model])["all"],
        "same_reader_normal": runs,
        **analysis,
    }


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--db", type=Path, required=True)
    p.add_argument("--anchor", type=int, required=True)
    p.add_argument("--from-utc", required=True)
    p.add_argument("--to-utc", required=True)
    p.add_argument("--model", default="gpt-6.3-astra")
    p.add_argument("--effort", default="high")
    p.add_argument("--window", type=int, default=262144)
    a = p.parse_args()
    lo, hi = [datetime.strptime(t, "%Y-%m-%dT%H:%M:%S") for t in (a.from_utc, a.to_utc)]
    if lo >= hi:
        raise ValueError("empty window")
    with closing(sqlite3.connect(a.db.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        row = db.execute(
            "SELECT context_id FROM events WHERE rowid=?", (a.anchor,)
        ).fetchone()
        if not row or not row[0]:
            raise ValueError("missing Context")
        print(
            json.dumps(
                history(db, row[0], a.from_utc, a.to_utc, a.model, a.effort, a.window),
                sort_keys=True,
            )
        )
