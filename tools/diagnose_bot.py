"""How the bot has split the quota lately, and how late the counters report.

Run it in the folder of this repository, on the computer where the bot runs:

    python3 tools/diagnose_bot.py > ~/family-diag.txt

It only reads. It prints numbers, times and models, and the first 6 characters of each person's code
instead of a name. Best run once before an update of the bot, and again 2 days later.
"""

import collections
import json
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import family_limit as f  # noqa: E402

EVENTS = re.compile(r"drop locked|repaid|forced|relay_gap|old unknown split|quota reset|quota read failed|HTTPError")


def when(seconds):
    return time.strftime("%m-%d %H:%M", time.localtime(seconds)) if seconds else "never"


def pros(part):
    return f"{part * f.PROS:.2f}"


def by_code(parts):
    return {code[:6]: float(pros(part)) for code, part in parts.items()}


def show_quota(name, quota, recent):
    final = quota.get("final") or {}
    held = sum(item[2] for item in final.get("pending", ()))
    print(f"== {name}, in Pros: used since {when(quota['since'])} {pros(quota['start'] - quota['low'])}, "
          f"Unknown {pros(quota.get('unknown', 0.0))}, held {pros(held)}")
    print("  shares", by_code(final.get("used", {})), "of which estimated", by_code(final.get("forced", {})))
    count, unmatched = collections.Counter(), collections.Counter()
    for drop in [*quota.get("audit", ()), *quota.get("preview", ())]:
        if drop.get("kind") != "drop":
            continue
        kind, rest = f"{drop['state']}:{drop['reason']}", drop.get("unknown", 0.0) + drop.get("held", 0.0)
        count[kind] += 1
        unmatched[kind] += rest
        print(f"  drop {when(drop['begin'])} span={drop['end'] - drop['begin']:.0f}s part={pros(drop['part'])} "
              f"unmatched={pros(rest)} {kind} {by_code(drop.get('shares', {}))}")
    print("  drops", dict(count), "unmatched", {kind: float(pros(part)) for kind, part in unmatched.items()})
    print("  recent readings", [(when(at), left) for at, left, _ in recent])


def show_person(use, code, person):
    hours = collections.defaultdict(lambda: [0, 0.0, set()])
    for at, quota, model, size, *_ in person["requests"]:
        hour = hours[time.strftime("%m-%d %Hh", time.localtime(at))]
        hour[0] += 1
        hour[1] += size
        hour[2].add(model)
    print(f"-- {code[:6]} computers", [(c.get("system"), c.get("version"), c.get("state")) for c in f.computers_of(use, code)])
    for hour in sorted(hours)[-24:]:
        requests, size, models = hours[hour]
        print(f"   {hour} requests={requests} weighted={size:.0f} models={sorted(models)}")


def show_lateness(bot):
    """The relay keeps the reports of the last 24 hours. Below 0, the clock of a computer is ahead."""
    try:
        base, token = f.active_relay(bot)
        messages = f.relay_poll(base, list(bot["people"]), "24h", token) if bot["people"] else []
    except (*f.OFFLINE, RuntimeError, ValueError) as error:
        return print("relay could not be read:", type(error).__name__, getattr(error, "code", "") or error)
    late = collections.Counter()
    for message in messages:
        try:
            for row in json.loads(message["message"])["use"]:
                late[max(-10, min(int(row[0] // 10) * 10, 240))] += 1
        except (KeyError, TypeError, ValueError, IndexError, OverflowError):
            pass  # Not from a counter.
    print("reports", len(messages), "requests by minutes until they were reported (from 240 on together)", dict(sorted(late.items())))


def main():
    use, bot = f.load(f.USE), f.load(f.BOT)
    if not bot or not use:
        sys.exit("There is no bot on this computer.")
    print("now", when(time.time()), "| last heard the relay", when(use.get("heard")), "| relay gap", when(use.get("deaf")),
          "| failed quota readings in a row", use.get("misses"))
    for name, quota in use.get("quotas", {}).items():
        show_quota(name, quota, use.get("recent", {}).get(name, ()))
    for code, person in use.get("people", {}).items():
        show_person(use, code, person)
    show_lateness(bot)
    if f.LOG.exists():
        lines = [line for line in f.LOG.read_text(encoding="utf-8", errors="replace").splitlines() if EVENTS.search(line)]
        print("== bot.log", *lines[-300:], sep="\n")


if __name__ == "__main__":
    main()
