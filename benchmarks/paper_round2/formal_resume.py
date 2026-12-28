"""Reconcile the unstarted formal pairs against the immutable pause and both meters."""
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path
import sys

from .paired_statistics import compare
from .reconcile_live import fingerprint, lines, read, save
from .trace_costs import usage, fixed_hits


ARMS = ("morphz","codex")
RELEASE = "b293de2176c2eef68254dbe439aee8ef8bf1037a"
MEDIA = "a2601b371972049f9b80fb9cc9749040445d95d1"
MEDIA_BINARY = "617ef150c9f79738124bbcb10117aae784e6b18a6f5399e417c6a1afc5035c2d"
WAITER = "4704817ef81419fe952a155b49f2fa55ede0a342"
OLD_WAIT = "915d6de36478f936995eb7fe5e0573406e3736573929b3de5506f89cd7161a73"
NEW_WAIT = "8117ebaa83438eb67bf9663a1cc609ad36e6419af8b842e18e6f9adef9e19a00"
BACKGROUND = "edce094f98fced8d0b54d0bf8d1b926a79de4c66"
BINARIES = dict(morphz="1bc76108e026f2e7a31b6dfea978710e747d68f07336f5ec8759fb5b5b3bb93a",
                codex="046cfe6da4cb02263537141873d63f8a7b457062aabc4a47d99a08c37ccec51b")


def by_trial(path):
    result=defaultdict(list)
    for row in lines(path):
        result[row["trial"]].append(row)
    return result


def account(rows):
    """An incomplete group has a known subtotal, never an imputed total."""
    known=[r for r in rows if all(type(r.get(k)) is int for k in ("input","cached","output"))]
    assert all(0<=r["cached"]<=r["input"] and r["output"]>=0 for r in known)
    subtotal=usage(known)
    missing=len(rows)-len(known)
    return dict(requests=len(rows),unknown=missing,known=subtotal,
                weighted=None if missing else subtotal["weighted"],
                hit=None if missing or not subtotal["input"] else subtotal["cached"]/subtotal["input"])


def reconcile(records,wire,shapes,plan,arm):
    starts=[r for r in wire if r["phase"]=="start"]
    ended={r["request"]:r for r in wire if r["phase"]=="end"}
    assert len(wire)==2*len(starts)==2*len(ended)
    assert set(ended)=={s["request"] for s in starts}
    assert all("native18" not in r and "runtime_digest" not in r for r in wire)
    registered=Counter((s["digest"],bool(s.get("health_probe"))) for s in starts)
    forwarded,probes,local=[],[],[]
    for r in records:
        key=(r["sha"],r["health_probe"])
        if not registered[key]:
            assert r["input"] is None and r["output"] is None
            local.append(r["status"])
            continue
        registered[key]-=1
        s=starts[len(forwarded)+len(probes)]
        w=ended[s["request"]]
        control=bool(s.get("health_probe"))
        assert r["sha"]==s["digest"]==w["digest"]
        assert r["health_probe"]==control==bool(w.get("health_probe"))
        assert s["requested"]==plan["model"]
        if control:
            assert arm=="morphz" and r["sha"]==plan["probe_fingerprint"] and r["tool_count"]==0
            assert r["effort"] is None and s["requested_effort"] is None
        else:
            assert r["effort"]==s["requested_effort"]==plan["effort"]
        values=("input","cached","output","reasoning")
        match=all(r[k]==w.get(k) for k in values) and r["status"]==w.get("http")
        if match and r["input"] is not None:
            assert r["model"]==w.get("model")==plan["model"]
            if not control:
                assert w.get("effort")==plan["effort"]
        (probes if control else forwarded).append(dict(w,matched=match))
    assert not +registered
    assert [r["digest"] for r in forwarded]==[s["digest"] for s in shapes]
    if arm=="morphz":
        assert all(s["expected_profile"] and s["tool_count"]==11 for s in shapes)
    return forwarded,probes,local


