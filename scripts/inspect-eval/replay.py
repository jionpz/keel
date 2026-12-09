"""只读 GitHub Enterprise TLS 回放。REST 和 GraphQL 共享一套冻结记录。"""

from contextlib import contextmanager
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import os
import re
import secrets
import ssl
import subprocess
import tempfile
from socketserver import ThreadingUnixStreamServer
from threading import Thread
from urllib.parse import parse_qs, urlencode, urlsplit

from replay_fixtures import (
    BRANCH, FROZEN_AT, REPO, REQUIRED_CHECKS, SNAPSHOTS, cases, evidence_id, frozen_sha,
)

OUTCOMES = {"+": "success", "-": "failure", "~": "pending", "?": "stale", "!": "error", "=": "neutral"}
REPO_PATH = f"/repos/{REPO}"
GH_PR_FEATURES = {
    "PullRequest_fields": {
        "PullRequest": ("number", "state", "headRefOid"),
        "StatusCheckRollupContextConnection": ("nodes", "pageInfo", "totalCount"),
    },
    "PullRequest_fields2": {"WorkflowRun": ("workflow", "event")},
}


@dataclass
class Replay:
    host: str
    ca_file: Path
    env: dict[str, str]
    repo: str = REPO
    requests: list[tuple[str, str, int]] = field(default_factory=list)

    @property
    def origin(self):
        return f"https://{self.host}"

    @property
    def api_root(self):
        return f"{self.origin}/api/v3"

    @property
    def repo_url(self):
        return f"{self.origin}/{self.repo}"


