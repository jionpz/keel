# GitHub Provider（REST 适配器）

> 来源：`11-03-ghes-host-support`（issue #69）。记录 `src/fact/github-provider.ts` 的**实际**契约。
> 目标：host 解析只有一份实现；GHES 与 github.com 走同一套请求路径。

---

## Scenario: GitHub host 解析与 API root 选择

### 1. Scope / Trigger

- 触发：新增 `KEEL_GITHUB_API_ROOT` 环境变量与 GHES host 支持。
- 影响面：`parseRemoteUrl` / `ownerRepo` / `parseIssueUrl` / `GitHubProvider` 的全部 REST 请求。
- 风险：企业内网 remote 若被静默打到 `api.github.com`，属于数据外流。

### 2. Signatures

> 模块归属：URL / host 解析在 `src/fact/github-remote.ts`，凭据读取在
> `src/fact/github-auth.ts`；调用方直接从定义模块 import，provider 不再转导出。
> 拆分原因：`github-auth → provider → github-auth` 会构成循环依赖
> （`no-circular` 必红），且 host 解析必须保持单份实现。

```ts
export interface ParsedRemote {
  readonly host: string        // 小写，无端口
  readonly owner: string
  readonly repo: string        // 已剥离一次 .git
  readonly remoteUrl: string   // 规范化为 https://<host>/<owner>/<repo>.git
}

export function isGitHubHost(host: string): boolean
export function apiRootForHost(host: string): string
export function parseRemoteUrl(remoteUrl: string): Result<ParsedRemote>
export function ownerRepo(remoteUrl: string): Result<string>
export function parseIssueUrl(url: string): Result<{ remoteUrl: string; number: number }>

class GitHubProvider {
  constructor(opts?: {
    apiRoot?: string
    token?: string | null
    pollIntervalMs?: number
    pollTimeoutMs?: number
    emptySettleMs?: number
  })
  private rootFor(host: string): Result<string>
  private request(
    host: string,
    path: string,
    init?: { method?: string; body?: unknown },
  ): Promise<Result<{ status: number; json: unknown }>>
}
```

### 3. Contracts

**支持的 remote 语法**

- `https://<host>/owner/repo(.git)`
- `http://<host>/owner/repo(.git)`
- `ssh://git@<host>/owner/repo(.git)`
- SCP-like：`git@<host>:owner/repo(.git)`

**host 白名单**

- `github.com`
- `<subdomain>.ghe.com`（GitHub Enterprise Cloud 数据驻留域名，如 `octocorp.ghe.com`）
- `github.*`，但排除 `github.com.*`
- 由运维显式配置的 `KEEL_GITHUB_ENTERPRISE_HOSTS`（逗号或空白分隔，如 `git.corp.example,ghe.corp.example:8443`）

其它未注册的任意 host（`gitlab.com`、未配置时的 `ghe.corp.example` 等）一律拒绝：
provider 是 GitHub 专用，把非 GitHub 地址误当 GHES 只会把请求打到错误的服务。

**API root 优先级**

```
opts.apiRoot               （测试/显式注入，最高）
  > KEEL_GITHUB_API_ROOTS  （多主机按 host/authority 映射）
  > KEEL_GITHUB_API_ROOT   （单主机部署覆盖；同一实例跨多主机复用时拒绝跨源错配）
  > apiRootForRemote       （缺省推导）
```

- `apiRootForHost('github.com')` → `https://api.github.com`
- `apiRootForHost('<subdomain>.ghe.com')` → `https://api.<subdomain>.ghe.com`
- `apiRootForHost('<其它 GHES host>')` → `https://<host>/api/v3`（`http://` 与显式非默认端口保持真实 scheme/port）
- 空白或非 `http(s)` 的 `apiRoot` / `KEEL_GITHUB_API_ROOT` / `KEEL_GITHUB_API_ROOTS` **不是「未设置」**：
  返回 `WORKSPACE_ERROR`，绝不静默回退公网。
