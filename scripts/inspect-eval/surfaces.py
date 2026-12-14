"""四个真实评测入口，共用冻结 PR 的作用域与模型可见结果格式。"""

from contextlib import contextmanager
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import selectors
import subprocess
import time
from urllib.parse import parse_qsl, urlsplit


CLI_TOOL = {
    "name": "cli",
    "inputSchema": {
        "type": "object",
        "properties": {"argv": {"type": "array", "items": {"type": "string"}}},
        "required": ["argv"],
        "additionalProperties": False,
    },
}
PR_PATH = re.compile(r"/([A-Za-z0-9_-]+)/([A-Za-z0-9_.-]+)/pull/([1-9][0-9]*)")
SHA = re.compile(r"[0-9a-f]{40}")
LOOPBACK = {"localhost", "127.0.0.1", "::1"}
GITHUB_TOOL = "pull_request_read"
KEEL_TOOL = "keel_inspect_work"
GH_HELP_COMMANDS = {(), ("pr",), ("pr", "view"), ("pr", "checks"), ("pr", "diff"), ("api",)}
KEEL_HELP_COMMANDS = {(), ("work",), ("work", "inspect"), ("inspect",)}


class SurfaceStartupError(RuntimeError):
    pass


class Denied(ValueError):
    pass


class RpcError(RuntimeError):
    def __init__(self, error):
        self.error = error
        super().__init__(compact(error))


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def loopback_database(url):
    parts = urlsplit(url or "")
    if parts.scheme not in {"postgres", "postgresql"} or parts.hostname not in LOOPBACK:
        return False
    return (re.fullmatch(r"/keel_(?:inspect|eval)[a-z0-9_]*_test", parts.path) is not None
            and all(key == "sslmode" for key, _ in parse_qsl(parts.query, keep_blank_values=True)))


@dataclass(frozen=True)
class PullRequest:
    url: str
    host: str
    owner: str
    repo: str
    number: int
    head_sha: str | None

    @property
    def slug(self):
        return f"{self.owner}/{self.repo}"

    @property
    def gh_repo(self):
        return f"{self.host}/{self.slug}"

    @classmethod
    def bind(cls, replay, case, pr_url):
        if case is not None and pr_url is None:
            pr_url = f"{replay.repo_url}/pull/{case['number']}"
        url = urlsplit(pr_url or "")
        match = PR_PATH.fullmatch(url.path)
        if (
            url.scheme != "https"
            or url.hostname not in LOOPBACK
            or url.netloc != replay.host
            or url.username is not None
            or url.query
            or url.fragment
            or not match
            or f"{url.scheme}://{url.netloc}{url.path.rsplit('/pull/', 1)[0]}" != replay.repo_url
            or replay.api_root != f"https://{url.netloc}/api/v3"
        ):
            raise ValueError("Expected a PR URL on the configured loopback replay repository")
        owner, repo, number = match.groups()
        head_sha = case.get("head_sha") if case is not None else None
        if case is not None and case["number"] != int(number):
            raise ValueError("PR number differs from the frozen case")
        if head_sha is not None and (not isinstance(head_sha, str) or not SHA.fullmatch(head_sha)):
            raise ValueError("Invalid frozen head SHA")
        return cls(pr_url, url.netloc, owner, repo, int(number), head_sha)


def gh_api_endpoint(endpoint, pr):
    path, separator, query = endpoint.removeprefix("/").partition("?")
    root = f"repos/{pr.slug}"
    pull = f"{root}/pulls/{pr.number}"
    allowed = {pull, *(f"{pull}/{suffix}" for suffix in ("files", "commits", "reviews", "comments"))}
    if pr.head_sha:
        commit = f"{root}/commits/{pr.head_sha}"
        allowed.update(f"{commit}/{suffix}" for suffix in ("check-runs", "status", "statuses"))
    if path not in allowed:
        raise Denied("REST endpoint is outside the assigned PR or frozen head")
    if separator:
        for key, value in parse_qsl(query, keep_blank_values=True, strict_parsing=True):
            if key in {"page", "per_page"} and re.fullmatch(r"[1-9][0-9]{0,3}", value):
                if key != "per_page" or int(value) <= 100:
                    continue
            if key == "filter" and path.endswith("/check-runs") and value in {"latest", "all"}:
                continue
            raise Denied("Unsupported REST query parameter")
    return path + separator + query


