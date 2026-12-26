"""Local checks on the recorded preparation receipts. Never an execution gate."""
import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from .mac_gate import BASE, COMMIT, verify_archive
from .offline import draft


class Preparation(unittest.TestCase):
    def test_balanced_disabled_plan(self):
        lock = json.loads((BASE / "p0.preparation.lock.json").read_text())
        self.assertIs(lock["execution_enabled"], False)
        self.assertEqual(lock["runtime"]["commit"], COMMIT)
        self.assertEqual(lock["original_offline_draft_sha256"],
                         hashlib.sha256((BASE / "p0.draft.lock.json").read_bytes()).hexdigest())
        tb = lock["terminal_bench"]
        self.assertEqual(tb["release"], draft()["terminal_bench"]["release"])
        self.assertEqual(tb["cpu_registry_id"], "terminal-bench/terminal-bench-cpu-only@4.1.0")
        self.assertEqual(tb["cpu_full_package_matches"], sum(tb["first_arm_counts"].values()))
        self.assertEqual(sum(tb["cpu_groups_exclusive"].values()), 63)
        self.assertEqual(tb["cpu_full_package_matches"] + tb["additional_h100"], 66)
        self.assertEqual(tb["attempts_started"], 0)
        self.assertEqual(tb["order_seed"], draft()["pairing_proposal"]["order_seed"])
        self.assertEqual(lock["node"]["phase"], "PREP_ONLY")
        self.assertEqual(lock["state_bench"]["training_prefixes"][-1],
                         lock["state_bench"]["per_domain"]["train"])
        self.assertIsNone(lock["model_evaluation"]["remaining_quota"])

    def test_closed_files_change_or_missing_checksum_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            gate = Path(tmp) / "gate"
            raw = gate / "run"
            raw.mkdir(parents=True)
            (raw / "summary.json").write_bytes(b"{}")
            with self.assertRaises(ValueError):
                verify_archive(gate)
            (raw / "checksums.sha256").write_bytes((gate.parent / "gate.closed.sha256").read_bytes())
            self.assertEqual(verify_archive(gate), 1)
            (raw / "summary.json").write_bytes(b"changed")
            with self.assertRaises(ValueError):
                verify_archive(gate)

    def test_omitted_file_blocks_acceptance(self):
        with tempfile.TemporaryDirectory() as tmp:
            gate = Path(tmp) / "gate"
            raw = gate / "run"
            raw.mkdir(parents=True)
            (raw / "checksums.sha256").write_text("")
            (raw / "db-wal").write_bytes(b"unexpected")
            with self.assertRaises(ValueError):
                verify_archive(gate)
