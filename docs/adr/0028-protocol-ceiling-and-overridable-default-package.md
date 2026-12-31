# ADR-0028 · 协议 2.x 解耦、控制面权限天花板与内置可覆盖默认路线包

- **Status**: **Accepted** — 2026-12-25，用户拍板按方案 2 落地
- **Related**: [ADR-0011](./0011-jstack-tianwen-runtime.md)、[ADR-0021](./0021-host-harness-execution-and-codex.md)、[ADR-0024](./0024-ai-native-autonomous-cycle.md)、[ADR-0027](./0027-one-durable-delivery-path.md)

## Context

Keel 研发侧在 `#693` 退役了 `.jstack/lock.json` 与仓内技能投影，转为规则自足 + 个人端按需安装 JStack。上游 JStack 自 `v4.0.0`（`jstack#222`）起移除内置状态机与 `managed-export`，并演进至 **JStack v6 / v7**（纯多宿主 `jstack` / `matt` / `pstack` 工具，`v7` 进一步将 `route` 精简为纯技能索引并移除 `stats`，`v7.1` 在保留个人安装的同时恢复可选 `--project` 单份 `.claude/` 普通文件布局供需要克隆即用的业务仓选择，`v7.2` 将项目默认 `route` 分流规则同源写入 `AGENTS.md` 受管块与 `.claude/rules/jstack.md`，`v7.3` 将 `pstack` 精简为 50 项精选集、升级 `schema: 2` 锁与 `--harnesses` 按宿主裁剪并切换为按行为风险按需分流，`v7.4` 新增个人级 `--harness agents` 平铺软链及项目级启用非 `claude-code` 宿主时的 `.agents/skills/<name>` 与 `.agents/docs` 相对软链同步，`v7.5` 将精选集扩充至 62 个技能 = 47 `pstack` + 14 `matt` + `route`、新增 `teach` / `code-review` / `triage` / `writing-for-agents` / `retro`，`v7.6` 将日常工程与既定受派任务收归项目自身约定、把 `poteto-mode` 与 `setup-pstack` 标为显式入口、在安装期向 `route/SKILL.md` 直接投影具体技能路径并移除项目级 `here.md`（项目级为 158 个普通文件与 63 个 `.agents` 相对软链，同时清洗 `.claude/agents/*.md` 中 Cursor 专属字段并拦截 `.gitignore` 忽略的受管路径）——个人安装仍不写全局规则，Keel 受管会话顶层显式声明“本次会话不用 jstack”隔离交互路由——不改变 Keel 仓自足策略，不再存在 `flow` 与 `spec` 插件名）。但 Keel 产品运行时仍通过 `config/jstack-tools.json`、`config/jstack-managed-verify.json` 和 `src/generated/managed.ts` 内的三个硬锁常量（`JSTACK_SOURCE`、`JSTACK_TOOL_POLICY_DIGEST`、`JSTACK_MANAGED_VERIFY_POLICY`）将整个运行时锁死在单个历史提交（JStack `3.1.0 @ 9e750eb`）及 JStack 内部源码目录结构上：

1. **严重落后上游**：上游 JStack 修改提示词、调整目录或升级版本导致 `source_commit` 变动时，导出的包会被直接拒绝。
2. **工具映射错位**：旧 `jstack-tools.json` 仅含 `pi` 与 `claude-code`，Keel 早已支持 `omp`、`codex`、`opencode` 并维护了权威 `BUILTIN_HARNESS_TOOL_MAPPINGS`。
3. **缺少开箱即用默认包**：既承受单提交锁死代价，又仍要求首次接入时用历史 JStack 导出 JSON 传入。
4. **直接取消哈希锁会暴露绕过面**：若仅移除 `JSTACK_TOOL_POLICY_DIGEST` 而未收归安全不变量，外部包可通过覆写 `tool_policy.harnesses`、向 `optional_capabilities` 塞入写权限、降低独立验证份数或传空 `must_stop.actions: []` 绕过控制面防线。

## Decision

采用「协议契约层 + 控制面安全天花板/底线 + 内置可覆盖默认工作流包」三层解耦：

1. **协议 `2.x` 与来源审计解耦**：
   - `route-package.schema.json` 与 `ticket-package.schema.json` 将 `protocol_version` 放宽为 `^2\.\d+$`（仍拒绝 `1.0` 与 `3.x` 等非 `2.x` 协议），新增可选审计字段 `source_version`；
   - `source_commit` 与 `source_version` 降级为审计元数据（不再做单提交全等拒收）；
   - 移除对 JStack 内部文件路径（如 `src/flow/skills/...`、`src/managed/plan.md`、禁止 `must-stop.md`）和 `flow:<stage>` provider 名的硬编码断言，保留 `sources` 内容寻址完整性校验与路径去重；
   - 保持新校验器为存量 JStack `3.1.0`（`protocol_version="2.0"`）合法导出包的严格超集，已落库 `managed_package` 与在途任务 100% 兼容恢复。