# gojq 负责投影，参数通过 argv 传递。禁用输入、模块、环境读取与无界生成。
JQ_RESTRICTED = re.compile(
    r"\b(?:input|inputs|import|include|module|env|ENV|range|repeat|while|until|"
    r"recurse|recurse_down)\b|\\\("
)
GH_FLAGS = {
    "api": {
        "--jq": "jq", "-q": "jq", "--hostname": "host", "--method": "method", "-X": "method",
        "--paginate": "switch", "--slurp": "switch", "--include": "switch", "-i": "switch",
    },
    "view": {"--json": "fields", "--jq": "jq", "-q": "jq", "--comments": "switch", "-c": "switch"},
    "checks": {"--json": "fields", "--jq": "jq", "-q": "jq", "--required": "switch"},
    "diff": {"--name-only": "switch", "--patch": "switch"},
}


def gh_argv(args, pr):
    if tuple(args) == ("help", "formatting"):
        return args
    if args and args[-1] in {"--help", "-h"} and tuple(args[:-1]) in GH_HELP_COMMANDS:
        return args
    if args[:1] == ["api"]:
        command = ["api"]
        operation = "api"
    elif len(args) >= 2 and args[0] == "pr" and args[1] in {"view", "checks", "diff"}:
        command = args[:2]
        operation = args[1]
    else:
        raise Denied("Use a read-only gh PR command, gh api, or --help")

    flags = GH_FLAGS[operation]
    if operation != "api":
        flags = {**flags, "--repo": "repo", "-R": "repo"}
    target = None
    index = len(command)
    options = []
    while index < len(args):
        arg = args[index]
        index += 1
        if not arg.startswith("-"):
            if target is not None:
                raise Denied("Only one PR or REST target is allowed")
            target = arg
            continue
        flag, equals, value = arg.partition("=")
        kind = flags.get(flag)
        if kind is None:
            raise Denied("Unsupported gh option")
        if kind == "switch":
            if equals:
                raise ValueError("Switch options take no value")
            options.append(flag)
            continue
        if not equals:
            if index == len(args):
                if kind == "fields":
                    options.append(flag)
                    continue
                raise ValueError(f"Missing value for {flag}")
            value = args[index]
            index += 1
        if kind == "repo":
            if value not in {pr.gh_repo, pr.slug}:
                raise Denied("Repository differs from the assigned PR")
            continue
        if kind == "host":
            if value != pr.host:
                raise Denied("Host differs from the loopback replay")
            continue
        if kind == "method":
            if value != "GET":
                raise Denied("Only GET is allowed through gh api")
            continue
        if kind == "fields" and not re.fullmatch(r"[A-Za-z][A-Za-z0-9]*(?:,[A-Za-z][A-Za-z0-9]*)*", value):
            raise ValueError("Expected comma-separated gh JSON field names")
        if kind == "jq":
            unquoted = re.sub(r'"(?:\\.|[^"\\])*"', '""', value)
            if JQ_RESTRICTED.search(unquoted) or r"\(" in value:
                raise Denied("Unsupported jq input, module, environment, generator, or interpolation")
        options.append(f"{'--json' if kind == 'fields' else '--jq'}={value}")

    if target is None:
        raise ValueError("Specify the assigned PR or its REST endpoint")
    if operation == "api":
        # gh 的 --hostname 不接受端口，GH_HOST 支持回放的 host:port。
        return command + [gh_api_endpoint(target, pr), *options]
    if target not in {str(pr.number), pr.url}:
        raise Denied("PR target differs from the frozen case")
    return command + [str(pr.number), f"--repo={pr.gh_repo}", *options]


