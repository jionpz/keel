# Keel CI / 候选交付契约

> **核心区别**：`CI 成功`、`候选包可运行`、`真实模型验收通过`、`生产准入` 是四个独立命题；不能把前者冒充后者。

## 真实流水线

GitHub Actions 工作流：[CI](../../../.github/workflows/ci.yml) 与 [Release](../../../.github/workflows/release.yml)。

```text
pull_request / merge_group / push(main)
                │
                ├──▶ check (ubuntu-24.04 + PG16 + C1-C4 + tests + build)
                └──▶ git-234-regression (ubuntu:22.04 官方 Git 2.34.1 + PG16)
                                    │
                                    ▼
                     package (仅生产依赖 + 候选 manifest)
                                    │
                        PR/merge_group: 只验证不上传
                        main push: 上传带精确 SHA + runtime_digest 候选包
                                    │
                                    ▼
                   真实隔离验收战役 / 0.x Tag 发布 / 生产准入（彼此独立）
```

### 每一道门证明什么

| 门 | 自动验证 | **不能**推出 |
|---|---|---|
| `pnpm run check` | lint、TypeScript、架构边界 C1–C4、确定性测试、`tsc` 构建、已构建 CLI 的 `--help` 烟测 | 真实模型效果，部署就绪 |
| `pnpm run test:git234` | 真实 Ubuntu 22.04 官方 Git 2.34.1 下的合并证明、`head-drift`、`merge-queue` 与就绪回归 | 真实模型与生产 30 天表现 |
| `pnpm run check:package` | 构建 `dist`，生成 `RELEASE_MANIFEST.json`，仅按 `dependencies` 安装产物运行依赖、校验迁移 CLI | 已在生产环境通过迁移、兼容真实 Harness 或客户数据 |
| `main` candidate artifact | 精确 `GITHUB_SHA` 先经过上述全部门禁；产出 `keel-<shortsha>.tar.gz`、`.sha256` 与 `.manifest.json` | 正式稳定发布、自动部署或 99% 生产认证 |

`check:package` 的意义不是再跑一遍单测，而是在**没有 devDependencies** 的隔离目录里证明程序真的能启动。`pg`、`ajv` 和生产迁移 CLI `node-pg-migrate` 属于运行依赖，其余测试/类型/编译工具是开发依赖。每次改依赖都必须保证生产安装通过。

### 触发器、资源与权限

- PR 触发 `pull_request`，合并队列触发 `merge_group`，合入主干触发 `push(main)`；同一 feature SHA 不再跑两份相同的 push/PR 检查。
- 并发分组按 PR 编号、merge_group SHA 或 `push-<ref>-<sha>` 隔离：PR 更新取消旧 PR 运行，**`merge_group` 与 `main` 按 SHA 隔离且绝不相互取消或替换等待队列**，保留每个合入提交的完整审计轨迹。
- `GITHUB_TOKEN` 仅授 `contents: read`，checkout 不持久化写凭据。第三方 Actions 固定到**确切提交 SHA**，由 Dependabot 周期性发起升级 PR。
- PostgreSQL 服务是 16；`pg_dump`/`pg_restore` 必须明确选 16 客户端，防止较新客户端写入 PG16 不认识的 `transaction_timeout`（2026-11-14/15 的历史失败根因）。
- `check`、`package` 是分支保护要求的两个检查。`package` 等两项前置检查结算后启动，只有同一次运行的 `check`、`git-234-regression` 均成功才打包；失败、取消、跳过或缺失结果会明确报错，不会因依赖跳过而放行。仓库规则本身需由有相应权限的维护者核实。

## 本地重现

```bash
pnpm install --frozen-lockfile
# 需要本机可用、已迁移的 PostgreSQL 测试库，KEEL_DATABASE_URL 指向它
pnpm run check
# 编译、在临时目录 prod-only 安装并执行 CLI
pnpm run check:package
```

`pnpm run check` 会保留本地/CI 的统一命令约定。不把需要真实模型、GitHub 写权限、成本或特定宿主能力的验收放进 PR CI；这些属于 [验收分层](../../../src/acceptance/README.md)。

## 候选包与生产准入

当整合后的 `main` 通过两道门，Actions 上传 `keel-candidate-<commit>`（默认保存 14 天），包含可下载的 `keel-<shortsha>.tar.gz` 和 `*.sha256`。包里**不含** `node_modules`、数据库、凭据、环境变量或旧工作区；部署环境需使用 Node 24 / pnpm 10 安装运行依赖，并配置 PostgreSQL、本机 Harness 与授权。

候选包示例（仍然不是部署）：

```bash
shasum -a 256 -c keel-<shortsha>.tar.gz.sha256
tar xzf keel-<shortsha>.tar.gz
cd keel
pnpm install --prod --frozen-lockfile
node dist/cli/index.js --help
```

**自动 CD 暂不启用**：发布 / 部署要额外核对真实 `doctor` 支持矩阵、`keel status --json` 治理样本、真实模型/CI/GitHub 行为、数据库备份与恢复演练、`UNCERTAIN` 动作回查，以及明确 owner 授权；**候选包存在不改变生产准入状态**。正式部署目标、环境与回滚方案确定后，再增加需 approval 的部署 job，而不是假设 `main` 绿色就能直接发布。

## Tag 触发的不可变 Release 与一键安装

当维护者显式推送 `0.x` 语义化版本 tag（如 `v0.9.1`）时，[Release workflow](../../../.github/workflows/release.yml) 按以下门禁执行：

1. **Preflight（精确 SHA 与分支祖先门禁）**：校验 tag 格式、`package.json` 版本一致、**0.x 冻结约束（拒绝未授权的 `v1.*`）**、`HEAD == GITHUB_SHA`、提交在 `main` 上，且同一精确 SHA 的 CI 检查（`check`、`git-234-regression`、`package`）全部成功（拒绝旧 SHA 绿灯或取消/失败运行）；
2. **真实 Git 2.34.1 回归**与**全量 `pnpm run check`**；
3. 调用 `scripts/build-release.sh` 构建包含 `RELEASE_MANIFEST.json`、`SOURCE_COMMIT`、`VERSION`、`dist/`、`dist/console-web/`、`migrations/`、`config/` 与 hoisted 生产依赖的确定性归档 `keel-<tag>.tar.gz`、`.sha256` 及外部清单 `keel-<tag>.manifest.json`（含 `runtime_digest` 与迁移安全分析）；
4. 用本地 `install.sh`（开启 `KEEL_REQUIRE_MANIFEST=1`）冒烟安装并验证包内/外部清单一致性；
5. **不可变发布校验（移除 `--clobber`）**：禁止无声覆盖或移动历史 tag。同提交同 `runtime_digest` 且同归档哈希的重试按幂等处理；任何内容差异立即失败拒绝覆盖，必须通过递增 `0.x` 版本发布。

最终用户可通过仓库根目录的 [install.sh](../../../install.sh) 一键安装指定版本或最新版本（默认安装到 `~/.local/share/keel` 并在 `~/.local/bin` 生成 `keel` 与 `keel-migrate` 包装脚本，并在存在 `RELEASE_MANIFEST.json` 时自动校验载荷完整性、拒绝静默覆盖同 tag 不同摘要制品）。该发行通道仅提供 0.x CLI 与迁移工具的便携安装包，不等同 `1.0` 稳定版，也不代表已完成 `#362` 真实生产 99% 自治认证。
