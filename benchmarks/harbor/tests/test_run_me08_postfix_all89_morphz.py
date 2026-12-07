import unittest
from unittest.mock import patch

from benchmarks.harbor import run_me08_postfix_all89_morphz as runner


class PostfixAll89MorphzTest(unittest.TestCase):
    def test_task_union_is_exactly_89_unique_tasks(self) -> None:
        tasks = runner.validate_archive()["tasks"]
        self.assertEqual(len(tasks), 89)
        self.assertEqual(len(set(tasks)), 89)

    def test_morphz_arm_is_frozen_to_concurrency_eight(self) -> None:
        archive = runner.validate_archive()
        command = archive["commands"]["morphz-native"]
        for flag, value in (("--concurrency", "8"), ("--expect-trials", "89"), ("--harness-mode", "none")):
            self.assertEqual(command[command.index(flag) + 1], value)

    def test_only_morphz_is_run_with_maximum_eight_trials(self) -> None:
        archive = runner.validate_archive()
        self.assertEqual(archive["maximum_simultaneous_trials"], 8)
        self.assertEqual(archive["run_arms"], ["morphz-native"])

    def test_wrong_lock_bytes_are_rejected(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "does not match.*SHA-256"):
            runner._frozen_input("benchmarks/harbor/toolchain.lock.json", "0" * 64)

    def test_retired_full_launch_stops_before_reading_repo_or_running_tools(self) -> None:
        with (
            patch("sys.argv", ["me08", "full"]),
            patch.object(runner, "validate_archive") as validate,
            patch.object(runner.argparse.ArgumentParser, "error", side_effect=ValueError(runner.REPLAY_HELP)) as error,
            self.assertRaisesRegex(ValueError, runner.REPLAY_COMMIT),
        ):
            runner.main()
        validate.assert_not_called()
        error.assert_called_once_with(runner.REPLAY_HELP)


if __name__ == "__main__":
    unittest.main()