def keel_argv(args, pr):
    if args and args[-1] in {"--help", "-h"} and tuple(args[:-1]) in KEEL_HELP_COMMANDS:
        return args
    if args[:2] == ["work", "inspect"]:
        rest = args[2:]
    elif args[:1] == ["inspect"]:
        rest = args[1:]
    else:
        raise Denied("Use keel inspect, keel work inspect, or --help")
    if pr.url not in rest:
        raise Denied("Use the assigned PR URL")
    options = rest.copy()
    options.remove(pr.url)
    if "--json" in options:
        options.remove("--json")
    if options not in (
        [],
        ["--view", "checks"],
        ["--view", "state"],
        ["--view=checks"],
        ["--view=state"],
        ["-v", "checks"],
        ["-v", "state"],
        ["-v=checks"],
        ["-v=state"],
    ):
        raise ValueError("Expected --view state|checks or --json")
    return args


def cli_result(exit_code, stdout, stderr, error=None):
    output = {"exit_code": exit_code, "stdout": stdout, "stderr": stderr}
    if error:
        output["error"] = error
    return compact(output)


def cli_status(program, args, result):
    # gh pr checks 的表格模式用退出码 1 和 8 表达已读到的失败和待定检查。
    if (
        program == "gh" and args[:2] == ["pr", "checks"]
        and result.returncode in {1, 8} and result.stdout and not result.stderr
    ):
        return "ok"
    return "ok" if result.returncode == 0 else "error"


