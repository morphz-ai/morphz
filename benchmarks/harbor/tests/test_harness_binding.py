from __future__ import annotations

import asyncio
import hashlib
import json
import sqlite3
import tempfile
import tomllib
import unittest
from pathlib import Path

from benchmarks.harbor.morphz_agent import (
    HARNESS_MODE_BOUND,
    MorphzAgent,
)


class _ExecResult:
    def __init__(
        self, return_code: int = 0, stdout: str = "", stderr: str = ""
    ) -> None:
        self.return_code = return_code
        self.stdout = stdout
        self.stderr = stderr


class _SetupEnvironment:
    def __init__(self, exec_results: list[_ExecResult] | None = None) -> None:
        self.uploads: list[tuple[Path, str]] = []
        self.commands: list[str] = []
        self.exec_results = list(exec_results or [])

    async def upload_file(self, source: Path, destination: str) -> None:
        self.uploads.append((source, destination))

    async def exec(self, command: str, **_kwargs: object) -> _ExecResult:
        self.commands.append(command)
        return self.exec_results.pop(0) if self.exec_results else _ExecResult()


class HarnessBindingSetupTest(unittest.TestCase):
    def test_workspace_discovery_prefers_app_and_falls_back_to_task_cwd(self) -> None:
        async def scenario() -> None:
            for discovered in ("/app\n", "/workspace/task\n"):
                environment = _SetupEnvironment(
                    [_ExecResult(stdout=discovered)]
                )
                agent = MorphzAgent(logs_dir=Path("/tmp"), extra_env={})

                self.assertEqual(
                    await agent._resolve_workspace_root(environment),
                    discovered.strip(),
                )
                self.assertEqual(
                    environment.commands,
                    ["if [ -d /app ]; then printf '%s\\n' /app; else pwd -P; fi"],
                )

        asyncio.run(scenario())

    def test_workspace_discovery_accepts_an_explicit_absolute_override(self) -> None:
        async def scenario() -> None:
            environment = _SetupEnvironment()
            agent = MorphzAgent(
                logs_dir=Path("/tmp"),
                extra_env={"MORPHZ_HARBOR_WORKSPACE_ROOT": "/workspace/override"},
            )

            self.assertEqual(
                await agent._resolve_workspace_root(environment),
                "/workspace/override",
            )
            self.assertEqual(environment.commands, [])

        asyncio.run(scenario())

    def test_workspace_discovery_rejects_a_relative_override(self) -> None:
        async def scenario() -> None:
            agent = MorphzAgent(
                logs_dir=Path("/tmp"),
                extra_env={"MORPHZ_HARBOR_WORKSPACE_ROOT": "relative/task"},
            )
            with self.assertRaisesRegex(ValueError, "must be an absolute path"):
                await agent._resolve_workspace_root(_SetupEnvironment())

        asyncio.run(scenario())

    def test_retired_terminal_task_package_is_not_selectable(self) -> None:
        lock_path = Path(__file__).parents[1] / "toolchain.lock.json"
        lock = json.loads(lock_path.read_text(encoding="utf-8"))
        self.assertNotIn("harness", lock)
        self.assertEqual(
            set(lock["harness_profiles"]), {"dialectical-practice-v0.1"}
        )
        self.assertFalse(
            Path(__file__).parents[3]
            .joinpath("morphz-evals/harnesses/terminal-task.hns")
            .exists()
        )

    def test_runner_installs_before_binding_the_first_evaluation(self) -> None:
        runner = Path(__file__).parents[1] / "run_morphz_harbor.sh"
        source = runner.read_text(encoding="utf-8")
        install = source.index("harness install /tmp/morphz-harness.hns")
        binding = source.index('harness_args+=("--harness=${MORPHZ_HARNESS_REF')
        send = source.index("cat /tmp/morphz-instruction.md")
        self.assertLess(install, binding)
        self.assertLess(binding, send)

    def test_runner_has_an_explicit_no_harness_control_arm(self) -> None:
        runner = Path(__file__).parents[1] / "run_morphz_harbor.sh"
        source = runner.read_text(encoding="utf-8")
        self.assertIn("harness_mode=${MORPHZ_HARNESS_MODE:-none}", source)
        self.assertIn("none)", source)
        self.assertIn('"${harness_args[@]}"', source)

    def test_cloud_failed_five_mode_is_an_exact_guarded_selection(self) -> None:
        wrapper = Path(__file__).parents[1] / "run_cloud_job.sh"
        source = wrapper.read_text(encoding="utf-8")
        self.assertIn('if [[ "$mode" == "failed-five" ]]', source)
        self.assertNotIn("exec /usr/bin/python3", source)
        failed_five = source.split(
            'if [[ "$mode" == "failed-five" ]]', maxsplit=1
        )[1].split("\nfi", maxsplit=1)[0]
        self.assertIn("--attempts 1", failed_five)
        self.assertIn("--concurrency 5", failed_five)
        self.assertIn("--expect-trials 5", failed_five)
        for task in (
            "dna-assembly",
            "mteb-leaderboard",
            "pypi-server",
            "pytorch-model-recovery",
            "torch-pipeline-parallelism",
        ):
            self.assertEqual(failed_five.count(f"--task {task}"), 1)

    def test_cloud_four_arm_overnight_uses_the_bounded_launcher(self) -> None:
        wrapper = Path(__file__).parents[1] / "run_cloud_job.sh"
        source = wrapper.read_text(encoding="utf-8")
        section = source.split(
            'if [[ "$mode" == "four-arm-overnight" ]]', maxsplit=1
        )[1].split("\nfi", maxsplit=1)[0]
        self.assertIn("benchmarks.harbor.run_four_arm_comparison overnight", section)
        self.assertIn("--concurrency-per-arm 1", section)
        self.assertNotIn("run_benchmark.py", section)

    def test_cloud_native_morphz_comparison_is_one_unharnessed_trial(self) -> None:
        wrapper = Path(__file__).parents[1] / "run_cloud_job.sh"
        source = wrapper.read_text(encoding="utf-8")
        section = source.split(
            'if [[ "$mode" == "compare-raman-morphz" ]]', maxsplit=1
        )[1].split("\nfi", maxsplit=1)[0]
        self.assertEqual(section.count("--task raman-fitting"), 1)
        self.assertIn("--attempts 1", section)
        self.assertIn("--concurrency 1", section)
        self.assertIn("--expect-trials 1", section)
        self.assertIn("--harness-mode none", section)

    def test_setup_uploads_an_explicit_digest_locked_harness(self) -> None:
        async def scenario(root: Path) -> None:
            (root / "logs").mkdir()
            binary = root / "morphz"
            watcher = root / "morphz-harbor-wait"
            harness = root / "terminal-task.hns"
            binary.write_text("binary", encoding="utf-8")
            watcher.write_text("watcher", encoding="utf-8")
            harness.write_text("(candidate terminal task harness)", encoding="utf-8")
            digest = hashlib.sha256(harness.read_bytes()).hexdigest()
            environment = _SetupEnvironment()
            agent = MorphzAgent(
                logs_dir=root / "logs",
                model_name="custom/gpt-5.6-sol",
                extra_env={
                    "MORPHZ_HARBOR_BINARY": str(binary),
                    "MORPHZ_HARBOR_WATCHER": str(watcher),
                    "MORPHZ_HARBOR_HARNESS": str(harness),
                    "MORPHZ_HARNESS_MODE": HARNESS_MODE_BOUND,
                    "MORPHZ_HARNESS_REF": "custom-terminal-task@1.0.0",
                    "MORPHZ_HARNESS_SOURCE_SHA256": digest,
                    "MORPHZ_PROVIDER_BASE_URL": "http://127.0.0.1:8317/v1",
                    "MORPHZ_PROMPT_CACHE_STRATEGY": "explicit-content-boundaries",
                },
            )

            await agent.setup(environment)

            destinations = {destination for _, destination in environment.uploads}
            self.assertIn("/tmp/morphz-harness.hns", destinations)
            self.assertIn("/tmp/run-morphz-harbor.sh", destinations)
            config = (root / "logs" / "morphz-harbor.toml").read_text(
                encoding="utf-8"
            )
            self.assertIn('mode = "full_access"', config)
            self.assertIn(
                "prompt_cache_strategy = 'explicit-content-boundaries'", config
            )
            self.assertEqual(
                environment.commands,
                [
                    "chmod 0755 /tmp/morphz /tmp/morphz-harbor-wait "
                    "/tmp/run-morphz-harbor.sh"
                ],
            )

        with tempfile.TemporaryDirectory() as raw_dir:
            asyncio.run(scenario(Path(raw_dir)))

    def test_setup_rejects_harness_source_drift(self) -> None:
        async def scenario(root: Path) -> None:
            (root / "logs").mkdir()
            binary = root / "morphz"
            watcher = root / "morphz-harbor-wait"
            harness = root / "terminal-task.hns"
            binary.write_text("binary", encoding="utf-8")
            watcher.write_text("watcher", encoding="utf-8")
            harness.write_text("changed", encoding="utf-8")
            agent = MorphzAgent(
                logs_dir=root / "logs",
                model_name="custom/gpt-5.6-sol",
                extra_env={
                    "MORPHZ_HARBOR_BINARY": str(binary),
                    "MORPHZ_HARBOR_WATCHER": str(watcher),
                    "MORPHZ_HARBOR_HARNESS": str(harness),
                    "MORPHZ_HARNESS_MODE": HARNESS_MODE_BOUND,
                    "MORPHZ_HARNESS_REF": "custom-terminal-task@1.0.0",
                    "MORPHZ_HARNESS_SOURCE_SHA256": "0" * 64,
                    "MORPHZ_PROVIDER_BASE_URL": "http://127.0.0.1:8317/v1",
                },
            )

            with self.assertRaisesRegex(ValueError, "digest mismatch"):
                await agent.setup(_SetupEnvironment())

        with tempfile.TemporaryDirectory() as raw_dir:
            asyncio.run(scenario(Path(raw_dir)))

    def test_setup_no_harness_requires_no_package_or_digest(self) -> None:
        async def scenario(root: Path) -> None:
            (root / "logs").mkdir()
            binary = root / "morphz"
            watcher = root / "morphz-harbor-wait"
            binary.write_text("binary", encoding="utf-8")
            watcher.write_text("watcher", encoding="utf-8")
            environment = _SetupEnvironment()
            agent = MorphzAgent(
                skills_dir="/app/barber-shop-site/.agents/skills",
                logs_dir=root / "logs",
                model_name="custom/gpt-5.6-sol",
                extra_env={
                    "MORPHZ_HARBOR_BINARY": str(binary),
                    "MORPHZ_HARBOR_WATCHER": str(watcher),
                    "MORPHZ_PROVIDER_BASE_URL": "http://127.0.0.1:8317/v1",
                },
            )

            await agent.setup(environment)

            destinations = {destination for _, destination in environment.uploads}
            config = tomllib.loads((root / "logs" / "morphz-harbor.toml").read_text())
            self.assertEqual(config["tools"], {
                "profile": "mini",
                "include": ["delegate"],
                "task_skills_dir": "/app/barber-shop-site/.agents/skills",
            })
            self.assertNotIn("/tmp/morphz-harness.hns", destinations)
            self.assertIn("/tmp/run-morphz-harbor.sh", destinations)

        with tempfile.TemporaryDirectory() as raw_dir:
            asyncio.run(scenario(Path(raw_dir)))

    def test_context_db_arm_selects_the_stable_store_without_experiment_gate(self) -> None:
        async def scenario(root: Path) -> None:
            (root / "logs").mkdir()
            binary = root / "morphz"
            watcher = root / "morphz-harbor-wait"
            binary.write_text("binary", encoding="utf-8")
            watcher.write_text("watcher", encoding="utf-8")
            environment = _SetupEnvironment()
            agent = MorphzAgent(
                logs_dir=root / "logs",
                model_name="custom/gpt-5.6-sol",
                extra_env={
                    "MORPHZ_HARBOR_BINARY": str(binary),
                    "MORPHZ_HARBOR_WATCHER": str(watcher),
                    "MORPHZ_PROVIDER_BASE_URL": "http://127.0.0.1:8317/v1",
                    "MORPHZ_CONTEXT_STORE": "contextdb",
                },
            )

            await agent.setup(environment)

            config = (root / "logs" / "morphz-harbor.toml").read_text(
                encoding="utf-8"
            )
            self.assertIn('cognitive_store = \'context_db\'', config)
            self.assertNotIn("[experimental]", config)
            self.assertEqual(len(environment.commands), 1)

        with tempfile.TemporaryDirectory() as raw_dir:
            asyncio.run(scenario(Path(raw_dir)))

    def test_context_db_arm_audits_the_exact_context_authority(self) -> None:
        with tempfile.TemporaryDirectory() as raw_dir:
            root = Path(raw_dir)
            logs = root / "logs"
            logs.mkdir()
            connection = sqlite3.connect(logs / "morphz.db")
            connection.execute(
                "CREATE TABLE contextdb_contexts "
                "(context_id TEXT PRIMARY KEY)"
            )
            connection.execute(
                "INSERT INTO contextdb_contexts(context_id) VALUES (?)",
                ("harbor-context",),
            )
            connection.commit()
            connection.close()
            agent = MorphzAgent(
                logs_dir=logs,
                extra_env={"MORPHZ_CONTEXT_STORE": "contextdb"},
            )

            audit = agent._audit_context_store()

            self.assertEqual(audit["context_db_authority_count"], 1)
            self.assertEqual(audit["context_store"], "contextdb")

    def test_default_arm_uses_contextdb_and_rejects_retired_legacy(self) -> None:
        async def scenario(root: Path) -> None:
            (root / "logs").mkdir()
            binary = root / "morphz"
            watcher = root / "morphz-harbor-wait"
            binary.write_text("binary", encoding="utf-8")
            watcher.write_text("watcher", encoding="utf-8")
            environment = _SetupEnvironment()
            default_agent = MorphzAgent(
                logs_dir=root / "logs",
                model_name="custom/gpt-5.6-sol",
                extra_env={
                    "MORPHZ_HARBOR_BINARY": str(binary),
                    "MORPHZ_HARBOR_WATCHER": str(watcher),
                    "MORPHZ_PROVIDER_BASE_URL": "http://127.0.0.1:8317/v1",
                },
            )
            await default_agent.setup(environment)
            config = (root / "logs" / "morphz-harbor.toml").read_text(encoding="utf-8")
            self.assertIn("cognitive_store = 'context_db'", config)

            retired_agent = MorphzAgent(
                logs_dir=root / "logs",
                model_name="custom/gpt-5.6-sol",
                extra_env={
                    "MORPHZ_HARBOR_BINARY": str(binary),
                    "MORPHZ_HARBOR_WATCHER": str(watcher),
                    "MORPHZ_PROVIDER_BASE_URL": "http://127.0.0.1:8317/v1",
                    "MORPHZ_CONTEXT_STORE": "legacy",
                },
            )
            with self.assertRaisesRegex(ValueError, "retired in Batch 2"):
                await retired_agent.setup(_SetupEnvironment())

        with tempfile.TemporaryDirectory() as raw_dir:
            asyncio.run(scenario(Path(raw_dir)))


if __name__ == "__main__":
    unittest.main()