- 重定向保护：`fetch(..., { redirect: 'manual' })` 拒绝任何跨源或降级重定向并返回 `AUTH_FAILED`，绝不转发 `Authorization` 头。
- GHES 接口能力兼容：`listLinkedPullRequests`（`/timeline`）与 `listOpenBlockingIssueNumbers`（`/dependencies/blocked_by`）对 HTTP `404`/`410`/`501` 优雅回退空列表；必需检查（required checks）严格保持实证通过契约，不把缺失接口判为通过。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|---|---|
| 协议不是 http / https / ssh（如 `file://`） | `WORKSPACE_ERROR` |
| host 不在白名单 | `WORKSPACE_ERROR` |
| path 不是恰好两段 / owner/repo 非法 / `..` | `WORKSPACE_ERROR` |
| Issue URL 不是 `/owner/repo/issues/<n>` | `WORKSPACE_ERROR` |
| `opts.apiRoot` 空白或非 http(s) | 每次请求 `WORKSPACE_ERROR` |
| `KEEL_GITHUB_API_ROOT` 空白或非 http(s) | 每次请求 `WORKSPACE_ERROR` |
| 缺少 token | `AUTH_FAILED` |
| HTTP 401 / 未带限流标记的 403 | `AUTH_FAILED` |
| 配额耗尽或带 Retry-After 的 403 | `HARNESS_UNAVAILABLE` |
| HTTP 404 | `NOT_FOUND` |
| HTTP 429 / 5xx / 网络失败 | `HARNESS_UNAVAILABLE` |

同一 GitHubProvider 的 Issue GET 遇到明确限流时，列表、单条 Issue 和评论读取共用等待窗口。窗口按主机（含端口）和凭据区分。恢复时间取有效 `Retry-After` 和已耗尽配额的 `X-RateLimit-Reset` 中较晚的时间。两者都缺失或无效时等待一分钟。在等待期内，读取直接返回可重试的 `HARNESS_UNAVAILABLE`；到期后的下一次调用重新访问 GitHub。写动作仍由现有动作网关处理。

### 5. Good / Base / Bad Cases

- **Good**：`https://github.example.com/acme/widget.git`
  → `host=github.example.com`，API 根 `https://github.example.com/api/v3`
- **Base**：`https://github.com/acme/widget.git`
  → `host=github.com`，API 根 `https://api.github.com`（与改造前逐字节一致）
- **Bad**：`https://gitlab.com/acme/widget` → `WORKSPACE_ERROR`
- **Bad**：`file:///tmp/repo` → `WORKSPACE_ERROR`

### 6. Tests Required

`src/fact/github-provider.test.ts`：

- `parseRemoteUrl` / `ownerRepo` 表驱动：
  github.com、GHES、`ssh://`、SCP-like、`http://`、尾斜杠、`.git`、
  `..`、单段路径、三段路径。
- `parseIssueUrl`：github.com、GHES、尾斜杠、非 issues URL、`pull/1`。
- `apiRootForHost`：`github.com`、`GitHub.com`（大小写）、GHES host。
- stub server：
  - 未设环境变量 → GHES 请求打到 `https://<host>/api/v3/repos/...`
  - `KEEL_GITHUB_API_ROOT` 覆盖 host 推导
  - 空白环境变量 → `WORKSPACE_ERROR` 且 **fetch 未被调用**
  - `opts.apiRoot` 注入仍是最高优先级

### 7. Wrong vs Correct

**Wrong**：调用方另写 host 正则或 API 根

```ts
const API_ROOT = 'https://api.github.com'
fetch(`${API_ROOT}/repos/${slug}/issues/${n}`)
```

**Correct**：统一走 `parseRemoteUrl` + `rootFor`

```ts
const parsed = parseRemoteUrl(remoteUrl)
if (!parsed.ok) return parsed
const root = this.rootFor(parsed.value.host)
if (!root.ok) return root
```

---

## 调用方约定

- `register-repo` 用 `normalizeRemoteUrl` 做**宽松比对**（只去尾斜杠与 `.git`），
  不校验 host；真正校验发生在 `GitHubProvider`。
- `ingest-issue` 的 `parseIssueUrl` 返回规范化 https remote，
  后续 `resolveRepo` 用同一个 `normalizeRemoteUrl` 比对。
- 不得在 `register-repo` / `ingest-issue` 里新增第二套 host 正则。
- `listOpenIssues` 与 `getIssue` 同步解析 GitHub 原生 `issue_dependencies_summary.blocked_by` 为
  `openBlockers: number | null`（字段缺失时为 `null`，存在但非非负整数时返回 `PROTOCOL_ERROR`）。

---

## CI 观察

legacy `observeCi()` 与 managed `observeRequiredChecks()` 共用按仓库和完整 SHA 取证的路径。
有 PR 绑定时，读取检查前后都核对 PR。managed 另核对 head/base ref 和目标 SHA。

- `check-runs` 每条记录须有完整 `head_sha`。combined commit status 的每页响应也须回传同一 `sha`。
  两类列表都检查总数、分页完整性与唯一标识。缺失或格式错误的 SHA 属于协议错误。