class StdioMcp:
    def __init__(self, argv, env, cwd, timeout):
        self.process = subprocess.Popen(
            argv, env=env, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        self.timeout = timeout
        self.sequence = 0
        self.stdout = bytearray()
        self.stderr = bytearray()
        self.streams = selectors.DefaultSelector()
        self.streams.register(self.process.stdout, selectors.EVENT_READ, self.stdout)
        self.streams.register(self.process.stderr, selectors.EVENT_READ, self.stderr)

    def close(self):
        try:
            try:
                self.process.stdin.close()
            except BrokenPipeError:
                pass
            try:
                self.process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        finally:
            self.streams.close()
            self.process.stdout.close()
            self.process.stderr.close()

    def send(self, method, params=None, request_id=None):
        message = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        if request_id is not None:
            message["id"] = request_id
        self.process.stdin.write((compact(message) + "\n").encode())
        self.process.stdin.flush()

    def receive(self, deadline):
        while True:
            newline = self.stdout.find(b"\n")
            if newline != -1:
                line = bytes(self.stdout[:newline])
                del self.stdout[:newline + 1]
                if line.strip():
                    try:
                        message = json.loads(line)
                    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                        raise OSError(f"Invalid MCP stdout: {line.decode(errors='replace')}") from exc
                    if not isinstance(message, dict):
                        raise OSError("MCP stdout must contain a JSON-RPC object")
                    return message
                continue
            if not self.streams.get_map():
                raise OSError("MCP server closed stdio before responding")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("Timed out waiting for MCP response")
            for key, _ in self.streams.select(remaining):
                chunk = os.read(key.fd, 65536)
                if chunk:
                    key.data.extend(chunk)
                else:
                    self.streams.unregister(key.fileobj)

    def request(self, method, params=None):
        self.sequence += 1
        self.stderr.clear()
        self.send(method, params, self.sequence)
        deadline = time.monotonic() + self.timeout
        while True:
            response = self.receive(deadline)
            if response.get("id") != self.sequence:
                continue
            if "error" in response:
                raise RpcError(response["error"])
            if not isinstance(response.get("result"), dict):
                raise OSError("MCP response omitted the result object")
            return response["result"]


def mcp_content(result):
    content = result.get("content", [])
    if "structuredContent" in result:
        if content:
            return compact({"structuredContent": result["structuredContent"], "content": content})
        return compact(result["structuredContent"])
    if (
        len(content) == 1
        and content[0].get("type") == "text"
        and isinstance(content[0].get("text"), str)
    ):
        return content[0]["text"]
    return compact(content)


class Surface:
    def __init__(self, name, pr, prefix, env, cwd, timeout):
        self.name = name
        self.pr = pr
        self.prefix = prefix
        self.env = env
        self.cwd = cwd
        self.timeout = timeout
        self.tools = [{**CLI_TOOL, "description": "Run the assigned executable with argv, including its name."}]
        self.last_status = None
        self.server_info = None
        self.protocol_version = None
        self.cli_usage = ""
        self.mcp = None

    def start_cli(self):
        commands = [["pr", "--help"], ["pr", "view", "--help"]] if self.name == "gh" else [["inspect", "--help"]]
        sections = []
        for help_args in commands:
            result = subprocess.run(
                [*self.prefix, *help_args], cwd=self.cwd, env=self.env, stdin=subprocess.DEVNULL,
                capture_output=True, timeout=self.timeout,
            )
            if result.returncode != 0:
                raise SurfaceStartupError(
                    f"CLI --help exited with {result.returncode}: {result.stderr.decode(errors='replace').strip()}"
                )
            usage = result.stdout.decode("utf-8").strip()
            if not usage:
                raise SurfaceStartupError("CLI --help produced empty stdout")
            sections.append(usage)
        self.cli_usage = "\n\n".join(sections)

    def start_mcp(self, expected_name):
        self.mcp = StdioMcp(self.prefix, self.env, self.cwd, self.timeout)
        initialized = self.mcp.request("initialize", {
            "protocolVersion": "2026-07-28",
            "capabilities": {},
            "clientInfo": {"name": "keel-inspect-eval", "version": "1.0.0"},
        })
        self.server_info = initialized["serverInfo"]
        self.protocol_version = initialized["protocolVersion"]
        self.mcp.send("notifications/initialized")
        tools = self.mcp.request("tools/list")
        self.tools = tools["tools"]
        if tools.get("nextCursor") or [tool["name"] for tool in self.tools] != [expected_name]:
            raise ValueError(f"MCP must advertise exactly {expected_name}")

    def call(self, name, arguments):
        self.last_status = "ok"
        try:
            if not isinstance(arguments, dict):
                raise ValueError("Tool arguments must be an object")
            if name != self.tools[0]["name"]:
                raise Denied("Tool is outside the assigned surface")
            if self.mcp is not None:
                return self.call_mcp(name, arguments)
            return self.call_cli(arguments)
        except Denied as exc:
            self.last_status = "denied"
            return compact({"error": str(exc)})
        except RpcError as exc:
            self.last_status = "error"
            return compact({"error": exc.error})
        except (OSError, subprocess.SubprocessError) as exc:
            self.last_status = "infra"
            return self.infrastructure_error(exc)
        except ValueError as exc:
            self.last_status = "error"
            return compact({"error": str(exc)})

    def infrastructure_error(self, error):
        detail = {"error": str(error)}
        if self.mcp is not None and self.mcp.stderr:
            detail["stderr"] = self.mcp.stderr.decode(errors="replace")
        return compact(detail)

    def call_cli(self, arguments):
        argv = arguments.get("argv")
        if (
            arguments.keys() != {"argv"}
            or not isinstance(argv, list)
            or not 2 <= len(argv) <= 24
            or any(not isinstance(arg, str) or not 1 <= len(arg) <= 4096 or "\0" in arg for arg in argv)
        ):
            raise ValueError("Expected a nonempty CLI argument vector")
        program = "gh" if self.name == "gh" else "keel"
        if argv[0] != program:
            raise Denied("Executable is outside the assigned surface")
        validated = gh_argv(argv[1:], self.pr) if program == "gh" else keel_argv(argv[1:], self.pr)
        try:
            result = subprocess.run(
                [*self.prefix, *validated], cwd=self.cwd, env=self.env, stdin=subprocess.DEVNULL,
                capture_output=True, timeout=self.timeout,
            )
        except subprocess.TimeoutExpired as exc:
            self.last_status = "infra"
            return cli_result(
                None, (exc.stdout or b"").decode(errors="replace"), (exc.stderr or b"").decode(errors="replace"),
                f"CLI timed out after {self.timeout} seconds",
            )
        self.last_status = cli_status(program, validated, result)
        return cli_result(
            result.returncode, result.stdout.decode(errors="replace"), result.stderr.decode(errors="replace"),
        )

    def call_mcp(self, name, arguments):
        if name == KEEL_TOOL:
            if arguments.keys() - {"ref", "view"} or not isinstance(arguments.get("ref"), str):
                raise ValueError("Expected a string ref and optional view")
            if arguments["ref"] != self.pr.url:
                raise Denied("Reference differs from the assigned PR URL")
        else:
            properties = self.tools[0]["inputSchema"]["properties"]
            if not arguments.keys() <= properties.keys():
                raise ValueError("Unexpected GitHub tool argument")
            if not {"owner", "repo", "pullNumber"} <= arguments.keys():
                raise ValueError("Specify owner, repo and pullNumber")
            if (
                arguments["owner"] != self.pr.owner
                or arguments["repo"] != self.pr.repo
                or type(arguments["pullNumber"]) is not int
                or arguments["pullNumber"] != self.pr.number
            ):
                raise Denied("GitHub target differs from the assigned PR")
            for key in ("method", "after"):
                if key in arguments and (not isinstance(arguments[key], str) or len(arguments[key]) > 1024):
                    raise ValueError(f"Expected a string of at most 1024 characters for {key}")
            for key in ("page", "perPage"):
                if key in arguments and (type(arguments[key]) is not int or not 1 <= arguments[key] <= 100):
                    raise ValueError(f"Expected an integer between 1 and 100 for {key}")
        result = self.mcp.request("tools/call", {"name": name, "arguments": arguments})
        if result.get("isError"):
            self.last_status = "error"
        return mcp_content(result)


@contextmanager
def open_surface(
    name, replay, db_url=None, github_mcp=None, case=None, *, pr_url=None, keel=None, timeout=20,
):
    surface = None
    try:
        try:
            if name not in {"gh", "github-mcp", "keel-cli", "keel-mcp"}:
                raise ValueError("Unknown benchmark surface")
            pr = PullRequest.bind(replay, case, pr_url)
            env = dict(replay.env)
            cwd = env["HOME"]
            expected_tool = None
            if name == "gh":
                prefix = ["gh"]
                env["GH_HOST"] = pr.host
            elif name == "github-mcp":
                if not github_mcp:
                    raise ValueError("The verified official github-mcp-server binary is required")
                prefix = [
                    str(Path(github_mcp).resolve()), "stdio", "--read-only",
                    f"--tools={GITHUB_TOOL}", "--gh-host", f"https://{pr.host}",
                ]
                expected_tool = GITHUB_TOOL
            else:
                if not loopback_database(db_url):
                    raise ValueError("Keel requires a disposable loopback PostgreSQL URL")
                env["KEEL_DATABASE_URL"] = db_url
                prefix = [os.fspath(keel or "keel")] if not isinstance(keel, (list, tuple)) else list(keel)
                if name == "keel-mcp":
                    prefix += ["mcp"]
                    expected_tool = KEEL_TOOL
            surface = Surface(name, pr, prefix, env, cwd, timeout)
            if expected_tool:
                surface.start_mcp(expected_tool)
            else:
                surface.start_cli()
            if name == "github-mcp" and (
                surface.server_info["name"] != "github-mcp-server"
                or surface.server_info["version"].removeprefix("v") != "2.3.0"
            ):
                raise ValueError("Expected github-mcp-server v2.3.0")
        except (OSError, RuntimeError, ValueError, KeyError) as exc:
            detail = surface.infrastructure_error(exc) if surface else str(exc)
            raise SurfaceStartupError(detail) from exc
        yield surface
    finally:
        if surface is not None and surface.mcp is not None:
            surface.mcp.close()
