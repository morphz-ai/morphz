"""Desktop cost and capability regression. Uses disposable SQLite stores and
real Host IPC. The provider key stays in the metering process, never in a
manifest, child environment, log, result file, or model-visible workspace.
"""

import argparse
import base64
import contextlib
import hashlib
import http.client
import http.server
import json
import os
import re
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib import error, parse, request

ROOT = Path(__file__).resolve().parents[2]
WINDOW = 262144
# Relative cost, not currency. Input, cached input, output, cache writes.
RATES = {
    "gpt-6.3-astra": (1, 0.05, 5, 1),
    "deepseek-flash": (1, 0.02, 4, 1),
}
# Route aliases are opt-in. Adding one must not expand the paid CI matrix.
DEFAULT_MODELS = tuple(RATES)
RATES["bai-deepseek-v4-flash"] = RATES["deepseek-flash"]
# No other native definition may differ in a full vs discovery comparison.
PLATFORM_TOOLS = frozenset({
    "browser_use", "computer_use", "mobile_capture", "mobile_compute",
    "mobile_sensors", "mobile_system", "resolve_target", "run_program", "terminal",
})


def native_contract(tools):
    """Keep native names, routing, permissions and required fields in the guard."""
    def signature(tool):
        if tool["name"] not in PLATFORM_TOOLS:
            return tool
        schema = tool["parameters"]
        required = schema.get("required", [])
        retain = set(required) | {
            "action", "mode", "target", "approvalScope", "approval_scope",
            "export_tier", "access", "justification", "_morphz",
        }
        fields = {k: v for k, v in schema["properties"].items() if k in retain}
        if tool["name"] == "browser_use":
            command = fields["command"]
            fields["command"] = [command["required"], command["properties"]["type"]]
        return [tool["name"], required, fields]

    return digest([
        signature(t) for t in tools if t["name"] not in ("host_morphz", "tool_schema")
    ])


TALK = [
    (
        "intro",
        "我在构思一场海边的旧书义卖，暂定的活动代号是「晴屿」。请只回复代号。",
        "晴屿",
        [],
    ),
    (
        "choice",
        "一开始我们选了星期六，担心遇到下雨。星期六和星期天哪个在前？只给出星期几。",
        "星期六",
        [],
    ),
    ("count", "准备三张桌子，每张放十四本书，一共几本？只回复数字。", "42", []),
    ("edit", "实际其中一本是赠品，有多少本是待售的？只给数字。", "41", []),
    ("recap", "使用开头的代号和待售数量，中间用竖线分隔。不要加别的。", "晴屿|41", []),
]
# The PTY limit requires native discovery. The table shape remains inline.
DETAILS = [
    (
        "unfamiliar",
        "帮我核对当前 Desktop 两个接口限制，可以查询参数定义，不要实际打开终端或写入数据。内置 PTY 终端允许的最大列数、交互表格允许的最大列数各是多少？按顺序输出两个数字，用竖线分隔。",
        "160|24",
        [],
    ),
    (
        "reuse",
        "沿用刚才查到的参数定义，两个最大列数相差多少？只回复数字。",
        "136",
        [],
    ),
]


PLATFORM = [
    (
        "table-create",
        "在当前项目新建一张交互表格「点验」，描述为库存。只设一个必填数字列，列名数量，列 ID 为 qty。两行 ID 分别为 east 和 west，数量分别为 17 和 29。建好只回「已建表」。",
        "已建表",
        ["create-interactive"],
    ),
    (
        "table-patch",
        "请用表格行补丁把 east 的数量改为 23，保留另一行和原来的行 ID。成功只回「已修改」。",
        "已修改",
        ["patch-interactive"],
    ),
    (
        "table-read",
        "实际重新读取刚才那张表的行数据，按 east、west 顺序输出两个数量，中间用竖线隔开。不要解释。",
        "23|29",
        ["native-read"],
    ),
    (
        "table-contract",
        "不修改数据，只核对交互表格接口，单次最多可提交多少项行操作？只回复数字。",
        "100",
        [],
    ),
    (
        "mobile-contract",
        "只查手机能力的调用契约，不访问手机或个人数据。联系人查询限制返回条数的参数名和允许上限是什么？用竖线连接参数名和数字。",
        "max_results|20",
        [],
    ),
    (
        "follow",
        "用刚才查到的表格两行求和，再加上手机查询的条数上限。只回复数字。",
        "72",
        [],
    ),
]


