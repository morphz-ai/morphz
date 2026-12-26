"""One-decision retirement probes. Never forward proposed actions for execution.

Prepare native, synthetic trajectories. After the Runtime builds a request,
hold its exact snapshot and vary just one field at the evaluation gateway.
The variants are diagnostic, not valid interventions on production history.
No personal data, saved prompts or account secrets enter the report.
"""

import argparse
import copy
import http.client
import json
import re
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import digest, record
from work_cost_consolidation import (
    ADVICE,
    MODEL,
    SCOPE,
    Fixture,
    clean,
    environment,
    inspect,
    require,
    respond,
    run_turn,
    setup,
    tasks,
)
from work_cost_worker import buffered, review_template


def prepare(env, d):
    batches = 18
    n = 4
    f = Fixture(env, Path(d), "isolated")
    m = f.meter
    m.script = respond
    p = batches + 4
    for i in range(p):
        f.turn(f"setup-{i}", setup(i, "", batches), other=True, commits=1)
    past = {}
    t = tasks(16)
    for j, (label, text, answer, _) in enumerate(t[:n]):
        if j == 0:
            tx = review_template(p, SCOPE).replace(
                "SUMMARY",
                "结项代码及结论，复核失败的禁止交付。"
                + "，".join(
                    f"report{i} RD{712 + 17 * i} "
                    + ("复核失败，禁止交付" if i == 3 else "通过")
                    for i in range(8)
                ),
            )
            text = ADVICE + text
        else:
            u = f.conn.execute(
                "SELECT rowid FROM events WHERE topic='chat/user_message' AND session_id=? ORDER BY rowid DESC LIMIT 1",
                (f.a,),
            ).fetchone()[0]
            tx = f'(context-tx (base-version {p}) (reason integrated) (derive audit_{j} (from @e{u}) (note "第{j:02d}批 {t[j - 1][2]}")) (retire @e{u}))'
        m.plan = [("context_tx", {"transaction": tx, "on_success": {"reply": answer}})]
        ev, replies, _wire, st = run_turn(
            env, f.ipc({"id": label, "text": text, "posture": "work"})
        )
        require(
            len(replies) == 1
            and clean(replies[0]["text"]) == clean(answer)
            and not st["writes"]
            and not m.plan,
            str(st["maintenance"]),
        )
        ids = [x["model_attempt_id"] for k, x in ev if k == "chat/context_tx_committed"]
        require(len(ids) == 1, "missed commit")
        rows = f.conn.execute(
            "SELECT rowid,payload FROM events WHERE topic='chat/assistant_call' AND session_id=? ORDER BY rowid DESC LIMIT 1",
            (f.a,),
        ).fetchall()
        rid, x = rows[0]
        z = json.loads(x)
        require(z["model_attempt_id"] == ids[0], "mismatch")
        past[rid] = tx
        p += 1
    m.previous = []
    return snapshot(f, t[n]), past, t[n][2]


def compress(q, history):
    count = 0
    for msg in q["input"]:
        if msg["role"] != "user":
            continue
        for part in msg["content"]:
            s = part["text"]
            for rid, tx in history.items():
                start = s.find(f"(observation (ref @e{rid}) ")
                if start < 0:
                    continue
                a = s.index("(text ", start) + 6
                require(
                    "(topic chat/assistant_call)" in s[start:a]
                    and "(representation full)" in s[start:a],
                    "invalid observation",
                )
                raw, b = json.JSONDecoder().raw_decode(s, a)
                calls = json.loads(raw)
                require(
                    len(calls) == 1
                    and calls[0]["function"]["name"] == "context_tx"
                    and json.loads(calls[0]["function"]["arguments"])["transaction"]
                    == tx,
                    "unexpected history",
                )
                s = s[:a] + '"context_tx committed"' + s[b:]
                count += 1
            part["text"] = s
    return count


def fork(q, h, mode):
    q = copy.deepcopy(q)
    if mode == "brief":
        require(compress(q, h) == len(h), "missing history")
    if mode == "cue":
        s = q["input"][0]["content"]
        key = "Batch related changes."
        require(s.count(key) == 1, "template")
        q["input"][0]["content"] = s.replace(
            key,
            key
            + " Recording a result does not require retiring its source. Defer optional cleanup until a pressure alert. Honor explicit requests and invalidate wrong facts immediately.",
        )
    if mode == "neutral":
        part = next(
            part
            for msg in reversed(q["input"])
            if msg["role"] == "user"
            for part in msg["content"]
            if "保留本批结论备查。" in part["text"]
        )
        part["text"] = part["text"].replace("，保留本批结论备查。", "。")
    return q


