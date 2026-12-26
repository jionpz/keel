# 控制台（React + Ant Design + Vite SPA）

> 来源：前端重构与千级任务无人值守治理驾驶舱升级（`web/` + `src/cli/console*.ts`）。
> 定位依然是 Fact Plane 与 Control Plane 的**消费者**：所有事实读取均走 `asRole('keel_control')` 的只读 `SELECT`，
> 所有写操作转调既有的决策 / 澄清 / 对账 / 重试 / 控制事务，不在前端复制状态机逻辑。

## 形态：React + TypeScript + Ant Design + Vite SPA

- 前端源码位于 `web/`（`web/index.html`、`web/src/`），通过 Vite 构建到 `dist/console-web/`。
- UI 组件库使用 `antd`（Ant Design）与 `@ant-design/icons`，通过 `ConfigProvider` 统一中文 locale 与亮暗主题。陶土色仅标识品牌、操作与选中态，不表示任务结果。任务状态色取自同一套语义色：自动运行（含 CI 检查、待自动合并）为蓝；达成目标或检查通过为绿；等人或需核对为琥珀；明确失败、冲突或安全红线为红；排队、暂停、取消和未知为中性色，保留具体文字。阶段、单项检查与整项任务各自描述自己的事实，不能因 PR 的一项检查通过便将整个任务标为完成。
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
- `GET /api/stats`：返回今天及前 13 个数据库会话自然日。趋势和期间完成数都用 `work_completed`：同仓同原单的根工作流首次进入 DONE 算一单，拆分出的工作流与节点不另计；独立 ticket 按自身的分支、PR 检查或合并目标首次达成计一单。按交付证据时间归日，没有证据不拿最后更新时间补数。阶段轮次另列；原有 ticket 状态统计保留（同时将 `DONE`、`MERGED` 以及 `completion_target = 'pr_ready'` 下的 `PR_READY` 纳入完成任务统计）、全量实时任务状态漏斗 `funnel`（保留 `failed` 历史合集，新增 `stopped` 子集用于将暂停取消与明确失败分别显示；不可重复累加） 与守护进程心跳快照 `service_health`（读取 `worker_health`，超 30s 未刷新标记 `stale`）；
- `GET /api/workflows`（支持 `?since=<watermark>`）：返回全局水位令牌 `watermark`、managed 工作流汇总、仓库注册表 `repos`、`WORKFLOW_NODE_SELECT` 展开的 `tickets`（含列表级 `pr_number / check_status / decision_category / outbox_status`）与服务端预投影的 `work_items`；当客户端携带的 `since` 与服务端轻量水位一致时直接短路返回 `{ unchanged: true, watermark }`，避免千级任务轮询重复序列化全量数组；
- `GET /api/workflows/:id`：返回单个工作流的图、节点、证据与预投影的 `view_model`；
- `GET /api/tickets/:id`：返回单个 managed ticket 的完整详情与服务端预投影的 `view_model`（接入 `managed_check_observation`、`managed_pr_review_revision`、`managed_spec_supplement`、`repo` 保护路径与合并策略列，组装 `prGovernance`、`redlineEvidence` 与 `specSupplements`）；
- `GET /api/repos/:id/queue-status`：只读查询尚未建单的 GitHub Issue 入口排队/阻塞状态（`repo_issue_intake_status`）。
- `GET /api/repos/:id/decisions`：只读查询仓库项目决定台账（包含生效中/已撤销/已替代/已过期规则、正向/排除极性、来源原话与请求修订、后续 `citing_resolutions` 引用记录与变更审计历史）。

写路径（全部要求会话登录 + `writeRejection` 四道校验）：

- Managed Ticket：
  - `POST /api/tickets/:id/decision`：转调 `answerManagedTicketDecision` / `overrideManagedTicketDecision`（遇到 `check_reobservation` 类别自动转调 `answerCheckReobservation`）；
  - `POST /api/tickets/:id/pr-decision`：转调 `resolveManagedPrDecision`（批准合并 / 退回返工 / 否决关闭 PR）；
  - `POST /api/tickets/:id/control`：转调 `pauseManagedTicket` / `resumeManagedTicket` / `cancelManagedTicket`；
  - `POST /api/tickets/:id/reconcile-pr`：转调只读远端 PR 状态对账（适用于已绑定 PR 且处于 `PAUSED` 或网关 `UNCERTAIN` 的工作项）；
  - `POST /api/tickets/:id/reobserve-checks`：转调检查目标重新观测（适用于 `PR_CHECKS_FAILED` 且尚未消耗复检额度的工作项）；
  - `POST /api/tickets/:id/supervise`：触发单票天问主动自治监督闭环（`tickTianwenSupervisor`），执行确定性恢复或受控诊断救援；