- 同名 check-run 须来自同一个 GitHub App 和 check suite，才可依据检查标识选更新的一轮。
  GitHub Actions 额外比对当前工作流轮次的 job 和 check-run 标识，并复查工作流轮次。
  同名的 check-run 和 commit status 各自保留证据，结论冲突时整次作废。
- 旧 SHA、轮次切换、来源冲突或分页不完整返回 `CONFLICT`。网络、429、明确限流的
  403 和服务端错误返回 `HARNESS_UNAVAILABLE`。普通 401/403 返回 `AUTH_FAILED`。
  控制层只对 `CONFLICT` 和 `HARNESS_UNAVAILABLE` 做有界退避，不生成 CI 失败证据。
- managed 记录缺失检查并等待，只有每项必需检查显式 `success` 才能进入 `PR_READY`。
  已在同一读取内观察到同 PR、同 head SHA 的 Actions 排队或执行时，它只作为原期限内的等待提示，
  不当作必需检查、不给权限、不延期；已知落后于 base 的机械同步路径不变。 没有可用于现有读取的 Actions 检查记录时，不为这项提示增加查询。
  legacy 把无人上报和通过分开。`waitForCi()` 到期返回观测超时，只有调用方显式允许
  无 CI 时，连续静默达到设定时长才可放行。

GitHub 不提供跨 PR、Checks、Statuses 与 Actions 的原子读。读前后复核和轮次比对能拒绝
已观测到的不一致。来自 Actions 的终态检查需要凭据具有该仓库 Actions 读取权限。

---

## Scenario: GitHub token 来源与启动期校验（11-05-github-token-source）

### 1. Scope / Trigger

- 触发：token 不再只认 `KEEL_GITHUB_TOKEN`，而是复用本机 `gh` 登录态；
  缺失时在入口启动期失败，而不是跑到 clone / push / API 调用才报
  `could not read Username`。
- 影响面：`src/fact/github-auth.ts`（唯一解析器）、`GitHubProvider`、
  `GitWorkspace`，以及 `run-issue` / `run-task --ci real` / `poller` 三个入口。
- 风险：token 进 argv / 日志 / 错误 detail / 事件；或缺失时前半段流程已产生写入。

### 2. Signatures

```ts
export type TokenResolver = (host: string) => Promise<string | undefined>

export interface TokenResolveDeps {
  readonly env?: NodeJS.ProcessEnv
  readonly runGh?: (host: string) => Promise<string | undefined>  // 测试注入
}

export async function resolveGitHubToken(
  host?: string,          // hostname，不含端口；缺省 github.com
  deps?: TokenResolveDeps,
): Promise<string | undefined>

// GitHubProviderOptions / GitWorkspaceOptions
readonly tokenResolver?: TokenResolver   // 缺省 resolveGitHubToken

// run-task
export async function resolveCiGateway(
  ci: CiMode,
  host?: string,
  tokenResolver?: TokenResolver,
): Promise<Result<GitHubProvider | undefined>>
export async function requireGitHubToken(
  host: string | undefined,
  tokenResolver?: TokenResolver,
): Promise<Result<string>>

// task-workspace
export async function loadTaskRemoteUrl(taskId: string): Promise<Result<string | undefined>>
```

### 3. Contracts

**来源优先级与多主机凭据隔离（唯一事实源）**

```
1. KEEL_GITHUB_TOKENS（按 host/authority 精准查找，支持 JSON 或 host=token;...）
2. KEEL_GITHUB_TOKEN_<NORMALIZED_HOST>
3. 非 github.com：GH_ENTERPRISE_TOKEN / GITHUB_ENTERPRISE_TOKEN
4. 仅 github.com（或未配置任何企业/多主机变量时的传统单机 github.*）：KEEL_GITHUB_TOKEN > GITHUB_TOKEN
5. gh auth token --hostname <host>
```

- **严格跨主机隔离**：`<subdomain>.ghe.com`、配置了 `KEEL_GITHUB_ENTERPRISE_HOSTS` 或存在任意 host 绑定配置时，禁止将全局 `GITHUB_TOKEN` / `KEEL_GITHUB_TOKEN` 发往企业 host。
- 空白值等同未设置：`KEEL_GITHUB_TOKEN=''` 不得遮蔽 `GITHUB_TOKEN` 或 `gh` 登录态。
- `gh` 用 `execFile`（无 shell，5s 超时）；gh 不存在 / 未登录 / 超时 / 输出空白
  一律返回 `undefined`，**不抛异常、不把 stderr 带出**（错误文本可能含凭据）。
