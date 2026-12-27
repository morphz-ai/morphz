"""Isolated, single-trial ME-08 #18 wire experiment. Never persist model content."""
from dataclasses import dataclass
from hashlib import sha256
import json
import re

PROFILE = "23735e813414523b0dd506be6786dadbab314f4d88f256736091ecf210d7b29d"
WORK = {"read", "write", "edit", "search", "exec", "list_skills", "recall"}


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def check(valid):
    if not valid:
        raise ValueError("unverified event")


# Read the envelope, never pattern-match markers inside file contents.
@dataclass
class Form:
    name: str
    parts: list
    start: int
    end: int

    def field(self, name):
        hits = [x for x in self.parts if isinstance(x, Form) and x.name == name]
        check(len(hits) <= 1)
        return hits[0] if hits else None

    def atom(self, name):
        f = self.field(name)
        if f is None:
            return None
        check(len(f.parts) == 1 and isinstance(f.parts[0], str))
        return f.parts[0]


def forms(text):
    stack = []
    pos = 0
    while pos < len(text):
        c = text[pos]
        if c.isspace():
            pos += 1
        elif c == '(':
            check(len(stack) < 128)
            stack.append((pos, []))
            pos += 1
        elif c == ')':
            check(stack)
            start, args = stack.pop()
            check(args and isinstance(args[0], str))
            pos += 1
            node = Form(args[0], args[1:], start, pos)
            if stack:
                stack[-1][1].append(node)
            else:
                yield node
        else:
            check(stack)
            if c == '"':
                value, pos = json.JSONDecoder(strict=False).raw_decode(text, pos)
            else:
                match = ATOM.match(text, pos)
                check(match)
                value, pos = match.group(), match.end()
            stack[-1][1].append(value)
    check(not stack)


ATOM = re.compile(r'[^\s()"]+')


def receipt(item, pending):
    check(item["role"] == "user" and len(item["content"]) == 1)
    part = item["content"][0]
    check(part["type"] == "input_text")
    text = part["text"]
    top, *extra = forms(text)
    check(top.name == "context-delta")
    if top.atom("operation") == "set-active-evaluation":
        check(not extra and not top.field("inbox-append"))
        return None
    check(top.atom("operation") == "append-inbox-observation")
    check(all(x.name in {"step-rule", "execution-binding", "tool-step"} for x in extra))
    inbox = top.field("inbox-append")
    check(inbox and len(inbox.parts) == 1)
    obs = inbox.field("observation")
    check(obs)
    source = top.field("source")
    actor = obs.atom("actor")
    if actor == "System-CodingTools" and obs.atom("kind") == "file_change":
        check(not source and not obs.field("tool-call"))
        return None
    check(obs.atom("tool-status") is not None)
    if source:
        check(not obs.field("tool-call"))
        call = source.field("tool-call")
        check(call and (obs.atom("result-of") == "source.tool-call" or (
            actor == "System-Executor" and obs.atom("caused-by") == call.atom("id")
            and obs.atom("tool") == call.atom("name"))))
    else:
        check(actor == "System-Executor" and obs.field("tool-output"))
        call = obs.field("tool-call")
        check(call)
    cid = call.atom("id")
    original = pending.pop(cid)
    check(original["name"] == call.atom("name"))
    # Inline compact receipts only. Keep non-identical arguments and diffs verbatim.
    if not source and [getattr(x, 'name', '') for x in call.parts] == ["id", "name", "arguments"]:
        if encode(json.loads(call.atom("arguments"))) == encode(json.loads(original["arguments"])):
            check(re.fullmatch("[a-zA-Z0-9_-]+", cid))
            text = text[:call.start] + "(caused-by " + cid + ")" + text[call.end:]
    return dict(type="function_call_output", call_id=cid, output=text)


def project(output, additions):
    check(output and all(x["type"] in {"reasoning", "message", "function_call"} for x in output))
    calls = [x for x in output if x["type"] == "function_call"]
    pending = {x["call_id"]: x for x in calls}
    check(calls and len(pending) == len(calls) and all(pending))
    results, rest = [], []
    for item in additions:
        value = receipt(item, pending)
        if value:
            results.append(value)
        else:
            rest.append(item)
    check(not pending)
    return output + results + rest