def analyze(e,wire,shapes,plan,job,arm,*,background_binary=None):
    n=job["rank"]
    assert e["trial_name"]==f"{plan['labels']}-{n:02d}-{arm}" and e["rank"]==n
    assert e["source_instruction"]==job["instruction"]
    revision=plan["commit"] if arm=="morphz" else plan["historical_codex"]
    if revision==BACKGROUND:
        assert arm=="morphz" and background_binary and len(background_binary)==64
    else:
        assert not background_binary and (arm=="codex" or revision in (MEDIA,RELEASE))
    verified=e["setup_rc"]==0 and revision in e["version"]
    regular,probes,local=reconcile(e.get("receipts",[]),wire,shapes,plan,arm)
    combined=regular+probes
    totals=account(combined)
    if not totals["unknown"] and combined and all(r["matched"] for r in combined):
        for k,field in (("input","n_input_tokens"),("cached","n_cache_tokens"),("output","n_output_tokens")):
            if e["tokens"][field] is not None:
                assert totals["known"][k]==e["tokens"][field]
    native=Counter()
    for shape in shapes:
        present={item[2] for item in shape["items"]}
        native["pairs"]+=int({"function_call","function_call_output"}<=present)
        native["encrypted"]+=int(shape["native_encrypted"]>0)
        native["retained"]+=int(shape["full_previous"] is True)
    statuses=e["subscores"]
    tests=e["tests"]
    if e.get("reward_file") is not None and e["reward_valid"]:
        assert e["reward_file"]==e["reward"]
    if tests.get("tests") is not None:
        assert tests["tests"]==len(statuses) and tests["passed"]==statuses.count("passed")
    elapsed=(datetime.fromisoformat(e["finished_at"])-datetime.fromisoformat(e["started_at"])).total_seconds()
    return dict(label=e["trial_name"],score=e["reward"],valid=e["reward_valid"],
        revision=revision,variant=plan["variant"],
        binary_sha256=background_binary or (MEDIA_BINARY if revision==MEDIA else BINARIES[arm]),
        error=e["error"],agent_rc=e["agent_rc"],binary_verified=verified,tests=tests,subscores=statuses,
        traces=e.get("traces"),reward_file=e.get("reward_file"),
        start=e["started_at"],end=e["finished_at"],elapsed=round(elapsed,3),timings=e["timings"],
        usage=account(regular),ex_first=account(regular[1:]),probes=account(probes),all_usage=totals,
        first=account(regular[:1]),relay_only_statuses=local,unmatched=sum(not r["matched"] for r in combined),
        noncompleted=sum(r.get("status")!="completed" for r in regular),
        events=e.get("events"),partial_events=e.get("partial_events"),native=dict(native),
        provider=e.get("continuation"),files=e["sha256"],
        constant_hits=list(fixed_hits(regular,5)) if not account(regular)["unknown"] else None)


def overlays(root,plan):
    choices={}
    failures=[]
    for directory,ranks,arms,version in (
            ("portable",[45,52],list(ARMS),RELEASE),
            ("media-next",[21,41,46,47,49,51,54],["morphz"],MEDIA)):
        sibling=root/directory
        if not (sibling/"frozen.json").exists():
            continue
        variant=read(sibling/"frozen.json")
        assert variant["parent_lock"]==fingerprint(root/"frozen.json")
        for k in ("paired_lock","model","window","effort","prewarm","transport","labels","historical_codex","probe_fingerprint"):
            assert variant[k]==plan[k]
        assert variant["jobs"]==[j for j in plan["jobs"] if j["rank"] in ranks]
        assert variant["commit"]==version and variant["ranks"]==ranks and variant["live_arms"]==arms
        checks={name:digest for digest,name in (row.split() for row in (sibling/"formal.sha256").read_text().splitlines())}
        for key in ("frozen.json","formal_agent.py","trial.sh"):
            assert checks[key]==fingerprint(sibling/key)
        if directory=="portable":
            for a in arms:
                assert checks["portable/"+a]==variant["staged"][a]==BINARIES[a]
            failed=read(sibling/"pre-agent-52.json")
            assert failed["sha256"]["result.json"]==variant["pre_agent_52"]
            assert failed["setup_rc"]==1 and failed["agent_rc"] is None and not failed.get("receipts")
            failures.append(dict(label=failed["trial_name"],error=failed["error"],
                                 result_sha256=variant["pre_agent_52"],requests=0))
        else:
            assert variant["build_plan"]==fingerprint(root/"mediafix/frozen.json")
            assert variant["previous_commit"]==RELEASE
            assert (sibling/"bin.sha256").read_text().splitlines()[0].split()==[MEDIA_BINARY,"bin/morphz"]
            assert version in (sibling/"version.txt").read_text()
            if (sibling/"pre-agent-47.json").exists():
                initial=read(sibling/"pre-agent-47.json")
                assert initial["trial_name"]=="p1-47-morphz" and not initial.get("receipts")
                assert initial["setup_rc"] is None and initial["agent_rc"] is None
                failures.append(dict(label=initial["trial_name"],error=initial["error"],
                                     result_sha256=initial["sha256"]["result.json"],requests=0))
        for n in ranks:
            for a in arms:
                assert (n,a) not in choices
                choices[n,a]=variant
    return choices,failures