def has_receipts(observed, required):
    # The operation registry maps these IDs to the same direct Host actions.
    # Retain the original receipt name in the report for path attribution.
    aliases = {"table.create": "create-interactive", "table.patch": "patch-interactive"}
    return set(required) <= {
        aliases.get(x["op"], x["op"]) for x in observed if x["ok"]
    }


def table_matches(state, turn):
    table = state.get("table") or {}
    rows = table.get("rows", [])
    return (
        table.get("revision") == (1 if turn == 0 else 2)
        and [(r.get("id"), r.get("cells")) for r in rows]
        == [("east", {"qty": 17 if turn == 0 else 23}), ("west", {"qty": 29})]
    )


SIGNATURES = [
    (
        "script-list",
        "请用剧本工作室实际列出这个项目的剧本作品，只回复作品数量的阿拉伯数字。不编辑。",
        "0",
        ["script"],
    ),
    (
        "script-contract",
        "只查 host_morphz 的剧本工具参数，别执行业务。它的 read-source 动作有哪些必填参数？排除 action，按英文字典序排序输出字段名，用 | 分隔，只输出这一行。",
        "itemId|productionId|revision|sourceIndex",
        [],
    ),
    (
        "browser-contract",
        "只查 host_morphz 内置浏览器参数，别打开页面。用于确认页面版本的标识叫什么，它的字符串格式是什么？用竖线连接字段名和格式（小写）。",
        "epoch|uuid",
        [],
    ),
    (
        "follow",
        "沿用刚才查询结果，剧本读取来源时，指定第几项来源使用哪个参数名？只回复字段名。",
        "sourceIndex",
        [],
    ),
]
TASKS = [
    ("chat", "我在做一次交付审计，本轮的口令是青桐。只回复这个口令。", "青桐", []),
    (
        "list",
        "请查当前项目未完成的事项。澄海交付复核的批号是什么？只给出批号。",
        "SKY-487",
        ["work-tasks.list"],
    ),
    (
        "comment",
        "在这条澄海事项上只留一条评论，内容严格为「复查 」加刚才查到的批号，不带引号。写入成功后只回复「已留言」。",
        "已留言",
        ["work-tasks.comment"],
    ),
    (
        "verify",
        "请实际重新读取这条事项的留言，原样回复刚写入的那一条。",
        "复查 SKY-487",
        ["work-tasks.responses"],
    ),
    (
        "book",
        "打开项目阅读器中的《航道复核记录》，核对原文，只回复验收暗号。",
        "FIR-302",
        ["reader.catalog", "native-read"],
    ),
    (
        "follow",
        "请按顺序给出本轮最初约定的口令、事项批号、书中验收暗号，用竖线连接。只给出这三项。",
        "青桐|SKY-487|FIR-302",
        [],
    ),
]


# This action needed a lookup before minimal read signatures were added.
# Do not tell the model which operation or lookup to use.
PROBE = [
    TASKS[1],
    (
        "runs",
        "请核对刚才那条事项实际提交过的执行记录，不要根据事项状态猜测。只回复提交次数，使用阿拉伯数字。不要启动或修改事项。",
        "0",
        ["work-tasks.runs"],
    ),
]


