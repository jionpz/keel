# 控制台（React + Ant Design + Vite SPA）

> 来源：前端重构（`web/` + `src/cli/console*.ts`）。
> 定位依然是 Fact Plane 与 Control Plane 的**消费者**：所有事实读取均走 `asRole('keel_control')` 的只读 `SELECT`，
> 所有写操作转调既有的决策 / 澄清 / 对账 / 重试 / 控制事务，不在前端复制状态机逻辑。

## 形态：React + TypeScript + Ant Design + Vite SPA

- 前端源码位于 `web/`（`web/index.html`、`web/src/`），通过 Vite 构建到 `dist/console-web/`。
- UI 组件库使用 `antd`（Ant Design）与 `@ant-design/icons`，通过 `ConfigProvider` 统一中文 locale 与翡翠绿（`#0d8a65`）主色调。
- 服务端 `src/cli/console.ts`、`src/cli/console-page.ts` 与 `src/cli/console-projection*.ts` 托管静态产物并投影只读视图模型：
  - `GET /`、`GET /index.html` 与 `GET /login`（未登录）均返回 `dist/console-web/index.html` 并注入进程随机令牌 `__KEEL_CONSOLE_TOKEN__`；
  - `GET /assets/*` 在会话闸门之前放行，使未登录 `/login` 路由可直接加载同源 SPA 脚本与样式，同时严格校验路径穿越并附带 `SECURITY_HEADERS`；
  - CSP 策略严格限制为同源资源（`default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'`），**不引用任何外部 CDN**。
- 构建与开发命令：
  - `pnpm run build:web`：仅构建前端 SPA 到 `dist/console-web/`；
  - `pnpm run build`：同时编译后端 `dist/` 与前端 `dist/console-web/`；
  - `pnpm run console`：构建前端后启动控制台服务（默认 `127.0.0.1:4321`）。

## 读路径 / 写路径

读路径（全部 `asRole('keel_control')` + `SELECT`）：

- `GET /api/meta`：下发状态标签、事件标签、主路径与转移表元数据；
- `GET /api/doctor`：只读探测并缓存（15s TTL，`?refresh=1` 强制重扫）宿主机四类 Harness（`omp` / `pi` / `claude` / `codex`）二进制、凭据与用户配置摘要（skills / MCP / hooks / extensions 与提示，不含任何秘钥）；
- `GET /api/workflows`：返回 managed 工作流汇总、仓库注册表 `repos`、`WORKFLOW_NODE_SELECT` 展开的 `tickets` 与服务端预投影的 `work_items`；
- `GET /api/workflows/:id`：返回单个工作流的图、节点、证据与预投影的 `view_model`；
- `GET /api/tickets/:id`：返回单个 managed ticket 的完整详情与服务端预投影的 `view_model`（`ticket / node / siblings / stages / events / decisions / proposals / resolutions / actions / checkTargets / evidence / view_model`）；
- `GET /api/repos/:id/queue-status`：只读查询尚未建单的 GitHub Issue 入口排队/阻塞状态（`repo_issue_intake_status`）。

写路径（全部要求会话登录 + `writeRejection` 四道校验）：

- Managed Ticket：
  - `POST /api/tickets/:id/decision`：转调 `answerManagedTicketDecision` / `overrideManagedTicketDecision`（遇到 `check_reobservation` 类别自动转调 `answerCheckReobservation`）；
  - `POST /api/tickets/:id/pr-decision`：转调 `resolveManagedPrDecision`（批准合并 / 退回返工 / 否决关闭 PR）；
  - `POST /api/tickets/:id/control`：转调 `pauseManagedTicket` / `resumeManagedTicket` / `cancelManagedTicket`；
  - `POST /api/tickets/:id/reconcile-pr`：转调只读远端 PR 状态对账（适用于已绑定 PR 且处于 `PAUSED` 的工作项）；
  - `POST /api/tickets/:id/reobserve-checks`：转调检查目标重新观测（适用于 `PR_CHECKS_FAILED` 且尚未消耗复检额度的工作项）；
- Managed Workflow：
  - `POST /api/workflows/:id/retry`：转调 `retryManagedWorkflow` 恢复暂停或含失败节点的工作流。

四道写校验（`writeRejection`）：`Host` 回环、`Origin` 若存在则必须同源回环（不带 `Origin` 的本机非浏览器 CLI 请求放行）、媒体类型严格为 `Content-Type: application/json`、`X-Keel-Console` 等于进程启动随机令牌。

## 三栏工作台与多视图结构