def summary(root,docs):
    plan=read(root/"frozen.json")
    frozen=docs/"terminal-pause.json"
    assert plan["labels"]=="p1" and plan["commit"]==RELEASE and plan["initial_resume_sha256"]==fingerprint(frozen)
    assert plan["paired_lock"]==fingerprint(docs/"paired.lock.json")
    assert not plan["prewarm"] and plan["transport"]=="unmodified"
    previous=read(frozen)
    assert all(r["codex"]["binary_sha256"]==BINARIES["codex"] for r in previous["tasks"].values())
    jobs=plan["jobs"]
    assert [{k:j[k] for k in ("rank","task","order")} for j in jobs]==previous["pending"]
    assert len(jobs)==len(set(plan["ranks"]))==27
    wire,shapes=(by_trial(root/f) for f in ("wire.jsonl","messages.jsonl"))
    choices,failures=overlays(root,plan)
    blocked = root / "mcp/pre-agent-51.json"
    if blocked.is_file():
        original = read(blocked)
        assert original["trial_name"] == "p1-51-morphz" and original["error"] == "ValueError"
        assert not original.get("receipts") and original["setup_rc"] is None and original["agent_rc"] is None
        assert original["sha256"]["result.json"] == "3f8c1c97f9b8ea164e567850dbbbcdb0c5712926bb96fc476e6243be4bad34c2"
        failures.append(dict(label=original["trial_name"], error=original["error"],
                             result_sha256=original["sha256"]["result.json"], requests=0))
    tasks={}
    for j in jobs:
        n=j["rank"]
        assert str(n) not in previous["tasks"]
        group=dict(task=j["task"],order=j["order"],reserve=j["reserve"],package=j["package"])
        for arm in ARMS:
            label=f"p1-{n:02d}-{arm}"
            path=root/"evidence"/(label+".json")
            if path.is_file():
                group[arm]=analyze(read(path),wire[label],shapes[label],choices.get((n,arm),plan),j,arm)
                group[arm]["evidence_sha256"]=fingerprint(path)
        if all(a in group for a in ARMS):
            x,y=(group[a.lower()] for a in j["order"])
            assert datetime.fromisoformat(x["end"])<=datetime.fromisoformat(y["start"])
            if x["binary_verified"] and y["binary_verified"]:
                assert x["files"]["agent/instruction.md"]==y["files"]["agent/instruction.md"]
        tasks[n]=group
    scores=[{n:int(g[a]["score"]) for n,g in tasks.items() if a in g and g[a]["valid"]
             and not g[a]["error"] and g[a]["score"] in (0,1)} for a in ARMS]
    return dict(commit=RELEASE,binaries=BINARIES,plan=fingerprint(root/"frozen.json"),
                previous=plan["initial_resume_sha256"],tasks=tasks,stats=compare(*scores),pre_agent=failures,
                completed=sum(a in g for g in tasks.values() for a in ARMS))