class FrozenGitHub:
    def __init__(self, replay):
        self.replay = replay
        self.repo = {
            "id": 98123, "name": REPO.split("/")[1], "full_name": REPO, "private": False,
            "visibility": "public", "default_branch": BRANCH, "html_url": replay.repo_url,
            "url": replay.api_root + REPO_PATH, "description": "Frozen replay of a sample build repository",
            "owner": {"login": REPO.split("/")[0], "id": 9182, "type": "Organization"},
        }
        self.pulls = {}
        self.commits = {}
        self.runs = {}
        self.jobs = {}
        for number, disposition, title, records, _ in SNAPSHOTS:
            self.add_pull(number, disposition, title, records)

    def add_pull(self, number, disposition, title, records):
        sha = frozen_sha(f"{number}/head")
        previous = frozen_sha(f"{number}/previous")
        url = f"{self.replay.repo_url}/pull/{number}"
        merged = disposition == "MERGED"
        closed = disposition != "OPEN"
        raw = {
            "id": 800000 + number, "node_id": f"PR_{number}", "number": number,
            "state": "closed" if closed else "open", "merged": merged, "html_url": url,
            "url": f"{self.replay.api_root}{REPO_PATH}/pulls/{number}", "title": title,
            "head": {"sha": sha, "ref": f"change/{number}", "label": f"replay-lab:change/{number}", "repo": self.repo},
            "base": {"sha": frozen_sha(f"{number}/base"), "ref": BRANCH, "label": f"replay-lab:{BRANCH}", "repo": self.repo},
            "body": f"{title}. Includes a focused change and a regression check.",
            "user": {"login": "fixture-bot", "id": 9183, "type": "Bot"},
            "draft": False, "locked": False, "created_at": "2026-08-18T12:00:00Z",
            "updated_at": FROZEN_AT, "closed_at": FROZEN_AT if closed else None,
            "merged_at": FROZEN_AT if merged else None, "comments": number % 5,
            "merge_commit_sha": frozen_sha(f"{number}/merge") if merged else None,
            "commits": 2 if "h:" in records else 1, "additions": number - 90,
            "deletions": number % 13, "changed_files": number % 7 + 1,
        }
        self.pulls[number] = raw
        current = {"check_runs": [], "statuses": [], "workflow_runs": []}
        self.commits[sha] = current
        previous_commit = {"check_runs": [], "statuses": [], "workflow_runs": []}
        if "h:" in records:
            self.commits[previous] = previous_commit

        if number == 135:
            for offset in range(110, 9, -1):
                # 一个长矩阵迫使最新提交的必需 check run 跨分页。矩阵项并非必需名称。
                self.add_record(current, "k", f"matrix / integration ({offset - 9})", "+", evidence_id(number, offset), number, sha)
        for record in records.split():
            source, name, outcome, offset = record.split(":")
            target, target_sha = (previous_commit, previous) if source == "h" else (current, sha)
            self.add_record(target, source, name, outcome, evidence_id(number, offset), number, target_sha)

    def add_record(self, target, source, name, outcome, record_id, number, sha):
        conclusion = OUTCOMES[outcome]
        status = "completed" if conclusion != "pending" else ("queued" if number % 2 else "in_progress")
        details = f"{self.replay.repo_url}/pull/{number}/checks?check_run_id={record_id}"
        if source == "s":
            target["statuses"].append({
                "id": record_id, "node_id": f"SC_{record_id}", "context": name,
                "state": conclusion, "target_url": details, "created_at": FROZEN_AT,
                "updated_at": FROZEN_AT, "description": f"{name} reported {conclusion}",
            })
            return
        suite_id = record_id + 1000000
        check_url = f"{self.replay.api_root}{REPO_PATH}/check-runs/{record_id}"
        check = {
            "id": record_id, "node_id": f"CR_{record_id}", "name": name, "head_sha": sha,
            "status": status, "conclusion": conclusion if status == "completed" else None,
            "started_at": FROZEN_AT, "completed_at": FROZEN_AT if status == "completed" else None,
            "details_url": details, "html_url": details, "url": check_url,
            "check_suite": {"id": suite_id},
            "app": {"id": 15368, "slug": "github-actions"} if source == "a" else {"id": 2507, "slug": "fixture-ci"},
            "output": {"title": name, "summary": f"{name} reported {conclusion}", "text": None, "annotations_count": 0},
        }
        target["check_runs"].append(check)
        if source != "a":
            return
        run_id = record_id + 2000000
        run = {
            "id": run_id, "node_id": f"WR_{run_id}", "name": "CI",
            "head_sha": sha, "check_suite_id": suite_id, "run_attempt": 2,
            "status": status, "conclusion": check["conclusion"], "event": "pull_request",
            "head_branch": f"change/{number}", "pull_requests": [{"number": number, "head": {"sha": sha}}],
        }
        target["workflow_runs"].append(run)
        self.runs[run_id] = run
        self.jobs[run_id] = [{
            "id": record_id + 3000000, "check_run_url": check_url, "head_sha": sha, "run_id": run_id,
            "run_attempt": run["run_attempt"], "name": name, "status": status, "conclusion": check["conclusion"],
        }]

    def page(self, path, query, key, entries, **extra):
        page = int(query.get("page", ["1"])[0])
        size = int(query.get("per_page", ["30"])[0])
        if page < 1 or not 1 <= size <= 100:
            raise ValueError("invalid page or per_page")
        offset = (page - 1) * size
        headers = {}
        if offset + size < len(entries):
            params = {**query, "page": [str(page + 1)]}
            headers["Link"] = f'<{self.replay.origin}{path}?{urlencode(params, doseq=True)}>; rel="next"'
        batch = entries[offset:offset + size]
        payload = {**extra, "total_count": len(entries), key: batch} if key else batch
        return 200, payload, headers

    def rest(self, path, query):
        leaf = path.removeprefix(f"/api/v3{REPO_PATH}")
        if leaf == path:
            return 404, {"message": "Not Found"}, {}
        if not leaf:
            return 200, self.repo, {}
        pr = re.fullmatch(r"/pulls/(\d+)", leaf)
        if pr and (number := int(pr[1])) in self.pulls:
            return 200, self.pulls[number], {}
        commit = re.fullmatch(r"/commits/([0-9a-f]{40})/(check-runs|status|statuses)", leaf)
        if commit and (sha := commit[1]) in self.commits:
            records = self.commits[sha]
            if commit[2] == "check-runs":
                return self.page(path, query, "check_runs", records["check_runs"])
            statuses = records["statuses"]
            if commit[2] == "statuses":
                return self.page(path, query, None, statuses)
            states = {status["state"] for status in statuses}
            state = "failure" if states & {"failure", "error"} else "pending" if not states or "pending" in states else "success"
            return self.page(path, query, "statuses", statuses, state=state, sha=sha)
        if leaf == "/actions/runs" and (sha := query.get("head_sha", [""])[0]) in self.commits:
            return self.page(path, query, "workflow_runs", self.commits[sha]["workflow_runs"])
        workflow = re.fullmatch(r"/actions/runs/(\d+)(/jobs)?", leaf)
        if workflow and (run_id := int(workflow[1])) in self.runs:
            if workflow[2]:
                return self.page(path, query, "jobs", self.jobs[run_id])
            return 200, self.runs[run_id], {}
        return 404, {"message": "Not Found"}, {}

    def graphql_pull(self, raw, query, cursor):
        sha = raw["head"]["sha"]
        pull = {
            "id": raw["node_id"], "number": raw["number"], "title": raw["title"],
            "url": raw["html_url"], "body": raw["body"], "headRefOid": sha,
            "headRefName": raw["head"]["ref"], "baseRefName": raw["base"]["ref"],
            "baseRefOid": raw["base"]["sha"],
            "state": "MERGED" if raw["merged"] else raw["state"].upper(),
            "closed": raw["state"] == "closed",
            "mergedAt": raw["merged_at"], "closedAt": raw["closed_at"], "isDraft": raw["draft"],
            "createdAt": raw["created_at"], "updatedAt": raw["updated_at"],
        }
        if "statusCheckRollup" not in query:
            return pull
        snapshot = self.commits[sha]
        contexts = [{
            "__typename": "CheckRun", "name": run["name"], "databaseId": run["id"],
            "status": run["status"].upper(), "conclusion": run["conclusion"].upper() if run["conclusion"] else None,
            "detailsUrl": run["details_url"], "startedAt": run["started_at"],
            "completedAt": run["completed_at"], "isRequired": run["name"] in REQUIRED_CHECKS,
            "checkSuite": {
                "workflowRun": {"event": "pull_request", "workflow": {"name": "CI"}}
                if run["app"]["slug"] == "github-actions" else None,
            },
        } for run in snapshot["check_runs"]]
        contexts.extend({
            "__typename": "StatusContext", "context": status["context"], "databaseId": status["id"],
            "state": status["state"].upper(), "targetUrl": status["target_url"],
            "createdAt": status["created_at"], "description": status["description"],
            "isRequired": status["context"] in REQUIRED_CHECKS,
        } for status in snapshot["statuses"])
        if "databaseId" not in query:
            for record in contexts:
                del record["databaseId"]
        offset = int(cursor) if cursor else 0
        limit_match = re.search(r"contexts\(\s*first:\s*(\d+)", query)
        limit = int(limit_match[1]) if limit_match else 100
        end = min(offset + limit, len(contexts))
        commit = {"oid": sha, "statusCheckRollup": None}
        if contexts:
            states = {run["conclusion"] or "pending" for run in snapshot["check_runs"]}
            states.update(status["state"] for status in snapshot["statuses"])
            state = "FAILURE" if states & {"failure", "error", "stale"} else "PENDING" if "pending" in states else "SUCCESS"
            commit["statusCheckRollup"] = {
                "state": state, "contexts": {"nodes": contexts[offset:end], "totalCount": len(contexts),
                "pageInfo": {"hasNextPage": end < len(contexts), "endCursor": str(end) if end else None}},
            }
        # gh 使用 statusCheckRollup: commits(last:1) 的 alias。
        pull["statusCheckRollup"] = {"nodes": [{"commit": commit}]}
        return pull

    def graphql(self, request):
        query = request["query"]
        variables = request.get("variables") or {}
        if re.search(r"\b(mutation|subscription)\b", query):
            return 405, {"errors": [{"message": "Read-only replay"}]}, {}
        operation = re.search(r"\bquery\s+([A-Za-z_][A-Za-z_0-9]*)\b", query)
        if operation and (features := GH_PR_FEATURES.get(operation[1])) and "__type(" in query:
            data = {name: {"fields": [{"name": field} for field in names]} for name, names in features.items()}
            return 200, {"data": data}, {}
        if re.search(r"\bquery\s+PullRequestByNumber\b", query):
            if f'{variables.get("owner")}/{variables.get("repo")}' == REPO:
                raw = self.pulls.get(int(variables.get("pr_number", 0)))
                if raw is not None:
                    return 200, {"data": {"repository": {"pullRequest": self.graphql_pull(raw, query, None)}}}, {}
        elif re.search(r"\bquery\s+PullRequestStatusChecks\b", query):
            match = re.fullmatch(r"PR_(\d+)", str(variables.get("id", "")))
            if match and (raw := self.pulls.get(int(match[1]))):
                return 200, {"data": {"node": self.graphql_pull(raw, query, variables.get("endCursor"))}}, {}
        return 200, {"errors": [{"message": "Unsupported frozen GraphQL query or PR not found"}]}, {}


