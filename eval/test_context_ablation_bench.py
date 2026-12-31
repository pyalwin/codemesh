"""Offline tests for the v2.5 ablation runner. Run with python -m unittest discover -s eval -p test_context_ablation_bench.py."""
import fcntl
import json
import subprocess
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import context_ablation_bench as bench


def response(cost, outputs, tokens=11000):
    return dict(raw_total_cost_usd=cost, output_tokens=10, model_output_tokens=outputs,
                input_tokens=tokens, total_input_tokens=tokens, cache_creation_input_tokens=0,
                cache_read_input_tokens=0, elapsed_s=0, models=["stub"], session_id="test",
                result='{"action":"done"}')


class IsolationTests(unittest.TestCase):
    def test_go_runner_holds_lock_and_rejects_port_collisions(self):
        with tempfile.TemporaryDirectory() as dest, patch.object(bench, "BENCH_BASE", Path(dest)):
            def run(cmd, **kwargs):
                with (Path(dest) / ".gin-test.lock").open("a") as second:
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(second, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return subprocess.CompletedProcess(cmd, 1, "listen tcp :5150: bind: address already in use", "")

            with patch.object(bench.subprocess, "run", run):
                with self.assertRaisesRegex(RuntimeError, "port occupied"):
                    bench.run_repo_tests(Path(dest), ["go", "test", "."])
            with (Path(dest) / ".gin-test.lock").open("a") as second:
                fcntl.flock(second, fcntl.LOCK_EX | fcntl.LOCK_NB)


class AccountingTests(unittest.TestCase):
    def test_cumulative_and_per_call(self):
        for cumulative in (True, False):
            counter = bench.SessionCost()
            charges = []
            for index in range(1, 17):
                n = index if cumulative else 1
                charges.append(counter.add(response(n * .01, n * 10), "auto"))
            self.assertAlmostEqual(sum(charges), .16)

    def test_reset_requires_new_counter(self):
        counter = bench.SessionCost()
        counter.add(response(.1, 10), "auto")
        with self.assertRaises(ValueError):
            counter.add(response(.01, 20), "auto")
        self.assertEqual(bench.SessionCost().add(response(.01, 10), "auto"), .01)

    def test_unknown_scope_and_manual_override(self):
        counter = bench.SessionCost()
        counter.add(response(.02, None), "auto")
        with self.assertRaises(ValueError):
            counter.add(response(.03, None), "auto")
        self.assertEqual(counter.add(response(.03, None), "invocation"), .03)

    def test_bad_cost(self):
        for value in (-.5, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                bench.SessionCost().add(response(value, 10), "auto")


class EpochTests(unittest.TestCase):
    def test_thresholds(self):
        policy = bench.EpochPolicy()
        self.assertEqual(policy.ceiling(9000), 24000)
        self.assertEqual(policy.ceiling(15000), 30000)
        self.assertEqual(policy.ceiling(26000), 48000)
        self.assertIsNone(policy.trigger(4, 31000, 15000))
        self.assertIsNone(policy.trigger(5, 29999, 15000))
        self.assertEqual(policy.trigger(5, 30000, 15000), "growth")
        self.assertEqual(policy.trigger(1, 48000, 15000), "hard_limit")
        self.assertEqual(policy.trigger(20, 12000, 9000), "turn_limit")

    def test_invalid_policy(self):
        for args in [dict(min_turns=0), dict(max_turns=4), dict(multiplier=.5), dict(floor=49000)]:
            with self.assertRaises(ValueError):
                bench.EpochPolicy(**args)

    def test_rendered_context_and_epoch_reset(self):
        # Use actual CodeMesh init, checkpoint and build on a tiny fixture.
        for arm in "DEF":
            with self.subTest(arm=arm), tempfile.TemporaryDirectory() as dest:
                calls = []
                protocol = getattr(bench, "PROTOCOL_" + arm).strip()

                def call(**kwargs):
                    self.assertEqual(kwargs["system_prompt"].count(protocol), 1)
                    calls.append(kwargs.get("resume_sid"))
                    n = 2 if calls[-1] else 1
                    r = response(.01 * n, 10 * n)
                    if len(calls) == 1:
                        r["result"] = '{"action":"note","content":"Investigate"}'
                    return r

                config = dict(bench.TASKS["gin"], source=Path(dest) / "src")
                config["source"].mkdir()
                (config["source"] / "context.go").write_text("package gin\n")
                grade = dict(hidden_passed=0, hidden_total=10, regression_pass=True)
                with patch.object(bench, "call_claude", call), patch.object(bench, "grade_hidden_tests", return_value=grade):
                    run = bench.run_arm("gin", config, arm, "stub", 2, 1, Path(dest),
                                        bench.EpochPolicy(max_turns=2, min_turns=1))
                self.assertAlmostEqual(run["billed_usd"], .03)
                self.assertEqual(calls, [None, "test" if arm == "F" else None, None])
                if arm == "F":
                    path = next(Path(dest).rglob("trace.jsonl"))
                    events = [json.loads(line) for line in path.read_text().splitlines()]
                    self.assertEqual(run["compactions"], 1)
                    self.assertEqual(events[-1]["compaction_reason"], "turn_limit")
                    self.assertEqual(events[-1]["epoch_turn"], 1)
                    self.assertEqual(events[-1]["epoch_base"], 11000)


if __name__ == "__main__":
    unittest.main()