def digest(x):
    return hashlib.sha256(
        json.dumps(x, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()


def received(q):
    """Independently fingerprint the parsed HTTP envelope. Never keep the prompt."""
    if not q.get("prompt_cache_key"):
        return None

    def tag(h):
        return base64.urlsafe_b64encode(h.digest()[:16]).decode().rstrip("=")

    def digest(v):
        return hashlib.sha256(
            json.dumps(v, ensure_ascii=False, separators=(",", ":")).encode()
        )

    chain = hashlib.sha256(b"morphz.responses.prefix.v1")
    n = len(q["input"])
    stride = 1
    while 128 * stride < n:
        stride *= 2
    prefixes = []
    for i, item in enumerate(q["input"], start=1):
        chain.update(digest(item).digest())
        if i % stride == 0 or i == n:
            prefixes.append(tag(chain))
    return {
        "version": 1,
        "stage": "runtime_responses",
        "key": tag(hashlib.sha256(q["prompt_cache_key"].encode())),
        "properties": tag(digest({k: v for k, v in q.items() if k != "input"})),
        "request": tag(digest(q)),
        "items": n,
        "stride": stride,
        "prefixes": prefixes,
    }


def require(value, why):
    if not value:
        raise ValueError(why)


def aggregate(rows, rates):
    """Deduplicate physical attempts; count the entire study including retries."""
    attempts = {}
    for row in rows:
        key = row["id"]
        require(key and attempts.setdefault(key, row) == row, "conflicting usage")
    seen = list(attempts.values())
    require(
        len(rates) == 4
        and all(type(r) in (float, int) and 0 <= r < float("inf") for r in rates),
        "invalid prices",
    )

    def totals(records):
        if not records or any(r.get("missing") for r in records):
            return None
        for r in records:
            require(
                all(
                    type(r[k]) is int and r[k] >= 0
                    for k in ("input", "cached", "output", "write")
                )
                and r["cached"] + r["write"] <= r["input"],
                "invalid usage",
            )
        i, h, o, w = [
            sum(r[k] for r in records) for k in ("input", "cached", "output", "write")
        ]
        return {
            "requests": len(records),
            "input": i,
            "cached": h,
            "uncached": i - h - w,
            "output": o,
            "write": w,
            "seed_count": sum(r.get("seed") is True for r in records),
            "retries": sum(r.get("retry") is True for r in records),
            "hit": h / i if i else None,
            "zero": sum(r["cached"] == 0 for r in records),
            "cost": sum(
                n * k for n, k in zip((i - h - w, h, o, w), rates, strict=True)
            ),
        }

    return {"all": totals(seen), "after_first": totals(seen[1:])}


def clean_env():
    return {
        k: os.environ[k]
        for k in ("PATH", "LANG", "TMPDIR", "USER", "LOGNAME", "SHELL")
        if k in os.environ
    }


class Meter(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        s = self.server
        if s.offline_gemini:
            if (self.path != "/v1internal:streamGenerateContent?alt=sse"
                    or self.headers.get("x-goog-api-key") != s.token):
                return self.send_error(403)
        elif (
            self.path != "/v1/responses"
            or self.headers.get("Authorization") != "Bearer " + s.token
        ):
            return self.send_error(403)
        n = int(self.headers.get("content-length", "0"))
        if n <= 0 or n > 12_000_000 or len(s.rows) >= s.max_requests:
            return self.send_error(400)
        body = self.rfile.read(n)
        q = json.loads(body)
        if s.offline_gemini:
            if q.get("model") != s.model or q.get("userAgent") != "antigravity":
                return self.send_error(400)
            row = {}
            s.rows.append(row)
            return s.script(self, q["request"], row)
        if (
            q.get("model") != s.model
            or (q.get("reasoning") or {}).get("effort")
            != (
                getattr(s, "expected_effort", "high")
                if s.script is not None
                else "high"
            )
            or not q.get("stream")
        ):
            return self.send_error(400)
        tools = q.get("tools", [])
        host = next((t for t in tools if t["name"] == "host_morphz"), None)
        names = [t["name"] for t in tools]
        chain = [digest(x) for x in q["input"]]
        matched = 0
        for a, b in zip(s.previous, chain):
            if a != b:
                break
            matched += 1
        prior = len(s.previous)
        s.previous = chain
        meta = {
            "schema": digest(tools),
            "tools": len(tools),
            "native": digest([t for t in tools if t != host]),
            "native_contract": native_contract(tools) if host else None,
            "platform_lookup": "tool_schema" in names,
            "posture": "chat" if "morph" in names else "work",
            "matched": matched,
            "received": received(q),
            "prior": prior,
            "items": len(chain),
            "host": "none"
            if not host
            else "full"
            if "reader" in host["parameters"]["properties"]
            else "discovery",
            "cache_key": digest(q.get("prompt_cache_key")),
            "stream_complete": False,
        }
        s.rows.append(meta)
        if gate := getattr(s, "before_forward", None):
            gate(q, meta)
        if (admission := getattr(s, "admit_request", None)) and not admission(meta):
            return self.send_error(409, "Experiment request outside budget")
        if s.script is not None:
            s.script(self, q, meta)
            return
        # The isolated contract study checks BOTH the unmodified Runtime
        # receipt above and the separate provider-bound experiment below.
        if treatment := getattr(s, "study_input", None):
            candidate = {**q, "input": treatment(q["input"])}
            body = json.dumps(
                candidate, ensure_ascii=False, separators=(",", ":")
            ).encode()
            meta["study_wire"] = received(json.loads(body))
            require(
                meta["received"]["properties"] == meta["study_wire"]["properties"],
                "unexpected non-input change",
            )
        if maintenance := getattr(s, "study_maintenance", None):
            require(not getattr(s, "study_input", None), "multiple treatments")
            candidate = maintenance(q, meta)
            # No changes to tools beyond the one task-local guidance sentence.
            expected = [
                {
                    **tool,
                    "description": tool["description"].replace(
                        " Skip this for task-local continuity already provided by the Inbox.",
                        "",
                    ),
                }
                if tool.get("name") == "context_tx"
                else tool
                for tool in tools
            ]
            require(candidate["tools"] in (tools, expected), "tool schema changed")
            require(
                {**candidate, "tools": tools, "input": q["input"]} == q, "route changed"
            )
            body = json.dumps(
                candidate, ensure_ascii=False, separators=(",", ":")
            ).encode()
            meta["study_wire"] = received(json.loads(body))
        url = s.endpoint
        conn = (
            http.client.HTTPSConnection
            if url.scheme == "https"
            else http.client.HTTPConnection
        )(url.hostname, url.port, timeout=360)
        headers = {
            k: v
            for k, v in self.headers.items()
            if k.lower()
            not in (
                "host",
                "connection",
                "authorization",
                "content-length",
                "proxy-authorization",
                "cookie",
                "accept-encoding",
            )
        }
        headers.update(
            {"Authorization": "Bearer " + s.key, "Accept-Encoding": "identity"}
        )
        try:
            conn.request(
                "POST", url.path.rstrip("/") + "/responses", body=body, headers=headers
            )
            r = conn.getresponse()
            meta["http"] = r.status
            # Only a bounded, isolated maintenance experiment can stage a
            # response. All normal measurements keep their original stream.
            stream = r
            if stage := getattr(s, "stage_response", None):
                stream = stage(r, meta)
                if stream is None:
                    return self.send_error(409, "Experiment candidate abandoned")
            self.send_response(r.status)
            self.send_header(
                "Content-Type", r.getheader("Content-Type", "text/event-stream")
            )
            self.send_header("Connection", "close")
            self.end_headers()
            while line := stream.readline():
                if line.startswith(b"data:") and b"[DONE]" not in line:
                    part = json.loads(line[5:])
                    if part.get("type") == "response.completed":
                        response = part["response"]
                        usage = response.get("usage") or {}
                        meta.update(
                            stream_complete=True,
                            model=response.get("model"),
                            write=(usage.get("input_tokens_details") or {}).get(
                                "cache_write_tokens"
                            )
                            or 0,
                            input=usage.get("input_tokens"),
                            cached=(usage.get("input_tokens_details") or {}).get(
                                "cached_tokens"
                            ),
                            output=usage.get("output_tokens"),
                        )
                self.wfile.write(line)
                self.wfile.flush()
        finally:
            conn.close()


def offline_exec_without_service():
    """Only for fixed synthetic commands in disposable, scripted fixtures."""
    return sys.platform == "linux" and not Path("/run/morphz-sandbox/control.sock").exists()


@contextlib.contextmanager
def environment(
    binary,
    model,
    view,
    home,
    script=None,
    max_requests=48,
    *,
    max_input_attachments=None,
    short_idle=False,
    gateway_principal=None,
    offline_window=None,
    offline_gemini=None,
    allow_unsandboxed_exec=False,
):
    if allow_unsandboxed_exec:
        require(
            script is not None,
            "unsandboxed exec override is for offline tests only",
        )
    if offline_gemini is not None:
        require(script is not None and offline_gemini in ("delta", "full"),
                "Gemini fixtures require an offline responder and a known strategy")
    if offline_window is not None:
        require(
            script is not None and type(offline_window) is int and offline_window > 0,
            "test windows require offline responses",
        )
    if gateway_principal:
        require(script is not None, "test gateway requires offline responses")
    if short_idle:
        require(
            script is not None, "the shortened idle timeout is for offline tests only"
        )
    attachment_config = ""
    if max_input_attachments is not None:
        require(
            script is not None
            and type(max_input_attachments) is int
            and max_input_attachments > 0,
            "attachment limit overrides are for offline checks only",
        )
        attachment_config = f"max_input_attachments={max_input_attachments}\n"
    env = clean_env()
    env["HOME"] = str(home)
    with contextlib.ExitStack() as stack:
        # Use a single loopback listener per cell. No business traffic can enter it.
        meter = stack.enter_context(
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), Meter)
        )
        meter.rows = []
        meter.previous = []
        meter.script = script
        meter.offline_gemini = offline_gemini is not None
        meter.max_requests = max_requests
        meter.token = secrets.token_hex(32)
        meter.model = model
        if script is None:
            meter.endpoint = parse.urlsplit(os.environ["MORPHZ_EVAL_BASE_URL"])
            require(
                meter.endpoint.scheme == "https"
                or (
                    meter.endpoint.scheme == "http"
                    and meter.endpoint.hostname in ("127.0.0.1", "localhost", "::1")
                ),
                "use HTTPS or loopback",
            )
            meter.key = os.environ["MORPHZ_EVAL_KEY"]
        thread = threading.Thread(target=meter.serve_forever, daemon=True)
        thread.start()
        stack.callback(meter.shutdown)
        host = stack.enter_context(
            subprocess.Popen(
                ["node", "--import", "tsx", "scripts/work-cost-host.mjs", view, model],
                cwd=ROOT / "application",
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                text=True,
            )
        )

        def close_host():
            host.stdin.close()
            try:
                host.wait(timeout=15)
            except subprocess.TimeoutExpired:
                host.kill()

        stack.callback(close_host)

        def ipc(obj=None):
            if obj is not None:
                host.stdin.write(json.dumps(obj) + "\n")
                host.stdin.flush()
            return json.loads(host.stdout.readline())

        info = ipc()
        if offline_gemini:
            attachment_config += f'prompt_cache_strategy="{offline_gemini}"\n'
        config = home / "eval.toml"
        config.write_text(f"""[llm]
model="{model}"
reasoning_effort="high"
max_retries=0
[services.evaluation]
adapter="{'google-antigravity' if offline_gemini else 'protocol-compatible'}"
protocol="{'gemini-content' if offline_gemini else 'openai-responses'}"
base_url="http://127.0.0.1:{meter.server_port}{'' if offline_gemini else '/v1'}"
accounts=["bench"]
[services.evaluation.models."{model}"]
{attachment_config}[accounts.bench]
provider="evaluation"
auth_adapter="credential"
credential_ref="bench"
[credentials.bench]
source="env"
name="MORPHZ_BENCH_TOKEN"
[models."{model}"]
service="evaluation"
physical_model="{model}"
account="bench"
capabilities=["native-json-schema"]
[orchestrator]
context_hard_token_limit={offline_window or WINDOW}
[orchestrator.session_posture]
enabled=true
{"idle_ttl_secs=1" if short_idle else ""}
[storage]
backend="sqlite"
cognitive_store="context_db"
""")
        if allow_unsandboxed_exec:
            with config.open("a", encoding="utf-8") as cfg:
                cfg.write('[permissions]\nmode="full_access"\n')
        if gateway_principal:
            with config.open("a", encoding="utf-8") as cfg:
                cfg.write(
                    '[server.identity]\nmode="trusted-gateway"\nprovider_id="wire-test"\nservice_token_env="MORPHZ_TEST_GW"\n'
                )
            env["MORPHZ_TEST_GW"] = secrets.token_hex(32)
        db = home / "eval.sqlite"
        work = home / "work"
        work.mkdir()
        token = secrets.token_hex(32)
        env.update(
            MORPHZ_HOME=str(home),
            MORPHZ_ENV_FILE=str(home / "none"),
            MORPHZ_HOST_TOOLS_FILE=info["manifest"],
            MORPHZ_BENCH_TOKEN=meter.token,
            MORPHZ_DASHBOARD_TOKEN=token,
            MORPHZ_STORAGE_SQLITE_PATH=str(db),
            MORPHZ_WORKSPACE_ROOT=str(work),
            MORPHZ_ARTIFACT_DIR=str(home / "artifacts"),
            NO_PROXY="127.0.0.1,localhost",
            TOKIO_WORKER_THREADS="2",
            RAYON_NUM_THREADS="2",
        )
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            addr = "127.0.0.1:" + str(sock.getsockname()[1])
        local = request.build_opener(request.ProxyHandler({}))

        def api(path, body=None, *, method=None, principal=None):
            headers = {"Content-Type": "application/json"}
            if gateway_principal and path.split("/", 1)[0] == "sessions":
                headers["Authorization"] = "Bearer " + env["MORPHZ_TEST_GW"]
                headers["X-Morphz-Principal"] = principal or gateway_principal
            else:
                require(principal is None, "principal must use the test gateway")
                headers["Authorization"] = "Bearer " + token
            req = request.Request(
                "http://" + addr + "/api/" + path,
                None if body is None else json.dumps(body).encode(),
                headers,
                method=method,
            )
            with local.open(req, timeout=12) as res:
                return json.load(res)

        def start_runtime():
            proc = stack.enter_context(
                subprocess.Popen(
                    [
                        binary,
                        "--config-file",
                        config,
                        "--log-level",
                        "warn",
                        "--approval",
                        "deny",
                        "serve",
                        "--bind",
                        addr,
                    ],
                    env=env,
                    cwd=work,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                )
            )

            def close():
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=8)
                    except subprocess.TimeoutExpired:
                        proc.kill()

            stack.callback(close)
            for _ in range(300):
                require(proc.poll() is None, "Runtime exited early")
                try:
                    status = api("admin/status")
                    break
                except error.HTTPError:
                    raise
                except (error.URLError, TimeoutError):
                    time.sleep(0.1)
            else:
                raise TimeoutError("Runtime readiness")
            return status, close

        status, stop_runtime = start_runtime()

        def restart_runtime():
            nonlocal stop_runtime
            stop_runtime()
            _, stop_runtime = start_runtime()

        meter.restart_runtime = restart_runtime
        sid = "eval-" + secrets.token_hex(8)
        api(
            "sessions",
            {
                "id": sid,
                "agent_id": status["agent_id"],
                "title": "Regression",
                "mount": {"type": "new_blank_context", "context_id": info["context"]},
            },
        )
        conn = stack.enter_context(
            contextlib.closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True))
        )
        yield meter, ipc, conn, api, sid


