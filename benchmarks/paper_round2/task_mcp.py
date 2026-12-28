#!/usr/bin/env python3
"""Command-line client for the benchmark's one internal, headerless Playwright SSE service."""
import argparse
from contextlib import contextmanager
import http.client
import json
import os
import re
import sys
from urllib.parse import urljoin, urlsplit


def endpoint(url):
    p = urlsplit(url)
    if (p.scheme != "http" or p.username is not None or p.password is not None or
            not re.fullmatch(r"[a-zA-Z0-9_-]+", p.hostname or "") or
            not p.port or p.path != "/sse" or p.query or p.fragment):
        raise ValueError("Expected a local Compose service with SSE")
    return p


def receive(stream):
    event = "message"
    data = []
    remaining = 16 * 1024 * 1024
    while remaining > 0:
        line = stream.readline(remaining + 1)
        if not line:
            raise EOFError("MCP stream ended")
        remaining -= len(line)
        text = line.decode("utf-8").rstrip("\r\n")
        if not text:
            if data:
                return event, "\n".join(data)
            event = "message"
            continue
        key, _, value = text.partition(":")
        if key == "event":
            event = value.strip()
        elif key == "data":
            data.append(value.removeprefix(" "))
    raise ValueError("MCP event exceeds capacity")


@contextmanager
def connect(url):
    server = endpoint(url)
    chan = http.client.HTTPConnection(server.hostname, server.port, timeout=60)
    try:
        chan.request("GET", server.path, headers={"Accept": "text/event-stream"})
        stream = chan.getresponse()
        if stream.status != 200 or stream.headers.get_content_type() != "text/event-stream":
            raise ConnectionError("SSE unavailable")
        event, raw = receive(stream)
        dst = urlsplit(urljoin(url, raw))
        if event != "endpoint" or dst.scheme != server.scheme or dst.netloc != server.netloc or dst.fragment:
            raise ConnectionError("Unexpected MCP message endpoint")
        path = dst.path + ("?" + dst.query if dst.query else "")
        seq = 0

        def send(method, params, notification=False):
            nonlocal seq
            body = dict(jsonrpc="2.0", method=method, params=params)
            if not notification:
                seq += 1
                body["id"] = seq
            post = http.client.HTTPConnection(server.hostname, server.port, timeout=60)
            try:
                post.request("POST", path, body=json.dumps(body).encode(),
                             headers={"Content-Type": "application/json"})
                response = post.getresponse()
                if response.status not in (200, 202, 204):
                    raise ConnectionError("MCP request failed")
                response.read(8192)
            finally:
                post.close()
            if notification:
                return
            for _ in range(128):
                event, data = receive(stream)
                if event != "message":
                    continue
                reply = json.loads(data)
                if reply.get("id") != seq:
                    continue
                if "error" in reply:
                    raise RuntimeError("MCP error code " + str(reply["error"].get("code")))
                return reply["result"]
            raise ConnectionError("MCP reply not found")

        send("initialize", dict(protocolVersion="2024-11-05", capabilities={},
                                clientInfo=dict(name="harbor-task-cli", version="1.0")))
        send("notifications/initialized", {}, notification=True)
        yield send
    finally:
        chan.close()


def run():
    parser = argparse.ArgumentParser(description="Access the task's Playwright MCP service.")
    actions = parser.add_subparsers(dest="action", required=True)
    lookup = actions.add_parser("list", help="List tools and input schemas")
    lookup.add_argument("--cursor")
    invoke = actions.add_parser("call", help="Call a tool with a JSON object")
    invoke.add_argument("name")
    invoke.add_argument("arguments", nargs="?", default="{}")
    actions.add_parser("batch", help='Read JSON lines {"name": ..., "arguments": {...}} in one session')
    actions.add_parser("check", help="Count tools without printing their descriptions")
    args = parser.parse_args()
    server = json.loads(os.environ["MCP_SERVERS"])["playwright"]
    if server["transport"] != "sse":
        raise ValueError("Unsupported transport")
    with connect(server["url"]) as send:
        if args.action in ("check", "list"):
            cursor = getattr(args, "cursor", None)
            response = send("tools/list", {"cursor": cursor} if cursor else {})
            if args.action == "check":
                if not response.get("tools"):
                    raise ValueError("No MCP tools")
                print(len(response["tools"]))
            else:
                print(json.dumps(response))
        else:
            commands = (json.loads(line) for line in sys.stdin) if args.action == "batch" else [
                dict(name=args.name, arguments=json.loads(args.arguments))]
            for obj in commands:
                result = send("tools/call", dict(name=obj["name"], arguments=obj.get("arguments", {})))
                print(json.dumps(result), flush=True)


if __name__ == "__main__":
    run()
