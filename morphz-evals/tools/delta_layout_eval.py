#!/usr/bin/env python3
"""Offline ordered replay. Requires tiktoken only for measuring the chosen prefixes."""

import argparse
from collections import defaultdict
from collections.abc import Iterable, Iterator

from delta_layout import INBOX, MIND, ORDERS, Planner, Snapshot, common
from delta_layout_fixture import lifecycle


def replay(
    snapshots: Iterable[tuple[str, Snapshot]], tokenize, *, history: int = 8
) -> Iterator[dict]:
    """Use only the current and earlier views. Score against each arm's own history."""
    greedy = Planner(forecast=False)
    adaptive = Planner(history=history)
    previous = {}
    for label, view in snapshots:
        greedy_pick = greedy.rebuild(view).order
        pick = adaptive.rebuild(view).order
        orders = {INBOX: INBOX, MIND: MIND, "greedy": greedy_pick, "adaptive": pick}
        ids = {order: tokenize(view.render(order)) for order in ORDERS}
        if previous:
            yield {
                "phase": label,
                "choice": pick,
                "matches": {
                    arm: common(previous[arm], ids[order])
                    for arm, order in orders.items()
                },
            }
        previous = {arm: ids[order] for arm, order in orders.items()}


def main():
    import tiktoken

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--history", type=int, default=8)
    args = parser.parse_args()
    encoder = tiktoken.get_encoding("o200k_base")
    groups = defaultdict(list)
    for row in replay(
        lifecycle("lifecycle-v1"), encoder.encode_ordinary, history=args.history
    ):
        groups[row["phase"]].append(row)
    groups["all"] = [row for rows in groups.values() for row in rows]
    print("phase transitions inbox mind greedy adaptive mind_selections")
    for label, rows in groups.items():
        means = [
            round(sum(row["matches"][arm] for row in rows) / len(rows))
            for arm in (INBOX, MIND, "greedy", "adaptive")
        ]
        print(label, len(rows), *means, sum(row["choice"] == MIND for row in rows))


if __name__ == "__main__":
    main()