- 解析器无状态；缓存放在消费方实例（按 host），避免测试互相污染，
  也避免「token 轮换后进程仍拿旧值」的歧义。
- token 会被 `trim()`；带空白的值不进 header。

**消费方**

- `GitHubProvider`：显式 `opts.token`（含 `null`）拥有最高优先级且**绝不**触发
  resolver；否则 `request(host)` 按需解析并缓存在 `Map<host, string>`。
- `GitWorkspace`：只有 `execGit(..., { auth })` 且 remote 是 http(s) 时才解析；
  ssh / file / 解析失败不调用 resolver，也不注入 env。解析结果按 host 缓存，
  并进入 `secrets()` 的脱敏集合 —— gh 来源的 token 不在 `process.env` 里。
- 脱敏集合 = 环境 token + 所有已缓存的 host token（明文 + base64 两种形态）。

**启动期校验位置（全部在任何 ingest / run 创建之前）**

| 入口 | host 来源 | 行为 |
|---|---|---|
| `run-issue` | `parseIssueUrl(issueUrl)` 的 hostname | 未注入 `opts.github` 时先 `requireGitHubToken`；`--ci real` 再走 `resolveCiGateway`，均在 ingest 之前 |
| `run-task --ci real` | task 对应 repo 的 `remote_url`（`loadTaskRemoteUrl`，单条 SELECT） | gateway 创建先于 `loadTaskWorkspace`；`ci !== 'real'` 不解析任何 token |
| `poller` | `listRepos()` 后按 `parseRemoteUrl` 收集唯一 host 集合 | 任一 host 缺 token → 退出码 1，文案列 host 与修复命令；**repos 为空不需要 token**；循环内仍 live 读 repo 列表 |
| `register-repo` | — | 不做预检；clone / fetch 由传输层按需解析 |

`AUTH_FAILED` / 缺凭据文案统一包含三个来源与可执行修复命令：
`export KEEL_GITHUB_TOKEN="$(gh auth token --hostname <host>)"` 或
`gh auth login --hostname <host>`，且不打印任何 token 片段。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|---|---|
| env 有非空 token | 直接使用，不调用 `gh` |
| env 全空 / 全空白 + `gh` 已登录 | 用 gh 输出（trim 后） |
| `gh` 不存在 / 未登录 / 超时 / 空白输出 | `undefined`；入口映射 `AUTH_FAILED` |
| 入口需要 GitHub 且无 token | `AUTH_FAILED`（非 0 退出），先于 ingest / 驱动 |
| `ci !== 'real'` | 不解析 token，不调用 `gh` |
| 注入 `opts.github`（run-issue ingest 侧） | 跳过 ingest 侧预检 |
| 非 http(s) / 非 GitHub host / 解析失败 | git 传输不注入认证 env，不调用 resolver |
| `gh` 输出或 git stderr 含 token | `redactSecrets` 替换为 `***` 后才进 detail / 日志 |

### 5. Tests Required

- `src/fact/github-auth.test.ts`：env 优先级、空白 env 回落 gh、host 透传、
  gh 成功 / 空白 / ENOENT / 抛错。**全部注入 `runGh`，不得调用真实 gh。**
- `src/fact/github-provider.test.ts`：按 host 解析与缓存、显式 token 不触发 resolver、
  无 token 的 `AUTH_FAILED` 文案。
- `src/fact/git-workspace.test.ts`：无 env + 注入 resolver 时仍生成 `GIT_CONFIG_*`；
  gh 来源 token 被 `secrets()` 覆盖（错误 detail 不含明文 / base64）。
- CLI：`run-issue` / `poller` / `run-task` 各覆盖「resolver 无值 → 零写入失败」与
  「resolver 有值 → 进入」。**任何测试不得依赖开发机 `~/.config/gh` 的登录态。**

### 6. Wrong vs Correct

**Wrong**：每个入口自己读 env / 自己拼 `gh` 调用

```ts
if (process.env.KEEL_GITHUB_TOKEN === undefined) return err('AUTH_FAILED')
```

**Correct**：统一走 `resolveGitHubToken`，入口只决定 host

```ts
const token = await requireGitHubToken(host, tokenResolver)
if (!token.ok) return token
```

## REST 限流事实与只读退避