- Managed Repo 项目决定：
  - `POST /api/repos/:id/decisions/:decisionId/revoke`：校验所属仓库并转调 `revokeProjectDecision`（要求非空 `reason`），立即停用指定长期规则；
- Managed Workflow：
  - `POST /api/workflows/:id/retry`：转调 `retryManagedWorkflow` 恢复暂停或含失败节点的工作流。

四道写校验（`writeRejection`）：`Host` 回环、`Origin` 若存在则必须同源回环（不带 `Origin` 的本机非浏览器 CLI 请求放行）、媒体类型严格为 `Content-Type: application/json`、`X-Keel-Console` 等于进程启动随机令牌。

## 四大核心视图与千级无人值守治理结构

- **顶部导航栏（`TopBar`）**：`Keel` 龙骨标识 + 齐平底线视图切换条（`工作台 / 拍板中心 / 总览 / 工作流`）+ **宿主 Harness 与守护进程告警胶囊**（平时单色静默，当默认 Harness 阻断或 `worker_health` 心跳超时/降级时高亮红色警示，展开显示阻断原因与各守护循环状态）+ **红线优先快捷跳转**（存在红线或待决项时显示 `红线待批 · N` / `待你处理 · N`，支持快捷键 `N` 循环直达，`J` / `K` 上下切换工作项）+ 全局搜索入口（`⌘K` / `Ctrl+K` 调起 `CommandPalette`，支持搜 Issue、PR 号与快捷命令）+ 5s 水位增量同步开关 / 主题切换 / 退出登录。
- **红线拍板与异常分诊台（`TriageInboxView`）**：跨仓库聚合所有需人工关注的非正常流转事项（含红线待批、人工待决、网关 `UNCERTAIN`、停滞超 5 分钟、人工暂停 `PAUSED:` 与无出口系统暂停、`PR_CHECKS_FAILED` / `FAILED`），拍板中心按 CLI 同一原因卡计数；**决策卡与成员行按当前版本、合法提案与有效选项保留推荐来源及分歧状态（`none / consensus / partial / divergent`），绝不以选项数组首项冒充推荐**；展开一组即可查看每个成员各自的建议依据与 PR，进入各自的工作台处理。独立 ticket 与当前工作流分页之外的待决成员也可进入详情。顶部采用五联一体式安灯分诊带（全部待处理 / 安全红线待批 / 待人工确认 / 同步异常·卡住 / CI 或执行失败），支持就地触发远端 PR 对账、CI 复检、一键「天问诊断救援」或一键跳入工作台审阅拍板；顶部提供「项目决定台账」抽屉（`ProjectDecisionsDrawer`）核对原话、生效范围、后续引用与撤销，并在本会话内就地保留已拍板工作项的「本次已处理结论」（含续跑/终态、详情直达与「返回原单 (#N)」链接）。
- **三栏主工作台（默认视图 `workspace`）**：
  - **左栏（`ProjectSidebar`）**：项目短名与外链、**顶置关联 PR 与依赖关系条**（不被长列表挤出视口）、可折叠 `最近状态变更`、带实时计数的筛选胶囊（`全部 / 最近变更 / 待处理 / 进行中 / PR/CI / 异常`）与项目内快速过滤框、`Issue` 结构列表（超过 60 组自动开启定高虚拟滚动窗口，千级任务保持 ~35 个 DOM 节点恒定帧率；行内采用微型进度槽、单色 `#PR` 铭牌与 `红线` / `PR 待核对` / `无响应` 信号徽标；多子任务自动收拢为父子树，活跃树展开、全终态树默认折叠）。
  - **中栏（`CenterTimeline`）**：编辑级工单头部、**龙骨全链路轨（`Keel Pipeline Spine`）**（同一轨道舱内物理耦合本地 5 步主阶段 `计划 → 开发 → 验证 → 评审 → 交付` 与远端 PR 交付门禁子轨）、限宽阅读级 `目标与验收`（支持展开原 Issue 与 `managed_spec_supplement` 可信补充需求记录）、左对齐因果 `团队动态`（`TeamChatBox` 自动将连续相同的瞬态环境失败如多次 `HARNESS_UNAVAILABLE` 折叠为单条 `连续 N 次` 气泡并将内部英文码转成清晰中文，消除刷屏噪声）。
  - **右栏（`RightInspector`）**：采用三段式结构（顶部固定控制与状态脉搏头、中部可滚动证据与遥测槽、底部锚定人工拍板裁决台）：头部与结论区均提供由工单及仓库远程推导的「返回原单 (#N)」直达入口与「项目决定」台账入口；中部高亮展示**红线证据聚焦块**（触发降级原因、改动文件总数与命中 `protected_paths` / `elevated_paths` 清单，一键跳转 Diff）、**PR & CI 必检矩阵卡片**（逐条 Required Check 结论与日志外链、分支流向 `head → base`、Squash/Merge/Rebase 策略、高危复核完成轮次 `completed/required`、外部评审返工记录及 `UNCERTAIN` 网关告警）、**按需完整展开的 Diff 视图**（解除 80 行硬截断并标记红线文件），以及底部常驻无需长滚动即可操作的人工裁决台：展示 `waiting_human` 外部通知触达状态（已送达 / 仅本地 / 回执未知待对账），提供「仅本次（默认）」与「同范围以后沿用（含正向沿用/排除规则与确认前范围预览）」选择器并对一次性审批/红线/停止项禁用提升；支持携带 `client_request_id` 的断线/部分成功幂等恢复；无待决 gate 时在原处渲染「最近裁决与续跑结论」卡。
- **总览与工作流视图（`OverviewView` / `WorkflowView`）**：
  - `OverviewView`：顶部整合**全量任务实时流水线漏斗与四联核心指标带**（排队等待 / AI 执行中 / 待人工拍板 / PR 检查中 / 已完成 / 明确失败 / 暂停取消 + 周期执行轮次 / 成功失败比 / 完成任务 / AI 费用）、**自治就绪度驾驶舱**（首行显示生产原始 Issue 的按期无人合并率、分子与到期分母，空样本显示“暂无到期样本”。按接单目标的交付评测另列授权队列无人值守率与 95% Wilson 置信区间、每百任务人工介入、天问自动救援成功率、零容忍安全红线、阻断项与可避免人工收敛 Top 清单）、**7×24 守护进程心跳卡片**、宿主 Harness 诊断面板、**每日完成原始任务数柱图**（单位：单，不是阶段轮次），以及全量分页在途工作项表。
  - `WorkflowView`：上方内建零第三方依赖的正交制图网格**纯 SVG 工作流拓扑依赖图（DAG）**（自动分层布局、贝塞尔依赖连线、带状态脊线的节点卡与 PR 徽标，点击节点直达子任务详情），下方配套拆分子任务表与阶段验收记录表。

所有者回复中的技术菜单引用只作说明：界面解释处理方向、适用情形和本次答复的效果，保留原说明中的限制。不会把文字里的编号当成当前选择、推荐或授权；提交仍使用原请求、修订及选项 ID。

## 鉴权与会话

- 保持 `console-auth.ts` 的口令保护与限流机制，无「关掉鉴权」开关；登录界面由 SPA `<LoginView />`（`web/src/components/LoginView.tsx`）统一承载，采用非对称双栏结构展示 Keel 三平面架构示意图与本机口令登录台。
- 登录页配色与主控制台共享 `<ConfigProvider>` 亮/暗主题 Token（暖米白/深炭色纸面与陶土色主按钮）。
- 所有客户端请求经 `web/src/api.ts`，遇 `401` 跳转 `/login`。

## 唯一工作项与详情投影（ADR-0013）

- 底层事实表与 API 保持分离，服务端通过 `src/cli/console-projection*.ts` 直接输出标准化的 `work_items` 与 `view_model`，前端优先消费服务端投影并保留轻量树形分组、虚拟滚动窗口与纯 SVG 拓扑渲染。
- 有 ticket 的 workflow 只展开真实 ticket，零 ticket workflow 保留为 `item_type='workflow'` 规划项，空注册仓库保留为空 `items=[]`。