class Events:
    """Complete output or nothing. Record SSE items only until response.completed."""
    def __init__(self):
        self.items = {}
        self.output = None
        self.failed = False
        self.context = None

    def event(self, data):
        kind = data.get("type")
        if kind == "response.output_item.done":
            index = data["output_index"]
            if index in self.items:
                self.failed = True
            self.items[index] = data["item"]
        elif kind == "response.completed":
            response = data["response"]
            if response.get("status") != "completed" or self.output is not None:
                self.failed = True
                return
            context = (response.get("reasoning") or {}).get("context")
            if context in ("current_turn", "all_turns"):
                self.context = context
            seq = response.get("output") or []
            if self.items:
                if sorted(self.items) != list(range(len(self.items))):
                    self.failed = True
                    return
                done = [self.items[i] for i in range(len(self.items))]
                if seq and seq != done:
                    self.failed = True
                    return
                seq = done
            self.output = seq
        elif kind in {"error", "response.failed", "response.incomplete"}:
            self.failed = True


def reason_count(items):
    return sum(x.get("type") == "reasoning" and bool(x.get("encrypted_content")) for x in items)


class Chain:
    def __init__(self, arm):
        check(arm in ("B", "C"))
        self.arm = arm
        self.clear()

    def clear(self):
        self.scope = self.source = self.sent = self.output = None

    def request(self, q, headers, row, raw):
        check(row.get("trial") == "d-18-morphz" and q["stream"] is True
              and isinstance(q["input"], list) and q["input"] and not q.get("previous_response_id")
              and not q.get("conversation") and not q.get("store") and q.get("prompt_cache_key")
              and sha256(encode(q["tools"])).hexdigest() == PROFILE)
        check(all(item.get("type", "message") == "message" for item in q["input"]))
        scope = sha256(encode([{k:v for k,v in q.items() if k != "input"},
                               [headers.get(k) for k in ("session_id", "conversation_id", "OpenAI-Beta")]])).digest()
        mode = "first"
        sent = source = q["input"]
        out = self.output
        if self.source is not None:
            if self.scope != scope:
                mode = "scope"
            elif not out:
                mode = "incomplete"
            elif source[:len(self.source)] != self.source:
                mode = "prefix"
            elif any(x.get("type") == "function_call" and x.get("name") not in WORK for x in out):
                mode = "boundary"
            else:
                try:
                    group = project(out, source[len(self.source):])
                    if self.arm == "B":
                        group = [v for v in group if v.get("type") != "reasoning"]
                    sent = self.sent + group
                    mode = "native"
                except (TypeError, KeyError, ValueError, AttributeError, RecursionError):
                    mode = "unpaired"
        row["runtime_digest"] = row["digest"]
        if mode == "native":
            q = dict(q, input=sent)
            raw = encode(q)
            check(len(raw) <= 40_000_000)
            row["digest"] = sha256(raw).hexdigest()
        row["native18"] = dict(arm=self.arm, mode=mode, source_items=len(source), items=len(sent),
            added_calls=sum(x["type"] == "function_call" for x in out) if mode == "native" else 0,
            added_encrypted=reason_count(out) if mode == "native" and self.arm == "C" else 0,
            carried_encrypted=reason_count(sent))
        self.source, self.sent, self.scope, self.output = source, sent, scope, None
        return q, raw

    def finish(self, events, row):
        if (events.failed or not events.output or row.get("disconnect") or row.get("failure")
                or row.get("http") != 200 or row.get("status") != "completed"
                or row.get("model") != row["requested"] or row.get("effort") != row["requested_effort"]):
            self.output = None
            row["native18"]["complete"] = False
            return
        self.output = events.output
        row["native18"].update(complete=True, context=events.context, returned_encrypted=reason_count(events.output),
                              returned_calls=sum(x["type"] == "function_call" for x in events.output))
