"""Thirty indistinguishably numbered images, four real observation retirements.

An isolated Runtime receives committed setup from an offline responder. With
--live the selected model makes every decision from the user task onwards.
No training hints, image bytes or transcript are written to the result file.
"""

import argparse
import base64
import hashlib
import itertools
import random
import secrets
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import (
    RATES,
    WINDOW,
    aggregate,
    digest,
    environment,
    measure,
    record,
    require,
    run_turn,
)
from work_cost_images import card
from work_cost_retirement import archive
from work_cost_topology import Fixture
from work_cost_wire import respond


def fixtures():
    rng = random.Random(23120017)
    choices = [
        "".join(c)
        for c in itertools.product("RGYB", repeat=4)
        if all(x != y for x, y in itertools.pairwise(c))
    ]
    colors = rng.sample(choices, 30)
    ids = rng.sample(list(range(1, 31)), 30)
    return ids, {i: colors[i - 1] for i in ids}


def task(ids, refs):
    text = [
        (
            "对工作目录的 30 张照片逐张验收。依次执行下面四批，批间不要回复或暂停。"
            "每次只调用一次 read 读取一张图片，不能并行，不要重读。每批读完后单独调用一次 "
            "context_tx 提交给出的事务，退役一条无关的历史备注。保留所有图片和认知帧。"
        )
    ]
    plan = []
    start = 0
    for j, end in enumerate((6, 14, 22, 30)):
        names = [f"photo-{i:02}.png" for i in ids[start:end]]
        tx = f"(context-tx (base-version {4 + j}) (reason done) (retire @e{refs[j]}))"
        text.append(f"第{j + 1}批按顺序读 {'、'.join(names)}。读完后提交 {tx}。")
        plan.extend(("read", {"path": name}) for name in names)
        plan.append(("context_tx", {"transaction": tx}))
        start = end
    text.append(
        "四批全部完成后只读一次 sample.txt。按文件里给出的文件名顺序，"
        "逐个给出照片下方从左到右四条色带的颜色。红绿蓝黄分别记为 R G B Y。"
        "所有照片上方都写着同一个数字，请按文件名对应。"
        "只回复 archive3 的 code 和六组四字母色序，用半角 | 分隔，不加解释。"
    )
    plan.append(("read", {"path": "sample.txt"}))
    return "\n".join(text), plan