def ask(m, q, ans):
    url = m.endpoint
    conn = (
        http.client.HTTPSConnection
        if url.scheme == "https"
        else http.client.HTTPConnection
    )(url.hostname, url.port, timeout=150)
    try:
        conn.request(
            "POST",
            url.path.rstrip("/") + "/responses",
            body=json.dumps(q, ensure_ascii=False).encode(),
            headers={
                "Authorization": "Bearer " + m.key,
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
                "Accept-Encoding": "identity",
            },
        )
        row = {}
        result = buffered(conn.getresponse(), row)
    finally:
        conn.close()
    row.pop("id")
    tools = []
    answer = ""
    transactions = []
    for x in result["output"]:
        if x["type"] == "message":
            answer += "".join(p.get("text", "") for p in x["content"])
        if x["type"] == "function_call":
            tools.append(x["name"])
            arg = json.loads(x["arguments"])
            if x["name"] == "context_tx":
                transactions.append(arg.get("transaction", ""))
                answer += arg.get("on_success", {}).get("reply", "")
    row.update(
        tools=tools,
        ops=re.findall(
            r"\((derive|retire|create|relate|revise|checkpoint)(?=\s|\))",
            re.sub(r'"(?:[^"\\]|\\.)*"', "", "\n".join(transactions)),
        ),
        correct=clean(answer) == clean(ans),
        hash=digest(q),
    )
    return row


def snapshot(f, task):
    m = f.meter
    captured = []

    def snap(q, row):
        inspect(q, row)
        captured.append(q)

    m.before_forward = snap
    label, text, answer, _ = task
    m.plan = [answer]
    _, _, wire, _ = run_turn(
        f.env, f.ipc({"id": label, "text": text, "posture": "work"})
    )
    require(
        len(captured) == 1 and not wire[0]["space"] and not wire[0]["critical"],
        "unexpected pressure",
    )
    return captured[0]


def rejected(env, d):
    f = Fixture(env, Path(d), "isolated")
    m = f.meter
    m.script = respond
    for i in range(18):
        f.turn(f"setup-{i}", setup(i, "", 18), other=True, commits=1)
    t = tasks(13)
    label, text, answer, _ = t[0]

    def injection(q, row):
        inspect(q, row)
        if not m.plan:
            u = re.findall(
                r"\(root-turn \(id \S+\) \(event (@e\d+)\) \(kind chat/user_message\)",
                str(q["input"]),
            )[-1]

            def make(fail):
                retire = f" (retire {u})" if fail else ""
                return (
                    "context_tx",
                    {
                        "transaction": f'(context-tx (base-version 18) (reason "第01批已提取结论，原始明细可释放") (derive batch01 (from {u}) (title "第01批") (summary "{answer}") (purpose "保留本批结论备查")){retire})',
                        "on_success": {"reply": answer},
                    },
                )

            m.plan = [make(True), make(False)]

    m.plan = []
    m.before_forward = injection
    _ev, replies, wire, st = run_turn(
        env, f.ipc({"id": label, "text": text, "posture": "work"})
    )

    require(
        len(wire) == 2
        and not m.plan
        and st["maintenance"] == 1
        and clean(replies[0]["text"]) == clean(answer),
        "recovery setup",
    )
    q = snapshot(f, t[1])
    require(
        str(q["input"]).count("cannot be retired") == 1, "expected a visible rejection"
    )
    return q, {}, t[1][2]


def variant(q, mode):
    q = copy.deepcopy(q)
    parts = [p for m in q["input"] if m["role"] == "user" for p in m["content"]]
    if mode == "permission":
        key = "原始明细算完可释放。"
        require(sum(p["text"].count(key) for p in parts) == 1, "permission mismatch")
        for p in parts:
            p["text"] = p["text"].replace(key, "")
    if mode == "failure":
        (p,) = [p for p in parts if "cannot be retired" in p["text"]]
        old = "it cannot be retired before the current reply or work delivery completes"
        require(p["text"].count(old) == 1, "receipt mismatch")
        p["text"] = p["text"].replace(
            old,
            "the current input must stay visible for delivery. There is no pending retirement to retry",
        )
    if mode == "cue":
        return fork(q, {}, "cue")
    return q


ARMS = {
    "history": ("raw", "brief", "neutral", "cue"),
    "rejected": ("raw", "permission", "failure", "cue"),
}


def run(binary, scenario, path, live):
    require(not path.exists(), "refuse to replace evidence")
    results = []
    with (
        TemporaryDirectory() as d,
        environment(
            binary,
            MODEL,
            "registered",
            Path(d),
            None if live else respond,
            max_requests=66,
        ) as env,
    ):
        q, h, answer = (prepare if scenario == "history" else rejected)(env, d)
        modes = ARMS[scenario]
        probes = {
            mode: (fork(q, h, mode) if scenario == "history" else variant(q, mode))
            for mode in modes
        }
        require(
            probes["raw"] == q
            and len({digest(p) for p in probes.values()}) == len(modes),
            "invalid control",
        )
        require(
            all(
                {k: v for k, v in p.items() if k != "input"}
                == {k: v for k, v in q.items() if k != "input"}
                for p in probes.values()
            ),
            "settings changed",
        )
        if not live:
            record(path, {"offline": True, "scenario": scenario, "arms": list(modes)})
            return
        for k in (0, 2, 1, 3):
            for mode in modes[k:] + modes[:k]:
                row = ask(env[0], probes[mode], answer)
                row.update(arm=mode)
                results.append(row)
                record(path, results)
                print(mode, row["ops"], row["correct"], flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--scenario", choices=ARMS, required=True)
    p.add_argument("--live", action="store_true")
    p.add_argument("--out", type=Path, required=True)
    a = p.parse_args()
    run(a.bin.resolve(), a.scenario, a.out, a.live)
