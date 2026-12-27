"""Experiment-only loopback Responses meter. Secret, prompts and outputs never enter the ledger."""
import argparse
import hashlib
import http.client
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import threading
import time
import uuid

MODEL = "gpt-6.3-astra"


def accept(q):
    return (isinstance(q, dict) and q.get('model') == MODEL
            and isinstance(q.get('reasoning'), dict)
            and q['reasoning'].get('effort') == 'high'
            and not any(t.get('type') in ('web_search', 'web_search_preview', 'mcp', 'computer_use_preview')
                        for t in q.get('tools') or []))


def update(row, resp):
    if not isinstance(resp, dict):
        return
    for k in ('id', 'model', 'status'):
        if resp.get(k):
            row[k] = str(resp[k])[:160]
    if isinstance(resp.get('reasoning'), dict):
        row['effort'] = resp['reasoning'].get('effort')
    if err := resp.get('error'):
        if isinstance(err, dict):
            row['error_code'] = str(err.get('code') or err.get('type'))[:80]
    u = resp.get('usage') or {}
    if u:
        row.update(input=u.get('input_tokens'), output=u.get('output_tokens'),
                   cached=(u.get('input_tokens_details') or {}).get('cached_tokens'),
                   write=u.get('cache_write_input_tokens'),
                   reasoning=(u.get('output_tokens_details') or {}).get('reasoning_tokens'))


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        s = self.server
        if self.path != '/v1/responses' or not secrets.compare_digest(
                self.headers.get('Authorization', ''), 'Bearer ' + s.token):
            return self.send_error(403)
        n = int(self.headers.get('Content-Length', 0))
        if not 1 <= n <= 40_000_000:
            return self.send_error(413)
        body = self.rfile.read(n)
        try:
            q = json.loads(body)
            if not accept(q):
                return self.send_error(400, 'experiment configuration mismatch')
        except (TypeError, ValueError, AttributeError):
            return self.send_error(400)
        removed = []
        names = [entry.get("name") for entry in q.get("tools") or []]
        if s.state and names:
            if "context_tx" not in names:
                return self.send_error(409, "unexpected simulator or judge tool set")
            allowed = {"context_tx"}
            if s.scope:
                manifests = list(s.scope.glob("*/tool-manifest.json"))
                if len(manifests) != 1:
                    return self.send_error(409, "one manifest per isolated task required")
                allowed.update(t["name"] for t in json.loads(manifests[0].read_text())["tools"])
            if not allowed.issubset(names):
                return self.send_error(409, "declared tools missing")
            removed = sorted(set(names)-allowed)
            q["tools"] = [t for t in q["tools"] if t["name"] in allowed]
            body = json.dumps(q, ensure_ascii=False, separators=(",", ":")).encode()
        t = time.time()
        row = dict(request=uuid.uuid4().hex, started=t, requested=MODEL, requested_effort='high',
                   digest=hashlib.sha256(body).hexdigest(), stream=q.get('stream', False))
        if s.state:
            row["excluded"] = removed
            row["tools"] = sorted(set(names)-set(removed))
        if tag := self.headers.get("X-Experiment-Trial"):
            if re.fullmatch("[a-zA-Z0-9_.-]{1,128}", tag):
                row["trial"] = tag
        with s.lock:
            if s.left <= 0 or t < s.cooldown or s.stop.exists():
                return self.send_error(429)
            if getattr(s, "observer", None) and not s.observer.record(q, self.headers, row):
                return self.send_error(409, "diagnostic scope mismatch")
            s.left -= 1
            row['ordinal'] = s.budget - s.left
            s.log.write(json.dumps(dict(row, phase='start'))+'\n')
        conn = http.client.HTTPConnection('127.0.0.1', 8317, timeout=370)
        sent = False
        try:
            headers = {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + s.upstream}
            for k in ('OpenAI-Beta', 'Accept', 'session_id', 'conversation_id', 'x-client-request-id'):
                if self.headers.get(k):
                    headers[k] = self.headers[k]
            conn.request('POST', '/v1/responses', body, headers)
            r = conn.getresponse()
            row.update(http=r.status, remote_request_id=r.getheader('x-request-id'))
            row['limits'] = {k:v for k,v in r.getheaders() if re.fullmatch(
                r'x-(?:codex-(?:primary|secondary)-(?:used-percent|reset-at|window-minutes)|ratelimit-(?:remaining|reset)-(?:tokens|requests))|retry-after', k.lower())}
            self.send_response(r.status)
            self.send_header('Content-Type', r.getheader('Content-Type', 'application/json'))
            self.send_header('Connection', 'close')
            self.end_headers()
            sent = True
            if 'text/event-stream' in r.getheader('Content-Type', ''):
                while line := r.readline():
                    if line.startswith(b'data:'):
                        try:
                            d = json.loads(line[5:])
                            update(row, d.get('response') or {})
                        except (TypeError, ValueError, AttributeError):
                            pass
                    if not row.get('disconnect'):
                        try:
                            self.wfile.write(line)
                        except OSError:
                            row['disconnect'] = True
            else:
                response = r.read()
                try:
                    update(row, json.loads(response))
                except ValueError:
                    pass
                self.wfile.write(response)
        except (OSError, http.client.HTTPException) as exc:
            row['failure'] = type(exc).__name__
            if not sent:
                self.send_error(502)
        finally:
            conn.close()
            row.update(elapsed=time.time()-t, phase='end')
            with s.lock:
                if row.get('http') == 429:
                    s.cooldown = time.time()+60
                if row.get('model') not in (None, MODEL) or row.get('effort') not in (None, 'high'):
                    s.left = 0
                s.log.write(json.dumps(row)+'\n')


def run(observer=None):
    p = argparse.ArgumentParser()
    p.add_argument('dir', type=Path)
    p.add_argument('ledger', type=Path)
    p.add_argument('--budget', type=int, required=True)
    args = p.parse_args()
    assert os.environ['MORPHZ_EVAL_BASE_URL'] == 'http://127.0.0.1:8317/v1'
    os.umask(0o077)
    args.dir.mkdir(mode=0o700)
    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler) as s, args.ledger.open('x', buffering=1) as log:
        s.lock = threading.Lock()
        s.observer = observer
        s.upstream = os.environ.pop('MORPHZ_EVAL_KEY')
        s.token = secrets.token_urlsafe(36)
        s.log, s.left, s.budget, s.cooldown = log, args.budget, args.budget, 0
        s.stop = args.dir/'STOP'
        s.state = args.dir.name.startswith('me07-')
        s.scope = Path(os.environ['MORPHZ_ME07_TASK_ROOT']) if s.state and os.environ.get('MORPHZ_ME07_TASK_ROOT') else None
        (args.dir/'token').write_text(s.token)
        (args.dir/'url').write_text('http://127.0.0.1:%d/v1' % s.server_port)
        s.serve_forever()


if __name__ == '__main__':
    run()
