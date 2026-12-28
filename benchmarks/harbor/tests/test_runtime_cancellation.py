from __future__ import annotations

import asyncio
import json
import os
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path

class _ExecResult:
    return_code = 0
    stdout = ""
    stderr = ""


class _CancellationEnvironment:
    def __init__(self) -> None:
        self.commands: list[str] = []
        self.started = asyncio.Event()

    async def upload_file(self, source: Path, destination: str) -> None:
        del source, destination

    async def exec(
        self,
        command: str,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        timeout_sec: int | None = None,
        user: str | int | None = None,
    ) -> _ExecResult:
        del cwd, env, timeout_sec, user
        self.commands.append(command)
        if command == "/tmp/run-morphz-harbor.sh":
            self.started.set()
            await asyncio.Future()
        return _ExecResult()


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # A terminated child can remain briefly as a zombie until its new parent
    # reaps it. It can no longer mutate the task environment and therefore
    # counts as quiesced for this integration test.
    stat_path = Path(f"/proc/{pid}/stat")
    if stat_path.is_file():
        try:
            fields = stat_path.read_text().split()
        except (FileNotFoundError, ProcessLookupError):
            # The process may exit between is_file() and read_text(). That is
            # exactly the terminal state this helper is waiting to observe.
            return False
        if len(fields) > 2 and fields[2] == "Z":
            return False
    return True