class ReplayHandler(BaseHTTPRequestHandler):
    timeout = 5

    def do_GET(self):
        self.respond()

    def do_POST(self):
        self.respond()

    def do_PATCH(self):
        self.respond()

    def do_DELETE(self):
        self.respond()

    def do_PUT(self):
        self.respond()

    def log_message(self, *_args):
        pass

    def respond(self):
        replay = self.server.github.replay
        url = urlsplit(self.path)
        token = self.headers.get("Authorization", "").split()
        if self.headers.get("Host") != replay.host:
            status, body, headers = 400, {"message": "Invalid replay origin"}, {}
        elif len(token) != 2 or token[0].lower() not in {"bearer", "token"} or token[1] != replay.env["GH_ENTERPRISE_TOKEN"]:
            status, body, headers = 401, {"message": "Bad credentials"}, {}
        else:
            try:
                if self.command == "GET" and "diff" not in self.headers.get("Accept", ""):
                    status, body, headers = self.server.github.rest(url.path, parse_qs(url.query))
                elif self.command == "POST" and url.path == "/api/graphql":
                    length = int(self.headers.get("Content-Length", 0))
                    if not 0 < length <= 64 * 1024:
                        raise ValueError("invalid GraphQL body length")
                    status, body, headers = self.server.github.graphql(json.loads(self.rfile.read(length)))
                else:
                    status, body, headers = 405, {"message": "Read-only replay"}, {}
            except (TypeError, ValueError, KeyError, AttributeError):
                status, body, headers = 400, {"message": "Malformed replay request"}, {}
        replay.requests.append((self.command, self.path, status))
        payload = json.dumps(body, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("X-GitHub-Enterprise-Version", "3.17.0")
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(payload)


@contextmanager
def replay_server(port=0):
    """启动临时 HTTPS 回放。调用方使用返回的 env 启动客户端。"""
    with tempfile.TemporaryDirectory(prefix="keel-pr-", dir="/tmp") as folder:
        directory = Path(folder)
        cert = directory / "cert.pem"
        key = directory / "key.pem"
        home = directory / "home"
        home.mkdir()
        empty_ca_dir = directory / "roots"
        empty_ca_dir.mkdir()
        path = os.environ.get("PATH", os.defpath)
        env = {"PATH": path, "HOME": str(home), "XDG_CONFIG_HOME": str(home), "XDG_CACHE_HOME": str(home)}
        subprocess.run([
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1",
            "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
            "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", str(key), "-out", str(cert),
        ], check=True, capture_output=True, env=env, timeout=15)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(cert, key)
        socket_path = directory / "gh.sock"
        gh_config = home / "gh"
        gh_config.mkdir()
        # gh 在 macOS 上使用系统证书。本机专用 socket 与 HTTPS 共享同一个回放处理器。
        (gh_config / "config.yml").write_text(f"http_unix_socket: {socket_path}\n")
        with (ThreadingHTTPServer(("127.0.0.1", port), ReplayHandler) as server,
              ThreadingUnixStreamServer(str(socket_path), ReplayHandler) as gh_server):
            host = f"localhost:{server.server_port}"
            token = "fixture-only-" + secrets.token_hex(12)
            env.update({
                "GH_CONFIG_DIR": str(home / "gh"), "GH_HOST": host,
                "GH_ENTERPRISE_TOKEN": token, "GH_PROMPT_DISABLED": "1", "GH_NO_UPDATE_NOTIFIER": "1",
                "GH_NO_EXTENSION_UPDATE_NOTIFIER": "1", "GH_TELEMETRY": "false",
                "GITHUB_HOST": f"https://{host}", "GITHUB_PERSONAL_ACCESS_TOKEN": token,
                "GITHUB_READ_ONLY": "true", "KEEL_GITHUB_ENTERPRISE_HOSTS": host,
                "KEEL_GITHUB_API_ROOT": f"https://{host}/api/v3", "NODE_EXTRA_CA_CERTS": str(cert),
                "SSL_CERT_FILE": str(cert), "SSL_CERT_DIR": str(empty_ca_dir),
                "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
                "LC_ALL": "C", "NO_COLOR": "1", "TERM": "dumb", "TZ": "UTC",
            })
            replay = Replay(host, cert, env)
            gh_server.github = server.github = FrozenGitHub(replay)
            server.socket = context.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
            gh_thread = Thread(target=gh_server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
            thread.start()
            gh_thread.start()
            try:
                yield replay
            finally:
                server.shutdown()
                gh_server.shutdown()
                thread.join()
                gh_thread.join()