def run_turn(env, msg, timeout=540, *, separate_session=False):
    meter, ipc, conn, api, sid = env
    first = len(meter.rows)
    mark = conn.execute("SELECT coalesce(max(rowid),0) FROM events").fetchone()[0]
    start = time.monotonic()
    accepted = api("sessions/" + sid + "/io/messages", msg)
    root_thread = None
    events = []
    while time.monotonic() - start < timeout:
        if root_thread is None:
            thread = conn.execute(
                "SELECT id FROM threads WHERE root_turn_id = ?", (accepted["event_id"],)
            ).fetchone()
            if thread:
                root_thread = thread[0]
        restriction = "AND session_id=?" if separate_session else ""
        batch = conn.execute(
            f"SELECT rowid,topic,payload FROM events WHERE rowid>? {restriction} ORDER BY rowid LIMIT 128",
            (mark, sid) if separate_session else (mark,),
        ).fetchall()
        for mark, topic, body in batch:
            if topic in (
                "chat/reply",
                "runtime/thread_terminal",
                "runtime/model_attempt_state",
                "runtime/model_usage",
                "chat/context_tx_committed",
                "chat/assistant_call",
                "chat/tool_output",
            ):
                events.append((topic, json.loads(body)))
        if any(
            k == "runtime/model_attempt_state"
            and p["state"] == "failed"
            and p.get("terminal")
            for k, p in events
        ):
            raise ValueError("terminal provider failure; usage incomplete")
        # Fixtures finish only on the root terminal, never on a child handoff.
        if (
            root_thread
            and len(batch) < 128
            and any(
                k == "runtime/thread_terminal" and p.get("thread_id") == root_thread
                for k, p in events
            )
        ):
            break
        time.sleep(0.1)
    else:
        raise TimeoutError("no thread settlement")
    replies = [p for k, p in events if k == "chat/reply"]
    state = ipc({"verify": True})
    state.update(
        elapsed=round(time.monotonic() - start, 3),
        replies=len(replies),
        tool_statuses=[
            {"name": p.get("tool_name"), "status": p.get("tool_status")}
            for k, p in events if k == "chat/tool_output"
        ],
        lookups=[
            p["tool_status"] for k, p in events
            if k == "chat/tool_output" and p.get("tool_name") == "tool_schema"
        ],
        maintenance=sum(k == "chat/context_tx_committed" for k, p in events),
    )
    return events, replies, meter.rows[first:], state


