"""Synthetic long-context fixture for delta_layout. No production content or I/O."""

import hashlib
from collections.abc import Callable, Iterator
from dataclasses import dataclass

from delta_layout import INBOX, Snapshot

STEPS = ("start", "append", "retire", "append-after-retire", "revise")
FRAME_COUNT = 120


@dataclass(frozen=True)
class Case:
    step: str
    view: Snapshot
    answer: str


def digest(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def ledger(key: str, rows: int) -> str:
    return "".join(
        f"{j:02}号样本在第{int(h[:3], 16)}批次完成复核，记录索引为{h[3:17]}。"
        for j in range(rows)
        for h in [digest(f"{key}/{j}")]
    )


def frame(seed: str, i: int, revision: int) -> str:
    key = f"{seed}/frame/{i}/{revision}"
    code = digest(key)[:6].upper()
    body = ledger(key, 20)
    return (
        f' (frame (id f{i:03}) (revision {revision}) '
        f'(body (record (stamp {code}) (notes "{body}"))))'
    )


def observation(seed: str, i: int) -> str:
    key = f"{seed}/obs/{i}"
    code = digest(key)[:6].upper()
    return (
        f' (observation (ref @e{i}) (seq {i}) (kind archive) '
        f'(preview "核验标记 {code}。{ledger(key, 17)}"))'
    )


def cases(
    prefix: str,
    question_row: Callable[[str], str],
    tail: Callable[[str, int], str],
    *,
    seed: str,
) -> Iterator[Case]:
    """Full snapshots only. The caller supplies the fixed protocol and session shell."""
    history = {i: observation(seed, i) for i in range(1, 151)}
    frames = {i: frame(seed, i, 1) for i in range(1, FRAME_COUNT + 1)}
    for j, step in enumerate(STEPS):
        if step == "revise":
            frames[8] = frame(seed, 8, 2)
        first = 1 if j < 2 else 15
        end = (140, 143, 146, 150, 150)[j]
        index = (75, 23, 103, 66, 8)[j]
        ref = (35, 111, 72, 143, 46)[j]
        revision = 2 if step == "revise" else 1
        question = (
            f"取 Mind 中认知帧 f{index:03} 的 stamp 和 Inbox 中 @e{ref} 的核验标记，"
            "按此顺序用一个短横线连接。只输出这两个六位大写代码，例如 ABCDEF-012345。"
            "当前上下文已给出两项，不调用工具。"
        )
        left = digest(f"{seed}/frame/{index}/{revision}")[:6].upper()
        right = digest(f"{seed}/obs/{ref}")[:6].upper()
        observations = "".join(history[i] for i in range(first, end + 1))
        view = Snapshot(
            prefix=prefix,
            inbox=" (inbox" + observations + question_row(question) + ") (observation-state)",
            mind=" (mind" + "".join(frames.values()) + ")",
            suffix=tail(question, end - first + 2),
        )
        yield Case(step, view, f"{left}-{right}")


def split_snapshot(view: Snapshot, order: str, previous: str = "") -> tuple[str, str]:
    """Physical two-item control for cases(), without changing one character.

    The question occupies @e301 in the test shell. Cut before it on the
    first Inbox view. Keep the old boundary on append, start over on
    retirement, edits to the stable section or reordering. No look-ahead.
    """
    text = view.render(order)
    if order == INBOX:
        history, marker, _ = view.inbox.partition(" (observation (ref @e301)")
        if not marker:
            raise ValueError("missing question boundary in the layout fixture")
        candidate = view.prefix + history
    else:
        candidate = view.prefix + view.mind
    frozen = previous if previous and candidate.startswith(previous) else candidate
    return frozen, text[len(frozen):]


def lifecycle(seed: str) -> Iterator[tuple[str, Snapshot]]:
    """Rebuild stress cases, not a claim that each user turn causes a rebuild."""
    frames = {}
    history = []

    def snapshot() -> Snapshot:
        return Snapshot(
            "(context (protocol (version synthetic))",
            " (inbox" + "".join(history) + ") (observation-state)",
            " (mind" + "".join(frames.values()) + ")",
            " (session-directory) (kernel) (evaluate))",
        )

    yield "empty", snapshot()
    for cycle in range(6):
        for batch in range(3):
            start = 1 + cycle * 120 + batch * 40
            history.extend(observation(seed, i) for i in range(start, start + 40))
            yield "accumulate", snapshot()
        for i in range(20 * cycle + 1, 20 * cycle + 21):
            frames[i] = frame(seed, i, 1)
        history = history[-12:]
        yield "write-and-retire", snapshot()

    for j in range(1, 9):
        history.append(observation(seed, 720 + j))
        yield "stable-mind", snapshot()

    # Keep the same Inbox. Changing an early frame costs more than a late one.
    for label, pos in (("revise-first", 1), ("revise-last", FRAME_COUNT)):
        for revision in range(2, 10):
            frames[pos] = frame(seed, pos, revision)
            yield label, snapshot()
