# ADR-0019: Post-Zero-Touch 治理分级、受控介入通道与可见性增强

## Status

**Accepted** — 2026-12-04，Spec #240，T1 #244（含 R7 方案 A 维护者确认）

## Context

`#229`（ADR-0018）落地后，Keel 的 `managed` 引擎已支持红线分级与 Zero-Touch Merge（`completion_target = 'merged'`）。但在真实仓库持续使用中，仍存在 7 类治理与可观测性缺口（见 `#240`）：

1. **只有二元档位（R1）**：改动要么命中硬红线等人，要么普通评审后自动合并；认证权限、数据库迁移、配置等中高敏感改动缺乏不打扰人的「独立加审」中间档。
2. **PR 降级后缺乏受控处置与返工闭环（R3）**：`PR_READY + WAITING_HUMAN` 停在 PR 后，缺少在 Keel 内受控放行（走 `merge_pr`）、否决关 PR 或带意见回 `execute` 返工的入口。
3. **外部自动化无法受限代批或补证（R2）**：控制台接口面向浏览器（口令 + Cookie + 4 道 CSRF），缺少仓库级限权机器令牌与审计通道，且红线/加审降级回写缺乏命中规则与 PR 链接。
4. **合并提交与分支提交规范缺口（R6）**：`merge_pr` 缺仓库级 squash 合并提交模板与校验；`managed` 分支提交未执行 `commit_author` 与提交模板校验。
5. **排队与阻塞不可见（R5）**：并发推迟与前置依赖阻塞仅写日志，不在 issue 上就地可见，也没有按仓库查询的只读队列状态接口。
6. **补充口径与共用账号误丢（R4）**：`managed` 接单和在途不感知维护者补充口径；`legacy` 澄清收集按 GitHub 作者名排己会在共用账号下误丢维护者回复。
7. **双引擎维护成本（R7）**：需要明确 `legacy-v01` 去留并给出可执行的仓库迁移路径。

## Options

- **R7 选项 A**：宣布 `legacy-v01` 进入维护期（冻结新功能，仅保留 bugfix 与在途收尾），提供 `keel migrate-repo` 将已注册仓库平滑切换至 `managed`，新能力只建设在 `managed` 引擎。
- **R7 选项 B**：继续双向维护 `legacy-v01` 与 `managed`，同步补齐 legacy 的三处缺口。

## Decision

由维护者确认采用 **R7 方案 A**，并确立以下统一架构设计：

1. **三级合并治理（R1）**：
   - 在 `repo` 表新增可选 `elevated_review`（`off`/`on`，默认 `off`）、`elevated_paths`、`elevated_review_profile`、`elevated_review_passes`（默认 `1`，上限 `5`）。
   - 治理优先级严格固定为 **`红线（redline）> 加审（elevated）> 普通（normal）`**。
   - 路径判定涵盖改名的新旧路径：本地通过 `git diff --no-renames`（等价覆盖改名前后），合并前同时拉取远端 PR 文件列表的 `filename` 与 `previous_filename` 复核。
   - 阶段执行使用创建时快照；`merge_pr` 签发 `ExecutionPermit` 前重读实时 `repo` 配置，中途开启加审或收紧路径而缺少匹配加审证据时，自动降级为 `PR_READY + WAITING_HUMAN`。加审模型不可用或失败不阻碍开 PR 与跑 CI，而是在 `merge_pr` 门禁处降级等人。
2. **PR 后受控决定与 `review:v1`（R3）**：
   - 降级等人统一提供三种受控决定：`approve`（绑定精确 `head_sha` 走受控 `merge_pr`）、`reject`（关 PR 并取消任务）与 `rework`（受 `pr_rework_count` 上限保护，带意见回 `execute` 返工重推）。
   - `managed` 复用受信 `review:v1 verdict=changes` 审核标记触发受控返工。
3. **机器审批与证据通道（R2）**：
   - 新增 `/api/v1/automation/*` 通道，仅认仓库级作用域化的 `Authorization: Bearer keel_at_...` 令牌，与浏览器会话 Cookie 彻底隔离，保留浏览器端全部 4 道 CSRF 校验。
   - 所有读取、决定与外部评审证据提交均绑定 `repo_id`、`scope` 与 `head_sha`，并写入只增不改 `managed_automation_audit` 表。
4. **提交模板与分支作者门禁（R6）**：
   - 扩展 `repo-commit-policy.schema.json`（C1 单源生成）支持 `merge_commit_title_template` 与 `merge_commit_body_template`；`merge_pr` 前校验失败即阻断合并并降级回写。
   - `managed` 的 `execute` 环境注入仓库 `commit_author`，提交后校验作者与模板格式。
5. **排队可见与就地更新（R5）**：
   - `repo_issue_intake_status` 持久化阻塞/推迟摘要，通过 `PATCH` 就地更新单一 `kind=intake_status` 评论（摘要不变零写入），并提供按仓库只读队列接口。
6. **补充口径与去作者名排己（R4）**：
   - 全仓库统一以 `<!-- keel:` 标记和 `issue_delivery` 已投递 `comment_id` 判定自身评论，彻底移除按作者名排除。
   - `managed` 接单和在途同步受信任作者（仓库配置的 `trusted_spec_authors`，或默认 `OWNER`/`MEMBER`/`COLLABORATOR`）发布的 Issue 评论以及接单后受信任作者对 Issue 主正文的修订（按接单清洗摘要比对，不额外要求 `<!-- spec:v1 -->` 标记）。
7. **`legacy-v01` 维护期（R7 方案 A）**：
   - `legacy-v01` 冻结新功能，新增 `keel migrate-repo` 支持 `--in-flight drain|cancel` 与 `--dry-run`，保留全部仓库策略并安全排水在途 legacy 任务。

## Consequences

- **正面**：高吞吐 Zero-Touch 与敏感路径强加审兼得；降级后的处理可同时面向控制台人工与外部自动化流水线；全链路可见且不牺牲三平面隔离（I5）与控制台安全边界。
- **权衡**：新增 6 个扩增型迁移（`034`–`039`，均提供完整 `Down Migration`），`legacy-v01` 不再承接新功能需求。
- **不变量保持**：`keel_execution` 对 Fact Plane 仍为零写权限（C2/I5）；`src/control/transition` 与 `src/control/policy` 保持纯函数（C3/C4）。
