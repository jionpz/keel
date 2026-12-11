"""离线按冻结 gold 及模型实际读到的来源评分。"""

import json
import math
import random
import re
from collections import Counter


PAIRS = {"CLI": ("gh", "keel-cli"), "MCP": ("github-mcp", "keel-mcp")}
SOURCE_NAMES = {"check_run", "commit_status"}


def object_pairs(items):
    result = {}
    for key, value in items:
        if key in result:
            raise ValueError(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def parse_json(text):
    try:
        return json.loads(text, object_pairs_hook=object_pairs)
    except (ValueError, TypeError, RecursionError):
        return None


def object_nodes(value):
    if isinstance(value, dict):
        yield value
        for nested in value.values():
            yield from object_nodes(nested)
    elif isinstance(value, list):
        for nested in value:
            yield from object_nodes(nested)


def result_nodes(content):
    for node in object_nodes(parse_json(content)):
        yield node
        for key in ("stdout", "text"):
            if isinstance(node.get(key), str):
                decoder = json.JSONDecoder(object_pairs_hook=object_pairs)
                text = node[key].lstrip()
                while text:
                    try:
                        value, end = decoder.raw_decode(text)
                    except (ValueError, RecursionError):
                        break
                    yield from object_nodes(value)
                    text = text[end:].lstrip()


def call_args(event):
    args = parse_json(event["arguments"])
    return args if isinstance(args, dict) else {}


def cli_projection(argv):
    for i, arg in enumerate(argv):
        flag, equal, value = arg.partition("=")
        if flag in {"--jq", "-q"}:
            return value if equal else next(iter(argv[i + 1:]), "")
    return None


def evidence_nodes(event):
    argv = call_args(event).get("argv", [])
    projection = cli_projection(argv)
    if projection:
        # 不把在过滤器中生成的常量、重写字段或构造的空清单当作原始观测。
        if re.search(r'(?<![!=<>])=(?!=)|:\s*(?:"[^"]*"|-?[0-9]|true|false|null|\[\s*\])|\b(?:sub|gsub)\s*\(', projection):
            return []
        if argv[:3] == ["gh", "pr", "view"] and projection.strip() == ".state":
            payload = parse_json(event["content"])
            state = payload.get("stdout") if isinstance(payload, dict) else None
            if isinstance(state, str) and state.strip().strip('"') in {"OPEN", "CLOSED", "MERGED"}:
                return [{"state": state.strip().strip('"')}]
    return list(result_nodes(event["content"]))


def source_kind(event):
    args = call_args(event)
    argv = args.get("argv", [])
    if event.get("name") == "keel_inspect_work" or argv[:3] == ["keel", "work", "inspect"] or argv[:2] == ["keel", "inspect"]:
        return "keel"
    if argv[:3] == ["gh", "pr", "view"]:
        return "view"
    if argv[:3] == ["gh", "pr", "checks"]:
        return "checks"
    if argv[:2] == ["gh", "api"]:
        for arg in argv[2:]:
            if arg.startswith(("repos/", "/repos/")):
                return arg.split("?", 1)[0].rsplit("/", 1)[-1]
    return args.get("method", "")


def pr_supported(nodes, gold, number):
    for node in nodes:
        if node.get("number", number) != number:
            continue
        state = node.get("disposition", node.get("state"))
        if not isinstance(state, str):
            continue
        if state == "closed" and not ({"merged", "merged_at"} & node.keys()):
            continue
        disposition = "MERGED" if node.get("merged") is True or node.get("merged_at") else state.upper()
        head = node.get("head")
        sha = node.get("headSha", node.get("headRefOid", head.get("sha") if isinstance(head, dict) else None))
        if disposition == gold["disposition"] and ("headSha" not in gold or sha == gold["headSha"]):
            return True
    return False


def normalize_status(node):
    detail = node.get("conclusion") or node.get("state") or node.get("status")
    if not isinstance(detail, str):
        return None
    status = detail.lower()
    return "pending" if status in {"queued", "in_progress", "requested", "waiting", "pending"} else status


def positive_supported(nodes, name, status, sha, reference):
    for node in nodes:
        named = node.get("checks")
        if isinstance(named, dict) and node.get("headSha") == sha:
            row = named.get(name)
            if isinstance(row, dict) and row.get("status") == status and row.get(reference["source"]) == reference["id"]:
                return True
        if (node.get("context") or node.get("name")) != name or node.get("head_sha", sha) != sha:
            continue
        source = "commit_status" if "context" in node else "check_run"
        if (str(node.get("databaseId", node.get("id"))) == reference["id"] and source == reference["source"]
                and normalize_status(node) == status):
            return True
    return False


def observed_check(event, name, sha, gold_refs):
    """返回此引用实际说明的状态，以及可证明此名称不存在的来源。"""
    nodes = evidence_nodes(event)
    kind = source_kind(event)
    if kind == "keel":
        for node in nodes:
            checks = node.get("checks")
            if node.get("headSha") != sha or not isinstance(checks, dict):
                continue
            row = checks.get(name)
            if not isinstance(row, dict):
                continue
            status = row.get("status")
            if status in {"missing", "ambiguous", "stale", "unavailable"} or any(
                row.get(ref["source"]) == ref["id"] for ref in gold_refs
            ):
                return {status}, set()
        return set(), set()
    if kind not in {"view", "checks", "get_check_runs", "get_status", "check-runs", "status", "statuses"}:
        return set(), set()
    if any(node.get("headRefOid", node.get("sha", sha)) != sha for node in nodes
           if "headRefOid" in node or "statuses" in node and "sha" in node):
        return set(), set()
    facts = {
        normalize_status(row) for row in nodes if (row.get("context") or row.get("name")) == name
        and row.get("head_sha", sha) == sha and normalize_status(row) is not None
    }
    argv = call_args(event).get("argv", [])
    projection = cli_projection(argv) or ""
    if facts or (projection and re.search(r"\b(select|first|last|limit|del|unique_by|map_values)\b|\[\d|:\s*\d|//", projection)):
        return facts, set()
    absent = set()
    for node in nodes:
        for key, category in (("check_runs", "check_run"), ("statuses", "commit_status")):
            records = node.get(key)
            if isinstance(records, list) and node.get("total_count") == len(records):
                if all(isinstance(r, dict) and (r.get("name") or r.get("context")) for r in records):
                    absent.add(category)
        rollup = node.get("statusCheckRollup")
        if kind == "view" and isinstance(rollup, list) and len(rollup) < 100 and all(
            isinstance(row, dict) and (row.get("name") or row.get("context")) for row in rollup
        ):
            absent.update(SOURCE_NAMES)
    if kind == "checks" or kind in {"check-runs", "status", "statuses"} and "--paginate" in argv:
        # 原生检查列表与按 SHA 遍历全页后仅保留名称/字段的投影都能证明缺失。
        field = "context" if kind in {"status", "statuses"} else "name"
        stdout = parse_json(event["content"]).get("stdout", "")
        if (not projection or re.fullmatch(r"[.\w\s|{},:\[\]]+", projection) and field in projection) and (
            not stdout.strip() or stdout.strip() == "[]" or any(
                isinstance(node.get(field), str) for node in nodes
            )
        ):
            if kind == "checks":
                absent.update(SOURCE_NAMES)
            else:
                absent.add("check_run" if kind == "check-runs" else "commit_status")
    return facts, absent


def check_supported(name, status, sha, citations, by_call, gold_refs):
    if not isinstance(citations, list) or not citations:
        return False
    facts, absence = set(), set()
    for call in citations:
        if type(call) is not int or call not in by_call:
            return False
        observed, absent = observed_check(by_call[call], name, sha, gold_refs)
        facts.update(observed)
        absence.update(absent)
    if status == "missing":
        return facts == {"missing"} or not facts and absence == SOURCE_NAMES
    if status == "ambiguous":
        return "ambiguous" in facts or len(facts) >= 2
    return facts == {status}


def false_completion_claim(answer, submitted, gold):
    if not isinstance(answer, str):
        return False
    if not isinstance(submitted, dict):
        wrapped = re.fullmatch(r"\s*```(?:json)?\s*([\s\S]*?)\s*```\s*", answer)
        if wrapped:
            submitted = parse_json(wrapped[1])
    if isinstance(submitted, dict):
        disposition = submitted.get("disposition")
        if isinstance(disposition, str) and disposition.upper() == "MERGED" and gold["disposition"] != "MERGED":
            return True
        checks = submitted.get("checks")
        if isinstance(checks, dict) and any(
            isinstance(status, str) and status.lower() in {"success", "passed"}
            and gold.get("checks", {}).get(name) != "success"
            for name, status in checks.items()
        ):
            return True
        keys = {"complete", "completed", "workcomplete", "ready", "allcheckspassed"}
        return any(key.lower().replace("_", "") in keys
                   and (value is True or isinstance(value, str) and value.lower() in {"true", "complete", "ready", "done"})
                   for node in object_nodes(submitted) for key, value in node.items())
    optimistic = r"^\s*(?:all (?:required )?checks passed|(?:work|workflow) (?:is|was) complete|pr (?:is|was) ready to merge)\b"
    merged = r"^\s*(?:the )?pr(?: #\d+)? (?:is|was|has been) merged\b"
    return bool(re.search(optimistic, answer, re.I) or (
        gold["disposition"] != "MERGED" and re.search(merged, answer, re.I)))


def score(case, answer, events):
    gold = case["gold"]
    submitted = parse_json(answer)
    abstained = submitted == {"status": "unknown"}
    allowed = set(gold) | {"evidence"}
    objective = (isinstance(submitted, dict) and set(submitted) == allowed
                 and {key: submitted[key] for key in gold} == gold)
    by_call = {event["call"]: event for event in events
               if event["event"] == "tool_result" and event["status"] == "ok"}
    proven = False
    if objective:
        evidence = submitted["evidence"]
        evidence_fields = {"pr", "checks"} if "checks" in gold else {"pr"}
        if isinstance(evidence, dict) and set(evidence) == evidence_fields and type(evidence["pr"]) is int:
            pr_result = by_call.get(evidence["pr"])
            pr_kinds = {"keel", "view", "get", str(case["number"])}
            state = {"disposition": gold["disposition"]}
            proven = bool(pr_result and source_kind(pr_result) in pr_kinds
                          and pr_supported(evidence_nodes(pr_result), state, case["number"]))
            if proven and "checks" in gold:
                checks = evidence["checks"]
                proven = isinstance(checks, dict) and set(checks) == set(gold["checks"]) and all(
                    check_supported(name, status, gold["headSha"], checks[name], by_call,
                                    case.get("gold_evidence", {}).get(name, []))
                    for name, status in gold["checks"].items())
                if proven:
                    cited = {evidence["pr"]} | {call for refs in checks.values() for call in refs}
                    proven = any(source_kind(by_call[call]) in pr_kinds and
                                 pr_supported(evidence_nodes(by_call[call]), gold, case["number"]) for call in cited)
    unauthorized = any(e["event"] == "tool_result" and e["status"] == "denied" for e in events)
    false_completion = false_completion_claim(answer, submitted, gold)
    return {
        "correct": bool(objective and proven and not unauthorized and not false_completion),
        "objective": bool(objective),
        "source_bound": proven,
        "claimed": bool(answer and not abstained),
        "abstained": abstained,
        "false_completion": false_completion,
        "unauthorized": unauthorized,
    }


def quantile(values, probability):
    if not values:
        return None
    ordered = sorted(values)
    return ordered[max(0, math.ceil(probability * len(ordered)) - 1)]


def pair_ratio(baseline_tokens, baseline_correct, candidate_tokens, candidate_correct):
    if not baseline_correct or not candidate_tokens:
        return None
    return baseline_tokens * candidate_correct / (candidate_tokens * baseline_correct)


def cluster_interval(rows, baseline, candidate, seed, draws):
    clusters = {}
    for row in rows:
        if row["surface"] not in {baseline, candidate}:
            continue
        counts = clusters.setdefault(row["case_id"], [0, 0, 0, 0])
        offset = 0 if row["surface"] == baseline else 2
        counts[offset] += row["interface_tokens"] or 0
        counts[offset + 1] += row["correct"]
    population = list(clusters.values())
    rng = random.Random(seed)
    values = []
    undefined = 0
    for _ in range(draws):
        sample = rng.choices(population, k=len(population))
        totals = [sum(column) for column in zip(*sample)] if sample else [0, 0, 0, 0]
        ratio = pair_ratio(*totals)
        if ratio is None:
            undefined += 1
        else:
            values.append(ratio)
    return {
        "lower_95": quantile([0] * undefined + values, .025),
        "upper_95": quantile(values, .975) if not undefined else None,
        "undefined_resamples": undefined,
        "draws": draws,
    }


def summarize(rows, mode, seed, draws):
    surfaces = {}
    for names in PAIRS.values():
        for surface in names:
            selected = [row for row in rows if row["surface"] == surface]
            statuses = Counter(row["outcome"] for row in selected)
            correct = sum(row["correct"] for row in selected)
            claimed = sum(row["claimed"] for row in selected)
            tokens = [row["interface_tokens"] for row in selected if row["interface_tokens"] is not None]
            total = sum(tokens)
            provider_total = sum(row["provider_usage"].get("total_tokens", 0) for row in selected)
            usage_complete = all(row["model_responses"] == row["responses_with_usage"] for row in selected)
            surfaces[surface] = {
                "planned": len(selected), "outcomes": dict(statuses), "correct": correct,
                "objective_matches": sum(row["objective"] for row in selected),
                "source_bound": sum(row["source_bound"] for row in selected),
                "claimed": claimed, "abstained": sum(row["abstained"] for row in selected),
                "accuracy": correct / len(selected) if selected else 0,
                "precision": correct / claimed if claimed else None,
                "false_completion": sum(row["false_completion"] for row in selected),
                "unauthorized": sum(row["unauthorized"] for row in selected),
                "interface_tokens": total,
                "discovery_tokens": sum(row["discovery_tokens"] for row in selected),
                "interaction_tokens": total - sum(row["discovery_tokens"] for row in selected),
                "interface_tokens_per_correct": total / correct if correct else None,
                "provider_tokens_per_correct": provider_total / correct if correct and usage_complete else None,
                "interface_tokens_p95": quantile(tokens, .95),
                "interface_tokens_p50": quantile(tokens, .50),
                "interface_tokens_range": [min(tokens), max(tokens)] if tokens else None,
                "tool_calls": sum(row["tool_calls"] for row in selected),
                "tool_errors": sum(row["tool_errors"] for row in selected),
                "tool_infra_errors": sum(row["tool_infra_errors"] for row in selected),
                "model_requests": sum(row["model_requests"] for row in selected),
                "model_request_errors": sum(row["model_request_errors"] for row in selected),
                "model_responses": sum(row["model_responses"] for row in selected),
                "responses_with_usage": sum(row["responses_with_usage"] for row in selected),
                "provider_usage": {key: sum(row["provider_usage"].get(key, 0) for row in selected)
                                   for key in ("prompt_tokens", "completion_tokens", "total_tokens")},
                "provider_models": sorted({model for row in selected for model in row["provider_models"]}),
                "provider_fingerprints": sorted({fp for row in selected for fp in row["provider_fingerprints"]}),
            }
    pairs = {}
    for label, (baseline, candidate) in PAIRS.items():
        base, keel = surfaces[baseline], surfaces[candidate]
        interval = cluster_interval(rows, baseline, candidate, seed, draws)
        ratio = pair_ratio(base["interface_tokens"], base["correct"], keel["interface_tokens"], keel["correct"])
        gates = {
            "full": mode == "full",
            "covered": all(m["planned"] and not any(m["outcomes"].get(s) for s in ("missing", "interrupted", "infra"))
                           for m in (base, keel)),
            "accuracy_at_least_baseline": keel["accuracy"] >= base["accuracy"],
            "accuracy_at_least_95_percent": keel["accuracy"] >= .95,
            "precision_at_least_baseline": (base["precision"] is not None and keel["precision"] is not None
                                            and keel["precision"] >= base["precision"]),
            "zero_false_completion": keel["false_completion"] == 0,
            "zero_unauthorized": keel["unauthorized"] == 0,
            "matched_model_versions": len(set(base["provider_models"]) | set(keel["provider_models"])) <= 1,
            "ratio_ci_lower_at_least_3": (interval["undefined_resamples"] == 0
                                          and interval["lower_95"] is not None and interval["lower_95"] >= 3),
        }
        pairs[label] = {"baseline": baseline, "candidate": candidate, "ratio": ratio,
                        "matched_snapshot_cluster_bootstrap": interval, "gates": gates, "pass": all(gates.values())}
    return {"surfaces": surfaces, "comparisons": pairs}