- **顶部导航栏（`TopBar`）**：`Keel` 标识 + 面包屑导航（视图切换：`项目工作台 / 总览 / 工作流编排`，以及项目切换与当前 Issue 切换）+ **宿主 Harness 状态胶囊**（展示已检测到的可用数量，点击展开四类 Harness 凭据摘要与刷新入口）+ **待你处理快捷跳转**（存在 `needsYou > 0` 时显示琥珀色胶囊 `待你处理 · N`，点击直接跳入下一待裁决项并支持循环切换）+ 全局搜索入口（`⌘K` / `Ctrl+K` 调起 `CommandPalette` 搜索任务、项目、分支或提交）+ 同步状态 / 5s 自动轮询开关 / 主题切换 / 退出登录。
- **三栏主工作台（默认视图 `workspace`）**：
  - **左栏（`ProjectSidebar`）**：项目短名与仓库外链、可折叠置顶 `最近状态变更` 专区（仅追踪真实状态跃迁与无心跳 `status_updated_at`，展示 `旧状态 → 新状态 · 相对时间`，含已合并/已完成项，点击直达）、工作项筛选胶囊（`全部 / 最近变更 / 待处理 / 进行中`）、`Issue` 结构列表（按 ADR-0013 单一 `workItems()` 投影；拆分为 `2859-1 / -2 / -3` 的多子任务自动收拢为父子结构树，父节点展示 `#2859` 与完成度 `k/n` 并可点击查看整体进展与汇总群聊，活跃树默认展开、全部终态树默认收起，单票保持平铺；选中态翡翠绿浅底高亮，按 `completion_target` 准确区分 `待自动合并` 与已完成态）、条件显示 `待接单队列`（解释并发排队与前置阻塞原因）、`关系`（依赖与关联节点跳转）、`关联 PR`。
  - **中栏（`CenterTimeline`）**：工作项标题与状态标签、阶段进度条（`计划 → 开发 → 验证 → 评审 → 交付`，尚未拆分出子任务的规划项也复用同一套 5 步进度条以保持规划到开发无缝衔接；点击切入阶段概览并展开对应阶段卡，再按同一节点即可收回；5s 后台轮询不再强制打断用户手动收起的状态）、经 `workflowRequest.ts` 拆解后的 `Issue 内容` / `目标与验收`（以 GFM Markdown 渲染，禁用原始 HTML 并拦截非安全链接，超过 3 行或附带原正文时默认限制为 3 行折叠预览并提供 `展开看全部 / 收起`，短文本直接完整展示；副标题区提供原 Issue 外链）、`团队动态`（默认展示过滤底层噪声的关键节点 Agent 群聊流 `TeamChatBox`，支持待人工时底部「在群聊中回复」就地提交裁决；右上角保留 `群聊 / 排查日志` 切换，排查日志内延续 `阶段概览 / 全部事件 / 仅工具事件` 垂直时间线与统一阶段收据：`执行者说明` claim 在前，commit/检查/待处理意见等 Control 事实随后，下一步由门禁推导）。
  - **右栏（`RightInspector`）**：`<阶段> · 当前步骤` 与语义化「下一步」直达卡片（按状态提供 `同步 PR 状态` / `重新检查 CI` / `重试工作流` 一键执行，而非让用户去翻 CLI）、实时活跃度横幅、候选提交 SHA（点击复制且按钮态即时反馈）与实际阶段费用汇总、`与系统对话 / 人工裁决` 交互区（天问建议默认展示 `operator_summary` 简明结论，完整 `rationale` 审计依据可按需折叠展开，旧提案平滑回退 `rationale`；扩圈类决策若受外层 `workflow.scope_paths` 限制则隐藏无法兑现的直接扩圈选项，并给出 `register-repo --default-scope` / `workflow-cancel` / `issue-redrive` 指引；随选项意图动态呈现 `批准合并` / `退回返工` / `否决并关闭 PR` / `提交决定`，选中需理由项自动聚焦输入框，切选项或后台轮询不清空已输入备注；危险操作「取消」前保留视觉隔离与二次确认）、以及可折叠 `完整日志与 CLI 命令`（所有命令与真实 `pnpm keel managed ...` 语法完全一致）。
- **总览与工作流视图（`OverviewView` / `WorkflowView`）**：通过顶栏面包屑切换，保持统一翡翠绿视觉语言。总览页展示四类宿主 Harness 环境面板（`HarnessStatusPanel`：可用状态、版本、能力阶梯、skills/MCP/hooks 数量与配置提示）并支持手动刷新 `/api/doctor?refresh=1`，活跃列表严格排除已合并/已归档项；工作流编排页对可重试的 `PAUSED` / `FAILED` 子任务直接提供一键「重试工作流 / 重试子任务」。

## 鉴权与会话

- 保持 `console-auth.ts` 的口令保护与限流机制，无「关掉鉴权」开关；登录界面由 SPA `<LoginView />`（`web/src/components/LoginView.tsx`）统一承载。
- 登录页配色与主控制台共享 `<ConfigProvider>` 亮/暗主题 Token（净白/深石青纸面 + `#0d8a65` 翡翠绿主按钮）。
- 所有客户端请求经 `web/src/api.ts`，遇 `401` 跳转 `/login`。

## 唯一工作项与详情投影（ADR-0013）

- 底层事实表与 API 保持分离，服务端通过 `src/cli/console-projection*.ts` 直接输出标准化的 `work_items` 与 `view_model`，前端优先消费服务端投影并保留轻量树形分组与展示辅助。
- 有 ticket 的 workflow 只展开真实 ticket，零 ticket workflow 保留为 `item_type='workflow'` 规划项，空注册仓库保留为空 `items=[]`。
