#!/usr/bin/env python3
"""Exercise the two executables from the same archive against an isolated old-format database."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runtime", type=Path)
    parser.add_argument("migrator", type=Path)
    args = parser.parse_args()
    runtime, migrator = (str(p.resolve(strict=True)) for p in (args.runtime, args.migrator))
    with tempfile.TemporaryDirectory(prefix="morphz-batch2-release-") as directory:
        root = Path(directory)
        config = root / "runtime.toml"
        config.write_text("", encoding="utf-8")
        db_path = root / "runtime.db"
        env = {k: v for k, v in os.environ.items() if not k.startswith("MORPHZ_")}
        env.update(HOME=str(root), USERPROFILE=str(root), MORPHZ_HOME=str(root / "home"),
                   MORPHZ_STORAGE_SQLITE_PATH=str(db_path))

        def run(*argv, succeeds=True):
            result = subprocess.run(argv, env=env, cwd=root, capture_output=True, text=True, timeout=60)
            assert (result.returncode == 0) == succeeds, (argv, result.stdout, result.stderr)
            return result

        status = (runtime, "--config-file", str(config), "--format", "json", "context", "status", "context-default")
        run(*status)
        # Turn the bootstrap database into the historical, unfenced legacy layout.
        # Its empty Mind and hash are from a real pre-cutover bootstrap, not a
        # ContextDB copy, so the converter must actually create a new AST.
        with closing(sqlite3.connect(db_path)) as db:
            db.executescript("""
                DROP TABLE contextdb_receipts;
                DROP TABLE contextdb_nodes;
                DROP TABLE contextdb_runtime_heads;
                DROP TABLE contextdb_contexts;
                CREATE TABLE cognitive_store_control
                    (singleton INTEGER PRIMARY KEY, active_store TEXT NOT NULL, updated_at TEXT NOT NULL);
                INSERT INTO cognitive_store_control VALUES (1, 'legacy', '2026-01-01T00:00:00Z');
                CREATE TABLE mind_projections
                    (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json TEXT NOT NULL,
                     state_hash TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE context_heads
                    (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, projection_hash TEXT NOT NULL,
                     head_event_id TEXT, updated_at TEXT NOT NULL);
            """)
            historical = {
                "version": 0, "frames": [], "relations": [], "retired": [],
                "retiring": {}, "protected": [], "checkpoints": [],
            }
            hash_value = "b21ee6c2b53b3f097bc1e18c0550e5c8a569255b9d2a4dc0c69fddce6d21f968"
            db.execute("INSERT INTO mind_projections VALUES ('context-default', 0, ?, ?, '2026-01-01T00:00:00Z')",
                       (json.dumps(historical), hash_value))
            db.commit()

        failure = run(migrator, "--sqlite", str(db_path), succeeds=False)
        assert "no context_heads row" in failure.stderr, failure.stderr
        with closing(sqlite3.connect(db_path)) as db:
            assert db.execute("SELECT COUNT(*) FROM mind_projections").fetchone() == (1,)
            assert not db.execute("SELECT 1 FROM sqlite_master WHERE name='contextdb_nodes'").fetchone()
            db.execute("INSERT INTO context_heads VALUES ('context-default', 0, ?, NULL, '2026-01-01T00:00:00Z')", (hash_value,))
            db.commit()

        report = json.loads(run(migrator, "--sqlite", str(db_path)).stdout)
        assert report["migrated_contexts"] == 1 and report["final_fence_version"] == 2, report
        with closing(sqlite3.connect(db_path)) as db:
            assert db.execute("SELECT revision, head_event_id FROM contextdb_runtime_heads WHERE context_id='context-default'").fetchone() == (0, None)
            assert db.execute("SELECT min_writer_version FROM morphz_session_io_guard").fetchone() == (2,)
            assert not db.execute("SELECT 1 FROM sqlite_master WHERE name IN ('context_heads','mind_projections','cognitive_store_control')").fetchone()
        run(*status)
        print("PASS: packaged converter retained an inconsistent legacy database, then converted and sealed the repaired database; packaged Runtime reopened it")


if __name__ == "__main__":
    main()
