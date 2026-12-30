"""Offline Desktop Code regression. Real Host, Runtime, edits and Git, scripted model."""

import argparse
import hashlib
import json
import os
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from work_cost import ROOT, clean_env, environment, require, run_turn
from work_cost_wire import respond

CODE = ROOT / "application/harnesses/morphz-coding.hns"
CONTROLS = {"deliver_message", "no_reply"}
REMOVED = {"git_read", "git_status", "git_diff", "git_log", "apply_patch"}
EXPECTED = {
    "search", "read", "write", "edit", "diagnostics", "dev_server", "exec",
    "list_skills", "list_tasks", "task_status", "check_task_after", "kill_task",
    "terminal", "context_tx",
}


def install(binary, path, home, api, env):
    info = json.loads(subprocess.check_output(
        [binary, "harness", "check", path, "--format=json"], cwd=home, env=env,
    ))
    api("admin/harnesses", {"source": path.read_text(), "artifact_hash": info["artifact_hash"]})
    return {"id": info["id"], "version": info["version"]}


def outputs(request):
    return json.dumps([item["output"] for item in request["input"]
                       if item.get("type") == "function_call_output"])


def exercise(binary, home, restricted):
    requests = []

    def provider(handler, request, meta):
        requests.append(request)
        return respond(handler, request, meta, opaque=True)

    isolated = dict(clean_env(), HOME=str(home), MORPHZ_HOME=str(home),
                    GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
    with environment(binary, "gpt-6.3-astra", "registered", home, provider,
                     max_requests=14, allow_unsandboxed_exec=not restricted) as runtime:
        meter, ipc, _, api, _ = runtime
        work = home / "work"

        def git(*args):
            subprocess.run(["git", *args], check=True, cwd=work, env=isolated,
                           stdout=subprocess.DEVNULL)

        original = "before-b619\n"
        path = work / "tracked.txt"
        path.write_text(original)
        git("init", "-q")
        git("add", path.name)
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
            "commit", "-qm", "initial-3798")
        bound = install(binary, CODE, home, api, isolated)
        msg = ipc({"id": "code", "code": True,
                   "text": "Read tracked.txt, update it, inspect Git status, diff and history, then commit tracked.txt only."})
        require(msg["activation"]["harness"] == bound, "Desktop bound a different Code version")
        meter.plan = [
            ("read", {"path": path.name}),
            ("edit", {"operations": [
                {"op": "update", "path": path.name,
                 "expected_sha256": hashlib.sha256(original.encode()).hexdigest(),
                 "hunks": [{"old_text": original.strip(), "new_text": "after-b351"}]},
                {"op": "create", "path": "untracked.txt", "content": "extra"},
            ]}),
            ("exec", {"command": "git status --short && git --no-pager diff -- tracked.txt"
                                 " && git --no-pager log -1 --format=%s"}),
            ("exec", {"command": "git add -- tracked.txt"
                                 " && git -c user.name=Fixture -c user.email=fixture@example.invalid"
                                 " commit -qm stage-tracked-only"
                                 " && git --no-pager log -1 --format=%s"}),
            "DONE",
        ]
        _, replies, wire, state = run_turn(runtime, msg, timeout=30)
        names = {tool["name"] for tool in requests[0].get("tools", [])}
        print("Code", bound, sorted(names), state["tool_statuses"], flush=True)
        require(len(wire) == 5 and not meter.plan, "unexpected Code round trips")
        require(names == EXPECTED | CONTROLS, "unexpected Code tools")
        require(len({row["schema"] for row in wire}) == 1, "unstable Code catalog")
        require(state["tool_statuses"] == [{"name": n, "status": "success"}
                                           for n in ("read", "edit", "exec", "exec")], "tool call failed")
        require("before-b619" in outputs(requests[1]), "read result missing")
        require(path.read_text() == "after-b351\n" and (work / "untracked.txt").read_text() == "extra",
                "batch edit not committed")
        require(all(value in outputs(requests[3]) for value in
                    ["tracked.txt", "untracked.txt", "-before-b619", "+after-b351", "initial-3798"]),
                "Git evidence was not delivered to the model")
        require("stage-tracked-only" in outputs(requests[4]), "Git commit receipt missing")

        def inspect(*args):
            return subprocess.check_output(["git", *args], cwd=work, env=isolated, text=True)

        require(inspect("log", "-2", "--format=%s").splitlines()
                == ["stage-tracked-only", "initial-3798"], "unexpected commit history")
        require(inspect("show", "HEAD:tracked.txt") == "after-b351\n", "edited content not committed")
        require(inspect("status", "--porcelain") == "?? untracked.txt\n",
                "unrelated changes included or index left dirty")
        require([r.get("text") for r in replies] == ["DONE"], "Code did not deliver exactly once")

        # New independent input in the same session must lose the Code scope.
        meter.plan = ["OK"]
        run_turn(runtime, ipc({"id": "ordinary", "text": "Continue.", "posture": "work"}), timeout=20)
        ordinary = {t["name"] for t in requests[-1]["tools"]}
        print("Desktop Work", len(ordinary), "entries", flush=True)
        require("host_morphz" in ordinary and "edit" in ordinary and not ordinary & REMOVED,
                "unexpected ordinary Desktop catalog")

        # Same declaration, different entry contract. A narrower request may
        # never execute an undeclared write, even with Full Access in the fixture.
        for kind in ("tools", "work-tools"):
            file = home / f"{kind}.hns"
            file.write_text(f'(manifest (id test-{kind}) (version "1") (title "Test") '
                            f'(capabilities ({kind} read write))) (contract (identity "test")) '
                            '(infer (requires (tools read)) (returns String) "inspect")')
            msg = ipc({"id": kind, "text": "inspect", "posture": "work"})
            msg["activation"]["harness"] = install(binary, file, home, api, isolated)
            start = len(requests)
            pure = kind == "tools"
            meter.plan = [json.dumps("OK")] if pure else [
                ("write", {"path": "denied.txt", "content": "not allowed"}), "OK"]
            _, replies, _, state = run_turn(runtime, msg, timeout=20)
            names = {t["name"] for t in requests[start].get("tools", [])}
            print(kind, sorted(names), state["tool_statuses"], flush=True)
            require(names == (set() if pure else {"read"} | CONTROLS), "unexpected entry scope")
            require([r.get("text") for r in replies] == ["OK"], "missing or duplicate result")
            if not pure:
                require(not (work / "denied.txt").exists() and
                        state["tool_statuses"] == [{"name": "write", "status": "rejected"}],
                        "out-of-scope tool was not rejected")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    binary = parser.parse_args().binary.resolve()
    for restricted in (False, True):
        with TemporaryDirectory() as home:
            exercise(binary, Path(home), restricted)
