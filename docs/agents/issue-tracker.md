# Issue tracker: GitHub

Issues and specs for keel live as GitHub issues in `jionpz/keel`. Use the `gh` CLI for all operations.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `gh issue view <number> --json number,title,body,labels,comments`.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Make an issue a sub-issue of a parent**: `gh issue create --parent <parent> ...`, or `gh issue edit <parent> --add-sub-issue <child>` afterwards (`gh` 2.94+). Older `gh`: `gh api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>` (database id, as in **Blocking** below). Without sub-issues, put `Part of #<parent>` at the top of the child body.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add an edge with `gh issue create --blocked-by <n>,<n> ...` or `gh issue edit <child> --add-blocked-by <blocker>` (`gh` 2.94+). Older `gh`: `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`, where `<blocker-db-id>` is the blocker's numeric **database id** (`gh api repos/<owner>/<repo>/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Count open blockers**: `gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by` (open blockers only; 0 means startable). `gh issue view <n> --json blockedBy` also lists closed blockers, so filter it: `--jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'`.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: post the explanation with `gh issue comment <number> --body "..."`, then `gh issue close <number>`. On an already-closed issue, `gh issue close --comment` drops the comment and still exits 0.

Infer the repo from `git remote -v`; `gh` does this automatically when run inside a clone. This repo's remote is `jionpz/keel`; before creating the first issue of a session, confirm with `gh repo view --json nameWithOwner` if there is any doubt.

## Issue 正文卫生

Issue 是会长期留存的记录：仓库转 private 只挡住匿名访问，挡不住截图、转发、导出和已经抓取的搜索引擎缓存。正文只写问题本身，不写"这句话是怎么来的"，也不写能定位到具体主机、仓库和人的信息。

提交前必须自检：

```sh
sh scripts/lint-issue-body.sh /tmp/issue-body.md
```

脚本命中禁止项时以非零退出并列出违规行，改写后再 `gh issue create`。

### 禁止项

| 类别 | 反例 | 正确写法 |
|---|---|---|
| 内部协作痕迹 | `状态：待提（正文已备好，用老板的 GitHub 账号提到…）` | 直接写问题，不留状态、草稿说明与代发说明 |
| 真实主机/生产机 | `pvg002_173`、`173 生产机`、`企业内网(173 生产机)` | `runner-host`、`生产主机` |
| 私有仓库/客户代号 | `wmstsla`、`jai-hub` 及其实例编号 | `repo-a`、`repo-b`；编号可留，仓库名去掉 |
| 本机绝对路径 | `/Users/<name>/...`、`/home/<name>/...` | `~/...` |
| 凭据存在性 | `宿主 settings.json 的 apiKey 是真实网关 key` | `宿主配置了真实网关凭据` |
| 内部网关形态 | `CPA 回环网关`、`bottlerocket/...` | `OpenAI 兼容网关`，去掉 provider 前缀 |
| 生产库名与状态 | `keel_prod` 库 `control_mode` 分布是 `auto\|6` | `生产上尚未真正跑过 managed` |
| 凭据、私钥、webhook | 任何形式的 token、私钥、机器人地址 | 一律不写，需要时指向密钥管理系统 |

### 写作顺序

先写现象（实际看到什么），再写复现（怎么稳定触发），最后写请求（要改什么）。不写"以下是给谁看的""请某人代发"这类元信息——这些属于会话上下文，不属于 issue。

### 引用其他仓库

跨仓库引用用 `repo-a#123` 这类占位符，并在正文第一次出现时说明"仓库名已脱敏"。确需真实名称时，先确认该仓库可以公开。

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents:

- **Read a PR**: `gh pr view <number>`, then `gh pr view <number> --comments` (off a TTY, `--comments` prints only the comments, not the body), and `gh pr diff <number>` for the diff.
- **List external PRs for triage**: `gh api --paginate 'repos/{owner}/{repo}/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`.
- **Comment / label / close**: `gh pr comment`, `gh pr edit --add-label`/`--remove-label`, `gh pr close`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `gh pr view 42` and fall back to `gh issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `gh issue create --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (see **Make an issue a sub-issue of a parent**). Where sub-issues aren't enabled, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: see **Blocking** under Conventions.
- **Frontier query**: list the map's open children (`gh issue list --state open`, scoped to the map's sub-issues / task list), drop any with an open blocker (see **Count open blockers**, or an open issue in the `Blocked by` line) or an assignee; first in map order wins.
- **Claim**: `gh issue edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: `gh issue comment <n> --body "<answer>"`, then `gh issue close <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.

## Switching trackers

GitHub Issues is the default. To switch to local markdown, re-run the JStack v6 `matt` skill `setup-matt-pocock-skills` and choose local markdown, or replace this file with the local-tracker template. Keep the `## Agent skills` block in `CLAUDE.md` in sync.
