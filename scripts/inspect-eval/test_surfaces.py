import json
import os
from pathlib import Path
import shutil
from subprocess import CompletedProcess
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

from surfaces import Denied, PullRequest, SurfaceStartupError, cli_status, gh_argv, keel_argv, mcp_content, open_surface


HOST = "localhost:1"
SLUG = "replay-lab/inspect-fixtures"
ORIGIN = f"https://{HOST}"
REPO_URL = f"{ORIGIN}/{SLUG}"
PR_URL = f"{REPO_URL}/pull/113"
CASE = {"number": 113, "head_sha": "1" * 40}
ROOT = Path(__file__).resolve().parents[2]
TSX_LOADER = ROOT / "node_modules/tsx/dist/loader.mjs"


def replay_config(home):
    return SimpleNamespace(
        host=HOST,
        repo_url=REPO_URL,
        api_root=f"{ORIGIN}/api/v3",
        env={
            "HOME": home,
            "PATH": os.environ.get("PATH", os.defpath),
            "GH_CONFIG_DIR": home,
            "GH_ENTERPRISE_TOKEN": "fixture-only",
            "GH_NO_UPDATE_NOTIFIER": "1",
            "GH_PROMPT_DISABLED": "1",
            "KEEL_GITHUB_ENTERPRISE_HOSTS": HOST,
            "KEEL_GITHUB_API_ROOT": f"{ORIGIN}/api/v3",
        },
    )


class SurfaceBoundaries(unittest.TestCase):
    def setUp(self):
        self.replay = replay_config("/unused")
        self.pr = PullRequest.bind(self.replay, CASE, PR_URL)

    def test_accepts_gh_native_projection_and_pagination_for_assigned_pr(self):
        endpoint = f"repos/{SLUG}/commits/{CASE['head_sha']}/check-runs?per_page=100"
        self.assertEqual(
            gh_argv(["api", endpoint, "-X", "GET", "--paginate", "-q", ".check_runs[].name"], self.pr),
            ["api", endpoint, "--paginate", "--jq=.check_runs[].name"],
        )
        self.assertEqual(
            gh_argv(["pr", "view", PR_URL, "--json", "state,headRefOid", "--jq", "{state,headRefOid}"], self.pr),
            ["pr", "view", "113", f"--repo={HOST}/{SLUG}", "--json=state,headRefOid", "--jq={state,headRefOid}"],
        )
        self.assertIn("--required", gh_argv(["pr", "checks", "113", "--required"], self.pr))
        self.assertEqual(
            keel_argv(["inspect", PR_URL, "-v", "checks", "--json"], self.pr),
            ["inspect", PR_URL, "-v", "checks", "--json"],
        )
        self.assertEqual(
            keel_argv(["work", "inspect", PR_URL, "--view", "state"], self.pr),
            ["work", "inspect", PR_URL, "--view", "state"],
        )

    def test_blocks_scope_escape_and_cli_side_effects(self):
        pull = f"repos/{SLUG}/pulls/113"
        for argv in (
            ["api", pull, "--hostname", "github.com"],
            ["api", pull, "-X", "POST"],
            ["api", pull, "-F", "data=@/tmp/input"],
            ["api", pull, "-H", "Host: github.com"],
            ["api", pull, "--jq", "$ENV"],
            ["api", pull, "--jq", '\"outside \\(env)\"'],
            ["api", f"{ORIGIN}/api/v3/{pull}"],
            ["api", f"{pull}?per_page=100&ref=unauthorized"],
            ["api", f"repos/{SLUG}/pulls/114"],
            ["api", f"repos/{SLUG}/commits/{'2' * 40}/status"],
            ["pr", "view", "113", "-R", f"github.com/{SLUG}"],
            ["pr", "checks", "114"],
            ["pr", "checks", "113", "--watch"],
            ["pr", "view", "113", "--web"],
            ["pr", "merge", "113"],
        ):
            with self.subTest(argv=argv), self.assertRaises(Denied):
                gh_argv(argv, self.pr)

    def test_binds_case_and_loopback_database_before_starting(self):
        with self.assertRaisesRegex(SurfaceStartupError, "PR number differs"):
            with open_surface("gh", self.replay, case=CASE, pr_url=f"{REPO_URL}/pull/114"):
                self.fail("Unbound PR")
        for url in ("postgres://db.example.com/test", "postgres://localhost/test?host=db.example.com",
                    "postgres://localhost/keel_inspect_eval_test?dbname=keel_dev", "postgres://localhost/keel_dev"):
            with self.subTest(url=url), self.assertRaisesRegex(SurfaceStartupError, "loopback PostgreSQL"):
                with open_surface("keel-cli", self.replay, url, case=CASE):
                    self.fail("Unbound database")

    def test_exposes_one_native_mcp_payload(self):
        block = {"type": "text", "text": ' { "value": "raw text" }\n'}
        self.assertEqual(mcp_content({"content": [block]}), block["text"])
        both = {"content": [block], "structuredContent": {"value": "structured"}}
        self.assertEqual(json.loads(mcp_content(both)), both)
        self.assertEqual(json.loads(mcp_content({**both, "content": []})), both["structuredContent"])
        self.assertEqual(json.loads(mcp_content({"content": [block, block]})), [block, block])

    def test_gh_checks_domain_exit_preserves_failed_and_pending_evidence(self):
        args = ["pr", "checks", "113"]
        for code, state in ((1, b"fail"), (8, b"pending")):
            result = CompletedProcess(args, code, b"build\t" + state + b"\n", b"")
            self.assertEqual(cli_status("gh", args, result), "ok")
        self.assertEqual(
            cli_status("gh", args, CompletedProcess(args, 1, b"", b"connection failed")),
            "error",
        )


