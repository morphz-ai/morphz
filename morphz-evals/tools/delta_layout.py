"""Pre-send layout experiment. One planner per isolated scope and ordered stream.

Only plan a closed snapshot. Its Delta follow-ups reuse that decision. No SQL,
network, provider usage, future samples or prompt text retained by the planner.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from hashlib import sha256
from typing import Sequence

INBOX = "inbox"
MIND = "mind"
ORDERS = (INBOX, MIND)
BLOCK = 1024


@dataclass(frozen=True, repr=False)
class Snapshot:
    prefix: str
    inbox: str  # Includes its Observation State.
    mind: str
    suffix: str

    def render(self, order: str) -> str:
        if order == INBOX:
            return self.prefix + self.inbox + self.mind + self.suffix
        if order == MIND:
            return self.prefix + self.mind + self.inbox + self.suffix
        raise ValueError("unknown layout")


def blocks(text: str) -> tuple[bytes, ...]:
    """One digest per block. Only the last block can be short."""
    data = memoryview(text.encode("utf-8"))
    return tuple(
        sha256(data[k:k + BLOCK]).digest() for k in range(0, len(data), BLOCK)
    )


def common(left: Sequence, right: Sequence) -> int:
    for index, (a, b) in enumerate(zip(left, right)):
        if a != b:
            return index
    return min(len(left), len(right))


@dataclass(frozen=True)
class Evidence:
    """Two hypothetical same-order matches and the result of switching.

    All fields are counts of matching blocks after the stable protocol.
    """

    inbox: int
    mind: int
    switch: int


@dataclass(frozen=True)
class Sketch:
    prefix: bytes
    inbox: tuple[bytes, ...]
    mind: tuple[bytes, ...]

    @classmethod
    def from_snapshot(cls, view: Snapshot) -> "Sketch":
        return cls(
            sha256(view.prefix.encode("utf-8")).digest(),
            blocks(view.inbox + view.mind + view.suffix),
            blocks(view.mind + view.inbox + view.suffix),
        )

    def compare(self, other: "Sketch", previous: str) -> Evidence | None:
        if self.prefix != other.prefix:
            return None
        return Evidence(
            common(self.inbox, other.inbox),
            common(self.mind, other.mind),
            common(self.inbox, other.mind)
            if previous == INBOX else common(self.mind, other.inbox),
        )


@dataclass(frozen=True)
class Decision:
    order: str
    immediate: int  # additional blocks in this request if we switch
    forecast: float  # mean advantage of the alternative on prior rebuilds


class Planner:
    """Trade the current prefix against one predicted future rebuild.

    This is a local overlap score, not a provider hit prediction. Call gap()
    for a missing comparison or a changed request contract. Create a new
    instance across independent sessions, principals or model routes.
    """

    def __init__(self, *, history: int = 8, forecast: bool = True):
        if history < 1:
            raise ValueError("empty history")
        self._gains = deque(maxlen=history)
        self._forecast = forecast
        self._previous: Sketch | None = None
        self.order = INBOX

    def gap(self) -> None:
        """Unknown preceding request. Keep only numerical history in this scope."""
        self._previous = None

    def _choose(self, evidence: Evidence | None) -> Decision:
        # Never count a hypothetical prefix as a hit in the current request.
        prior = self.order
        alternative = MIND if prior == INBOX else INBOX
        gain = 0
        if evidence is not None:
            keep = evidence.inbox if prior == INBOX else evidence.mind
            gain = evidence.switch - keep
        mean = 0.0
        if self._forecast and self._gains:
            mean = sum(self._gains) / len(self._gains)
        benefit = mean if alternative == MIND else -mean
        return Decision(alternative if gain + benefit > 0 else prior, gain, benefit)

    def rebuild(self, view: Snapshot) -> Decision:
        """Call exactly once for each newly submitted seed, in submission order."""
        sketch = Sketch.from_snapshot(view)
        evidence = self._previous.compare(sketch, self.order) if self._previous else None
        decision = self._choose(evidence)
        if evidence is not None:
            self._gains.append(evidence.mind - evidence.inbox)
        self._previous = sketch
        self.order = decision.order
        return decision
