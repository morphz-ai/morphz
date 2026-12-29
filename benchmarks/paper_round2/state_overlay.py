"""Apply only to a disposable tree of the pinned evaluation adapters. Do not edit Runtime."""
from pathlib import Path
import json
import hashlib
import difflib
import sys

def adapt(root, out):
    v = Path("benchmarks/state_bench/v2")
    patches = []
    for name in ["morphz_train_snapshots", "letta_train_snapshots", "me07_responses", "updated_evaluator",
                 "run_public_systems_formal", "public_agent_systems", "mem0_reference"]:
        rel = v/(name+".py")
        orig = (root/"state"/rel).read_text()
        s = (orig.replace("gpt-5.6-sol","gpt-6.3-astra").replace('"max"', '"high"')
             .replace("reasoning=max", "reasoning=high").replace("reasoning_max", "reasoning_high")
             .replace("sol_max", "astra_high").replace("Sol/max","Astra/high").replace("GPT-5.6","GPT-6.3"))
        if name in ("letta_train_snapshots", "public_agent_systems"):
            s = s.replace('"context_window": 256_000', '"context_window": 262_144')
        if name in ("morphz_train_snapshots", "letta_train_snapshots"):
            if name == "letta_train_snapshots":
                s = s.replace("import argparse\n", "import argparse\nimport hashlib\n")
            s = s.replace('    if len(files) != 100:', '''    order_path = Path(os.environ["ME07_ORDER"])
    if hashlib.sha256(order_path.read_bytes()).hexdigest() != "2630caa39e2b4fa348744377c78281629b40794749fd9a902e8d0fed0f4d41ba":
        raise RuntimeError("order differs from P0")
    manifest = json.loads(order_path.read_bytes())["domains"][args.domain]
    ordered = [input_root.parent.parent / row["path"] for row in manifest]
    if sorted(ordered) != files:
        raise RuntimeError("trajectory set mismatch")
    for path, row in zip(ordered, manifest):
        data = path.read_bytes()
        if hashlib.sha1(b"blob %d\\x00" % len(data) + data).hexdigest() != row["git_blob"]:
            raise RuntimeError(path.name)
    files = ordered
    if len(files) != 100:''')
        if name == "morphz_train_snapshots":
            s = s.replace("            for index, path in enumerate(files, start=1):",'''            def freeze(count):
                target = snapshot_dir / str(count) / database.name
                target.parent.mkdir(exist_ok=True)
                if target.exists():
                    raise FileExistsError(target)
                _backup_database(database, target)
                with sqlite3.connect(target) as check:
                    assert check.execute("PRAGMA quick_check").fetchone() == ("ok",)
                print("freeze", count, _sha256(target), flush=True)
            freeze(0)
            for index, path in enumerate(files, start=1):''')
            s = s.replace("                previous_commits = commits",'''                with (artifact_dir/"progress.jsonl").open("a") as ledger:
                    ledger.write(json.dumps(episodes[-1])+"\\n")
                if index in (10, 30, 100):
                    freeze(index)
                print(index, transaction_committed, usage, flush=True)
                previous_commits = commits''')
            begin = s.index("def _sqlite_state(")
            end = s.index("def _backup_database(", begin)
            s = s[:begin] + """def _sqlite_state(database: Path, context_id: str) -> dict[str, Any]:
    with sqlite3.connect(database) as connection:
        head = connection.execute(
            'SELECT revision, state_hash, head_event_id FROM contextdb_runtime_heads WHERE context_id=?',
            (context_id,)).fetchone()
        root = connection.execute(
            'SELECT c.revision, c.root_hash, n.subtree_hash FROM contextdb_contexts c JOIN contextdb_nodes n '
            'ON c.context_id=n.context_id AND c.root_node_id=n.node_id WHERE c.context_id=?',
            (context_id,)).fetchone()
        commits = connection.execute(
            "SELECT count(*) FROM events WHERE topic='chat/context_tx_committed' AND context_id=?",
            (context_id,)).fetchone()[0]
        if not head or not root or not head[1] or not root[1] or root[1]!=root[2]:
            raise RuntimeError("missing or inconsistent ContextDB projection")
        return dict(head_revision=head[0], head_hash=head[1], head_event_id=head[2],
                    context_tx_commits=commits, root_revision=root[0], root_hash=root[1])


""" + s[end:]
        if name == "run_public_systems_formal":
            s = s.replace("QUEUE_SEED = 20_260_826", "QUEUE_SEED = 20_261_226")
            s = s.replace('"official_score_eligible": successful_scoring and integrity_passed,',
                          '"official_score_eligible": False, "matched_custom_score": successful_scoring and integrity_passed,')
        if name == "public_agent_systems":
            s = s.replace("from letta_client import Letta", "").replace("        self._letta = Letta(", "        from letta_client import Letta\n        self._letta = Letta(")
            if 'from letta_client import Letta' not in s:
                s = s.replace('        self._client = Letta(', '        from letta_client import Letta\n        self._client = Letta(')
        if name == "mem0_reference":
            s = s.replace('from mem0 import Memory', '').replace('    memory = Memory.', '    from mem0 import Memory\n    memory = Memory.')
        (root/"src"/rel).write_text(s)
        patches.extend(difflib.unified_diff(orig.splitlines(True), s.splitlines(True),
                        fromfile="a/"+str(rel), tofile="b/"+str(rel)))
    out.write_text(''.join(patches))

if __name__ == "__main__":
    adapt(Path(sys.argv[1]),Path(sys.argv[2]))