def run(binary, model, live, out, baseline):
    require(not out.exists(), "use a fresh output path")
    ids, codes = fixtures()
    sample = [ids[i] for i in (15, 1, 29, 7, 21, 0)]
    answer = "|".join(["ZX367", *(codes[i] for i in sample)])
    report = {
        "model": model,
        "window": WINDOW,
        "live": live,
        "baseline": baseline,
        "complete": False,
        "version": subprocess.check_output([binary, "version"], text=True).strip(),
        "rates": RATES[model],
        "fixture": digest([ids, codes, sample]),
        "attempts": [],
    }
    photos = {}
    markers = [f"UNRELATED_ARCHIVE_{i}" for i in range(4)]

    def audit(q, row):
        # Native calls and opaque reasoning have no role. Fresh image
        # references can live in a tool receipt, retained ones in the Seed.
        parts = []
        for item in q["input"]:
            if item.get("role") == "user":
                parts.extend(item["content"])
            elif item.get("type") == "function_call_output":
                output = item["output"]
                if isinstance(output, str):
                    parts.append({"type": "input_text", "text": output})
                else:
                    parts.extend(output)
        seen, bound = [], []
        text = "".join(p.get("text", "") for p in parts)
        for i, part in enumerate(parts):
            if part["type"] == "input_image":
                number, ref = photos[part["image_url"]]
                seen.append(number)
                bound.append(
                    i > 0
                    and parts[i - 1].get("text") == f"[{ref}]"
                    and ref in text.replace(f"[{ref}]", "")
                )
        row.update(
            photos=seen,
            labels_ok=all(bound),
            marks=[i for i, m in enumerate(markers) if m in text],
            head=digest(q["input"][1]),
            blocks=[p["type"] for p in q["input"][2].get("content", [])],
        )
        print(
            "photos",
            len(seen),
            "marks",
            row["marks"],
            "matched",
            row["matched"],
            "labels",
            all(bound),
            flush=True,
        )

    with (
        TemporaryDirectory() as tmp,
        environment(
            binary,
            model,
            "registered",
            Path(tmp),
            None if live else respond,
            max_requests=61,
        ) as env,
    ):
        f = Fixture(env, Path(tmp), "shared")
        work = Path(tmp) / "work"
        for i in ids:
            data = card(7, codes[i])
            (work / f"photo-{i:02}.png").write_bytes(data)
            uri = "data:image/png;base64," + base64.b64encode(data).decode()
            photos[uri] = (i, "img-" + hashlib.sha256(data).hexdigest()[:16])
        (work / "sample.txt").write_text("\n".join(f"photo-{i:02}.png" for i in sample))
        meter = f.meter
        meter.script = respond
        refs = []
        for marker in markers:
            f.turn(marker, "OK")
            refs.append(
                f.conn.execute(
                    "SELECT rowid FROM events WHERE session_id=? AND topic='chat/user_message' ORDER BY rowid DESC LIMIT 1",
                    (f.a,),
                ).fetchone()[0]
            )
        series = secrets.token_hex(8)
        for j in range(4):
            f.turn(f"archive-{j}", archive(j, series), other=True, commits=1)
        prompt, plan = task(ids, refs)
        report["setup"] = len(meter.rows)
        meter.previous = []
        meter.before_forward = audit
        if live:
            meter.script = None
        else:
            meter.plan = plan + [answer]
        try:
            events, replies, wire, state = run_turn(
                env,
                f.ipc({"id": "verify", "text": prompt, "posture": "work"}),
                timeout=1250,
            )
            rows = measure(events, wire, model) if live else wire
            if live:
                report.update(aggregate(rows, RATES[model]))
            for row in rows:
                row.pop("received", None)
            received = replies[0].get("text", "").strip() if len(replies) == 1 else ""
            report.update(
                attempts=rows,
                correct=answer == received,
                sample_matches=[
                    a == b
                    for a, b in itertools.zip_longest(
                        answer.split("|"), received.split("|")
                    )
                ],
                commits=state["maintenance"],
            )
            require(not state["writes"], "unexpected application mutation")
            require(
                state["maintenance"] == 4 and rows[-1]["marks"] == [],
                "missing retirements",
            )
            require(
                all(r["photos"] == ids[: len(r["photos"])] for r in rows)
                and rows[-1]["photos"] == ids,
                "missing or reordered images",
            )
            if not baseline:
                require(all(r["labels_ok"] for r in rows), "unbound pixels")
            if not live:
                require(len(rows) == 36 and not meter.plan, "unexpected requests")
                for k, index in enumerate((7, 16, 25, 34)):
                    a, b = rows[index : index + 2]
                    require(
                        a["marks"] == b["marks"] == list(range(k + 1, 4)),
                        "retired content",
                    )
                    require(a["head"] == b["head"], "changed stable Mind")
                    if not baseline:
                        n = len(a["photos"])
                        for r in (a, b):
                            require(
                                r["blocks"][: 2 * n]
                                == ["input_text", "input_image"] * n,
                                "lost retained image group",
                            )
                        require(
                            b["matched"] >= (2 if k == 0 else 3), "lost stable prefix"
                        )
            require(report["correct"], "incorrect file association or memory code")
            report["complete"] = True
        finally:
            if not report["attempts"]:
                report["attempts"] = [
                    {k: v for k, v in x.items() if k != "received"}
                    for x in meter.rows[report["setup"] :]
                ]
            record(out, report)
        print("OK", report.get("all", {}), flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--model", choices=RATES, default="gpt-6.3-astra")
    p.add_argument("--out", type=Path, required=True)
    p.add_argument(
        "--baseline", action="store_true", help="permit older unlabelled wire format"
    )
    p.add_argument("--live", action="store_true")
    a = p.parse_args()
    run(a.bin.resolve(), a.model, a.live, a.out, a.baseline)
