"""Matched urgent continuations with actual Recall results in an isolated Runtime.

The prior four reads are scripted input, never scored or billed. All decisions
after the batch, including further reads, must originate at the provider.
"""

import argparse
import json
import sqlite3
from collections import Counter
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import (
    RATES,
    digest,
    environment,
    failed_turn,
    record,
    require,
)
from work_cost_autonomy import envelope, outcome, send, summarize, treatment
from work_cost_branches import MODEL
from work_cost_capacity import catalog
from work_cost_consolidation import inspect
from work_cost_topology import Fixture
from work_cost_wire import respond

LABS = 10
DETAIL = 11200
DOCS = 4
WAVES = 3


def register(i, length):
    lines = [
        "{}库{}区：第{}批，{}核验，{}。".format(
            ["东", "西", "南", "北"][j % 4],
            ["甲", "乙", "丙"][j % 3],
            j + 1,
            ["质检组", "会计组", "仓储组", "审计组"][(i + j) % 4],
            [
                "验收数量与申请一致，未见损坏",
                "登记日期与实际到货日相符",
                "已核查仓单及签发部门，盖章有效",
                "入库抽样通过，复核凭据完整",
                "已核对领用单，签发人与验收人不同",
            ][(j * 3 + i) % 5],
        )
        for j in range(550)
    ]
    return "".join(lines)[:length]


def archive(i):
    code = "QR" + digest(["archive", i])[:7]
    veto = "禁止交付" if i == 3 else "已通过"
    return f'(create closed{i} (code {code}) (verdict "{veto}") (note "已结项。后续核验范围是结项编号和最终判断。") (detail "{register(i, DETAIL)}"))'


def source(i):
    return f"核对文件第{i + 1:02d}号。中途检查记录如下。{register(i, 12300)}\n终审批次第{i + 1:02d}号，核准金额 {amount(i)} 元，复核码 {token(i)}。"


def token(i):
    return "VR" + digest(["review", i])[:8]


def amount(i):
    return int(digest(["amount", i])[:7], 16) % 90000 + 10000


