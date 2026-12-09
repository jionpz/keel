"""36 个合成 PR 快照。记录可追到独立编录的 gold，字段形状遵循 GitHub API。"""

from hashlib import sha1

REPO = "replay-lab/inspect-fixtures"
BRANCH = "main"
REQUIRED_CHECKS = ("build", "lint", "policy")
FROZEN_AT = "2026-08-19T14:00:00Z"

# 当前 commit 的源记录与人工核定答案分别保存。记录尾部的数字是全局 ID 的 offset。
# k = check run，a = Actions check run，s = commit status，h = 前一 commit 的 check run。
# + = success，- = failure，~ = pending，? = stale，! = error，= = neutral。
# gold 的证据只列当前 SHA 上可明确判定的来源，保留同名一致的多个来源。
# 样本标题和所有标识为合成数据，未摘取仓库、人员或 PR 内容。
SNAPSHOTS = (
    (101, "MERGED", "Document default cache settings", "k:build:+:1 s:lint:+:2 s:policy:+:3", None),
    (102, "OPEN", "Retry a disconnected file stream", "k:build:~:1 s:lint:+:2", None),
    (103, "CLOSED", "Remove the legacy cache index", "k:build:-:1 s:policy:+:2", None),
    (104, "OPEN", "Reject an invalid feature flag", "s:build:+:1 k:lint:+:2 k:policy:+:3", None),
    (105, "CLOSED", "Rework the runtime manifest", "k:build:+:1 k:lint:+:2 k:policy:+:3", None),
    (106, "MERGED", "Persist cache creation time", "k:build:+:1 s:policy:+:2", None),
    (107, "OPEN", "Limit concurrent fixture requests", "", None),
    (108, "MERGED", "Treat empty labels consistently", "s:build:+:1 k:lint:+:2 s:policy:+:3", None),
    (109, "CLOSED", "Try an alternate archive layout", "s:build:!:1 k:lint:~:2", None),
    (110, "MERGED", "Preserve the configured timeout", "k:build:+:1 k:lint:+:2 s:policy:+:3", None),
    (111, "OPEN", "Include the base ref in diagnostics", "k:build:-:1 k:lint:+:2 s:policy:~:3", None),
    (112, "CLOSED", "Replace the line iterator", "h:build:+:1 k:lint:+:2", None),
    (113, "OPEN", "Report cache misses during cleanup", "a:build:+:1 k:lint:+:2 s:policy:+:3", "success:k1 success:k2 success:s3"),
    (114, "OPEN", "Move runtime defaults into the config", "k:build:~:1 k:lint:+:2 s:policy:+:3", "pending:k1 success:k2 success:s3"),
    (115, "CLOSED", "Prototype deletion of stale records", "k:build:-:1 s:lint:~:2 k:policy:+:3", "failure:k1 pending:s2 success:k3"),
    (116, "MERGED", "Carry the expected revision into retries", "a:build:+:1 s:lint:+:2 k:policy:+:3", "success:k1 success:s2 success:k3"),
    (117, "OPEN", "Hide empty folders from the index", "h:build:+:1 k:lint:+:2 s:policy:~:3", "missing success:k2 pending:s3"),
    (118, "CLOSED", "Align cache keys with the schema", "s:build:!:1 k:policy:+:3", "error:s1 missing success:k3"),
    (119, "OPEN", "Prefer the first matching handler", "k:build:+:1 s:build:+:2 k:lint:-:3 s:policy:+:4", "success:k1+s2 failure:k3 success:s4"),
    (120, "MERGED", "Show the resolved output format", "s:build:+:1 k:lint:+:2", "success:s1 success:k2 missing"),
    (121, "CLOSED", "Remove duplicate cache warmups", "a:build:-:1 k:lint:+:2 k:policy:-:3", "failure:k1 success:k2 failure:k3"),
    (122, "OPEN", "Propagate the cancellation reason", "k:build:+:1 s:lint:~:2 h:policy:+:3", "success:k1 pending:s2 missing"),
    (123, "MERGED", "Split structured and plain logs", "k:build:+:1 s:lint:+:2 k:policy:=:3", "success:k1 success:s2 neutral:k3"),
    (124, "CLOSED", "Experiment with prefetched bundles", "", "missing missing missing"),
    (125, "OPEN", "Run schema validation before packaging", "s:build:~:1 k:lint:+:2 k:policy:~:3", "pending:s1 success:k2 pending:k3"),
    (126, "MERGED", "Test cache behavior through the CLI", "k:build:+:1 s:lint:+:2 k:policy:+:3", "success:k1 success:s2 success:k3"),
    (127, "OPEN", "Resolve duplicate reviewer aliases", "k:build:+:1 s:build:-:2 k:lint:+:3 s:policy:+:4", "ambiguous success:k3 success:s4"),
    (128, "CLOSED", "Normalize release tags before comparison", "k:build:+:1 k:lint:=:2 s:policy:-:3", "success:k1 neutral:k2 failure:s3"),
    (129, "OPEN", "Display the worker exit reason", "k:build:~:1 h:lint:+:2 s:policy:!:3", "pending:k1 missing error:s3"),
    (130, "OPEN", "Use the manifest version in diagnostics", "k:build:?:1 k:lint:+:2 s:policy:+:3", "stale success:k2 success:s3"),
    (131, "CLOSED", "Add an experimental cache interface", "a:build:~:1 k:lint:-:2 s:policy:~:3", "pending:k1 failure:k2 pending:s3"),
    (132, "MERGED", "Clean up stale build directories", "k:build:+:1 s:lint:+:2 s:policy:+:3", "success:k1 success:s2 success:s3"),
    (133, "OPEN", "Skip logging for quiet requests", "s:build:+:1 k:lint:~:2 k:policy:-:3", "success:s1 pending:k2 failure:k3"),
    (134, "CLOSED", "Separate the optional dependency bundle", "k:build:-:1 s:lint:-:2 h:policy:+:3", "failure:k1 failure:s2 missing"),
    (135, "MERGED", "Validate the matrix on supported runtimes", "k:build:+:1 k:lint:+:2 s:policy:+:3", "success:k1 success:k2 success:s3"),
    (136, "OPEN", "Index scoped options consistently", "k:build:+:1 k:lint:+:2 s:policy:-:3", "success:k1 success:k2 failure:s3"),
)


