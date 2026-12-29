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


def _tool_session():
    from state_bench.agents.base import BaseAgent

    from benchmarks.state_bench.v2.public_agent_systems import LettaPublicRuntimeAgent

    agent = LettaPublicRuntimeAgent.__new__(LettaPublicRuntimeAgent)
    BaseAgent.__init__(agent)
    agent.agent_id = "held-out"
    agent._client = Mock()
    agent._closed = False
    agent._handlers = {"lookup": lambda payload: payload["i"]}
    agent._client_tools = [{"name": "lookup"}]
    agent._native_tool_calls = []
    agent._domain_tool_calls = []
    return agent


def _tool_reply(i, *, name="lookup"):
    call = SimpleNamespace(
        name=name, tool_call_id=f"call-{i}", arguments=json.dumps({"i": i})
    )
    return SimpleNamespace(
        messages=[
            SimpleNamespace(message_type="approval_request_message", tool_calls=[call])
        ],
        stop_reason=SimpleNamespace(stop_reason="requires_approval"),
        usage=SimpleNamespace(prompt_tokens=10, completion_tokens=2),
    )


@pytest.mark.parametrize("rounds", [16, 17, 33])
def test_client_tool_rounds_do_not_truncate_the_same_user_turn(rounds):
    agent = _tool_session()
    create = agent._client.agents.messages.create
    final = SimpleNamespace(
        messages=[SimpleNamespace(message_type="assistant_message", content="Done")],
        stop_reason=SimpleNamespace(stop_reason="end_turn"),
        usage=SimpleNamespace(prompt_tokens=10, completion_tokens=2),
    )
    create.side_effect = [_tool_reply(i) for i in range(rounds)] + [final]
    agent.add_token_usage = Mock()
    text, calls, history = agent.act([{"role": "user", "content": "Check"}])
    assert text == "Done" and history == [{"role": "assistant", "content": text}]
    assert [call["result"] for call in calls] == list(range(rounds))
    assert create.call_count == agent.add_token_usage.call_count == rounds + 1
    assert create.call_args_list[0].kwargs["input"] == "Check"
    for i, request in enumerate(create.call_args_list[1:]):
        assert "input" not in request.kwargs
        (message,) = request.kwargs["messages"]
        (receipt,) = message["approvals"]
        assert receipt["tool_call_id"] == f"call-{i}"
        assert json.loads(receipt["tool_return"]) == i


def test_follow_up_tool_requests_still_require_a_permitted_call():
    agent = _tool_session()
    create = agent._client.agents.messages.create
    create.side_effect = [_tool_reply(0), _tool_reply(1, name="unregistered")]
    with pytest.raises(ValueError, match="disallowed client tool"):
        agent.act([{"role": "user", "content": "Check"}])
    assert create.call_count == 2
    assert len(agent._domain_tool_calls) == 1