class NativeSurfaceSmoke(unittest.TestCase):
    @unittest.skipUnless(shutil.which("gh"), "requires gh on PATH")
    def test_gh_help_and_denials_are_model_visible(self):
        with TemporaryDirectory() as home, open_surface("gh", replay_config(home), case=CASE) as surface:
            self.assertIn("gh pr view", surface.cli_usage)
            help_result = json.loads(surface.call("cli", {"argv": ["gh", "api", "--help"]}))
            self.assertEqual(surface.last_status, "ok")
            self.assertEqual(help_result["exit_code"], 0)
            self.assertIn("--jq", help_result["stdout"])
            fields = json.loads(surface.call("cli", {"argv": ["gh", "pr", "view", "113", "--json"]}))
            self.assertIn("headRefOid", fields["stdout"] + fields["stderr"])
            denied = json.loads(surface.call("cli", {"argv": ["gh", "pr", "checks", "999"]}))
            self.assertEqual(surface.last_status, "denied")
            self.assertIn("frozen case", denied["error"])
            surface.call("cli", {})
            self.assertEqual(surface.last_status, "error")

    @unittest.skipUnless(shutil.which("node") and TSX_LOADER.is_file(), "requires Keel's local Node dependencies")
    def test_native_keel_cli_and_mcp_expose_the_same_database_failure(self):
        keel = ["node", "--import", str(TSX_LOADER), str(ROOT / "src/cli/index.ts")]
        db = "postgres://localhost:1/keel_inspect_dummy_test"
        with TemporaryDirectory() as home:
            replay = replay_config(home)
            with open_surface("keel-cli", replay, db, case=CASE, keel=keel) as cli:
                self.assertIn("keel inspect <ref>", cli.cli_usage)
                stdout = cli.call("cli", {"argv": ["keel", "inspect", PR_URL]})
                self.assertEqual(cli.last_status, "error")
            result = json.loads(stdout)
            self.assertEqual(result["exit_code"], 1)
            response = json.loads(result["stdout"])
            self.assertEqual(response["error"]["reason"], "database")
            with open_surface("keel-mcp", replay, db, case=CASE, keel=keel) as mcp:
                self.assertEqual(mcp.server_info["name"], "keel")
                self.assertEqual([tool["name"] for tool in mcp.tools], ["keel_inspect_work"])
                body = mcp.call("keel_inspect_work", {"ref": PR_URL})
                self.assertEqual(mcp.last_status, "error")
                self.assertEqual(json.loads(body), response)
                mcp.call("keel_inspect_work", {"ref": f"{REPO_URL}/pull/114"})
                self.assertEqual(mcp.last_status, "denied")


if __name__ == "__main__":
    unittest.main()
