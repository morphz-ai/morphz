"""Exercise the Letta data boundary without using a paid model."""

import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from benchmarks.state_bench.v2.letta_context import (
    POLICY,
    bind_task,
    compaction,
    verify_resume,
    verify_training_export,
)


def exported(prompt="training", *, prefix="", active=None):
    messages = [
        {
            "role": "system",
            "content": [{"type": "text", "text": prompt + "\n<memory>"}],
        },
        {"role": "user", "content": "historical episode"},
        {
            "role": "assistant",
            "tool_calls": [
                {
                    "id": prefix + "call",
                    "function": {"name": "memory_insert", "arguments": "{}"},
                }
            ],
        },
        {"role": "tool", "tool_call_id": prefix + "call", "content": "ok"},
        {"role": "assistant", "content": "ack"},
        {"role": "system", "content": "inactive system"},
    ]
    for index, message in enumerate(messages):
        message["id"] = prefix + str(index)
    return {
        "agents": [
            {
                "system": prompt,
                "messages": messages,
                "in_context_message_ids": [
                    prefix + str(i) for i in (range(5) if active is None else active)
                ],
            }
        ],
        "blocks": [{"label": "persona", "value": "learned"}],
    }


def test_recompile_persists_task_and_keeps_remapped_active_history():
    agents = Mock()
    prompt = "today 2026-06-15 customer user_002"
    agents.export_file.return_value = json.dumps(exported(prompt, prefix="clone-"))
    handoff = bind_task(agents, "a", json.dumps(exported()), prompt)
    agents.recompile.assert_called_once_with("a", dry_run=False, update_timestamp=False)
    agents.export_file.assert_called_once_with(
        "a", use_legacy_format=False, scrub_messages=False
    )
    assert handoff["active_message_count"] == 5
    assert "user_002" not in json.dumps(handoff)


@pytest.mark.parametrize(
    "problem", ["stale", "dropped", "relabeled", "block", "call", "order"]
)
def test_fail_before_answer_when_persisted_state_differs(problem):
    new = exported("task")
    agent = new["agents"][0]
    if problem == "stale":
        # Updating the config and receiving the expected string are insufficient.
        agent["messages"][0]["content"][0]["text"] = "training\n<memory>task"
    elif problem == "dropped":
        agent["in_context_message_ids"].pop()
    elif problem == "relabeled":
        agent["messages"][1]["role"] = "assistant"
    elif problem == "block":
        new["blocks"][0]["value"] = "changed"
    elif problem == "call":
        agent["messages"][3]["tool_call_id"] = "orphan"
    elif problem == "order":
        agent["in_context_message_ids"] = ["0", "2", "3", "1", "4"]
    agents = Mock()
    agents.recompile.return_value = "task"
    agents.export_file.return_value = json.dumps(new)
    with pytest.raises(RuntimeError):
        bind_task(agents, "a", json.dumps(exported()), "task")
    agents.messages.create.assert_not_called()


def test_native_compaction_can_shrink_history_but_not_restore_a_reset_checkpoint():
    compacted = json.dumps(exported(active=[0, 1, 4]))
    progress = {
        "history_policy": POLICY,
        "episodic_context_reset": False,
        "episode_count": 2,
        "episodes": [
            {"episodic_context_reset": False, "active_message_count": n} for n in (5, 3)
        ],
    }
    verify_resume(progress, compacted)
    with pytest.raises(RuntimeError, match="active history"):
        verify_training_export(json.dumps(exported(active=[0])), 1)
    progress["episodes"][0]["episodic_context_reset"] = True
    with pytest.raises(RuntimeError, match="policy"):
        verify_resume(progress, compacted)
    with pytest.raises(RuntimeError, match="policy"):
        verify_resume({"episodes": [{}]}, compacted)
    config = compaction("same-model", "high")
    assert config["model"] == "openai/same-model"
    assert config["model_settings"]["reasoning"]["reasoning_effort"] == "high"


def test_original_training_and_held_out_entry_points(tmp_path, monkeypatch):
    from state_bench.agents.base import AgentRuntimeContext

    from benchmarks.state_bench.v2 import letta_train_snapshots as trainer
    from benchmarks.state_bench.v2 import public_agent_systems as runtime

    folder = tmp_path / "datasets" / "train_task_trajectories"
    cases = folder / "travel"
    cases.mkdir(parents=True)
    for index in range(100):
        (cases / f"{index:03}.json").write_text('{"conversation":[]}')
    snapshots = tmp_path / "snapshots"
    args = [
        "train",
        "--domain",
        "travel",
        "--input-root",
        str(folder),
        "--snapshot-dir",
        str(snapshots),
        "--artifact-dir",
        str(tmp_path / "receipt"),
        "--limit",
        "2",
    ]
    monkeypatch.setattr("sys.argv", args)
    client = Mock()
    agents = client.agents
    agent = SimpleNamespace(
        id="a",
        message_ids=list(range(5)),
        llm_config=SimpleNamespace(
            model="gpt-5.6-sol",
            model_endpoint_type="openai",
            model_endpoint="local",
            reasoning_effort="max",
            context_window=256_000,
        ),
        embedding_config=SimpleNamespace(
            embedding_model="nomic-embed-text:latest",
            embedding_endpoint_type="ollama",
            embedding_dim=768,
        ),
    )
    agents.create.return_value = agents.retrieve.return_value = agent
    agents.export_file.return_value = json.dumps(exported())
    agents.blocks.list.return_value = []
    agents.messages.create.return_value = SimpleNamespace(
        messages=[
            SimpleNamespace(
                message_type="assistant_message", content="TRAINING_EPISODE_INGESTED"
            )
        ]
    )
    monkeypatch.setattr(trainer, "Letta", lambda **kw: client)
    assert trainer.main() == 0
    assert agents.messages.create.call_count == 2
    agents.messages.reset.assert_not_called()
    agents.import_file.return_value.agent_ids = ["clone"]
    prompt = "Today's date: 2026-06-15. You are currently helping customer user_002."
    context = AgentRuntimeContext("a", "user_002", "travel", "2026-06-15")
    monkeypatch.setenv("ME07_LETTA_SNAPSHOT_DIR", str(snapshots))
    monkeypatch.setattr(runtime, "Letta", lambda **kw: client)
    agents.update.return_value = agent
    with pytest.raises(RuntimeError, match="stale"):
        runtime.LettaPublicRuntimeAgent(None, prompt, [], {}, context)
    agents.export_file.return_value = json.dumps(exported(prompt, prefix="clone-"))
    runtime.LettaPublicRuntimeAgent(None, prompt, [], {}, context)
    assert agents.update.call_args.kwargs["system"] == prompt
    assert (
        agents.update.call_args.kwargs["compaction_settings"]
        == (agents.create.call_args.kwargs["compaction_settings"])
    )
    assert agents.messages.create.call_count == 2