2. **控制面安全不变量收归（严禁外部包削弱）**：
   - **权威 Harness 映射**：在 `src/execution/tool-policy.ts` 中，对已知内置 Harness（`opencode` / `omp` / `pi` / `claude-code` / `codex`）强制以 `BUILTIN_HARNESS_TOOL_MAPPINGS` 为唯一权威，忽略外部包 `tool_policy.harnesses` 中的同名覆盖；schema 允许省略 `harnesses` 或传 `{}`；
   - **能力天花板**：`MANAGED_STAGE_CAPABILITY_CEILINGS` 与 `MANAGED_READONLY_ROLE_CEILINGS` 同时约束 `capabilities` 与 `optional_capabilities`（`verify`/`review`/`land` 严禁 `edit`/`write`；`tianwen`/`router` 严禁 `edit`/`write`/`bash`/`delegate`；`plan` 保持兼容存量 `2.0` 包）；
   - **验证报告下界**：`MANAGED_MIN_VERIFY_REPORTS_BY_SIZE` 要求完整声明 `XS`/`S`/`M`/`L`/`XL` 且至少 `1/1/1/2/2`（只允许调高，禁止削弱）；
   - **硬红线基线**：`isMustStopAction` 内置不可被空 `actions: []` 撤除的 `sudo` / `rm-rf` / `force-push` 拦截。
3. **内置可覆盖默认路线包与三级优先级**：
   - 移除 `config/jstack-tools.json` 与 `config/jstack-managed-verify.json`；
   - 新增自包含的 `config/default-route-package.json`（`protocol_version="2.0"`、`execution_model="autonomous_cycle"`、`planning_contract="advisory"`、`completion_target="pr_ready"`、`source_version="keel-builtin-2.0"`），随发行包分发并纳入 `RELEASE_MANIFEST.json` 的 `component_digests.default_route_package_sha256`（原 `jstack_tools_sha256` 改为可选以兼容历史清单）；
   - 解析优先级：`repo.route_package_path` > `KEEL_JSTACK_ROUTE_PACKAGE` > `config/default-route-package.json`；
   - 显式配置的外部包若缺失、损坏或校验失败必须 **fail-closed 报错/阻断**，绝不静默回退内置默认包；
   - `keel register-repo` 新增 `--clear-route-package`（与 `--route-package` 互斥），支持将仓库清回默认回退路径。

## Consequences

- **开箱即用且持续追新**：零外部导出即可运行无人值守 `pr_ready` 闭环；任意兼容 `2.x` 的外部 JStack 更新提示词、规则或目录后无需修改或重发 Keel 即可直接覆盖。
- **按仓灰度与历史冻结**：不同仓库可绑定不同版本的外部包或使用内置默认包；既有工作流与在途任务继续冻结在 `managed_package` 表中不漂移。
- **默认保守边界**：内置默认包默认止步 `pr_ready`；需要自动 `merged` 的仓库显式绑定 `completion_target="merged"` 外部包。
- **已验证上游版本**：已通过 `scripts/check-jstack.ts` 在隔离临时目录针对 JStack `v6.0.1`（`a6202ba`）、`v6.0.2`（`be45262c112b34d65526ad45e4f35b9b74e8b0d0`，`jstack#248`）、`v6.0.3`（`f046bced1ea8d6d3cdddaeefb78490e9c078e3f7`，`jstack#249`）、`v7.0.0`（`9aee5c134898c8f2501ca38c6d843b417cd58212`，`jstack#250`）完成 `generic` 隔离导出、`doctor --json` 与五宿主对照表兼容核验，针对 `v7.1.0`（`62ead6ce9051d220cef1c35c6de5253dda0046ec`，`jstack#253`）额外完成 `--project` 隔离安装/诊断/卸载全流程兼容核验，针对 `v7.2.0`（`f10fb8ee432fe15ad7c8b7e343fb748bb847dbf8`，`jstack#254`）完成 `AGENTS.md` 受管块与 `.claude/rules/jstack.md` 同源规则、`here.md` 宿主对照表（含 `harness/codex.md`）以及受管会话跳过口令兼容性核验，针对 `v7.3.0`（`8baec66bad287a89ea025799f9ebcdc085cb81ec`，`jstack#255`）完成 `pstack` 50 项精选集、`schema: 2` 项目锁、`--harnesses` 按宿主裁剪（含 `.claude/docs/agents/` Codex 代理投影）及 `.claude/rules/jstack.md` Claude Code 布局补充规则兼容核验，针对 `v7.4.0`（`9f3dec14eb1cbedcbe7e67754dfbd3cd91b73b32`，`jstack#256`）完成 `--harness agents` 平铺软链隔离安装/诊断/卸载与用户自有技能保护、`--project` `.agents/skills/<name>` 及 `.agents/docs` 相对软链回执与按宿主裁剪兼容核验，针对 `v7.5.0`（`aafd37cf44374933a186a00aeddd314c7664c171`，`jstack#257`）完成 62 项精选集（新增 `teach` / `code-review` / `triage` / `writing-for-agents` / `retro`）、159 个项目级受管文件、63 个 `.agents` 相对软链与按当前交付物单入口路由兼容核验，并针对 `v7.6.0`（`af1cc51e1e44225ad38a48f2c8fd7ae740a88795`，`jstack#259`–`#262`）完成 `route/SKILL.md` 安装期路径直投与移除项目级 `here.md`（158 个普通受管文件 + 63 个 `.agents` 相对软链）、`.claude/agents/*.md` Cursor 字段剥离、`.gitignore` 受管路径硬门禁及日常工程默认归项目约定兼容核验。