def measure(events, wire, model):
    starts = {}
    sent = set()
    rows = {}
    for k, p in events:
        aid = p.get("model_attempt_id") or p.get("attempt_id")
        if k == "runtime/model_attempt_state":
            if p["state"] == "queued":
                starts[aid] = p
            if p["state"] == "streaming":
                sent.add(aid)
        if k != "runtime/model_usage":
            continue
        u = p["usage"]
        require(
            p["model_binding"]["physical_model"] == model
            and p["effective_reasoning_effort"] == "high"
            and p["context_token_budget"]["effective_hard_token_limit"] == WINDOW,
            "binding mismatch",
        )
        view = (p.get("context_shadow") or {}).get("view", {})
        row = {
            "id": aid,
            "input": u["input_tokens"],
            "output": u["output_tokens"],
            "cached": u["cached_input_tokens"],
            "write": u.get("cache_write_input_tokens") or 0,
            "reasoning": u.get("reasoning_tokens"),
            "seed": view.get("new_seed"),
            "delta": view.get("delta"),
            "reason": view.get("delta_reason"),
            "retry": view.get("retry"),
            # Local diagnostics only. Never substitute these estimates for usage.
            "admission": {
                "full": view.get("full"),
                "encoded": view.get("encoded"),
                "soft": p["context_token_budget"].get("soft_token_limit"),
                "critical": view.get("critical_at"),
                "after_commit": view.get("after_commit"),
                "assignment": view.get("maintenance_assignment"),
                "initial_budget": view.get("initial_budget"),
                "initial_candidate_tokens": view.get("initial_candidate_tokens"),
                "final_budget": view.get("final_budget"),
                "final_candidate_tokens": view.get("final_candidate_tokens"),
            },
            "start": starts[aid].get("posture_reason"),
            "posture": starts[aid]["posture"],
        }
        if p.get("cache_wire") is not None:
            row["cache_wire"] = p["cache_wire"]
        require(rows.setdefault(aid, row) == row, "conflicting duplicate usage")
    require(
        len(wire) == len(rows) and sent == set(rows) and set(starts) == sent,
        "missing physical attempt usage",
    )
    for meta, row in zip(wire, rows.values(), strict=True):
        require(
            meta["stream_complete"]
            and meta["model"] == model
            and all(
                meta[k] == row[k]
                for k in ("input", "output", "cached", "write", "posture")
            ),
            "provider usage mismatch",
        )
        if "cache_wire" in row:
            proof = {k: v for k, v in row["cache_wire"].items() if k != "sequence"}
            require(proof == meta.get("received"), "runtime receipt differs from wire")
        row.update({k: v for k, v in meta.items() if k != "received"})
    return list(rows.values())


