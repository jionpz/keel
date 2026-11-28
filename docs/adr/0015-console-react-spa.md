# ADR-0015 · 控制台前端升级为 React + Ant Design + Vite SPA

**Status**: Accepted — 2026-11-28，owner 要求「完完全全重构」并在澄清中选择 `antd`。
**Date**: 2026-11-28
**Related**: ADR-0013；`web/`、`src/cli/console*.ts`、`docs/spec/frontend/console-guidelines.md`。

## Context

控制台原来的前端是 `src/cli/console-page.ts` 里约 6600 行字符串拼接的 HTML/CSS/JS：
一个文件同时承载三个视图、登录页、事件时间线、决策面板和全部样式。它带来三个具体问题：

1. 任何界面改动都要在巨型字符串里定位，组件边界不存在，改动半径不可预测；
2. 测试只能断言最终 HTML 字符串（`console.test.ts` 约 2000 行），改样式就大面积红，
   而真正的交互行为（筛选、提交决策、只读态）没有可执行的验证；
3. 无法引入成熟组件生态，键盘可达性、表格、弹层等都要手写。

owner 给出了目标界面的样例图，并要求完全重构；在澄清中只回答了「使用 antd」，
其余两项（后端只读详情接口、三栏工作台形态）按推荐项执行。

## Options

- **A. 保持零构建，拆成模块化 TS/CSS/JS**：无新增构建链，启动即用；
  但仍要自维护组件与交互，无法使用 Ant Design，重构后依旧是手写控件。
- **B. React + TypeScript + Ant Design + Vite SPA**：新增一条前端构建链，
  用成熟组件与 jsdom 行为测试；源码与后端 `src/` 分离，产物由现有 console server 托管。
- **C. 仅重排样式，不动技术栈**：改动最小，但字符串拼接的结构性问题原样保留。

## Decision

选 **B**。

- 源码放 `web/`，`vite build` 产出 `dist/console-web/`；
  `src/cli/console.ts` 负责 `GET /` 注入进程令牌、`GET /assets/*` 提供产物并拦截路径穿越。
- 读路径仍然是 `asRole('keel_control')` 的只读 `SELECT`；写路径继续转调既有决策 / 控制事务，
  前端不复制状态机。新增 `GET /api/tickets/:id` 只读详情端点，供右栏读取 stage / event / PR。
- 安全边界随之调整：CSP 从「只允许内联」改为「同源 `'self'` + 内联」，
  因为 SPA 需要加载自己的 `/assets/*`；依旧禁止任何外部 CDN、外部连接。
  写端点的四道校验（Host 回环、Origin 同源、JSON Content-Type、`X-Keel-Console` 令牌）不变。
- 旧的内联 HTML 渲染整体删除（`console-page.ts` 只剩静态资源加载器），
  `console.test.ts` 改为断言真实 HTTP 行为与 SPA 托管，交互行为由 `web/src/console-ui.test.tsx` 用 jsdom 覆盖。

## Consequences

- `pnpm run check` 现在包含 `tsc -p tsconfig.web.json` 与 jsdom 测试；`pnpm run build` 先编译后端再构建前端。
- 产物约 1.1 MB JS（gzip 约 350 KB），Vite 会提示超过 500 KB；后续可按视图做动态 import，当前先接受。
- 控制台不再是「一个 tsx 文件就能起」，必须先 `pnpm run build:web`；
  `pnpm run console` 已把构建并入启动命令。
- 前端测试依赖 jsdom 与 `esbuild.jsx=automatic`（根 tsconfig 不含 jsx），配置集中在 `vitest.config.ts`。