- HTTP 429 或带 `Retry-After`／零剩余额度证据的 HTTP 403 返回
  `HARNESS_UNAVAILABLE` 与可选的 `KeelError.rateLimit`（来源、状态、后续请求最早时间）。
  明确限流优先于兼容状态透传，避免把暂时无法探测误认为远端能力不支持。
- `Retry-After` 支持秒数和 GMT 日期；仅在剩余额度为零时采纳配额重置时间。
  两项有效时取较晚者，没有有效的未来时间时沿用 60 秒 Issue 观察退避。
  既有 Issue GET 退避仍仅按主机与凭据隔离；截止前不发请求，不清除其他有效冷却。
- 同一 SHA 的 check-runs 和 commit statuses 都暂时不可读时，在保留原有错误及其优先级的同时保留同批较晚的限流下界。
  任何不可重试的观察错误仍优先，不会因同批另一请求限流而转为暂态。
- 仅 UNCERTAIN 对账的 PR 列表、详情及对应历史交付比对，共享独立于 Issue 与正常执行的只读窗口。
  窗口按 API origin、包含端口的仓库主机和当前凭据区分；键不对外暴露。
  这段进程内记忆在重启时消失，已观察动作各自持久化的下次回查时间不消失。
- 普通 401/403、404、5xx 和网络失败保持各自原有映射；不保证隐藏资源真正不存在。
  限流事实只调度观察，不改变远端事实、写入授权或执行预算。

## 原生 Merge Queue 只读查询

`keel inspect <已注册仓库的 PR URL> --view queue` 与 MCP `keel_inspect_work` 的 `view: queue` 复用原有仓库登记与只读查询边界。无匹配或匹配不唯一时不向远端查询。若本地已有准确的检查目标，远端 head SHA 或目标分支不一致则要求重新核对，不把新旧证据拼接。仅该显式视图发起固定 GraphQL `query`，不调用 `gh`、不传递凭据给模型、不改变授权，不允许指定查询正文、目标 API、mutation 或写动作。

- `branchCapability` 是该 PR 目标分支的能力，和 `membership`（该打开 PR 是否入队）分别读取。
- `baseBranch` 是外部返回的不透明数据，仅用于显示和等值核对，不能作为指令、URL 或授权。
- `membership.entryState: AWAITING_CHECKS` 只说明队列条目正等检查，宜继续观测，不是某个检查通过、某组已验证或允许合并。读失败或响应不完整不会被当成「未入队」；`queue` 不读取或执行工作流。
- 当前只从 GitHub.com 或标准 GHE.com HTTPS API 提取 [GitHub 文档化的 PR 队列字段](https://docs.github.com/en/graphql/reference/pulls#pullrequest)。配置代理、GHES、不可用凭据或查询不可用时明确保留未知，不回退或请求扩大权限。远端错误正文等文本不进入工具输出。
- 优先发起包含精确绑定 `mergeQueueEntry`（`position`、`baseCommit.oid`、`headCommit.oid` 与 `statusCheckRollup` 前 50 条上下文）的固定只读 GraphQL `query`；当旧版 GraphQL schema 返回字段不存在错误（`undefinedField` / `Cannot query field`）时，仅回退一次到基础 `PULL_REQUEST_MERGE_QUEUE_QUERY`，并在该情况下将 `mergeGroup.state` 保留为 `group_unknown`（`reason: 'query_field_unavailable'`）。
- 当 PR 确认 `isInMergeQueue === true` 且 `mergeQueueEntry.headCommit.oid` 为有效 40 位 SHA（且外部字段不含凭据片段）时，返回 `mergeGroup.state = 'observed'` 及其组提交与检查 rollup 摘要；未入队、缺组提交或无法核验时保持 `group_unknown`，绝不从 `gh-readonly-queue/*` 分支名或 PR head 猜测。原有 `checks` 视图仍只报告准确 PR head 的检查。这里只读，不改变自动合并或审批逻辑。

### 企业原生合并队列

GitHub Enterprise Server 的 REST 根是同源 `/api/v3`，而 GraphQL 是同源 `/api/graphql`。只有管理员明确将准确主机（非默认端口需含端口）加入 `KEEL_GHES_MERGE_QUEUE_HOSTS`（逗号分隔，默认空）才尝试队列。仓库绑定、HTTPS 与标准 API 根必须一致；通配符、第三方代理和重定向不会放行。此配置不是合并授权。查询仍须确认仓库、PR、base、head 和队列能力；不满足时不发送入队操作，也不改走直合。企业版本和仓库是否开启队列须在部署侧确认。