def media_recovery(root):
    """Reuse the original controls. Never replace or reclassify the interrupted observations."""
    base=read(root/"ledger.json")
    repair=root/"mediafix"
    plan=read(repair/"frozen.json")
    lock=read(repair/"release.lock.json")
    assert plan["previous_plan"]==base["plan"]==fingerprint(root/"frozen.json")
    assert plan["previous_commit"]==base["commit"]==RELEASE
    assert plan["commit"]==MEDIA and lock["bin"]["bin/morphz"]==MEDIA_BINARY
    assert lock["commit"]==plan["commit"] and lock["drivers"]["frozen.json"]==fingerprint(repair/"frozen.json")
    assert plan["ranks"]==[24,38] and plan["labels"]=="fix1" and plan["live_arms"]==["morphz"]
    assert lock["bin"]["bin/morphz"]!=base["binaries"]["morphz"]
    wire,shapes=(by_trial(repair/f) for f in ("wire.jsonl","messages.jsonl"))
    closed=read(root/"interrupted-images.json")
    original=by_trial(root/"wire.jsonl")
    tasks={}
    for j in plan["jobs"]:
        n=j["rank"]
        ref=base["tasks"][str(n)]
        assert ref["task"]==j["task"] and ref["package"]==j["package"]
        assert ref["order"]==j["order"]==["Codex","Morphz"] and ref["reserve"]==j["reserve"]
        tag=f"fix1-{n}-morphz"
        old=[w for w in original[f"p1-{n}-morphz"] if w["phase"]=="end"]
        assert usage(old)==closed[str(n)]["usage"]
        case=dict(task=j["task"],codex=ref["codex"],control_reused=True,interruption=closed[str(n)])
        path=repair/"evidence"/(tag+".json")
        if path.is_file():
            record=read(path)
            item=analyze(record,wire[tag],shapes[tag],plan,j,"morphz")
            if item["binary_verified"]:
                assert item["files"]["agent/instruction.md"]==ref["codex"]["files"]["agent/instruction.md"]
            item["evidence_sha256"]=fingerprint(path)
            media=record.get("media",[])
            item["media"]=dict(rows=len(media),max_attachments=max((x["attachments"] or 0 for x in media),default=None),
                               missing=sum(x["attachments"] is None for x in media),
                               late_budget=[x["ordinal"] for x in media if x["delta_reason"]=="late_budget"])
            case["morphz"]=item
        tasks[n]=case
    return dict(commit=plan["commit"],binary=lock["bin"]["bin/morphz"],tasks=tasks)


def warranty_interruption(root):
    """The last upstream completion postdates suspension of the task-side relay."""
    tag = "p1-39-morphz"
    original = by_trial(root / "wire.jsonl")[tag]
    starts = [r for r in original if r["phase"] == "start"]
    ends = {r["request"]: r for r in original if r["phase"] == "end"}
    assert len(original) == 30 and len(starts) == len(ends) == 15
    local = read(root / "warranty/initial.json")
    media = read(root / "media-initial-39.json")
    assert len(local) == len(media) == len(starts)
    ordered = []
    for i, (s, t, m) in enumerate(zip(starts, local, media), 1):
        r = ends[s["request"]]
        assert s["digest"] == r["digest"] and not s.get("health_probe")
        assert s["requested_effort"] == r["effort"] == "high"
        assert s["requested"] == r["model"] == "gpt-6.3-astra"
        assert t["ordinal"] == m["ordinal"] == i
        assert t["attachments"] == m["attachments"] and t["delta_reason"] == m["delta_reason"]
        if i < len(starts):
            assert m["settled"] and all(t[k] == r[k] for k in ("input", "cached", "output"))
        else:
            assert t["at_freeze"] == "streaming" and not m["settled"]
        ordered.append(r)
    bad = [t["ordinal"] for t in media if t["final_budget"] == "incomparable"]
    assert bad == [11, 12, 13, 14, 15]
    return dict(usage=usage(ordered), ex_first=usage(ordered[1:]), scored=False,
                late_budget=usage([ordered[i-1] for i in bad]), incomparable=bad,
                inverted=[s["ordinal"] for s in media if s["inverted"]],
                upstream_only=[15], relay_completed=14, reason="media_order",
                initial_sha256=fingerprint(root / "warranty/initial.sha256"))


