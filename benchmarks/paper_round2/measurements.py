"""Offline, allow-listed ME-06/09 usage export. No live store or provider access.

Input is JSONL. Each line holds a ModelUsageRecord as 'record' and separately
verified, correlated fields as 'evidence'. A failed call without a usage event
has a null record. The output belongs in private storage, never in a prompt.
"""
import json
import sys

from .offline import require, usage


TOKENS = {
    "input": "input_tokens", "cached": "cached_input_tokens",
    "ordinary_input": "uncached_input_tokens", "write": "cache_write_input_tokens",
    "output": "output_tokens", "reasoning": "reasoning_tokens", "total": "total_tokens",
}
IDS = ("event_id", "context_id", "session_id", "thread_id", "root_turn_id",
       "activation_id", "attempt_id", "objective_id", "timestamp")
EVIDENCE = (
    "batch", "experiment", "arm", "case_id", "phase", "request_id",
    "previous_request_id", "parent_request_id", "process_epoch", "status",
    "maintenance_receipt_id", "maintenance_result", "rebuild_reason",
    "delivery_receipt_id", "checkpoint", "progress_unit", "currency",
    "invoice_ref", "price_version", "reasoning_effort", "wire_cohort",
)
NUMBERS = ("http_status", "wire_sequence", "previous_wire_sequence",
           "longest_common_input_items", "longest_common_content_blocks",
           "delivered", "planned", "actual_micros", "simulated_micros")
FLAGS = ("route_changed", "tools_changed", "cold_start", "censored")
SPACE = ("total", "mind", "inbox", "protected")


def scalar(value):
    require(value is None or (type(value) is str and 0 < len(value) <= 256
            and value.isprintable()), "expected a short string ID or code")
    return value


def count(value):
    require(value is None or (type(value) is int and value >= 0), "invalid count")
    return value


def flag(value):
    require(value is None or type(value) is bool, "invalid flag")
    return value


def project(record, evidence):
    """Never infer a provider request identity from an attempt or a log sequence."""
    require(record is None or type(record) is dict, "bad usage record")
    require(type(evidence) is dict, "bad evidence")
    r = record or {}
    binding = r.get("model_binding") or {}
    view = (r.get("context_shadow") or {}).get("view") or {}
    tokens = r.get("usage") or {}
    row = {k: scalar(r.get(k)) for k in IDS}
    row.update({k: scalar(evidence.get(k)) for k in EVIDENCE})
    row.update({k: count(evidence.get(k)) for k in NUMBERS})
    row.update({k: flag(evidence.get(k)) for k in FLAGS})
    row.update({k: count(tokens.get(v)) for k, v in TOKENS.items()})
    row["sequence"] = count(r.get("sequence"))
    row["route"] = scalar(binding.get("route_id"))
    row["route_revision"] = scalar(binding.get("route_revision"))
    row["physical_model"] = scalar(binding.get("physical_model"))
    for field in ("route", "route_revision", "physical_model", *IDS):
        if field in evidence and evidence[field] is not None:
            require(row[field] in (None, evidence[field]), f"evidence conflict: {field}")
            row[field] = scalar(evidence[field])
    require(row["experiment"] in ("ME-06", "ME-09"), "wrong experiment")
    require(all(row[k] for k in ("case_id", "batch", "arm", "phase", "status")), "missing scope")
    row["new_seed"] = flag(view.get("new_seed"))
    row["retry"] = flag(view.get("retry"))
    row["delta_reason"] = scalar(view.get("delta_reason"))
    row["maintenance_assignment"] = scalar(view.get("maintenance_assignment"))
    row["maintenance_space"] = None
    space = view.get("maintenance_space")
    if space is not None:
        require(type(space) is dict, "bad maintenance space")
        values = {k: count(space.get(k)) for k in SPACE}
        values["partial"] = flag(space.get("partial"))
        if None not in values.values():
            require(values["mind"] + values["inbox"] <= values["total"]
                    and values["protected"] <= values["mind"], "invalid maintenance space")
        row["maintenance_space"] = values
    for k, parent in (("cached", "input"), ("reasoning", "output"), ("delivered", "planned")):
        if row[k] is not None and row[parent] is not None:
            require(row[k] <= row[parent], f"invalid {k}")
    row["miss"] = (row["input"] - row["cached"]
                   if None not in (row["input"], row["cached"]) else None)
    split = [row[k] for k in ("cached", "ordinary_input", "write")]
    if row["input"] is not None:
        subtotal = sum(n for n in split if n is not None)
        require(subtotal <= row["input"] and (None in split or subtotal == row["input"]),
                "inconsistent cache categories")
    if row["actual_micros"] is not None:
        require(row["invoice_ref"] and row["currency"], "missing billing evidence")
    if row["simulated_micros"] is not None:
        require(row["price_version"] and row["currency"], "missing price evidence")
    row["unknown"] = sorted(k for k, v in row.items() if v is None)
    return row


def reconcile_requests(rows, *, basis):
    """Reconcile one batch/arm and one price basis. Missing IDs block totals."""
    require(basis in ("actual", "simulated"), "unknown price basis")
    scope, currency, seen, missing = None, None, {}, 0
    partial_tokens = 0
    for r in rows:
        current = tuple(r[k] for k in ("experiment", "batch", "arm"))
        require(scope is None or scope == current, "mixed batches or arms")
        scope = current
        if r["currency"] is not None:
            require(currency in (None, r["currency"]), "mixed currencies")
            currency = r["currency"]
        key = (r["route"], r["request_id"])
        if None in key:
            missing += 1
            continue
        if key in seen:
            require(seen[key] == r, "conflicting duplicate request")
            continue
        seen[key] = r
        partial_tokens += int((r["cached"] is not None and r["input"] is None)
                              or (r["reasoning"] is not None and r["output"] is None))
    # The older summary requires parent counts for every non-null subset.
    # Preserve incomplete receipts and expose no misleading summary in that case.
    observed = None if partial_tokens else usage(
        dict(r, model_micros=r[basis + "_micros"]) for r in seen.values())
    return {"basis": basis, "currency": currency, "unidentified_rows": missing,
            "unique_identified_requests": len(seen), "incomplete_token_pairs": partial_tokens,
            "identified_only": observed,
            "all_identified_and_priced": bool(seen) and not missing and
            all(r[basis + "_micros"] is not None for r in seen.values())}


def export(source, target):
    for number, line in enumerate(iter(lambda: source.readline(1024 * 1024 + 1), b""), 1):
        require(len(line) <= 1024 * 1024, f"oversize line {number}")
        item = json.loads(line)
        row = project(item["record"], item["evidence"])
        print(json.dumps(row, sort_keys=True, allow_nan=False), file=target)


if __name__ == "__main__":
    export(sys.stdin.buffer, sys.stdout)
