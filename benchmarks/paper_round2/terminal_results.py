"""Produce a shareable trial ledger backed by private evidence, without prompts or credentials."""
from pathlib import Path
from statistics import median
import sys

from .ecs_resume import PARENT, PILOTS, REVISION
from .paired_statistics import compare, evidence, RESAMPLES, SEED
from .reconcile_live import fingerprint, read, save
from .round2_costs import aggregate

ARMS = ("morphz", "codex")


def label(n, arm):
    phase = "p0" if n in PILOTS else "p1"
    return f"{phase}-{n:02d}{'s' if n == 15 else ''}-{arm}"


def cohort(rows, ranks):
    # Do not combine scores across binaries. Time, resources and usage include failures.
    ranks = sorted(ranks)
    assert ranks and len(set(ranks)) == len(ranks)
    selected = [rows[n] for n in ranks]
    assert len({r["commit"] for r in selected}) == len({r["phase"] for r in selected}) == 1
    scores = []
    metrics = {}
    for arm in ARMS:
        obs = [r[arm] for r in selected]
        valid = {n: int(t["reward"]) for n, t in zip(ranks, obs)
                 if t["valid"] and t["reward"] in (0, 1) and not t["error"]}
        scores.append(valid)
        cost = aggregate([t["usage"] for t in obs], sum(valid.values()))
        times = [t["elapsed"] for t in obs]
        execution = [t["phases"]["agent_execution"] for t in obs]
        memory = [t["resources"]["sample_sum_peak"] for t in obs if t.get("resources")]
        metrics[arm] = dict(usage=cost, valid=len(valid), elapsed_median_s=median(times),
                            agent_median_s=median(execution) if None not in execution else None,
                            memory_n=len(memory), peak_sample_bytes=max(memory, default=None))
    return dict(commit=selected[0]["commit"], ranks=ranks, metrics=metrics, estimate=compare(*scores))


