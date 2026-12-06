# 前端 / 控制台规范

Keel 控制台是 React + TypeScript + Ant Design + Vite SPA，源码位于 `web/`，构建产物位于 `dist/console-web/`，由 `src/cli/console.ts` 与 `src/cli/console-page.ts` 托管。不要用通用前端模板推断项目技术栈。

## 唯一现行控制台规范

- [Console Guidelines](./console-guidelines.md)：页面、数据投影、认证、人工操作、可观察性与真实测试门槛。
- 事实源：`src/cli/console.ts`、`src/cli/console-page.ts`、`src/cli/console-projection.ts`、`src/cli/console-projection-timeline.ts`、`src/cli/console-projection-types.ts`、`web/src/`、`src/cli/console-projection.test.ts` 和 `web/src/console-ui.test.tsx`。
- 为什么采用单一 WorkItem 投影： [ADR-0013](../../adr/0013-console-work-item-projection.md)。
- 为什么采用 React SPA： [ADR-0015](../../adr/0015-console-react-spa.md)。

如将来真的引入新的组件框架或状态库，先交付代码与测试，再补**对应实际行为**的规范；不提前创建空白文件。

本目录与 [后端规范](../backend/index.md) 一样，文档和注释用中文，API / 标识符用英文。
