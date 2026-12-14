"""离线验证冻结数据。用 --native 加跑实际 gh、官方 GitHub MCP 与 Keel。"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import json
from pathlib import Path
import ssl
import subprocess
from types import SimpleNamespace
import unittest
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from replay import FrozenGitHub, REPO_PATH, Replay, ReplayHandler, cases, replay_server
from replay_fixtures import REQUIRED_CHECKS, frozen_sha


def pull_query(replay, number, fields):
    owner, repo = replay.repo.split("/")
    return {
        "query": (
            "query PullRequestByNumber($owner:String!, $repo:String!, $pr_number:Int!) {"
            "repository(owner:$owner,name:$repo) { pullRequest(number:$pr_number) {"
            + fields + "} } }"
        ),
        "variables": {"owner": owner, "repo": repo, "pr_number": number},
    }


ROLLUP = (
    "statusCheckRollup: commits(last:1) { nodes { commit { oid statusCheckRollup { "
    "contexts(first:100) { nodes { __typename "
    "... on CheckRun { databaseId name conclusion status } "
    "... on StatusContext { databaseId context state } } pageInfo { hasNextPage endCursor } } } } } }"
)


class FrozenReplayTest(unittest.TestCase):
    def setUp(self):
        self.replay = Replay("localhost:31951", Path("nonexistent"), {"GH_ENTERPRISE_TOKEN": "test-only"})
        self.github = FrozenGitHub(self.replay)

    def request(self, path, *, method="GET", body=None, token="test-only", host=None):
        content = json.dumps(body).encode() if body is not None else b""
        auth = "" if token is None else f"Bearer {token}"
        socket = SimpleNamespace()
        socket.makefile = lambda *_args: BytesIO(
            f"{method} {path} HTTP/1.1\r\nHost: {host or self.replay.host}\r\n"
            f"Authorization: {auth}\r\nContent-Length: {len(content)}\r\n\r\n".encode() + content,
        )
        socket.settimeout = lambda _timeout: None
        response = BytesIO()
        socket.sendall = response.write
        ReplayHandler(socket, ("127.0.0.1", 0), SimpleNamespace(github=self.github))
        head, _, raw = response.getvalue().partition(b"\r\n\r\n")
        headers = dict(line.decode().split(": ", 1) for line in head.split(b"\r\n")[1:])
        return int(head.split()[1]), json.loads(raw), headers

    def rest(self, leaf):
        status, result, headers = self.request("/api/v3" + REPO_PATH + leaf)
        self.assertEqual(status, 200, result)
        return result, headers

    def graphql(self, body):
        status, result, _ = self.request("/api/graphql", method="POST", body=body)
        self.assertEqual(status, 200, result)
        self.assertIn("data", result)
        return result["data"]

    def test_frozen_source_and_gold_agree_across_rest_and_graphql(self):
        sample = cases()
        self.assertEqual(len(sample), 36)
        self.assertEqual(len({case["head_sha"] for case in sample}), len(sample))
        self.assertSetEqual({case["gold"]["disposition"] for case in sample}, {"OPEN", "CLOSED", "MERGED"})
        self.assertEqual(sum(case["kind"] == "state" for case in sample), 12)
        for case in sample:
            with self.subTest(case=case["id"]):
                number = case["number"]
                sha = case["head_sha"]
                raw, _ = self.rest(f"/pulls/{number}")
                expected_state = "MERGED" if raw["merged"] else raw["state"].upper()
                self.assertEqual(raw["head"]["sha"], sha)
                self.assertEqual(expected_state, case["gold"]["disposition"])
                data = self.graphql(pull_query(self.replay, number, "state headRefOid " + ROLLUP))
                graph = data["repository"]["pullRequest"]
                self.assertEqual((graph["state"], graph["headRefOid"]), (expected_state, sha))
                rest_runs, headers = self.rest(f"/commits/{sha}/check-runs?per_page=100&filter=all")
                runs = rest_runs["check_runs"]
                statuses, _ = self.rest(f"/commits/{sha}/status?per_page=100")
                self.assertEqual(self.rest(f"/commits/{sha}/statuses?per_page=100")[0], statuses["statuses"])
                graph_commit = graph["statusCheckRollup"]["nodes"][0]["commit"]
                rollup = graph_commit["statusCheckRollup"]
                self.assertEqual(graph_commit["oid"], statuses["sha"])
                graph_records = rollup["contexts"]["nodes"] if rollup else []
                if "Link" in headers:
                    next_url = urlsplit(headers["Link"].split(">", 1)[0][1:])
                    self.assertEqual(next_url.netloc, self.replay.host)
                    rest_page, _ = self.rest(f"/commits/{sha}/check-runs?{next_url.query}")
                    runs += rest_page["check_runs"]
                    data = self.graphql({
                        "query": "query PullRequestStatusChecks { node(id:$id) { " + ROLLUP + " } }",
                        "variables": {"id": raw["node_id"], "endCursor": rollup["contexts"]["pageInfo"]["endCursor"]},
                    })
                    second = data["node"]["statusCheckRollup"]["nodes"][0]["commit"]["statusCheckRollup"]
                    graph_records += second["contexts"]["nodes"]
                    self.assertFalse(second["contexts"]["pageInfo"]["hasNextPage"])
                self.assertEqual(len(runs), rest_runs["total_count"])
                self.assertTrue(all(run["head_sha"] == sha for run in runs))
                raw_records = {
                    **{run["id"]: (run["name"], run["conclusion"] or "pending", "check_run") for run in runs},
                    **{row["id"]: (row["context"], row["state"], "commit_status") for row in statuses["statuses"]},
                }
                graph_facts = {
                    row["databaseId"]: (
                        (row["name"], (row["conclusion"] or "pending").lower(), "check_run")
                        if row["__typename"] == "CheckRun" else (row["context"], row["state"].lower(), "commit_status")
                    ) for row in graph_records
                }
                self.assertEqual(graph_facts, raw_records)
                for name, expected in case["gold"].get("checks", {}).items():
                    match = {result for check, result, _ in raw_records.values() if check == name}
                    if expected == "missing":
                        self.assertEqual(match, set())
                    elif expected == "ambiguous":
                        self.assertEqual(match, {"success", "failure"})
                    else:
                        self.assertEqual(match, {expected})
                    for reference in case["gold_evidence"][name]:
                        self.assertEqual(raw_records[int(reference["id"])], (name, expected, reference["source"]))

    def test_old_sha_keeps_its_own_evidence(self):
        head, _ = self.rest(f"/commits/{frozen_sha('117/head')}/check-runs")
        old, _ = self.rest(f"/commits/{frozen_sha('117/previous')}/check-runs")
        self.assertNotIn("build", {check["name"] for check in head["check_runs"]})
        self.assertEqual(
            [(run["id"], run["name"], run["conclusion"], run["head_sha"]) for run in old["check_runs"]],
            [(117001, "build", "success", frozen_sha("117/previous"))],
        )

    def test_actions_job_and_pr_bind_to_same_head_and_attempt(self):
        sha = frozen_sha("113/head")
        runs, _ = self.rest(f"/actions/runs?head_sha={sha}")
        run, = runs["workflow_runs"]
        job, = self.rest(f"/actions/runs/{run['id']}/jobs?filter=latest")[0]["jobs"]
        checks, _ = self.rest(f"/commits/{sha}/check-runs")
        check = next(check for check in checks["check_runs"] if check["name"] == "build")
        self.assertEqual(run["pull_requests"], [{"number": 113, "head": {"sha": sha}}])
        self.assertEqual(job["head_sha"], check["head_sha"])
        self.assertEqual(job["run_attempt"], self.rest(f"/actions/runs/{run['id']}")[0]["run_attempt"])
        self.assertEqual(job["check_run_url"], check["url"])
        self.assertEqual(run["check_suite_id"], check["check_suite"]["id"])

    def test_gh_checks_feature_detection(self):
        query = """
            query PullRequest_fields2 {
                WorkflowRun: __type(name: "WorkflowRun") { fields(includeDeprecated: true) { name } }
            }
        """
        self.assertIn({"name": "event"}, self.graphql({"query": query})["WorkflowRun"]["fields"])

    def test_unknown_targets_and_writes_are_rejected(self):
        pr_path = f"/api/v3{REPO_PATH}/pulls/113"
        self.assertEqual(self.request(pr_path, token=None)[0], 401)
        self.assertEqual(self.request(pr_path, host="wrong.local")[0], 400)
        self.assertEqual(self.request(pr_path, method="PATCH")[0], 405)
        self.assertEqual(self.request("/api/graphql", method="POST", body={"query": "mutation { x }"})[0], 405)
        self.assertEqual(self.request(f"/api/v3{REPO_PATH}/pulls/9999")[0], 404)
        self.assertEqual(self.request(f"/api/v3{REPO_PATH}/commits/{'f' * 40}/status")[0], 404)
        self.assertEqual(self.request("/api/v3/repos/other/fixture/pulls/113")[0], 404)
        self.assertEqual(self.replay.requests[-1], ("GET", "/api/v3/repos/other/fixture/pulls/113", 404))


PROVIDER_PROBE = """
import { GitHubProvider } from './src/fact/github-provider.ts';
const [remoteUrl, numberArg, ...requiredChecks] = process.argv.slice(1);
const api = new GitHubProvider();
const number = Number(numberArg);
const pr = await api.getPullRequest({repoId:'replay-contract', remoteUrl, number});
if (!pr.ok) throw new Error(JSON.stringify(pr.error));
const result = await api.getRequiredCheckEvidence({remoteUrl, prNumber:number, headSha:pr.value.headSha, requiredChecks});
if (!result.ok) throw new Error(JSON.stringify(result.error));
console.log(JSON.stringify({
  disposition: pr.value.merged ? 'MERGED' : pr.value.state.toUpperCase(),
  headSha: pr.value.headSha,
  evidence: Object.fromEntries(result.value.evidence),
  issues: Object.fromEntries(result.value.issues),
}));
"""


def native_contract(replay, github_mcp, db_url=None, keel=None):
    """使用真实子进程核对冻结 PR 的状态、提交和检查来源。"""
    from scoring import positive_supported, pr_supported, result_nodes
    from surfaces import open_surface

    test = unittest.TestCase()
    repository = Path(__file__).resolve().parents[2]
    sample = {case["number"]: case for case in cases()}
    token = replay.env["GH_ENTERPRISE_TOKEN"]
    url = f"{replay.api_root}{REPO_PATH}"
    trust = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    trust.load_verify_locations(cafile=replay.ca_file)
    with urlopen(Request(url, headers={"Authorization": f"Bearer {token}"}), context=trust, timeout=5) as response:
        test.assertEqual(json.load(response)["full_name"], replay.repo)
    with test.assertRaises(HTTPError) as missing_auth:
        urlopen(url, context=trust, timeout=5)
    test.assertEqual(missing_auth.exception.code, 401)
    with test.assertRaises(URLError) as untrusted:
        urlopen(url, context=ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT), timeout=5)
    test.assertIsInstance(untrusted.exception.reason, ssl.SSLCertVerificationError)

    for number in (101, 103, 113, 117, 124, 127, 130, 135):
        case = sample[number]
        sha = case["head_sha"]
        gold = case["gold"]
        history_start = len(replay.requests)
        with open_surface("gh", replay, case=case) as gh:
            results = [gh.call("cli", {"argv": ["gh", "pr", "view", str(number), "--json", "number,state,headRefOid"]})]
            if case["check_names"]:
                for endpoint in ("check-runs", "status"):
                    target = f"repos/{replay.repo}/commits/{sha}/{endpoint}?per_page=100"
                    results.append(gh.call("cli", {"argv": ["gh", "api", target, "--paginate", "--slurp"]}))
            test.assertEqual(gh.last_status, "ok", results[-1])
            if number == 135:
                projected = gh.call("cli", {"argv": ["gh", "pr", "checks", str(number), "--required", "--json", "name,state"]})
                test.assertEqual(gh.last_status, "ok", projected)
                test.assertEqual(
                    {row["name"]: row["state"].lower() for row in json.loads(json.loads(projected)["stdout"])},
                    gold["checks"],
                )
        assert_surface_facts(test, results, case, pr_supported, positive_supported, result_nodes)
        test.assertTrue(any(method == "POST" and path == "/api/graphql" and status == 200
                            for method, path, status in replay.requests[history_start:]))

        with open_surface("github-mcp", replay, github_mcp=github_mcp, case=case) as mcp:
            owner, repo = replay.repo.split("/")
            common = {"owner": owner, "repo": repo, "pullNumber": number}
            results = [mcp.call("pull_request_read", {**common, "method": "get"})]
            if case["check_names"]:
                for method in ("get_check_runs", "get_status"):
                    results.append(mcp.call("pull_request_read", {**common, "method": method, "perPage": 100}))
                if number == 135:
                    results.append(mcp.call("pull_request_read", {**common, "method": "get_check_runs", "page": 2, "perPage": 100}))
            test.assertEqual(mcp.last_status, "ok", results[-1])
        assert_surface_facts(test, results, case, pr_supported, positive_supported, result_nodes)

        probe = subprocess.run([
            "node", "--import", "tsx", "--input-type=module", "-e", PROVIDER_PROBE,
            replay.repo_url, str(number), *REQUIRED_CHECKS,
        ], cwd=repository, env=replay.env, check=True, capture_output=True, text=True, timeout=20)
        provider = json.loads(probe.stdout)
        test.assertEqual((provider["disposition"], provider["headSha"]), (gold["disposition"], sha))
        for name, expected in gold.get("checks", {}).items():
            evidence = provider["evidence"].get(name, [])
            if expected in {"ambiguous", "stale"}:
                test.assertEqual(provider["issues"].get(name), expected)
            test.assertEqual(
                evidence,
                [{**reference, "conclusion": expected} for reference in case["gold_evidence"][name]],
            )
        if db_url:
            verify_keel_transports(test, replay, case, db_url, keel, pr_supported, positive_supported, result_nodes)
    print(f"Verified gh, official GitHub MCP and GitHubProvider on 8 snapshots over {replay.host}")
    if db_url:
        print("Verified CLI and MCP Keel facts and evidence equality on all 8 snapshots")


def assert_surface_facts(test, results, case, pr_supported, positive_supported, result_nodes):
    nodes = [node for result in results for node in result_nodes(result)]
    gold = {**case["gold"], "headSha": case["head_sha"]}
    test.assertTrue(pr_supported(nodes, gold, case["number"]), (case["id"], results))
    for name, references in case["gold_evidence"].items():
        for reference in references:
            # 官方 GitHub MCP 省略 commit-status 数字 ID，但保留 commit SHA、上下文和结论。
            bound_status = reference["source"] == "commit_status" and any(
                node.get("sha") == gold["headSha"] and any(
                    status.get("context") == name and status.get("state") == gold["checks"][name]
                    and ("id" not in status or str(status["id"]) == reference["id"])
                    for status in node["statuses"]
                )
                for node in nodes if isinstance(node.get("statuses"), list)
            )
            test.assertTrue(
                bound_status or positive_supported(nodes, name, gold["checks"][name], gold["headSha"], reference),
                (case["id"], name, reference, results),
            )


def verify_keel_transports(test, replay, case, db_url, keel, pr_supported, positive_supported, result_nodes):
    from surfaces import open_surface

    ref = f"{replay.repo_url}/pull/{case['number']}"
    with open_surface("keel-cli", replay, db_url=db_url, case=case, keel=keel) as cli:
        cli_result = cli.call("cli", {"argv": ["keel", "work", "inspect", ref, "--json"]})
        test.assertEqual(cli.last_status, "ok", cli_result)
    with open_surface("keel-mcp", replay, db_url=db_url, case=case, keel=keel) as mcp:
        mcp_result = mcp.call("keel_inspect_work", {"ref": ref})
        test.assertEqual(mcp.last_status, "ok", mcp_result)
    test.assertEqual(json.loads(json.loads(cli_result)["stdout"]), json.loads(mcp_result))
    assert_surface_facts(test, [mcp_result], case, pr_supported, positive_supported, result_nodes)
    pr = json.loads(mcp_result)["value"]["pr"]
    for view in ("state", "checks"):
        with open_surface("keel-cli", replay, db_url=db_url, case=case, keel=keel) as cli:
            result = cli.call("cli", {"argv": ["keel", "inspect", ref, "-v", view]})
            test.assertEqual(cli.last_status, "ok", result)
            projected = json.loads(json.loads(result)["stdout"])
        with open_surface("keel-mcp", replay, db_url=db_url, case=case, keel=keel) as mcp:
            test.assertEqual(json.loads(mcp.call("keel_inspect_work", {"ref": ref, "view": view})), projected)
        test.assertEqual(projected["value"], pr if view == "checks" else {
            "number": case["number"], "disposition": case["gold"]["disposition"],
        })



def audit_recording(directory, replay, github_mcp, db_url, keel):
    from run import canonical, cold_surface, digest, dispatch_tool, read_journal, SYSTEM

    manifest = json.loads((directory / "manifest.json").read_text())
    if digest(SYSTEM) != manifest["system_prompt_sha256"]:
        raise ValueError("录制时的提问契约与当前版本不同")
    corpus = {case["id"]: case for case in cases()}
    schedule = [spec for group in manifest["schedule"] for spec in group]
    if any(corpus.get(case["id"]) != case for case in manifest["cases"]):
        raise ValueError("快照与金标和录制时间不一致")

    def check(spec):
        case = corpus[spec["case_id"]]
        name = spec["surface"]
        stem = f"{spec['ordinal']:04d}-{case['id']}-{spec['repeat']}-{name}"
        events = read_journal(directory / "transcripts" / (stem + ".jsonl"))
        if not events or events[0].get("spec") != spec or events[-1]["event"] != "end":
            raise ValueError(f"{stem}: 缺少完整的尝试记录")
        discovery = next(e for e in events if e["event"] == "discovery")
        results = [e for e in events if e["event"] == "tool_result"]
        with cold_surface(replay, name, case, db_url, github_mcp, keel, 20) as surface:
            if canonical(surface.tools) != canonical(discovery["native_tools"]):
                raise ValueError(f"{stem}: 工具定义已改变")
            if (getattr(surface, "cli_usage", "") or "") != discovery.get("cli_usage", ""):
                raise ValueError(f"{stem}: CLI 原生帮助说明已改变")
            for event in results:
                seen = dispatch_tool(surface, event["name"], event["arguments"], db_url)
                if seen != (event["content"], event["status"]):
                    raise ValueError(f"{stem}: 第 {event['call']} 次调用的内容或状态已改变")
        return len(results)

    with ThreadPoolExecutor(max_workers=3) as pool:
        count = sum(pool.map(check, schedule))
    print(f"Verified {len(schedule)} cold discoveries and {count} recorded tool results byte-for-byte")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--native", action="store_true")
    parser.add_argument("--github-mcp", type=Path)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--recording", type=Path, help="逐条复核完整记录的工具定义、返回字节与状态")
    parser.add_argument("--db-url", help="专用的可丢弃 loopback PostgreSQL")
    parser.add_argument("--keel", action="append", help="Keel argv 前缀，每个参数传一次")
    args = parser.parse_args()
    if args.native and not args.github_mcp:
        parser.error("--native requires the official --github-mcp binary")
    if args.recording and not (args.native and args.db_url):
        parser.error("--recording requires --native and --db-url")
    if args.recording:
        args.port = json.loads((args.recording / "replay-binding.json").read_text())["port"]
    unit_tests = unittest.main(argv=[__file__], exit=False)
    if not unit_tests.result.wasSuccessful():
        raise SystemExit(1)
    if args.native:
        with replay_server(port=args.port) as replay:
            if args.db_url:
                from run import prepare_repo
                prepare_repo(replay, args.db_url, args.keel or ["keel"])
            if args.recording:
                audit_recording(args.recording, replay, args.github_mcp, args.db_url, args.keel)
            else:
                native_contract(replay, args.github_mcp, args.db_url, args.keel)
