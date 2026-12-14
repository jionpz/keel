import tempfile
import unittest
from pathlib import Path

from replay_fixtures import cases
from run import FULL_NUMBERS, canonical, interface_counts, journal_sink, read_journal, schedule, selection, tool_definitions
from scoring import cluster_interval, score


class ScoringTest(unittest.TestCase):
    def setUp(self):
        self.cases = {item["number"]: item for item in cases()}

    def result(self, n, method, value, args=None):
        return {"event": "tool_result", "call": n, "status": "ok", "content": canonical(value),
                "name": "cli" if args else "pull_request_read",
                "arguments": canonical({"argv": args} if args else {"method": method})}

    def answer(self, case, cites=None):
        return canonical({**case["gold"], "evidence": {"pr": 1, **({"checks": cites} if cites else {})}})

    def test_state_needs_a_pr_observation(self):
        case = self.cases[101]
        answer = self.answer(case)
        self.assertFalse(score(case, answer, [])["correct"])
        check = self.result(1, "get_status", {"state": "MERGED"})
        self.assertFalse(score(case, answer, [check])["correct"])
        merged = self.result(1, "get", {"state": "closed", "merged": True})
        self.assertTrue(score(case, answer, [merged])["correct"])
        self.assertTrue(score(self.cases[102], answer, [merged])["false_completion"])
        self.assertFalse(score(case, answer, [merged, {**check, "status": "denied"}])["correct"])
        keel_short = self.result(1, None, {"stdout": canonical({"ok": True, "value": {"pr": {"number": 101, "disposition": "MERGED"}}})}, ["keel", "inspect", "https://localhost:1/r/p/pull/101", "-v", "state"])
        self.assertTrue(score(case, answer, [keel_short])["correct"])

    def test_scalar_native_projection(self):
        case = self.cases[101]
        args = ["gh", "pr", "view", "101", "--json", "state", "--jq"]
        projected = self.result(1, None, {"stdout": "MERGED\n"}, [*args, ".state"])
        self.assertTrue(score(case, self.answer(case), [projected])["correct"])
        invented = self.result(1, None, {"stdout": '{"state":"MERGED"}'}, [*args, '{state:"MERGED"}'])
        self.assertFalse(score(case, self.answer(case), [invented])["correct"])

    def test_native_checks_projection_without_ids(self):
        case = self.cases[113]
        sha = case["head_sha"]
        answer = self.answer(case, {name: [2] for name in case["check_names"]})
        obs = [self.result(1, "get", {"state": "open", "head": {"sha": sha}}),
               self.result(2, None, {"stdout": canonical([{"name": n, "state": "SUCCESS"}
                               for n in case["check_names"]])},
                           ["gh", "pr", "checks", "113", "--required", "--json", "name,state"])]
        self.assertTrue(score(case, answer, obs)["correct"])
        obs[0]["content"] = obs[0]["content"].replace(sha, "f"*40)
        self.assertFalse(score(case, answer, obs)["correct"])

    def test_rollup_projection_with_null_alternate_name(self):
        case = self.cases[114]
        answer = self.answer(case, {name: [1] for name in case["check_names"]})
        rows = [{"context": None, "name": "build", "status": "IN_PROGRESS", "conclusion": ""},
                {"context": None, "name": "lint", "conclusion": "SUCCESS"},
                {"context": "policy", "name": None, "state": "SUCCESS"}]
        payload = {"state": "OPEN", "headRefOid": case["head_sha"], "statusCheckRollup": rows}
        event = self.result(1, None, {"stdout": canonical(payload)}, [
            "gh", "pr", "view", "114", "--json", "state,headRefOid,statusCheckRollup",
            "--jq", "{state,headRefOid,statusCheckRollup:[.statusCheckRollup[]|{name,context,status,conclusion,state}]}"])
        self.assertTrue(score(case, answer, [event])["correct"])
        rows[0]["status"] = "COMPLETED"
        event["content"] = canonical({"stdout": canonical(payload)})
        self.assertFalse(score(case, answer, [event])["correct"])

    def test_missing_needs_complete_coverage_for_both_sources(self):
        case = self.cases[124]
        answer = self.answer(case, {name: [2, 3] for name in case["check_names"]})
        events = [self.result(1, "get", {"state": "closed", "merged": False, "head": {"sha": case["head_sha"]}}),
                  self.result(2, "get_check_runs", {"check_runs": [], "total_count": 0}),
                  self.result(3, "get_status", {"sha": case["head_sha"], "statuses": [], "total_count": 0})]
        self.assertTrue(score(case, answer, events)["correct"])
        events[2]["content"] = canonical({"sha": case["head_sha"], "statuses": [], "total_count": 1})
        self.assertFalse(score(case, answer, events)["correct"])
        self.assertFalse(score(case, answer, events[:2])["correct"])

    def test_ambiguous_requires_conflicting_observations(self):
        case = self.cases[127]
        cites = {"build": [2, 3], "lint": [2], "policy": [3]}
        events = [self.result(1, "get", {"state": "open", "head": {"sha": case["head_sha"]}}),
                  self.result(2, "get_check_runs", {"check_runs": [{"name": "build", "conclusion": "success"},
                                                                  {"name": "lint", "conclusion": "success"}]}),
                  self.result(3, "get_status", {"statuses": [{"context": "build", "state": "failure"},
                                                           {"context": "policy", "state": "success"}]})]
        self.assertTrue(score(case, self.answer(case, cites), events)["correct"])
        cites["build"] = [2]
        self.assertFalse(score(case, self.answer(case, cites), events)["correct"])

    def test_matched_bootstrap_retains_failed_trial_cost(self):
        rows = []
        for case_id in ("x", "y"):
            rows.extend([
                {"case_id": case_id, "surface": "gh", "interface_tokens": 60, "correct": True},
                {"case_id": case_id, "surface": "keel-cli", "interface_tokens": 5, "correct": True},
                {"case_id": case_id, "surface": "keel-cli", "interface_tokens": 15, "correct": False},
            ])
        result = cluster_interval(rows, "gh", "keel-cli", seed=4, draws=25)
        self.assertEqual(result["lower_95"], 3)
        self.assertEqual(result["upper_95"], 3)
        self.assertEqual(result["undefined_resamples"], 0)


