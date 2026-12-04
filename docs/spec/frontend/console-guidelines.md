# 控制台（React + Ant Design + Vite SPA）

> 来源：前端重构（`web/` + `src/cli/console*.ts`）。
> 定位依然是 Fact Plane 与 Control Plane 的**消费者**：所有事实读取均走 `asRole('keel_control')` 的只读 `SELECT`，
> 所有写操作转调既有的决策 / 澄清 / 控制事务，不在前端复制状态机逻辑。

## 形态：React + TypeScript + Ant Design + Vite SPA

- 前端源码位于 `web/`（`web/index.html`、`web/src/`），通过 Vite 构建到 `dist/console-web/`。
- UI 组件库使用 `antd`（Ant Design）与 `@ant-design/icons`，通过 `ConfigProvider` 统一中文 locale 与翡翠绿（`#0d8a65`）主色调。
- 服务端 `src/cli/console.ts` 与 `src/cli/console-page.ts` 托管静态产物：
  - `GET /` / `GET /index.html` 读取 `dist/console-web/index.html` 并注入进程随机令牌 `__KEEL_CONSOLE_TOKEN__`；
  - `GET /assets/*` 提供 Vite 构建出的 JS/CSS，严格校验路径穿越并附带 `SECURITY_HEADERS`；
  - CSP 策略严格限制为同源资源（`default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'`），**不引用任何外部 CDN**。
- 构建与开发命令：
  - `pnpm run build:web`：仅构建前端 SPA 到 `dist/console-web/`；
  - `pnpm run build`：同时编译后端 `dist/` 与前端 `dist/console-web/`；
  - `pnpm run console`：构建前端后启动控制台服务（默认 `127.0.0.1:4321`）。

## 读路径 / 写路径

读路径（全部 `asRole('keel_control')` + `SELECT`）：

- `GET /api/meta`：下发状态标签（legacy + managed）、事件标签、主路径与转移表元数据；
- `GET /api/tasks`：返回 legacy `tasks` 与完整注册表 `repos`；
- `GET /api/tasks/:id`：返回 legacy 任务详情（`task / runs / events / artifacts / feedbacks / timers`）；
- `GET /api/workflows`：返回 managed 工作流汇总与 `WORKFLOW_NODE_SELECT` 展开的 `tickets`；
- `GET /api/workflows/:id`：返回单个工作流的图、节点与证据；
- `GET /api/tickets/:id`：返回单个 managed ticket 的完整详情（`ticket / node / siblings / stages / events / decisions / proposals / resolutions / actions / checkTargets / evidence`）；
- `GET /api/stats`：近 14 天与累计历史统计（legacy 口径）。

写路径（全部要求会话登录 + `writeRejection` 四道校验）：

- Managed Ticket：
  - `POST /api/tickets/:id/decision`：转调 `answerManagedTicketDecision` / `overrideManagedTicketDecision`；
  - `POST /api/tickets/:id/control`：转调 `pauseManagedTicket` / `resumeManagedTicket` / `cancelManagedTicket`；
- Legacy Task：
  - `POST /api/tasks/:id/decide`、`POST /api/tasks/:id/answer`：转调 `src/cli/decide.ts`；
  - `POST /api/tasks/:id/control`：转调 `src/control/task-control.ts`。

四道写校验（`writeRejection`）：`Host` 回环、`Origin` 同源、`Content-Type: application/json`、`X-Keel-Console` 等于进程启动随机令牌。

## 三栏工作台与多视图结构

- **顶部导航栏（`TopBar`）**：`Keel` 标识 + 面包屑导航（视图切换：`项目工作台 / 总览 / 工作流图谱`，以及项目切换与当前 Issue 切换）+ 全局搜索入口（`⌘K` / `Ctrl+K` 调起 `CommandPalette` 搜索任务、项目、分支或提交）+ 同步状态 / 5s 自动轮询开关 / 主题切换 / 退出登录。
- **三栏主工作台（默认视图 `workspace`）**：
  - **左栏（`ProjectSidebar`）**：项目短名与 GitHub/GitLab 仓库外链、`Issue` 列表（按 ADR-0013 单一 `workItems()` 投影，选中态翡翠绿浅底高亮）、`关系`（依赖与关联节点跳转）、`关联 PR`（真实 `managed_check_target` / `managed_action_outbox` 或 legacy PR 事件状态）。
  - **中栏（`CenterTimeline`）**：工作项标题与状态标签、阶段进度条（`计划 → 开发 → 验证 → 评审 → 交付`；只显示阶段名与状态，不重复阶段结论；宽屏横向排列，三栏中栏放不下时切成纵向清单）、经 `workflowRequest.ts` 拆解后的 `Issue 内容` / `目标与验收`（以 GFM Markdown 渲染，禁用原始 HTML 并拦截非安全链接，同时在副标题区提供原 Issue 外链）、`团队动态` 垂直时间线（支持 `全部 / 仅工具事件` 切换及事件载荷展开）。阶段卡用统一阶段收据展示：`执行者说明`（claim，只写意图）在前，commit/检查/open finding 等 Control 事实随后，下一步由门禁推导；技术 `summary` 留在展开区。
  - **右栏（`RightInspector`）**：`<阶段> · 当前步骤`、实时活跃度横幅（严格按 `last_progress_at` 区分活跃 / 沉默 / 可能卡死 / 暂无信号，不拿心跳冒充执行进展）、`实时摘要 / 完整对话 / 产物与 Diff` 切换、候选提交 SHA（点击复制）与最新工具事件、`与<角色>对话` 交互区（待人工节点时直接提交决策/答复，运行中诚实展示只读提示与暂停入口）、以及可折叠 `完整日志与 CLI 命令`。右栏只回答当前/下一步与介入点，不再重复阶段卡里的 claim；技术原文 `summary` 仍保留在“执行摘要（原文）”。
- **总览与工作流视图（`OverviewView` / `WorkflowView`）**：通过顶栏面包屑切换，保持统一翡翠绿视觉语言。工作流节点表显示“最近阶段收据”（claim + Control 事实），证据表只保留阶段、有效/失效数、最近提交等证据字段，不再重复摘要列；证据行展开仍可查看原始 result 字段。

## 鉴权与会话

- 保持 `console-auth.ts` 与 `console-login-page.ts` 的口令保护与限流机制，无「关掉鉴权」开关。
- 登录页配色与主控制台一致（净白纸面 + `#0d8a65` 翡翠绿主按钮）。
- 所有客户端请求经 `web/src/api.ts`，遇 `401` 跳转 `/login`。

## 唯一工作项投影（ADR-0013）

- 底层事实表与 API 保持分离，客户端统一通过 `web/src/utils/workItems.ts` 的 `workItems()` 与 `groupByRepo()` 投影消费。
- 有 ticket 的 workflow 只展开真实 ticket，零 ticket workflow 保留为 `item_type='workflow'` 规划项，空注册仓库保留为空 `items=[]`。
