"""python3 -m unittest test.test_shares -v

The split of the quota by itself, with a clock that the tests move and without Telegram, relay or files.
"""

import json
import os
import random
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

PROJECT = Path(__file__).resolve().parent.parent
if str(PROJECT) not in sys.path:
    sys.path.insert(0, str(PROJECT))
import family_limit as fl  # noqa: E402

RESET = "2030-01-02T06:09:09Z"
MODEL = "gemini-4-pro"
MINUTE, HOUR = 60, 3600


class SharesTest(unittest.TestCase):
    def setUp(self):
        self.now = fl.seconds(RESET) - 5 * fl.DAY
        self.use, self.log, self.count = {}, [], 0
        self.plan = {"owner": "olga", "pros": {"olga": 5, "sam": 5, "kim": 5}}
        for target, name, new in ((fl.time, "time", lambda: self.now), (fl, "log_event", self.log.append)):
            patch = mock.patch.object(target, name, new)
            patch.start()
            self.addCleanup(patch.stop)

    @property
    def quota(self):
        return self.use["quotas"]["Gemini"]

    @property
    def final(self):
        return self.quota["final"]

    def used(self, code):
        return self.use["people"].get(code, {}).get("used", {}).get("Gemini", 0.0)

    def forced(self, code):
        return self.final.get("forced", {}).get(code, 0.0)

    def reasons(self):
        return [f"{entry['state']}:{entry['reason']}" for entry in self.quota["audit"]]

    def work(self, code, minutes_ago, tokens, number=None, model=MODEL):
        """A request that a counter reports now."""
        self.count += 1
        person, counts = fl.record(self.use, code), [1, tokens, 0, 0]
        person["requests"].append([self.now - minutes_ago * MINUTE, "Gemini", model, tokens, number or f"r{self.count}", counts])
        fl.add_tokens(person, "Gemini", model, counts)

    def read(self, left):
        """One check of the bot. Nothing may ever get lost or be charged twice."""
        self.use = json.loads(json.dumps(self.use))  # As if it was saved and loaded.
        fl.split([("Gemini", left, RESET, self.now)], self.use, self.plan)
        quota = self.quota
        waiting = sum(entry["part"] - sum(entry["shares"].values()) for entry in quota["preview"])
        used = sum(person["used"]["Gemini"] for person in self.use["people"].values())
        self.assertAlmostEqual(used + fl.held_part(quota) + waiting + quota["unknown"], quota["start"] - quota["low"], places=9)
        self.assertTrue(all(len(drop) == 3 for drop in quota["drops"]), "an older bot can only read three values")

    def watch(self, left, minutes):
        """The quota stays the same for some minutes, with a check in each."""
        for _ in range(round(minutes)):
            self.now += MINUTE
            self.read(left)

    # ------------------------------------------------------------------ the tight window

    def test_request_with_a_late_time_is_matched(self):
        self.read(1.0)
        self.watch(1.0, 90)
        self.watch(0.96, 1)
        self.now += 5 * MINUTE
        self.work("sam", 0, 1_000_000)  # A clock that is ahead, or a time from a file: 5 minutes after the drop.
        self.read(0.96)
        self.watch(0.96, 25)
        self.assertAlmostEqual(self.used("sam"), 0.04, places=9)
        self.assertEqual((self.forced("sam"), self.reasons()), (0.0, ["locked:matched"]))

    def test_window_reaches_back_to_the_last_change(self):
        # Google's number moves in one step of 2% after 40 minutes of work that it didn't show.
        self.read(1.0)
        self.work("sam", 0, 100_000)
        self.watch(0.99, 1)
        for _ in range(8):
            self.watch(0.99, 5)
            self.work("kim", 0, 10_000)
        self.watch(0.97, 1)
        self.watch(0.97, 25)
        # The 3 requests in the last 10 minutes alone could explain at most 0.012 of it. Both drops are split 100 to 80.
        self.assertAlmostEqual(self.used("sam"), 0.03 * 100 / 180, places=9)
        self.assertAlmostEqual(self.used("kim"), 0.03 * 80 / 180, places=9)
        self.assertEqual((self.final.get("forced", {}), self.final["pending"]), ({}, []))

    def test_window_never_shrinks_over_a_long_gap(self):
        self.read(1.0)
        self.now += 3 * HOUR  # The bot was off. Sam worked in the first half hour of that.
        self.work("sam", 160, 1_000_000)
        self.read(0.95)
        self.watch(0.95, 25)
        self.assertAlmostEqual(self.used("sam"), 0.05, places=9)
        self.assertEqual(self.forced("sam"), 0.0)

    # ------------------------------------------------------------------ waiting for late reports

    def test_late_report_repays_what_was_held(self):
        self.read(1.0)
        self.watch(1.0, 90)
        self.work("kim", 0, 5_000)  # Explains at most 0.002.
        self.watch(0.96, 1)
        self.watch(0.96, 25)
        self.assertAlmostEqual(self.used("kim"), 0.002, places=9)
        self.assertAlmostEqual(fl.held_part(self.quota), 0.038, places=9)
        self.assertEqual(self.reasons(), ["locked:capped_anomaly"])
        self.watch(0.96, 14)
        self.work("sam", 40, 1_000_000)
        self.watch(0.96, 1)
        self.assertAlmostEqual(self.used("sam"), 0.038, places=9)
        self.assertAlmostEqual(self.used("kim"), 0.002, places=9)
        self.assertEqual((self.forced("sam"), self.final["pending"]), (0.0, []))
        self.assertEqual(self.reasons()[-1], "locked:repaid")
        self.assertEqual(self.use["costs"]["Gemini"], {}, "a late report teaches no cost")
        self.watch(0.96, 60)  # What is repaid stays, also after the deadline.
        self.assertAlmostEqual(self.used("sam"), 0.038, places=9)

    def test_small_late_report_repays_only_what_it_can_cost(self):
        self.read(1.0)
        self.watch(1.0, 90)
        self.watch(0.96, 1)
        self.watch(0.96, 30)
        self.work("sam", 31, 10_000)  # At most 0.004.
        self.watch(0.96, 1)
        self.assertAlmostEqual(self.used("sam"), 0.004, places=9)
        self.assertAlmostEqual(fl.held_part(self.quota), 0.036, places=9)

    # ------------------------------------------------------------------ sharing out the rest

    def test_rest_is_shared_out_by_tokens(self):
        self.read(1.0)
        self.work("sam", 0, 3_000)
        self.work("kim", 0, 1_000)
        self.watch(1.0, 120)  # Too long ago to explain the drop itself.
        self.watch(0.96, 1)
        self.watch(0.96, 59)
        self.assertAlmostEqual(fl.held_part(self.quota), 0.04, places=9)
        self.watch(0.96, 1)
        self.assertAlmostEqual(self.used("sam"), 0.03, places=9)
        self.assertAlmostEqual(self.used("kim"), 0.01, places=9)
        self.assertAlmostEqual(self.forced("sam"), 0.03, places=9)
        self.assertEqual((self.used("olga"), self.quota["unknown"], self.reasons()[-1]), (0.0, 0.0, "locked:forced"))
        lines = "\n".join(fl.who_used_what(self.use, {code: {"name": code, "pros": 5} for code in ("sam", "kim")}))
        self.assertIn("- sam: 0.6 of 5 Pros (12%), 0.6 estimated", lines)
        self.assertNotRegex(lines, "Unknown|late reports|New, waits")
        self.assertNotIn("estimated", fl.share_text(self.use, "sam", {"name": "Sam", "pros": 5}), "only the owner sees this")

    def test_rest_goes_to_the_owner_if_nobody_worked(self):
        self.read(1.0)
        self.work("sam", 0, 1_000_000)
        self.watch(1.0, 7 * 60)  # Sam's work is more than 6 hours before the drop.
        self.watch(0.96, 1)
        self.watch(0.96, 60)
        self.assertAlmostEqual(self.used("olga"), 0.04, places=9)
        self.assertEqual((self.used("sam"), self.quota["unknown"]), (0.0, 0.0))

    def test_rest_goes_by_pros_if_the_owner_is_not_in_the_plan(self):
        self.plan = {"owner": None, "pros": {"sam": 3, "kim": 1}}
        self.read(1.0)
        self.watch(0.96, 1)
        self.watch(0.96, 60)
        self.assertAlmostEqual(self.used("sam"), 0.03, places=9)
        self.assertAlmostEqual(self.used("kim"), 0.01, places=9)

    def test_unknown_is_only_left_if_nobody_is_in_the_plan(self):
        self.plan = {"owner": None, "pros": {}}
        self.read(1.0)
        self.watch(0.96, 1)
        self.watch(0.96, 60)
        self.assertAlmostEqual(self.quota["unknown"], 0.04, places=9)
        self.assertIn("- Unknown, used while nobody was in the plan: 0.8 Pros", fl.who_used_what(self.use, {})[0])
        self.plan = {"owner": None, "pros": {"sam": 3}}  # Someone who joins later doesn't pay for that.
        self.watch(0.96, 5)
        self.assertEqual(self.used("sam"), 0.0)

    def test_forgotten_reports_are_not_waited_for(self):
        self.read(1.0)
        self.work("sam", 0, 1_000)
        self.now += 13 * HOUR  # The relay forgets after 12 hours.
        self.use["deaf"] = self.now - fl.DAY / 2
        self.work("kim", 30, 1_000)
        self.read(0.9)
        self.watch(0.9, 19)
        self.assertEqual(self.final["pending"], [])
        self.watch(0.9, 1)
        self.assertEqual(self.reasons(), ["locked:relay_gap"])
        self.assertAlmostEqual(self.forced("kim"), 0.1, places=9)
        self.assertEqual((self.final["pending"], self.quota["unknown"]), ([], 0.0))

    def test_result_does_not_depend_on_when_the_bot_runs(self):
        def after(*sleeps):
            self.setUp()
            self.read(1.0)
            self.work("sam", 0, 1_000)
            self.watch(1.0, 90)
            self.watch(0.96, 1)
            for minutes in sleeps:
                self.now += minutes * MINUTE
                if minutes == 600:
                    self.work("kim", 60, 1_000_000)  # Long after the drop, while the bot was off.
                self.read(0.96)
            return round(self.used("sam"), 9), round(self.used("kim"), 9)
        self.assertEqual(after(25, 600), (0.04, 0.0))
        self.assertEqual(after(25, 36, 600), (0.04, 0.0))

    def test_requests_are_never_charged_twice(self):
        self.read(1.0)
        self.watch(1.0, 90)
        self.work("sam", 0, 20_000, "one")
        for left in (0.99, 0.97, 0.96):  # Three drops, late reports and the end of the wait all meet the same requests.
            self.watch(left, 5)
        self.watch(0.96, 25)
        self.work("kim", 30, 10_000, "two")
        self.watch(0.96, 60)
        self.assertEqual(self.final["pending"], [])
        self.assertAlmostEqual(self.used("sam") + self.used("kim"), 0.04, places=9)
        # taken tracks exact + late-repayment charges only, never forced estimates.
        self.assertAlmostEqual(self.final["taken"]["one"], self.used("sam") - self.forced("sam"), places=9)
        self.assertAlmostEqual(self.final["taken"]["two"], self.used("kim") - self.forced("kim"), places=9)
        self.assertAlmostEqual(self.final["taken"]["one"], 0.008, places=9)
        self.assertAlmostEqual(self.final["taken"]["two"], 0.004, places=9)

    def test_slack_teaches_no_cost(self):
        self.read(1.0)
        self.watch(1.0, 90)
        self.work("sam", 0, 100_000)  # Plausible up to 0.02, and with the slack up to 0.04.
        self.watch(0.97, 1)
        self.watch(0.97, 25)
        self.assertAlmostEqual(self.used("sam"), 0.03, places=9)
        self.assertEqual((self.reasons(), self.use["costs"]["Gemini"]), (["locked:matched"], {}))

    def test_forced_estimate_does_not_poison_taken_for_later_normal_drop(self):
        # 10:00 unexplained drop forces onto Sam at 11:00 based on Sam's 10:49 work.
        # At 11:10 Sam's own normal 10:50 drop must still match cleanly without taken poisoning.
        self.read(1.0)
        self.watch(1.0, 90)
        self.watch(0.96, 1)
        self.watch(0.96, 49)
        self.work("sam", 0, 100_000, "sam_work")  # Plausible 0.02, ceiling 0.04.
        self.watch(0.94, 1)
        self.watch(0.94, 10)  # 60 min after D1 -> forced 0.04 to Sam; must NOT pollute taken["sam_work"].
        self.assertAlmostEqual(self.forced("sam"), 0.04, places=9)
        self.assertAlmostEqual(self.final.get("taken", {}).get("sam_work", 0.0), 0.0, places=9)
        self.watch(0.94, 15)  # 25 min after D2 -> locks as exact match, teaches cost, leaves no pending.
        self.assertAlmostEqual(self.used("sam"), 0.06, places=9)
        self.assertAlmostEqual(self.forced("sam"), 0.04, places=9)
        self.assertEqual(self.final["pending"], [])
        self.assertEqual(self.reasons(), ["held:no_reports", "locked:forced", "locked:matched"])
        self.assertAlmostEqual(self.final["taken"]["sam_work"], 0.02, places=9)
        self.assertIn(MODEL, self.use["costs"]["Gemini"])

    def test_late_report_repays_above_learned_1x_up_to_anomaly_cap(self):
        # Learn MODEL at 1e-8/token from Kim's baseline work.
        self.read(1.0)
        self.watch(1.0, 90)
        self.work("kim", 0, 2_000_000, "learn")
        self.watch(0.98, 1)
        self.watch(0.98, 25)
        learned_before = list(self.use["costs"]["Gemini"][MODEL])
        self.assertAlmostEqual(learned_before[0] / learned_before[1], 1e-8, places=10)

        # Later unexplained 0.03 drop locks into pending, then Sam's late heavy report (1x=0.01, max_cost=0.08)
        # arrives at 3x learned rate and repays the full 0.03 without mutating learned costs.
        self.watch(0.98, 90)
        self.watch(0.95, 1)
        self.watch(0.95, 25)
        self.assertAlmostEqual(fl.held_part(self.quota), 0.03, places=9)
        self.work("sam", 26, 1_000_000, "big_proj")
        self.watch(0.95, 1)
        self.assertAlmostEqual(self.used("sam"), 0.03, places=9)
        self.assertEqual((self.forced("sam"), self.final["pending"]), (0.0, []))
        self.assertAlmostEqual(fl.held_part(self.quota), 0.0, places=9)
        self.assertEqual(self.reasons()[-1], "locked:repaid")
        self.assertEqual(self.use["costs"]["Gemini"][MODEL], learned_before)

    def test_true_anomaly_and_wide_gap_still_cap_learned_model_at_1x(self):
        # Case A & B: small chat + small late chat on a learned model during an uncounted drop stay capped at 1x.
        self.read(1.0)
        self.watch(1.0, 90)
        self.work("olga", 0, 2_000_000, "learn_a")  # Learns 1e-8/token.
        self.watch(0.98, 1)
        self.watch(0.98, 25)
        self.watch(0.98, 90)
        self.work("sam", 0, 100_000, "tiny_sam")  # 1x = 0.001, max_cost = 0.008.
        self.watch(0.94, 1)  # 0.04 drop >> max_cost 0.008 -> true anomaly.
        self.watch(0.94, 25)
        self.assertAlmostEqual(self.used("sam"), 0.001, places=9)
        self.assertAlmostEqual(fl.held_part(self.quota), 0.039, places=9)
        self.assertEqual(self.reasons()[-1], "locked:capped_anomaly")
        self.watch(0.94, 5)  # Repeated settle_pending ticks never drift or overcharge bystander Sam.
        self.assertAlmostEqual(self.used("sam"), 0.001, places=9)
        self.work("kim", 31, 100_000, "tiny_kim")  # Late tiny chat: total_taken+part still >> sum(max_cost).
        self.watch(0.94, 1)
        self.assertAlmostEqual(self.used("sam"), 0.001, places=9)
        self.assertAlmostEqual(self.used("kim"), 0.001, places=9)
        self.assertAlmostEqual(fl.held_part(self.quota), 0.038, places=9)

        # Case C: wide_gap (> 30 min bot outage) caps learned models at 1x both at lock and on late repayment.
        self.setUp()
        self.read(1.0)
        self.watch(1.0, 90)
        self.work("olga", 0, 2_000_000, "learn_c")  # Learns 1e-8/token.
        self.watch(0.98, 1)
        self.watch(0.98, 25)
        self.now += 2 * HOUR
        self.work("sam", 60, 1_000_000, "gap_sam")  # 1x = 0.01, max_cost = 0.08.
        self.read(0.95)  # 0.03 drop <= max_cost 0.08, yet wide_gap=True forces 1x cap.
        self.watch(0.95, 25)
        self.assertAlmostEqual(self.used("sam"), 0.01, places=9)
        self.assertAlmostEqual(fl.held_part(self.quota), 0.02, places=9)
        self.assertEqual(self.reasons()[-1], "locked:wide_gap")
        self.work("kim", 85, 1_000_000, "gap_kim")  # Late report during wide_gap is also capped at 1x.
        self.watch(0.95, 1)
        self.assertAlmostEqual(self.used("sam"), 0.01, places=9)
        self.assertAlmostEqual(self.used("kim"), 0.01, places=9)
        self.assertAlmostEqual(fl.held_part(self.quota), 0.01, places=9)

    # ------------------------------------------------------------------ updating the bot

    def old_state(self, **quota):
        """What the bot before this one saved."""
        self.now += 30 * HOUR
        self.use = {"costs": {"Gemini": {}}, "people": {}, "quotas": {"Gemini": {
            "start": 1.0, "low": 0.9, "left": 0.9, "reset": RESET, "at": self.now, "since": self.now - 29 * HOUR,
            "unknown": 0.0, "drops": [], "back": False, "audit": [],
            "final": {"used": {}, "unknown": 0.0, "costs": {}, "taken": {}, "learned": []}, **quota}}}
        for code, part in self.final["used"].items():
            fl.record(self.use, code)["used"]["Gemini"] = part

    def test_old_unknown_is_split_once(self):
        end = self.now + 28 * HOUR
        entry = {"kind": "drop", "begin": end - 60, "end": end, "part": 0.02, "state": "locked", "shares": {}, "unknown": 0.02,
                 "reason": "no_reports"}
        self.old_state(unknown=0.04, audit=[entry], final={"used": {"sam": 0.06}, "unknown": 0.04, "costs": {}})
        self.work("kim", 180, 1_000)       # In the window of the drop that is still listed: 0.02 for Kim.
        self.work("sam", 20 * 60, 3_000)   # This week, but not then. The other 0.02 goes 3 to 1.
        self.read(0.9)
        self.assertEqual(self.quota["unknown"], 0.0)
        self.assertAlmostEqual(self.used("kim"), 0.02 + 0.005, places=9)
        self.assertAlmostEqual(self.used("sam"), 0.06 + 0.015, places=9)
        self.assertAlmostEqual(self.forced("sam"), 0.015, places=9)
        self.assertEqual(self.quota["audit"][0]["unknown"], 0.0)
        self.assertEqual([line for line in self.log if "old unknown split" in line],
                         ["old unknown split [Gemini] 0.80 Pros -> kim, sam"])
        self.work("kim", 0, 9_000_000)
        self.watch(0.9, 5)
        self.assertAlmostEqual(self.used("kim"), 0.025, places=9)

        # Someone goes back to the older bot, which leaves more Unknown, and then updates again.
        self.final["unknown"] += 0.01
        self.quota["low"] = self.quota["left"] = 0.89
        self.read(0.89)
        self.assertEqual(self.quota["unknown"], 0.0)
        self.assertAlmostEqual(self.used("kim") + self.used("sam"), 0.11, places=9)

    def test_old_unknown_without_details_goes_by_the_tokens_of_the_week(self):
        end = self.now + 1 * HOUR  # The details of these requests are gone after 2 days, but the week's tokens are not.
        entry = {"kind": "drop", "begin": end - 60, "end": end, "part": 0.04, "state": "locked", "shares": {}, "unknown": 0.04,
                 "reason": "no_reports"}
        self.now += 48 * HOUR
        self.old_state(unknown=0.04, audit=[entry], since=self.now - 50 * HOUR, final={"used": {}, "unknown": 0.04, "costs": {}}, low=0.96, left=0.96)
        fl.add_tokens(fl.record(self.use, "sam"), "Gemini", MODEL, [1, 1_000, 0, 0])
        self.read(0.96)
        self.assertAlmostEqual(self.used("sam"), 0.04, places=9)

    def test_old_drops_without_a_last_change_load(self):
        self.old_state(final={"used": {"sam": 0.06}, "unknown": 0.0, "costs": {}})
        self.quota["drops"] = [[self.now - 1000, self.now - 940, 0.04]]
        self.work("kim", 17, 1_000_000)
        self.read(0.9)
        self.assertAlmostEqual(self.used("kim"), 0.04, places=9)
        self.watch(0.9, 60)
        self.watch(0.89, 1)
        self.watch(0.89, 60)
        self.assertEqual((self.quota["drops"], self.quota["spans"], self.final["pending"]), ([], [], []))

    def test_timing_follows_the_seconds_between_checks(self):
        def values(seconds):
            code = "import family_limit as f; print(f.CHECK_SECONDS, f.STEADY_READINGS, f.MISSES)"
            env = {k: v for k, v in os.environ.items() if k != "FAMILY_LIMIT_CHECK_SECONDS"}
            env.update({"PYTHONDONTWRITEBYTECODE": "1"}, **({"FAMILY_LIMIT_CHECK_SECONDS": seconds} if seconds else {}))
            return subprocess.check_output([sys.executable, "-c", code], cwd=PROJECT, env=env, text=True).split()
        self.assertEqual(values(""), ["60.0", "12", "60"])
        self.assertEqual(values("180"), ["180.0", "5", "20"])
        self.assertEqual(values("0"), ["0.0", "5", "20"])
        with mock.patch.object(fl, "STEADY_READINGS", 12):
            recent = {}
            for minute in range(20):
                highest = fl.steady([("Gemini", 1.0 if minute < 9 else 0.99, RESET)], recent, fetched_at=minute * 60.0)
            self.assertEqual((len(recent["Gemini"]), highest), (12, [("Gemini", 1.0, RESET, 480.0)]))
            # Once the 12 minutes are over, the drop has its real time.
            highest = fl.steady([("Gemini", 0.99, RESET)], recent, fetched_at=1200.0)
            self.assertEqual(highest, [("Gemini", 0.99, RESET, 540.0)])

    # ------------------------------------------------------------------ a whole day

    def test_a_busy_day_adds_up(self):
        """Overlapping work, late and missing reports, wobbles and use without a counter. read() checks every minute."""
        for seed in range(2):
            with self.subTest(seed=seed):
                self.setUp()
                rng, late, left, real = random.Random(seed), [], 1.0, {}
                self.read(left)
                for minute in range(14 * 60):
                    self.now += MINUTE
                    cost = 0.0
                    if minute < 10 * 60:
                        for code in ("sam", "kim"):
                            if (minute // 50 + (code == "kim")) % 3:
                                tokens = rng.randrange(1_000, 40_000)
                                cost += tokens * 1e-8
                                real[code] = real.get(code, 0.0) + tokens * 1e-8
                                late.append((self.now + rng.choice((0, 0, 0, 5, 100)) * MINUTE, self.now, code, tokens))
                        cost += 0.002 if rng.random() < 0.02 else 0.0
                    for due, when, code, tokens in [item for item in late if item[0] <= self.now]:
                        self.work(code, (self.now - when) / MINUTE, tokens)
                    late = [item for item in late if item[0] > self.now]
                    left -= cost
                    self.read(left + (0.001 if minute < 10 * 60 and rng.random() < 0.05 else 0.0))
                self.read(left)
                self.assertEqual((self.quota["drops"], self.final["pending"], self.quota["unknown"]), ([], [], 0.0))
                self.assertAlmostEqual(sum(self.used(code) for code in self.plan["pros"]), 1.0 - self.quota["low"], places=9)
                # Who worked more pays more, about as much as it really was.
                uncounted = 1.0 - left - sum(real.values())
                for code, cost in real.items():
                    self.assertAlmostEqual(self.used(code), cost, delta=uncounted + 0.25 * cost)


if __name__ == "__main__":
    unittest.main()