def warranty_recovery(root, group):
    folder = root / "warranty"
    plan = read(folder / "frozen.json")
    base = read(root / "frozen.json")
    assert plan["initial_receipts"] == fingerprint(folder / "initial.sha256")
    assert plan["previous_plan"] == fingerprint(root / "media-next/frozen.json")
    assert plan["commit"] == MEDIA and plan["waiter"] == WAITER
    assert plan["labels"] == "fix1" and plan["live_arms"] == ["morphz"]
    assert plan["jobs"] == [x for x in base["jobs"] if x["rank"] == 39]
    for key in ("model", "effort", "window", "paired_lock", "transport", "probe_fingerprint", "prewarm"):
        assert plan[key] == base[key]
    hashes = {path: digest for file in ("bin.sha256", "formal.sha256")
              for digest, path in [line.split() for line in (folder / file).read_text().splitlines()]}
    assert hashes["bin/morphz"] == MEDIA_BINARY
    assert hashes["watcher-v3/morphz-harbor-wait"] == NEW_WAIT
    for name in ("trial.sh", "formal_agent.py", "frozen.json"):
        assert hashes[name] == fingerprint(folder / name)
    assert group["order"] == ["Morphz", "Codex"] and "morphz" not in group
    tag = "fix1-39-morphz"
    path = folder / "evidence" / (tag + ".json")
    if not path.exists():
        return
    wire, shapes = (by_trial(folder / name) for name in ("wire.jsonl", "messages.jsonl"))
    assert set(wire) == set(shapes) == {tag}
    item = analyze(read(path), wire[tag], shapes[tag], plan, plan["jobs"][0], "morphz")
    item.update(evidence_sha256=fingerprint(path), waiter_sha256=NEW_WAIT)
    if "codex" in group:
        control = group["codex"]
        assert datetime.fromisoformat(item["end"]) <= datetime.fromisoformat(control["start"])
        assert item["files"]["agent/instruction.md"] == control["files"]["agent/instruction.md"]
    return item


def waiter_recovery(root, original):
    """A child reply had triggered collection before the first input was delivered."""
    folder=root/"wait470"
    plan=read(folder/"frozen.json")
    cut=read(folder/"cut.json")
    previous=read(root/"portable/frozen.json")
    assert plan["ranks"]==[52] and plan["labels"]=="fix1" and plan["live_arms"]==["morphz"]
    assert plan["waiter"]==cut["waiter"]==WAITER and cut["old"]==OLD_WAIT
    assert plan["commit"]==previous["commit"]==RELEASE
    assert plan["jobs"]==[j for j in previous["jobs"] if j["rank"]==52]
    for key in ("probe_fingerprint","paired_lock","model","effort","window","transport","prewarm"):
        assert plan[key]==previous[key]
    assert plan["staged"]=={**previous["staged"],"morphz-harbor-wait":NEW_WAIT}
    assert previous["staged"]["morphz-harbor-wait"]==OLD_WAIT
    assert cut["new"]==NEW_WAIT
    assert not set(cut["before"]).intersection(cut["after"])
    assert set(cut["before"]) | set(cut["after"]) == {str(n) for n in original if n not in (24,38)}
    for name in set(cut["after"].values()):
        manifest=folder/name/"formal3.sha256"
        hashes={k:v for v,k in (s.split() for s in manifest.read_text().splitlines())}
        assert hashes["watcher-v3/morphz-harbor-wait"]==NEW_WAIT
        for path in ("formal_agent3.py","trial3.sh"):
            assert hashes[path]==fingerprint(folder/name/path)
    cases=read(folder/"checked.json")
    assert all((r["new"]==0)==r["verified"] and r["old"]==0 for r in cases)
    assert [r["tag"] for r in cases if not r["verified"]]==["p1-52-morphz"]
    ref=original[52]
    assert ref["codex"]["files"]["result.json"]==plan["control"]
    assert ref["morphz"]["files"]["result.json"]==plan["previous_result"]
    for n,p in original.items():
        if "morphz" in p:
            p["morphz"]["waiter_sha256"]=NEW_WAIT if str(n) in cut["after"] else OLD_WAIT
    tag="fix1-52-morphz"
    result=dict(previous=ref["morphz"],waiter=WAITER,binary=NEW_WAIT,control_reused=True)
    path=folder/"evidence"/(tag+".json")
    if path.is_file():
        wire,shapes=(by_trial(folder/f) for f in ("wire.jsonl","messages.jsonl"))
        assert set(wire)==set(shapes)=={tag}
        r=analyze(read(path),wire[tag],shapes[tag],plan,plan["jobs"][0],"morphz")
        assert r["binary_verified"] and r["files"]["agent/instruction.md"]==ref["codex"]["files"]["agent/instruction.md"]
        assert r["binary_sha256"]==ref["morphz"]["binary_sha256"]
        r.update(evidence_sha256=fingerprint(path),waiter_sha256=NEW_WAIT)
        result["morphz"]=r
    return result


if __name__=="__main__":
    root,docs=map(Path,sys.argv[1:])
    data=summary(root,docs)
    save(root/"ledger.json",data)
    if (root/"mediafix/release.lock.json").is_file():
        save(root/"mediafix/ledger.json",media_recovery(root))
    print(data["completed"],data["stats"]["pairs"],data["stats"].get("passed"))
