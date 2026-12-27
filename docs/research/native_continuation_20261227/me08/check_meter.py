"""Run beside the patched, *copied* ME08 meter. Local HTTP and fake provider only."""
import http.client
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
from unittest.mock import patch

import diagnostic_meter as diagnostic
import round2_meter as meter
import native18 as n
from test_native18 import SEED, STATUS, receipt, OUTPUT


class Provider:
    status = 200
    def __init__(self, ip, port, timeout):
        assert (ip, port) == ("127.0.0.1", 8317)

    def request(self, method, path, body, headers):
        self.requests.append(body)
        response = dict(status="completed", model=meter.MODEL, reasoning=dict(effort="high",context="all_turns"),
                        output=OUTPUT, usage=dict(input_tokens=101, output_tokens=20,
                        input_tokens_details=dict(cached_tokens=50)))
        stream = [dict(type="response.output_item.done", output_index=i, item=x) for i,x in enumerate(OUTPUT)]
        stream.append(dict(type="response.completed",response=response))
        self.lines = io.BytesIO(b"".join(b"data: "+n.encode(x)+b"\n\n" for x in stream)+b"data: [DONE]\n")

    def getresponse(self): return self
    def getheaders(self): return []
    def getheader(self,key,default=None): return "text/event-stream" if key=="Content-Type" else default
    def readline(self): return self.lines.readline()
    def close(self): pass


def check(arm):
    tools = [dict(name=name, type="function") for name in sorted(diagnostic.TOOLS)]
    profile = n.sha256(n.encode(tools)).hexdigest()
    client = http.client.HTTPConnection
    Provider.requests = []
    with TemporaryDirectory() as tmp, patch.object(n, "PROFILE", profile), \
            patch.object(http.client,"HTTPConnection", Provider), \
            meter.http.server.ThreadingHTTPServer(("127.0.0.1", 0),meter.Handler) as s:
        s.lock, s.serial = threading.Lock(), threading.Lock()
        s.observer, s.native = diagnostic.Observer(io.StringIO()), n.Chain(arm)
        s.token, s.upstream = "test","fake"
        s.log, s.budget, s.left, s.cooldown = io.StringIO(), 3, 3, 0
        s.stop, s.state = Path(tmp)/"STOP", False
        thread = threading.Thread(target=s.serve_forever, daemon=True)
        thread.start()
        try:
            for i, items in enumerate([SEED, SEED+[receipt(),STATUS], SEED+[receipt()], SEED]):
                conn = client("127.0.0.1", s.server_port, timeout=4)
                data = n.encode(dict(input=items, tools=tools, reasoning=dict(effort="high"),
                                     model=meter.MODEL, stream=True, prompt_cache_key="local"))
                conn.request("POST","/v1/responses",data,{"Authorization":"Bearer test",
                                                         "X-Experiment-Trial":"d-18-morphz"})
                r = conn.getresponse()
                assert r.status == (429 if i==3 else 200), r.status
                body = r.read()
                if i < 3:
                    assert b"opaque" in body
                conn.close()
        finally:
            s.shutdown()
            thread.join()
        rows = [json.loads(line) for line in s.log.getvalue().splitlines()][1::2]
        shapes = list(map(json.loads, s.observer.stream.getvalue().splitlines()))
        assert "opaque" not in s.log.getvalue()+s.observer.stream.getvalue()
        assert len(rows) == len(shapes) == len(Provider.requests) == 3
        assert [row["native18"]["mode"] for row in rows] == ["first","native","prefix"]
        for r, shape, sent in zip(rows, shapes, Provider.requests):
            assert r["digest"] == shape["digest"] == n.sha256(sent).hexdigest()
            assert r["input"] == 101 and r["cached"] == 50 and r["output"] == 20
            assert r["native18"]["returned_encrypted"] == 1
        assert rows[1]["native18"]["added_encrypted"] == int(arm=="C")
        return json.loads(Provider.requests[1])["input"]


if __name__ == "__main__":
    b, c = check("B"), check("C")
    assert b == [x for x in c if x.get("type") != "reasoning"]
    print("Both meters passed. Ordered pair, redaction, prefix resets, ledger, budget verified.")
