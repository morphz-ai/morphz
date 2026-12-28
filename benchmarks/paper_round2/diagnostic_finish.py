"""Output an allowlisted receipt for one finished diagnostic trial on the ECS node."""
from pathlib import Path
import json
import sys

from .diagnostic_export import trial
from .ecs_export import read, sha


def finish(n):
    if n not in (11, 18, 13, 17):
        raise ValueError("trial outside diagnostic scope")
    tag = f"d-{n}-morphz"
    trials = terminal(tag)
    if trials["sha256"]["receipts"]:
        try:
            trials["events"] = trial(n)
        except (ValueError, KeyError, IndexError, TypeError) as err:
            trials["partial_events"] = type(err).__name__
    return trials


def terminal(tag):
    """Read one named trial. The caller must first check membership in its locked plan."""
    root = Path("trials") / tag
    result = read(root/"result.json")
    if not result or result.get("trial_name") != tag:
        raise ValueError("no matching terminal receipt")
    launch = read(root/"agent/launch-check.json")
    report = read(root/"verifier/ctrf.json").get("results") or {}
    verifier = result.get("verifier_result") or {}
    fields = ["result.json", "agent/launch-check.json", "agent/exit.json", "agent/r2.toml",
              "agent/instruction.md", "verifier/ctrf.json", "verifier/test-stdout.txt", "verifier/reward.txt"]
    paths = {k: sha(root/k) for k in fields}
    paths["receipts"] = sha(Path("receipts")/(tag+".jsonl"))
    trials = {k: result.get(k) for k in ("trial_name","task_checksum","reward_valid","started_at","finished_at")}
    trials.update(reward=(verifier.get("rewards") or {}).get("reward"),
                  error=(result.get("exception_info") or {}).get("exception_type"),
                  sha256=paths, version=launch.get("version", "").strip(),
                  setup_rc=launch.get("rc"), agent_rc=read(root/"agent/exit.json").get("rc"),
                  timings={k: {s:(result.get(k) or {}).get(s) for s in ("started_at","finished_at")}
                           for k in ("environment_setup","agent_setup","agent_execution","verifier")})
    trials["tests"] = {key:(report.get("summary") or {}).get(key)
                       for key in ("passed","failed","tests","skipped","pending","other")}
    trials["subscores"] = [item.get("status") for item in report.get("tests", [])]
    trials["tokens"] = {k:(result.get("agent_result") or {}).get(k)
                        for k in ("n_input_tokens","n_cache_tokens","n_output_tokens")}
    if paths["receipts"]:
        with (Path("receipts")/(tag+".jsonl")).open() as src:
            receipts = sorted(map(json.loads, src),key=lambda r:r["t"])
        trials["receipts"] = []
        for row in receipts:
            u = row.get("usage") or {}
            attr = u.get("attribution") or {}
            tools = (attr.get("request_fields") or {}).get("tools") or {}
            trials["receipts"].append(dict(sha=row["sha"], t=row["t"], status=row.get("status"),
                  model=row.get("returned"), effort=row.get("effort"),
                  input=u.get("input_tokens"), cached=(u.get("input_tokens_details") or {}).get("cached_tokens"),
                  output=u.get("output_tokens"), reasoning=(u.get("output_tokens_details") or {}).get("reasoning_tokens"),
                  tool_input=tools.get("input_tokens"), tool_count=len(row["tools"]),
                  health_probe=bool(row.get("health_probe"))))
    return trials


if __name__ == "__main__":
    print(json.dumps(finish(int(sys.argv[1])), separators=(",",":")))