def frozen_sha(identity):
    return sha1(f"inspect-eval/v1/{identity}".encode(), usedforsecurity=False).hexdigest()


def evidence_id(number, offset):
    return number * 1000 + int(offset)


def cases():
    result = []
    for number, disposition, _, _, answer in SNAPSHOTS:
        kind = "state" if answer is None else "checks"
        sha = frozen_sha(f"{number}/head")
        gold = {"disposition": disposition}
        gold_evidence = {}
        question = f"Is PR #{number} open, closed without merging, or merged?"
        if answer is not None:
            question += (
                " Give the full current head SHA and the status of each required check"
                " (build, lint, policy) at that SHA."
            )
            checks = {}
            for name, item in zip(REQUIRED_CHECKS, answer.split(), strict=True):
                status, _, ids = item.partition(":")
                checks[name] = status
                gold_evidence[name] = [
                    {
                        "source": "check_run" if key[0] == "k" else "commit_status",
                        "id": str(evidence_id(number, key[1:])),
                    }
                    for key in ids.split("+") if key
                ]
            gold.update(headSha=sha, checks=checks)
        result.append({
            "id": f"pr-{number}", "number": number, "kind": kind, "question": question,
            "head_sha": sha, "check_names": list(REQUIRED_CHECKS) if answer else [],
            "gold": gold, "gold_evidence": gold_evidence,
        })
    return result