class RuntimeCancellationTests(unittest.TestCase):
    def test_agent_cancellation_quiesces_runtime_before_propagating(self) -> None:
        from harbor.models.agent.context import AgentContext

        from benchmarks.harbor.morphz_agent import MorphzAgent

        async def scenario(logs_dir: Path) -> None:
            agent = MorphzAgent(
                logs_dir=logs_dir,
                model_name="custom/gpt-5.6-sol",
                extra_env={
                    "MORPHZ_PROVIDER_API_KEY": "test-only",
                    "MORPHZ_HARBOR_WORKSPACE_ROOT": "/app",
                },
            )
            environment = _CancellationEnvironment()
            run = asyncio.create_task(
                agent.run("test instruction", environment, AgentContext())
            )
            await environment.started.wait()

            run.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await run

            self.assertEqual(
                environment.commands,
                [
                    "/tmp/run-morphz-harbor.sh",
                    "/tmp/run-morphz-harbor.sh --cancel",
                ],
            )

        with tempfile.TemporaryDirectory() as temporary_directory:
            asyncio.run(scenario(Path(temporary_directory)))

    def test_watcher_returns_after_durable_terminal_reply_without_fixed_grace(self) -> None:
        compiler = shutil.which("cc")
        if compiler is None:
            self.skipTest("C compiler unavailable")

        with tempfile.TemporaryDirectory() as temporary_directory:
            tmp_path = Path(temporary_directory)
            helper = tmp_path / "morphz-harbor-wait"
            source = Path(__file__).parents[1] / "harbor_wait.c"
            compile_result = subprocess.run(
                [
                    compiler,
                    "-O2",
                    "-Wall",
                    "-Wextra",
                    "-Werror",
                    str(source),
                    "-lsqlite3",
                    "-o",
                    str(helper),
                ],
                capture_output=True,
                text=True,
            )
            if compile_result.returncode != 0:
                self.fail(
                    f"could not compile harbor_wait.c: {compile_result.stderr}"
                )

            database = tmp_path / "morphz.db"
            with sqlite3.connect(database) as connection:
                connection.executescript(
                    """
                    CREATE TABLE objectives (id INTEGER PRIMARY KEY, context_id TEXT, status TEXT NOT NULL);
                    CREATE INDEX idx_audit_objective_live ON objectives(context_id, id)
                        WHERE status IN ('active','paused','blocked');
                    CREATE TABLE events (
                        id TEXT PRIMARY KEY, topic TEXT, context_id TEXT, session_id TEXT, root_turn_id TEXT
                    );
                    CREATE INDEX idx_events_topic ON events(topic);
                    CREATE TABLE threads (
                        context_id TEXT, session_id TEXT, root_turn_id TEXT UNIQUE,
                        status TEXT, delivery_status TEXT, delivery_event_id TEXT
                    );
                    CREATE TABLE thread_activations (status TEXT NOT NULL);
                    INSERT INTO events VALUES
                        ('request','chat/user_message','ctx','main','request'),
                        ('other','chat/user_message','ctx','delegate','other'),
                        ('answer','chat/reply','ctx','delegate','other');
                    INSERT INTO threads VALUES
                        ('ctx','main','request','open','none',NULL),
                        ('ctx','delegate','other','completed','delivered','answer');
                    """
                )

                def check_ready(expected: bool) -> None:
                    connection.commit()
                    result = subprocess.run(
                        [str(helper), str(database), str(os.getpid()), "0"],
                        capture_output=True, text=True, timeout=3,
                    )
                    self.assertEqual(result.returncode, 0 if expected else 124, result.stderr)

                # The original bug: zero live activations between two parent steps,
                # with only a delegated session's reply in the database.
                check_ready(False)
                connection.execute("UPDATE threads SET status='completed',delivery_status='delivered',"
                                   "delivery_event_id='answer' WHERE root_turn_id='request'")
                check_ready(False)
                connection.execute("INSERT INTO events VALUES ('final','chat/reply','ctx','main','request')")
                check_ready(False)  # Same session reply without the delivery binding.
                connection.execute("UPDATE threads SET delivery_event_id='final' WHERE root_turn_id='request'")
                check_ready(True)
                # A synthesized delivery has a different event root.
                connection.execute("UPDATE events SET root_turn_id='final' WHERE id='final'")
                check_ready(True)
                for column, value in (("delivery_status","deferred"), ("status","open")):
                    connection.execute(f"UPDATE threads SET {column}=? WHERE root_turn_id='request'", (value,))
                    check_ready(False)
                    connection.execute("UPDATE threads SET delivery_status='delivered',status='completed' "
                                       "WHERE root_turn_id='request'")
                for state in ("queued", "running"):
                    connection.execute("INSERT INTO thread_activations VALUES (?)", (state,))
                    check_ready(False)
                    connection.execute("DELETE FROM thread_activations")
                for state in ("active", "paused", "blocked"):
                    connection.execute("INSERT INTO objectives (context_id,status) VALUES ('ctx',?)", (state,))
                    check_ready(False)
                    connection.execute("UPDATE objectives SET status='completed'")
                connection.execute("ALTER TABLE thread_activations RENAME TO unavailable")
                check_ready(False)  # Incomplete schema must fail closed.
                connection.execute("ALTER TABLE unavailable RENAME TO thread_activations")
                check_ready(True)

            runtime = subprocess.Popen(["sleep", "60"])
            try:
                started = time.monotonic()
                result = subprocess.run(
                    [str(helper), str(database), str(runtime.pid), "5"],
                    capture_output=True,
                    text=True,
                    timeout=3,
                )
                elapsed = time.monotonic() - started
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertLess(
                    elapsed,
                    2.5,
                    "a durable terminal reply was held behind a fixed idle grace",
                )
            finally:
                if runtime.poll() is None:
                    runtime.kill()
                    runtime.wait()

    @unittest.skipUnless(sys.platform == "linux", "quiesce uses Linux /proc")
    def test_quiesce_preserves_service_and_kills_transient_child(self) -> None:
        compiler = shutil.which("cc")
        if compiler is None:
            self.skipTest("C compiler unavailable")

        with tempfile.TemporaryDirectory() as temporary_directory:
            tmp_path = Path(temporary_directory)
            helper = tmp_path / "morphz-harbor-wait"
            source = Path(__file__).parents[1] / "harbor_wait.c"
            compile_result = subprocess.run(
                [
                    compiler,
                    "-O2",
                    "-Wall",
                    "-Wextra",
                    "-Werror",
                    str(source),
                    "-lsqlite3",
                    "-o",
                    str(helper),
                ],
                capture_output=True,
                text=True,
            )
            if compile_result.returncode != 0:
                self.skipTest(
                    f"could not compile harbor_wait.c: {compile_result.stderr}"
                )

            keep_path = tmp_path / "keep.pid"
            transient_path = tmp_path / "transient.pid"
            runtime = subprocess.Popen(
                [
                    "bash",
                    "-c",
                    (
                        f"setsid sleep 60 & echo $! > {keep_path}; "
                        f"setsid sleep 60 & echo $! > {transient_path}; "
                        "wait"
                    ),
                ]
            )
            try:
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and not (
                    keep_path.is_file() and transient_path.is_file()
                ):
                    time.sleep(0.01)
                keep_pid = int(keep_path.read_text())
                transient_pid = int(transient_path.read_text())

                database = tmp_path / "morphz.db"
                with sqlite3.connect(database) as connection:
                    connection.execute(
                        "CREATE TABLE execution_jobs "
                        "(id TEXT PRIMARY KEY, status TEXT, request_json TEXT, "
                        "progress_ref TEXT)"
                    )
                    rows = [
                        ("parent-keep", "succeeded", {"keep_running": True}, None),
                        (
                            "parent-transient",
                            "succeeded",
                            {"keep_running": False},
                            None,
                        ),
                        (
                            "child-keep",
                            "running",
                            {
                                "kind": "background_exec",
                                "parent_job_id": "parent-keep",
                                "keep_running": True,
                            },
                            json.dumps(
                                {
                                    "kind": "local_background_process",
                                    "process_group_id": keep_pid,
                                    "artifact_path": str(tmp_path / "keep.log"),
                                }
                            ),
                        ),
                        (
                            "child-transient",
                            "running",
                            {
                                "kind": "background_exec",
                                "parent_job_id": "parent-transient",
                                "process_group_id": transient_pid,
                                "keep_running": False,
                            },
                            None,
                        ),
                    ]
                    connection.executemany(
                        "INSERT INTO execution_jobs "
                        "(id, status, request_json, progress_ref) VALUES (?, ?, ?, ?)",
                        [
                            (job_id, status, json.dumps(request), progress_ref)
                            for job_id, status, request, progress_ref in rows
                        ],
                    )

                result = subprocess.run(
                    [str(helper), "--quiesce", str(database), str(runtime.pid)],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                runtime.wait(timeout=5)
                deadline = time.monotonic() + 3
                while time.monotonic() < deadline and _alive(transient_pid):
                    time.sleep(0.05)
                self.assertFalse(_alive(transient_pid))
                self.assertTrue(_alive(keep_pid))
            finally:
                if runtime.poll() is None:
                    runtime.kill()
                    runtime.wait()
                if "keep_pid" in locals() and _alive(keep_pid):
                    os.killpg(keep_pid, signal.SIGKILL)
                if "transient_pid" in locals() and _alive(transient_pid):
                    os.killpg(transient_pid, signal.SIGKILL)

    @unittest.skipUnless(sys.platform == "linux", "verifier boundary uses Linux /proc")
    def test_prepare_verifier_keeps_service_output_pipe_open(self) -> None:
        compiler = shutil.which("cc")
        if compiler is None:
            self.skipTest("C compiler unavailable")

        with tempfile.TemporaryDirectory() as temporary_directory:
            tmp_path = Path(temporary_directory)
            helper = tmp_path / "morphz-harbor-wait"
            source = Path(__file__).parents[1] / "harbor_wait.c"
            compile_result = subprocess.run(
                [
                    compiler,
                    "-O2",
                    "-Wall",
                    "-Wextra",
                    "-Werror",
                    str(source),
                    "-lsqlite3",
                    "-o",
                    str(helper),
                ],
                capture_output=True,
                text=True,
            )
            if compile_result.returncode != 0:
                self.skipTest(
                    f"could not compile harbor_wait.c: {compile_result.stderr}"
                )

            (tmp_path / "index.html").write_text("verifier-ready\n")
            service_pid_path = tmp_path / "service.pid"
            runtime_heartbeat_path = tmp_path / "runtime.heartbeat"
            database = tmp_path / "morphz.db"
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]

            runtime_script = """
import pathlib
import os
import signal
import sqlite3
import subprocess
import sys
import time

service = subprocess.Popen(
    [
        sys.executable,
        "-m",
        "http.server",
        sys.argv[2],
        "--bind",
        "127.0.0.1",
        "--directory",
        sys.argv[3],
    ],
    stdout=subprocess.PIPE,
    stderr=subprocess.STDOUT,
    start_new_session=True,
)
pathlib.Path(sys.argv[1]).write_text(str(service.pid))
database = pathlib.Path(sys.argv[4])
heartbeat = pathlib.Path(sys.argv[5])

def shutdown(_signum, _frame):
    try:
        os.killpg(service.pid, signal.SIGTERM)
        service.wait(timeout=3)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        try:
            os.killpg(service.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if database.is_file():
        with sqlite3.connect(database) as connection:
            connection.execute(
                "UPDATE execution_jobs SET status='cancelled' WHERE id='service'"
            )
    raise SystemExit(0)

signal.signal(signal.SIGTERM, shutdown)
while True:
    heartbeat.write_text(str(time.monotonic()))
    time.sleep(0.05)
"""
            runtime = subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    runtime_script,
                    str(service_pid_path),
                    str(port),
                    str(tmp_path),
                    str(database),
                    str(runtime_heartbeat_path),
                ]
            )
            try:
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and not service_pid_path.is_file():
                    time.sleep(0.01)
                service_pid = int(service_pid_path.read_text())
                url = f"http://127.0.0.1:{port}/"
                deadline = time.monotonic() + 5
                while True:
                    try:
                        with urllib.request.urlopen(url, timeout=0.5) as response:
                            self.assertEqual(response.read(), b"verifier-ready\n")
                        break
                    except OSError:
                        if time.monotonic() >= deadline:
                            raise
                        time.sleep(0.05)

                with sqlite3.connect(database) as connection:
                    connection.execute(
                        "CREATE TABLE execution_jobs "
                        "(id TEXT PRIMARY KEY, status TEXT, request_json TEXT, "
                        "progress_ref TEXT)"
                    )
                    connection.execute(
                        "INSERT INTO execution_jobs "
                        "(id, status, request_json, progress_ref) VALUES (?, ?, ?, ?)",
                        (
                            "service",
                            "running",
                            json.dumps(
                                {
                                    "kind": "background_exec",
                                    "keep_running": True,
                                }
                            ),
                            json.dumps(
                                {
                                    "kind": "local_background_process",
                                    "process_group_id": service_pid,
                                    "artifact_path": str(tmp_path / "service.log"),
                                }
                            ),
                        ),
                    )

                result = subprocess.run(
                    [
                        str(helper),
                        "--prepare-verifier",
                        str(database),
                        str(runtime.pid),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue(_alive(runtime.pid))
                runtime_status = Path(f"/proc/{runtime.pid}/status").read_text()
                self.assertNotIn("State:\tT", runtime_status)
                self.assertTrue(_alive(service_pid))
                heartbeat_before = runtime_heartbeat_path.read_text()
                time.sleep(0.2)
                self.assertNotEqual(
                    runtime_heartbeat_path.read_text(),
                    heartbeat_before,
                    "the verifier handoff left the Runtime supervisor frozen",
                )

                # Simulate Harbor's verifier request after the Agent command
                # returned. The live Runtime still owns the pipe read end and
                # remains able to renew/finalize the durable child Job.
                with urllib.request.urlopen(url, timeout=2) as response:
                    self.assertEqual(response.read(), b"verifier-ready\n")
                self.assertTrue(_alive(service_pid))

                # Simulate environment teardown. The still-live owner observes
                # the process exit and closes the durable Job instead of
                # leaving a lease-expired `running` record.
                runtime.terminate()
                runtime.wait(timeout=5)
                deadline = time.monotonic() + 3
                while time.monotonic() < deadline and _alive(service_pid):
                    time.sleep(0.05)
                self.assertFalse(_alive(service_pid))
                with sqlite3.connect(database) as connection:
                    status = connection.execute(
                        "SELECT status FROM execution_jobs WHERE id='service'"
                    ).fetchone()[0]
                self.assertEqual(status, "cancelled")
            finally:
                if "service_pid" in locals() and _alive(service_pid):
                    os.killpg(service_pid, signal.SIGKILL)
                if runtime.poll() is None:
                    runtime.kill()
                    runtime.wait()


if __name__ == "__main__":
    unittest.main()
