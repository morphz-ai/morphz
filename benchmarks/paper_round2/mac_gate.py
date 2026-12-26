"""Build the agreed source archive and run only ME-06's two model-free checks."""

import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import tempfile
from pathlib import Path


COMMIT = "7c79238be3d3bd5675d449345518d78a66ddd9ef"
CANDIDATE = "b613e38c2a366233dda5a47799e9e2d91f0c15db"
LOCKS = {COMMIT: "p0.preparation.lock.json", CANDIDATE: "mac.b613e38c2.lock.json"}
BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[1]
GATES = {
    "fake-adapter-gate": ("all_contracts_passed", "raw_artifact_replay_passed"),
    "no-model-gate": ("phase_a_passed", "fixture_hashes_unique"),
}


def verify_archive(path):
    """Require an exact receipt after the process closes the SQLite store."""
    root, = path.iterdir()
    hashes = root / "checksums.sha256"
    stable = {}
    for p in sorted(root.rglob("*")):
        if p.is_symlink():
            raise ValueError("unexpected symlink in isolated gate output")
        if p.is_file() and p != hashes:
            with p.open("rb") as f:
                stable[str(p.relative_to(root))] = hashlib.file_digest(f, "sha256").hexdigest()
    lines = "".join(f"{h}  {key}\n" for key, h in stable.items())
    (path.parent / (path.name + ".closed.sha256")).write_text(lines)
    if not hashes.exists() or hashes.read_text() != lines:
        raise ValueError(f"gate checksums do not match closed files: {path.name}")
    return len(stable)


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--frozen", choices=LOCKS, required=True)
    commit = parser.parse_args().frozen
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        raise SystemExit("Expected an Apple Silicon Mac")
    if shutil.disk_usage(BASE).free < 8 * 1024**3:
        raise SystemExit("Less than 8 GiB left for an isolated Cargo build")
    os.umask(0o077)
    results = BASE / "results"
    results.mkdir(exist_ok=True)
    if results.is_symlink():
        raise SystemExit("Unexpected result directory")
    lock = json.loads((BASE / LOCKS[commit]).read_text())
    if lock["execution_enabled"] is not False or commit != lock["runtime"]["commit"]:
        raise SystemExit("expected the model-free lock and exact commit")
    if commit == CANDIDATE and hashlib.sha256((BASE / LOCKS[COMMIT]).read_bytes()).hexdigest() != lock["parent_preparation_sha256"]:
        raise SystemExit("preparation record drift")
    output = Path(tempfile.mkdtemp(dir=results, prefix="mac-me06-" + commit[:12] + "-"))
    print(output, flush=True)
    git = ["git", "--no-replace-objects", "-C", str(ROOT)]
    tree = subprocess.check_output([*git, "rev-parse", commit + "^{tree}"], text=True).strip()
    report = dict(commit=commit, tree=tree, platform=platform.platform(), arch=platform.machine(),
                  release=True, paper_result=False, gates={})
    with tempfile.TemporaryDirectory(prefix="morphz-paper-r2-") as tmp:
        work = Path(tmp)
        src = work / "src"
        src.mkdir()
        with subprocess.Popen([*git, "archive", commit], stdout=subprocess.PIPE) as arc:
            subprocess.run(["tar", "-xf", "-", "-C", src], stdin=arc.stdout, check=True)
            if arc.wait():
                raise RuntimeError("incomplete git archive")
        report["cargo_lock_sha256"] = hashlib.sha256((src / "Cargo.lock").read_bytes()).hexdigest()
        if tree != lock["runtime"]["tree"] or report["cargo_lock_sha256"] != lock["runtime"]["cargo_lock_sha256"]:
            raise RuntimeError("source tree or dependency drift")
        env = {k: os.environ[k] for k in ("PATH", "HOME", "CARGO_HOME", "RUSTUP_HOME") if k in os.environ}
        env.update(MORPHZ_BUILD_GIT_COMMIT=commit, CARGO_NET_OFFLINE="true",
                   CARGO_TARGET_DIR=str(work / "target"), TMPDIR=tmp)
        report["rustc"] = subprocess.check_output(["rustc", "-V"], env=env, cwd=src, text=True).strip()
        if not report["rustc"].startswith("rustc 1.97.1 "):
            raise RuntimeError(report["rustc"])
        binary = "me06_long_horizon_eval"
        cmd = ["cargo", "build", "--frozen", "--release", "--jobs", "5",
               "-p", "morphz-evals", "--bin", binary]
        if commit == CANDIDATE:
            cmd.extend(["-p", "morphz", "--bin", "morphz"])
        report["build"] = cmd
        with (output / "build.log").open("x") as log:
            subprocess.run(cmd, env=env, cwd=src, stdout=log, stderr=subprocess.STDOUT, check=True)
        exe = work / "target" / "release" / binary
        if commit == CANDIDATE:
            runtime = output / "morphz"
            shutil.copy2(exe.with_name("morphz"), runtime)
            with runtime.open("rb") as f:
                report["runtime_binary_sha256"] = hashlib.file_digest(f, "sha256").hexdigest()
        with exe.open("rb") as f:
            report["eval_binary_sha256"] = hashlib.file_digest(f, "sha256").hexdigest()
        home = work / "home"
        home.mkdir()
        # Keep the detached runner for diagnosis if a gate fails during archival.
        detached = output / binary
        shutil.copy2(exe, detached)
        (output / "build.json").write_text(json.dumps(report, indent=2) + "\n")
        for gate, fields in GATES.items():
            raw = output / (gate + ".json")
            with raw.open("x") as out, (output / (gate + ".log")).open("x") as log:
                proc = subprocess.run([detached, gate, output / gate], cwd=home, stdout=out, stderr=log,
                                      env={"PATH": "/usr/bin:/bin", "HOME": str(home), "TMPDIR": tmp},
                                      timeout=180)
            files = verify_archive(output / gate)
            proc.check_returncode()
            data = json.loads(raw.read_text())
            if data != json.loads((Path(data["output_root"]) / "summary.json").read_text()):
                raise RuntimeError(f"summary differs from stdout: {gate}")
            if (data["real_model_called"] is not False or data["ready_for_real_model_smoke"] is not False
                    or not all(data[k] is True for k in fields) or data["fixture_count"] != 3):
                raise RuntimeError(f"check gate receipt {raw}")
            if gate == "fake-adapter-gate" and (len(data["runs"]) != 6 or data["include_in_paper_statistics"]):
                raise RuntimeError("invalid replay coverage")
            if gate == "no-model-gate" and (data["events_per_fixture"] != 120
                    or data["planner"]["checkpoint_count_per_fixture"] != 12):
                raise RuntimeError("unexpected fixture shape")
            report["gates"][gate] = {k: data[k] for k in (*fields, "fixture_count", "real_model_called")}
            report["gates"][gate]["verified_files"] = files
        if len({d["fixture_count"] for d in report["gates"].values()}) != 1:
            raise RuntimeError("fixture counts differ")
        receipt = json.dumps(report, ensure_ascii=False, indent=2)
        (output / "receipt.json").write_text(receipt + "\n")
        if commit != CANDIDATE:
            detached.unlink()
        print(receipt)


if __name__ == "__main__":
    run()