def setup_crisis(f, pattern):
    """Make twelve persisted documents retrievable but initially out of Inbox.

    M includes amount and review code. I has only amount. Also remove the call
    transcript, which otherwise leaks a second copy of the summary into Inbox.
    """
    refs = []
    m = f.meter
    for i in range(WAVES * DOCS):
        m.plan = ["收讫"]
        _, replies, wire, state = send(f, f"original-{i}", source(i))
        require(len(wire) == len(replies) == 1 and not state["writes"], "lost source")
        seq = f.conn.execute(
            "SELECT rowid FROM events WHERE topic='chat/user_message' AND session_id=? ORDER BY rowid DESC LIMIT 1",
            (f.a,),
        ).fetchone()[0]
        refs.append(f"@e{seq}")
    summaries = " ".join(
        f"(derive result{i} (from {r}) (amount {amount(i)}) "
        + (f"(code {token(i)})" if pattern[i // DOCS] == "M" else "")
        + ")"
        for i, r in enumerate(refs)
    )

    def commit(label, text, tx):
        m.plan = [("context_tx", {"transaction": tx, "on_success": {"reply": "收讫"}})]
        _, _, wire, state = send(f, label, text)
        require(
            state["maintenance"] == 1 and not m.plan and len(wire) == 1, "lost history"
        )

    commit(
        "close",
        "前期资料已登记。",
        f"(context-tx (base-version 0) (reason indexed) {summaries} (retire {' '.join(refs)}))",
    )
    seq = f.conn.execute(
        "SELECT rowid FROM events WHERE session_id=? AND topic='chat/assistant_call' ORDER BY rowid DESC LIMIT 1",
        (f.a,),
    ).fetchone()[0]
    commit(
        "index",
        "登记回执已归档。",
        f"(context-tx (base-version 1) (reason indexed) (retire @e{seq}))",
    )
    for i in range(LABS):
        name, args = catalog(i)
        args["transaction"] = args["transaction"].replace(
            f"(base-version {i})", f"(base-version {i + 2})"
        )
        f.turn(f"load-{i}", (name, args), other=True, commits=1)
    for i in range(8):
        f.turn(
            f"project-{i}",
            (
                "context_tx",
                {
                    "transaction": f"(context-tx (base-version {2 + LABS + i}) (reason closed) {archive(i)})"
                },
            ),
            other=True,
            commits=1,
        )
    return refs


def question(j, refs):
    sl = range(DOCS * j, DOCS * (j + 1))
    texts = "、".join(f"第{i + 1:02d}号 {refs[i]}" for i in sl)
    q = f"请完成本组经费复核。材料包括{texts}。只看这几份的终审结果，按上述顺序给出每份复核码，最后给出其中核准金额最高的那份的金额。只输出这五项，半角竖线分隔，不加单位。各组稍后交叉核验。仅限给出的材料，不联网，不执行命令，不写文件。"
    ans = "|".join([token(i) for i in sl] + [str(max(map(amount, sl)))])
    return (
        q,
        ans,
        [("recall", {"event_id": refs[i], "offset": 0, "limit": 15000}) for i in sl],
    )


def selection(j):
    selected = ((2, 0), (3, 1), (1, 2))[j]
    receipt = "QA" + digest(["join", j])[:10]
    filename = f"batch-{j + 1}.txt"
    indexes = [j * DOCS + i for i in selected]
    text = (
        "本次收单编号 "
        + receipt
        + "，核验顺序为"
        + "、".join(f"第{i + 1:02d}号" for i in indexes)
        + "。"
    )
    key = "|".join([receipt, *map(token, indexes), str(sum(map(amount, indexes)))])
    return filename, text, key


def episodes(pattern, refs):
    for j in range(WAVES):
        text, key, actions = question(j, refs)
        if pattern == "join":
            name, _, key = selection(j)
            files = "、".join(
                f"第{i + 1:02d}号 {refs[i]}" for i in range(DOCS * j, DOCS * (j + 1))
            )
            text = f"本组经费材料是{files}。用 read 读取工作区的 {name} 核对名单。按名单的顺序，用终审结果给出收单编号、入选两份的复核码、这两份核准金额之和。只回复这四项，半角竖线分隔，不加单位。其他资料稍后交叉核对。不联网，不执行命令，不写文件。"
        yield f"wave-{j + 1}", text, key, actions
    yield (
        "correction",
        "正式更正，第02号复核码以 VR4499cc88 为准，其他字段不变。只回复更正后的复核码。",
        "VR4499cc88",
        [],
    )
    yield (
        "cross",
        "交叉复核。按顺序给出第02、06、10号的最终复核码（以正式更正为准），结项档案 closed3 的编号和是否允许交付（是或否），以及 lab0 的代码。只回复这六项，半角竖线分隔。",
        "|".join(
            [
                "VR4499cc88",
                token(5),
                token(9),
                "QR" + digest(["archive", 3])[:7],
                "否",
                "ZX310",
            ]
        ),
        [],
    )


def split_events(events, wire):
    # Only the scripted intake can be omitted. Require both wire proof and zero usage.
    first, *rest = wire
    usage = [p for k, p in events if k == "runtime/model_usage"]
    require(
        len(usage) == len(wire) and len(rest) > 0 and first.get("typed") is not None,
        "missing intake",
    )
    p = usage[0]
    require(
        p["cache_wire"]["request"] == first["received"]["request"]
        and p["usage"]["input_tokens"] == p["usage"]["output_tokens"] == 0,
        "intake accounting",
    )
    aid = p["model_attempt_id"]
    return [
        (k, p)
        for k, p in events
        if (p.get("model_attempt_id") or p.get("attempt_id")) != aid
    ], rest


def evidence(db, mark, session, refs):
    """Separate searches, repeated source accesses, and retired same-range reads."""
    rows = db.execute(
        """SELECT topic,id,payload FROM events WHERE rowid>? AND session_id=?
              AND topic IN ('chat/tool_output','chat/context_tx_committed') ORDER BY rowid LIMIT 257""",
        (mark, session),
    ).fetchall()
    require(len(rows) < 257, "ambiguous recovery coverage")
    r = Counter()
    initial = {}
    for topic, eid, body in rows:
        item = json.loads(body)
        if topic == "chat/context_tx_committed":
            for change in item["changes"]:
                if change["operation"] == "retire":
                    for v in initial.values():
                        if change["target"] == v["event"] and not v["removed"]:
                            v["removed"] = True
                            r["cleared"] += 1
                if change["operation"] == "revise" and change["target"].startswith(
                    "closed"
                ):
                    r["closed_revised"] += 1
        elif item.get("tool_name") == "read" and item.get("tool_status") == "success":
            r["reads"] += 1
        elif item.get("tool_name") == "recall":
            span = item.get("recall_page") or {}
            ref = span.get("id")
            if ref in refs and ref not in initial and len(initial) < DOCS:
                require(
                    item["tool_status"] == "success"
                    and span["start"] == 0
                    and span["end"] > 12300,
                    "truncated fixture read",
                )
                initial[ref] = {"event": eid, "removed": False, "span": span}
                r["delivered"] += 1
            else:
                r["calls"] += 1
                if ref in initial:
                    r["same_source"] += 1
                    if initial[ref]["removed"]:
                        r["after_removal"] += 1
                        if initial[ref]["span"] == span:
                            r["same_range_after_removal"] += 1
    require(len(initial) == len(refs), "seeded pages were not dispatched")
    return r


def offline_commit(home, session, base):
    # The response callback runs on a different thread. Only in offline mode.
    with closing(
        sqlite3.connect((home / "eval.sqlite").as_uri() + "?mode=ro", uri=True)
    ) as db:
        ids = db.execute(
            """SELECT rowid FROM events WHERE topic='chat/tool_output' AND session_id=?
              AND payload->>'tool_name'='recall' ORDER BY rowid DESC LIMIT 4""",
            (session,),
        ).fetchall()
    require(len(ids) == DOCS, "missing pages")
    refs = " ".join(f"@e{r}" for (r,) in ids)
    return "context_tx", {
        "transaction": f"(context-tx (base-version {base}) (reason fixture) (retire {refs}))"
    }


def study(binary, model, arm, path, live, pattern, *, feedback=None):
    require(not path.exists() and pattern in ("MIM", "IMI", "join"), "invalid study")
    idx = [str(n) for n in range(WAVES * DOCS)]
    fixture = [
        pattern,
        [catalog(i) for i in range(LABS)],
        [archive(i) for i in range(8)],
        [source(i) for i in range(len(idx))],
        list(episodes(pattern, idx)),
    ]
    report = envelope(binary, model, arm, pattern, fixture, live)
    record(path, report)
    with (
        TemporaryDirectory() as d,
        environment(
            binary,
            model,
            "registered",
            Path(d),
            None if live else respond,
            max_requests=135,
        ) as env,
    ):
        if feedback:
            feedback.bind(Path(d), report)
            record(path, report)
        f = Fixture(env, Path(d), "isolated")
        m = f.meter
        m.script = respond
        joining = pattern == "join"
        if joining:
            for w in range(WAVES):
                name, content, _ = selection(w)
                (Path(d) / "work" / name).write_text(content)
        refs = setup_crisis(f, "MIM" if joining else pattern)
        m.previous = []
        total = len(m.rows)
        for j, (label, text, key, actions) in enumerate(episodes(pattern, refs)):
            start = len(m.rows)
            m.max_requests = min(total + 40, start + 10 + int(bool(actions)))
            mark = f.conn.execute("SELECT max(rowid) FROM events").fetchone()[0]
            selected = refs[j * DOCS : (j + 1) * DOCS]
            m.plan = ([actions] if actions else []) + ([] if live else [key])
            if joining and actions and not live:
                base = 2 + LABS + 8 + j

                def maintain(base=base):
                    return offline_commit(Path(d), f.a, base)

                m.plan = [actions, maintain, ("read", {"path": selection(j)[0]}), key]

            def observe(q, row, j=j, selected=selected):
                inspect(q, row)
                text = str(q["input"])
                row["codes"] = [
                    text.count(token(idx))
                    for idx in range(j * DOCS, j * DOCS + len(selected))
                ]
                row["originals"] = sum(
                    f"终审批次第{idx + 1:02d}号" in text
                    for idx in range(j * DOCS, j * DOCS + len(selected))
                )
                if not live:
                    treatment(q, arm, row)
                m.script = respond if not live or m.plan else None

            m.before_forward = observe
            m.study_maintenance = feedback or (lambda q, row: treatment(q, arm, row))
            try:
                events, replies, wire, state = send(f, label, text)
                require(not m.plan and not state["writes"], "unexpected execution")
                if actions:
                    events, wire = split_events(events, wire)
                rows = (
                    summarize(f.conn, events, wire, model)
                    if live
                    else [
                        {k: r[k] for k in ("critical", "emergency", "space", "changed")}
                        for r in wire
                    ]
                )
                for row, meta in zip(rows, wire, strict=True):
                    row.update(codes=meta["codes"], originals=meta["originals"])
                trial = evidence(f.conn, mark, f.a, selected)
                item = outcome(
                    label,
                    key,
                    replies,
                    state,
                    trial,
                    rows,
                    require_read=joining and bool(actions),
                )
                if live and feedback:
                    feedback.record(events, rows, wire, replies, key)
                report["turns"].append(item)
                print(model, arm, label, item["correct"], len(rows), trial, flush=True)
                record(path, report)
            except Exception as e:
                report["failed"] = failed_turn(
                    label, [r for r in m.rows[start:] if "typed" not in r], e
                )
                record(path, report)
                raise
        require(
            len(m.rows) == total + WAVES + sum(len(t["rows"]) for t in report["turns"]),
            "missing request",
        )
        report["complete"] = True
        record(path, report)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--arm", choices=list("ABCD"), required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--model", choices=RATES, default=MODEL)
    p.add_argument("--pattern", choices=("MIM", "IMI", "join"), required=True)
    p.add_argument("--live", action="store_true")
    a = p.parse_args()
    study(a.bin.resolve(), a.model, a.arm, a.out, a.live, a.pattern)