def build(m, d, *, partial=False, checkpoint=False):
    a = m / "analysis"
    raw = a / "harbor-evidence"
    index = read(raw / "manifest.json")["sha256"]
    ecs = read(a / "ecs.json")
    usage = read(a / "snapshot.json")["ecs"]
    plan = read(d / "paired.lock.json")
    more = read(d / "continuation.lock.json")
    skill = read(d / "skills.lock.json")
    assert fingerprint(d / "paired.lock.json") == ecs["plan"]
    assert fingerprint(d / "continuation.lock.json") == ecs["continuation"]
    for lock in ("skills", "overlap"):
        assert fingerprint(d / f"{lock}.lock.json") == ecs[lock]
    assert fingerprint(a / "pilot.sha256") == plan["sha256"]["pilot.sha256"]
    hashes = {path: sha for sha, path in (s.split(maxsplit=1)
              for s in (a / "pilot.sha256").read_text().splitlines())}
    codex, = [sha for path, sha in hashes.items() if path.endswith("/bin/codex")]
    binaries = {PARENT: hashes["bin/morphz"], REVISION: more["sha256"]["amend/bin/morphz"]}
    verified = evidence(m, ecs)
    before = {}
    for tag, digest in skill["prior"].items():
        t = ecs["trials"][tag]
        assert t["result"] == digest == index[f"trials/{tag}/result.json"]
        assert t["error"] == "ValueError" and not t["launch"] and not t["valid"] and tag not in usage
        assert all(t["phases"][p] is None for p in ("agent_setup", "agent_execution", "verifier"))
        before[tag] = dict(result=digest, error=t["error"], elapsed=t["elapsed"], requests=0)
    jobs = {j["rank"]: j for j in plan["jobs"] if not j["missing"] or j["rank"] == 53}
    assert len(jobs) == 54 and set(PILOTS) <= jobs.keys()
    expected = {label(n, arm) for n in jobs for arm in ARMS}
    actual = {k for k in ecs["trials"] if k.startswith(("p0-", "p1-"))} - before.keys()
    assert actual <= expected and set(verified) <= expected
    if not partial and not checkpoint:
        assert actual == set(verified) == expected
    rows = {}
    for n, job in jobs.items():
        if any(label(n, arm) not in verified for arm in ARMS):
            continue
        rev = PARENT if n in (*PILOTS, 53) else REVISION
        row = dict(task=job["task"], phase="p0" if n in PILOTS else "p1", commit=rev)
        for arm in ARMS:
            tag = label(n, arm)
            t = ecs["trials"][tag]
            check = verified[tag]
            assert check["binary"] and check["meter"], tag
            assert t["wire_count"] == usage[tag]["requests"]
            assert t["skill"] == (skill["skill"] if n == 15 else None)
            prefix = f"trials/{tag}/"
            files = {p[len(prefix):]: h for p, h in index.items() if p.startswith(prefix)}
            assert files["result.json"] == t["result"] and index[f"receipts/{tag}.jsonl"]
            for path, sha in files.items():
                assert fingerprint(raw / prefix / path) == sha
            tests = None
            if "verifier/ctrf.json" in files:
                counts = read(raw / prefix / "verifier/ctrf.json")["results"]["summary"]
                tests = {k: v for k, v in counts.items() if type(v) == int and
                         k in ("passed", "failed", "tests", "pending", "skipped", "other")}
            row[arm] = dict(label=tag, binary_sha256=codex if arm == "codex" else binaries[rev],
                            usage=usage[tag], returned_model_and_effort=check["physical"],
                            tests=tests, files=files, receipt_sha256=index[f"receipts/{tag}.jsonl"],
                            **{k: t.get(k) for k in ("started", "finished", "elapsed", "phases",
                               "agent_rc", "skill", "reward", "valid", "error", "resources", "ctr_overlap")})
        left, right = [ecs["trials"][label(n, k)] for k in ARMS]
        assert left["task_checksum"] and left["task_checksum"] == right["task_checksum"]
        prompt = left["evidence"]["agent/instruction.md"]
        assert prompt and prompt == right["evidence"]["agent/instruction.md"]
        row.update(task_checksum=left["task_checksum"], instruction_sha256=prompt)
        rows[n] = row
    if partial:
        print("Checked complete pairs, including pilots", len(rows))
        return
    if checkpoint:
        # Keep incomplete batches descriptive. Retain all attempts and leave
        # any unscored arm out of a matched contrast.
        assert actual == set(verified) == {label(n, arm) for n in rows for arm in ARMS}
        assert all(verified[k]["physical"] for k in actual)
        assert set(PILOTS) <= rows.keys()
        pending = sorted(jobs.keys() - rows.keys())
        assert len(pending) == 27 and pending[0] == 19
        for n in pending:
            assert all(label(n, arm) not in usage for arm in ARMS)
        save(d / "terminal-pause.json", dict(model=plan["model"], effort=plan["effort"],
             codex=more["same_codex"], as_of=ecs["epoch"], pre_agent=before,
             pending=[dict(rank=n, task=jobs[n]["task"], order=jobs[n]["order"]) for n in pending],
             next_rank=pending[0], tasks=rows))
        return
    recent = jobs.keys() - set(PILOTS) - {53}
    assert len(recent) == 50
    groups = dict(pilot=cohort(rows, PILOTS), initial=cohort(rows, [53]),
                  continuation=cohort(rows, recent), staged=cohort(rows, recent - {61}))
    audit = read(a / "comparison.json")
    for name, key in [("continuation", "cpu_estimate"), ("staged", "cpu_staged_estimate")]:
        if audit[key]:
            assert groups[name]["estimate"] == audit[key]
    save(d / "terminal-results.json", dict(model=plan["model"], effort=plan["effort"],
         codex=more["same_codex"], resamples=RESAMPLES, seed=SEED, pre_agent=before,
         groups=groups, tasks=rows))


if __name__ == "__main__":
    flags=sys.argv[3:]
    assert flags in ([], ["--partial"], ["--checkpoint"])
    build(Path(sys.argv[1]), Path(sys.argv[2]), partial=flags==["--partial"], checkpoint=flags==["--checkpoint"])
