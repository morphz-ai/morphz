from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import queue
import threading
import unittest

from .task_mcp import connect, endpoint


class TaskClientTests(unittest.TestCase):
    def test_sse_discovery_and_two_calls_share_one_session(self):
        messages = queue.Queue()
        calls = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(b": hello\r\nevent: endpoint\r\ndata: /messages?session=1\r\n\r\n")
                while True:
                    item = messages.get(timeout=5)
                    if item is None:
                        break
                    self.wfile.write(b"data: " + json.dumps(item).encode() + b"\n\n")

            def do_POST(self):
                if self.path != "/messages?session=1":
                    return self.send_error(400)
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                calls.append(body["method"])
                self.send_response(202)
                self.end_headers()
                if "id" in body:
                    messages.put(dict(method="notifications/tools/list_changed"))
                    messages.put(dict(id=body["id"], result=body["params"]))

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()
            try:
                with connect(f"http://localhost:{server.server_port}/sse") as send:
                    self.assertEqual(send("tools/list", {}), {})
                    for name in ("first", "second"):
                        self.assertEqual(send("tools/call", dict(name=name)), dict(name=name))
            finally:
                messages.put(None)
                server.shutdown()
                t.join(2)
        self.assertEqual(calls, ["initialize", "notifications/initialized", "tools/list",
                                 "tools/call", "tools/call"])

    def test_only_expected_service_format(self):
        for url in ("https://host:80/sse", "http://a@host:80/sse", "http://host:80/sse?x=1",
                    "http://host:80/api", "http://external.invalid:80/sse"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                endpoint(url)