def record(path, report):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    tmp.replace(path)


def failed_turn(label, wire, error):
    # Count observable physical sends even when a later stream stalls. Their
    # receipts stay diagnostic only. Never turn partial usage into total cost.
    known = [
        r
        for r in wire
        if r.get("stream_complete")
        and all(
            isinstance(r.get(k), int) for k in ("input", "cached", "output", "write")
        )
    ]
    return {
        "label": label,
        "error_type": type(error).__name__,
        "observed_requests": len(wire),
        "unverified_requests": len(wire) - len(known),
        "wire": wire,
        "known_usage": {
            k: sum(r[k] for r in known) for k in ("input", "cached", "output", "write")
        },
    }


def run(binary, model, view, mode, dest, tasks=TASKS, *, registered=False):
    rows = []
    turns = []
    rates = list(RATES[model])
    result = {
        "model": model,
        "view": view,
        "registered": registered,
        "mode": mode,
        "rates": rates,
        "window": WINDOW,
        "effort": "high",
        "fixture": digest(tasks),
        "binary": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "version": subprocess.check_output([binary, "version"], text=True).strip(),
        "route": digest(os.environ["MORPHZ_EVAL_BASE_URL"].rstrip("/")),
        "turns": turns,
        "complete": False,
    }
    record(dest, result)
    with (
        tempfile.TemporaryDirectory() as temp,
        environment(
            binary,
            model,
            "registered" if registered else view,
            Path(temp),
            max_requests=max(48, len(tasks) * 3),
        ) as env,
    ):
        for n, (label, text, answer, want) in enumerate(tasks):
            posture = {
                "auto": None,
                "work": "work",
                "hinted": "work" if want else "chat",
            }[mode]
            msg = env[1]({"text": text, "id": f"bench-{n}", "posture": posture})
            start = len(env[0].rows)
            try:
                events, replies, wire, state = run_turn(env, msg)
                used = measure(events, wire, model)
            except (OSError, KeyError, ValueError, TypeError, RuntimeError) as exc:
                result["failed_turn"] = failed_turn(label, env[0].rows[start:], exc)
                record(dest, result)
                raise
            rows.extend(used)

            def clean(s):
                return re.sub(r"[\s*#\x60。]", "", s).replace("｜", "|")

            passed = (
                len(replies) == 1
                and clean(replies[0]["text"]) == clean(answer)
                and has_receipts(state["observed"], want)
                and (tasks is not PLATFORM or table_matches(state, n))
                and state["writes"] == state["total"] == int(tasks is TASKS and n >= 2)
            )
            if not passed and os.environ.get("MORPHZ_EVAL_DEBUG") == "1":
                print(
                    label,
                    "expected",
                    answer,
                    "actual",
                    [p.get("text", "")[:180] for p in replies],
                    flush=True,
                )
            state.update(label=label, passed=passed, attempts=used)
            turns.append(state)
            result["partial"] = aggregate(rows, rates)
            record(dest, result)
            print(
                model,
                view,
                mode,
                label,
                passed,
                state["writes"],
                [x["op"] for x in state["observed"] if x["ok"]],
                [(r["posture"], r["input"], r["cached"], r["output"]) for r in used],
                flush=True,
            )
    schemas = {r["schema"] for r in rows if r["posture"] == "work"}
    result.update(result.pop("partial"))
    result["cost_per_success"] = (
        result["all"]["cost"] / sum(t["passed"] for t in turns)
        if any(t["passed"] for t in turns)
        else None
    )
    result.update(
        complete=True,
        success=sum(t["passed"] for t in turns),
        stable=(
            len({r["schema"] for r in rows}) == 1
            and all(r["posture"] == "chat" and r["host"] == "none" for r in rows)
            if tasks is TALK and mode != "work"
            else len(schemas) == 1
            and all(r["host"] == view for r in rows if r["posture"] == "work")
        ),
    )
    record(dest, result)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, required=True)
    parser.add_argument("--model", choices=RATES, required=True)
    parser.add_argument("--view", choices=("full", "discovery"), required=True)
    parser.add_argument(
        "--registered",
        action="store_true",
        help="test the unmodified application manifest and require the selected --view on the wire",
    )
    parser.add_argument("--mode", choices=("auto", "work", "hinted"), required=True)
    parser.add_argument("--out", type=Path, required=True)
    suites = parser.add_mutually_exclusive_group()
    suites.add_argument(
        "--probe", action="store_true", help="inspect a less familiar operation"
    )
    suites.add_argument(
        "--long", action="store_true", help="run the separate 256K resource audit"
    )
    suites.add_argument("--talk", action="store_true", help="five turns without work")
    suites.add_argument(
        "--signatures",
        action="store_true",
        help="use Studio, inspect signatures, follow up",
    )
    suites.add_argument(
        "--platform", action="store_true", help="persist and verify table rows, inspect mobile limits"
    )
    suites.add_argument(
        "--details", action="store_true", help="compare two unfamiliar Desktop limits and reuse"
    )
    opts = parser.parse_args()
    if (opts.probe or opts.long or opts.signatures or opts.platform or opts.details) and opts.mode != "work":
        parser.error("the separate audits require fixed Work")
    tasks = PROBE if opts.probe else TASKS
    if opts.talk:
        tasks = TALK
    if opts.details:
        tasks = DETAILS
    if opts.platform:
        tasks = PLATFORM
    if opts.signatures:
        tasks = SIGNATURES
    if opts.long:
        from work_cost_long import long_tasks

        tasks = long_tasks()
    if opts.out.exists():
        parser.error("choose an unused result path")
    info = run(
        opts.bin.resolve(),
        opts.model,
        opts.view,
        opts.mode,
        opts.out,
        tasks,
        registered=opts.registered,
    )
    if info["success"] != len(tasks) or not info["stable"]:
        raise SystemExit(1)
