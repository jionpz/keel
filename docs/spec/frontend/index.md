# Frontend Development Guidelines

> Best practices for frontend development in this project.

---

## 状态:已按 SPA 架构更新

本项目主体为 TypeScript / Node 后端，前端控制台源码位于 `web/`（React + TypeScript + Ant Design + Vite SPA），
构建产物位于 `dist/console-web/`，由 `src/cli/console.ts` 与 `src/cli/console-page.ts` 托管。

---

## Guidelines Index

| Guide | Description | Status |
|-------|-------------|--------|
| [Console Guidelines](./console-guidelines.md) | Web 控制台：React + Ant Design + Vite SPA、三栏工作台、只读 SELECT 与受控写入口、鉴权纪律 | ✅ 已更新 |
| [Directory Structure](./directory-structure.md) | Module organization and file layout | To fill |
| [Component Guidelines](./component-guidelines.md) | Component patterns, props, composition | To fill |
| [Hook Guidelines](./hook-guidelines.md) | Custom hooks, data fetching patterns | To fill |
| [State Management](./state-management.md) | Local state, global state, server state | To fill |
| [Quality Guidelines](./quality-guidelines.md) | Code standards, forbidden patterns | To fill |
| [Type Safety](./type-safety.md) | Type patterns, validation | To fill |

---

## How to Fill These Guidelines

For each guideline file:

1. Document your project's **actual conventions** (not ideals)
2. Include **code examples** from your codebase
3. List **forbidden patterns** and why
4. Add **common mistakes** your team has made

The goal is to help AI assistants and new team members understand how YOUR project works.

---

**Language**: All documentation should be written in **English**.
