"""Trace the installed CLIProxyAPI with a disposable Codex key and two loopback
servers. No user config, private prompts or real upstream. This checks the
forwarded contract, never a provider hit rate or the live OAuth account.
"""

import argparse
import gzip
import http.client
import http.server
import json
import secrets
import socket
import subprocess
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import environment, require, run_turn
from work_cost_wire import respond


class Upstream(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.headers.get("Authorization") != "Bearer " + self.server.token:
            return self.send_error(403)
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        if self.headers.get("Content-Encoding") == "gzip":
            body = gzip.decompress(body)
        if self.headers.get("Content-Encoding") == "zstd":
            from compression import zstd

            body = zstd.decompress(body)
        q = json.loads(body)
        self.server.rows.append(q)
        respond(self, q, {})


@contextmanager
def temporary_proxy(executable, root, upstream):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    token = secrets.token_hex(24)
    cfg = root / "config.yaml"
    cfg.write_text(
        json.dumps(
            {
                "config-version": 8,
                "server": {"host": "127.0.0.1", "port": port},
                "management": {"disable-control-panel": True},
                "oauth": {"auth-dir": str(root / "empty")},
                "access": {"api-keys": [token]},
                "api-keys": {
                    "codex": [
                        {
                            "name": "disposable",
                            "base-url": f"http://127.0.0.1:{upstream.server_port}",
                            "models": [
                                {"name": "gpt-6.3-astra", "alias": "gpt-6.3-astra"}
                            ],
                            "keys": [{"api-key": upstream.token}],
                        }
                    ]
                },
            }
        )
    )
    with subprocess.Popen(
        [str(executable), "-local-model", "-config", str(cfg)],
        cwd=root,
        env={"HOME": str(root), "PATH": "/bin:/usr/bin"},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ) as child:
        try:
            for _ in range(100):
                if child.poll() is not None:
                    raise RuntimeError("test proxy exited")
                try:
                    socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
                    break
                except ConnectionRefusedError:
                    time.sleep(0.1)
            else:
                raise RuntimeError("test proxy not ready")
            yield port, token
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(8)
                except subprocess.TimeoutExpired:
                    child.kill()


def lcp(x, y):
    for i, (a, b) in enumerate(zip(x, y)):
        if a != b:
            return i
    return min(len(x), len(y))


def audit(before, after):
    """Emit counts and equality only. Roles can be normalized on every send."""
    result = []
    for j, (x, y) in enumerate(zip(before, after, strict=True)):
        old, prev = (before[j - 1]["input"], after[j - 1]["input"]) if j else ([], [])
        a, b = x["input"], y["input"]
        result.append(
            {
                "index": j + 1,
                "items": len(a),
                "forwarded_items": len(b),
                "common": lcp(old, a),
                "forwarded_common": lcp(prev, b),
                "changed_positions": [
                    p for p, (m, n) in enumerate(zip(a, b)) if m != n
                ],
                "system_to_developer": bool(
                    a
                    and b
                    and a[0].get("role") == "system"
                    and b[0] == dict(a[0], role="developer")
                ),
                "added_image_generation": any(
                    t.get("type") == "image_generation"
                    for t in y["tools"]
                    if t not in x["tools"]
                ),
                "same_key": bool(x.get("prompt_cache_key"))
                and x["prompt_cache_key"] == y.get("prompt_cache_key"),
                "stable_properties": all(
                    y.get(k) == after[0].get(k)
                    for k in set(y) | set(after[0])
                    if k != "input"
                ),
            }
        )
    return result


def verify(binary, executable):
    with (
        TemporaryDirectory() as tmp,
        http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as up,
    ):
        root = Path(tmp)
        up.rows = []
        up.token = secrets.token_hex(24)
        up.plan = [
            (
                "host_morphz",
                {
                    "action": "operations",
                    "operations": {"action": "list", "query": "阅读"},
                },
            ),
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
            (
                "host_morphz",
                {
                    "action": "operations",
                    "operations": {"action": "list", "query": "事项"},
                },
            ),
        ]
        threading.Thread(target=up.serve_forever, daemon=True).start()
        before = []

        def relay(handler, q, meta):
            before.append(q)
            headers = {
                k: v
                for k, v in handler.headers.items()
                if k.lower()
                not in ("authorization", "host", "connection", "content-length")
            }
            headers["Authorization"] = "Bearer " + token
            c = http.client.HTTPConnection("127.0.0.1", port, timeout=12)
            try:
                c.request(
                    "POST",
                    "/v1/responses",
                    json.dumps(q, ensure_ascii=False, separators=(",", ":")).encode(),
                    headers,
                )
                r = c.getresponse()
                b = r.read()
                handler.send_response(r.status)
                handler.send_header(
                    "Content-Type", r.getheader("Content-Type", "text/event-stream")
                )
                handler.end_headers()
                handler.wfile.write(b)
            finally:
                c.close()

        home = root / "runtime"
        home.mkdir()
        try:
            with (
                temporary_proxy(executable, root, up) as (port, token),
                environment(binary, "gpt-6.3-astra", "registered", home, relay) as env,
            ):
                for i in range(3):
                    msg = env[1](
                        {
                            "id": f"proxy-{i}",
                            "text": f"test fixture {i}",
                            "posture": "work",
                        }
                    )
                    _, replies, _, _ = run_turn(env, msg, timeout=30)
                    require(
                        len(replies) == 1 and replies[0]["text"] == "ACK",
                        "response not delivered",
                    )
            require(len(up.rows) == len(before) == 6, "incomplete physical attempts")
            report = audit(before, up.rows)
            print(json.dumps(report, indent=2))
            require(
                all(
                    r["same_key"]
                    and r["items"] == r["forwarded_items"]
                    and r["common"] == r["forwarded_common"]
                    and r["stable_properties"]
                    for r in report
                ),
                "outbound prefix or routing changed",
            )
        finally:
            up.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, required=True)
    parser.add_argument("--proxy", type=Path, required=True)
    args = parser.parse_args()
    verify(args.bin.resolve(), args.proxy.resolve())
