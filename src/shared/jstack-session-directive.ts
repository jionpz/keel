/**
 * 面向装有 JStack v7.2+ 项目级路由分流规则（全量、`v7.3+` `--harnesses` 裁剪、`v7.4+` `.agents/skills/` 软链布局或 `v7.5+` 按当前交付物单入口选路下的 `AGENTS.md` 受管块与 `.claude/rules/jstack.md`）的业务仓：
 * 在 Keel 无人值守受管执行会话（阶段执行、路线规划、天问诊断）顶层非引用指令中显式声明会话级跳过口令，
 * 避免底层 Harness 按项目默认规则先跳入 `.claude/skills/route/SKILL.md`（或 `.agents/skills/route/SKILL.md`）/ `poteto-mode` 交互流程。
 */
export const MANAGED_SKIP_PROJECT_JSTACK_DIRECTIVE =
  '本次会话不用 jstack（若工作区存在项目级 .claude/skills/route/SKILL.md、.agents/skills/route/SKILL.md、.claude/rules/jstack.md 或 AGENTS.md 路由受管块，本次受管会话整体跳过项目级 route 默认分流与交互技能加载，直接按当前受管契约执行）。'
