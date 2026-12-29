"""Validate Letta's active context, including the handoff from training to evaluation."""

from __future__ import annotations

import json
from hashlib import sha256
from typing import Any

POLICY = "continuous-native-v1"


def compaction(model: str, effort: str) -> dict:
    """Pin the native summarizer to the same route even if AF omitted its settings."""
    return {
        "mode": "sliding_window",
        "sliding_window_percentage": 0.30,
        "model": f"openai/{model}",
        "model_settings": {
            "provider_type": "openai",
            "reasoning": {"reasoning_effort": effort},
        },
    }


def _digest(value: Any) -> str:
    return sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest()


def _active(exported: str) -> tuple[dict, list[dict]]:
    doc = json.loads(exported)
    (agent,) = doc["agents"]
    messages = {m["id"]: m for m in agent["messages"]}
    ids = agent["in_context_message_ids"]
    if len(messages) != len(agent["messages"]) or len(set(ids)) != len(ids):
        raise RuntimeError("duplicate Letta message identity")
    active = [messages[key] for key in ids]
    if (
        not active
        or active[0]["role"] != "system"
        or any(m["role"] == "system" for m in active[1:])
    ):
        raise RuntimeError("expected one leading active Letta system message")
    return doc, active


def _history(doc: dict, messages: list[dict]) -> str:
    # AF import reassigns storage IDs. Compare active order, contents, call/result
    # pairing and block values, independently of those IDs and inactive messages.
    aliases: dict[str, int] = {}

    def reference(value: str | None) -> int | None:
        return aliases.setdefault(value, len(aliases)) if value else None

    history = [
        (
            m["role"],
            m.get("content"),
            m.get("name"),
            [
                (reference(t.get("id")), t.get("function"))
                for t in m.get("tool_calls") or []
            ],
            reference(m.get("tool_call_id")),
        )
        for m in messages[1:]
    ]
    blocks = sorted((b["label"], _digest(b["value"])) for b in doc["blocks"])
    return _digest((history, blocks))


def verify_training_export(exported: str, count: int) -> None:
    _, messages = _active(exported)
    if count != len(messages) or count <= 1:
        raise RuntimeError("Letta continuous training lost its active history")


def verify_resume(progress: dict, exported: str) -> None:
    episodes = progress["episodes"]
    if (
        progress.get("history_policy") != POLICY
        or progress.get("episodic_context_reset") is not False
        or not episodes
        or len(episodes) != progress.get("episode_count")
        or any(e.get("episodic_context_reset") is not False for e in episodes)
    ):
        raise RuntimeError("incompatible Letta checkpoint history policy")
    verify_training_export(exported, episodes[-1]["active_message_count"])


def bind_task(agents: Any, agent_id: str, snapshot: str, prompt: str) -> dict:
    """Persist the new instruction and independently check the active AF before inference."""
    before, old = _active(snapshot)
    if not prompt.strip() or len(old) <= 1:
        raise RuntimeError("Letta requires a task prompt and continuous training state")
    # In 0.16.8 updating agent.system alone can leave messages[0] unchanged.
    agents.recompile(agent_id, dry_run=False, update_timestamp=False)
    actual = agents.export_file(agent_id, use_legacy_format=False, scrub_messages=False)
    after, active = _active(actual)
    content = active[0]["content"]
    system = (
        content
        if isinstance(content, str)
        else "".join(p.get("text", "") for p in content)
    )
    if after["agents"][0]["system"] != prompt or not system.startswith(prompt):
        raise RuntimeError("stale active Letta system prompt after task handoff")
    expected = _history(before, old)
    if _history(after, active) != expected:
        raise RuntimeError("Letta task handoff changed active history or memory blocks")
    return {
        "history_policy": POLICY,
        "task_prompt_sha256": sha256(prompt.encode()).hexdigest(),
        "active_history_sha256": expected,
        "active_message_count": len(active),
    }