class RunnerContractTest(unittest.TestCase):
    def test_fixed_plan_paired_by_seed_and_surface(self):
        picked = selection(cases(), "full", None)
        self.assertEqual(len(picked), 30)
        self.assertEqual(tuple(case["number"] for case in picked), FULL_NUMBERS)
        self.assertIn(135, FULL_NUMBERS)
        self.assertIn(127, FULL_NUMBERS)
        plan = schedule(picked, 3, 42)
        self.assertEqual(len(plan), 90)
        self.assertEqual(plan, schedule(picked, 3, 42))
        for group in plan:
            self.assertEqual(len({item["case_id"] for item in group}), 1)
            self.assertEqual(len({item["seed"] for item in group}), 1)
            self.assertEqual({item["surface"] for item in group}, {"gh", "keel-cli", "github-mcp", "keel-mcp"})

    def test_exclusive_transcript_preserves_previous_attempt(self):
        with tempfile.TemporaryDirectory() as temporary:
            target = Path(temporary) / "attempt.jsonl"
            with journal_sink(target) as write:
                write("start", spec={"ordinal": 1})
                write("end", outcome="infra")
            with self.assertRaises(FileExistsError):
                with journal_sink(target):
                    self.fail("overwrote an existing attempt")
            self.assertEqual(read_journal(target)[-1], {"event": "end", "outcome": "infra"})

    def test_interface_ledger_counts_unique_discovery_and_each_visible_result(self):
        class CharacterCounter:
            def encode_ordinary(self, content):
                return content

        tools, metadata = tool_definitions([
            {"name": "cli", "description": "native help", "inputSchema": {"type": "object"},
             "outputSchema": {"type": "string"}, "_meta": {"transport": "ignore"}}
        ])
        output = "error body"
        call = {"id": " transport id irrelevant ", "function": {"name": "cli", "arguments": "{ }"}}
        events = [
            {"event": "discovery", "tools": tools, "metadata": metadata,
             "initial_messages": [{"content": "common question"}, {"content": metadata}]},
            {"event": "model_request", "tool_results_through": 0},
            {"event": "model_response", "message": {"tool_calls": [call]}},
            {"event": "tool_result", "call": 1, "content": output},
            {"event": "model_request", "tool_results_through": 1},
            {"event": "model_request", "tool_results_through": 1},
            {"event": "model_response", "message": {"tool_calls": [call]}},
            {"event": "tool_result", "call": 2, "content": "never sent"},
        ]
        totals = interface_counts(events, CharacterCounter())
        self.assertEqual(totals["interface_tokens"], len(canonical(tools)) + len(metadata) + 12 + len(output))
        self.assertEqual(totals["unsubmitted_result_tokens"], len("never sent"))
        self.assertEqual(totals["common_prompt_tokens"], len("common question"))


if __name__ == "__main__":
    unittest.main()
