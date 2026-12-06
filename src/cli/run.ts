/**
 * keel CLI 的分发与生命周期(issue #27)。
 *
 * 从 `index.ts` 拆出来的原因:**测试要能 import 分发逻辑**,而入口文件
 * 一旦被 import 就该自动执行 `main()` —— 两者不能共处一个模块。
 *
 * 这里只做两件事:
 *   1. 把 argv 映射到子命令;
 *   2. **无论子命令成功、失败还是抛异常,退出前都关闭 `pg` 连接池**。
 */

import { readFileSync } from 'node:fs'
import { closePool } from '../fact/db.js'
import { backupMain, restoreVerifyMain } from './backup.js'
import { consoleMain } from './console.js'
import { doctorMain } from './doctor.js'
import { managedMain } from './managed.js'
import { pollerMain } from './poller.js'
import { registerRepoMain } from './register-repo.js'
import { serveMain, serviceHealthMain, serviceStatusMain } from './service.js'
import { statusMain } from './status.js'
import { trialMain } from './trial.js'
import { unlockMain } from './unlock.js'

function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
      return parsed.version.trim()
    }
  } catch {
    // 兜底默认版本号，避免运行环境缺少清单时崩溃
  }
  return '0.6.5'
}

export const VERSION = readPackageVersion()

export const HELP = `keel — AI Engineering Runtime CLI

用法:
  keel <command> [args]

当前工作流:
  serve [--harness omp|claude|pi|codex] [--no-ingress]   统一常驻服务（JT-06）
  service-status [--stale-ms <ms>]             只读角色、队列与恢复状态
  service-health [--json]                      无副作用健康检查（非健康时退出 1）
  doctor [--harness omp|claude|pi|codex] [--scope full|ticket] [--json]    Harness/平台/数据库/试运行就绪矩阵
  trial-start --projects <uuid,uuid> --confirm   开始 2–3 个项目的 7 天试运行
  trial-status [--json] [--require-eligible]     只读试运行门槛与样本状态
  trial-stop --reason <text> --confirm           停止当前试运行
  managed <investigate|status|questions|answer|worker|ticket-*|policy-*|workflow-*|action-*|memory-*|token-*>   调查、ticket、授权生命周期、路线图、受控 PR、required checks、项目记忆与自动化令牌
  backup --out <目录> [--blob-dir <目录>]      一致性备份数据库与 blob
  restore-verify --backup <目录> [--keep-database]   隔离恢复并校验备份
  console                          观测与人工控制面板(默认 http://127.0.0.1:4321)
  register-repo <remoteUrl> [--default-branch <name>] [--local-path <dir>] [--issue-label <name>] [--route-package <file>]   注册 managed 仓库；可配置本地目录、扫描 label 与策略
  poller [--interval <ms>] [--concurrency <n>] [--model <id>] [--harness omp|claude|pi|codex]   常驻扫描 managed 仓库 label 下的 open issue
  status [--repo <id|url>] [--json]            只读查询仓库队列、等人工与阻塞/过滤可见性（省略 --repo 自动推断当前或已注册仓库）
  unlock <repoId> [--force]                    清理 SIGKILL 留下的 per-repo 锁（无 --force 只报告持有者）

serve 与 poller 统一按 managed 工作流接单与推进；仅推进已有持久化工作可用 serve --no-ingress。

选项:
  --help, -h   显示帮助
  --version    显示版本
`

function usage(): void {
  console.log(HELP)
}

/** argv → 子命令。不认识命令只置 exitCode,不抛。 */
export async function dispatch(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv

  switch (command) {
    case 'serve':
      await serveMain(rest)
      return
    case 'service-status':
      await serviceStatusMain(rest)
      return
    case 'service-health':
      await serviceHealthMain(rest)
      return
    case 'doctor':
      await doctorMain(rest)
      return
    case 'trial-start':
    case 'trial-status':
    case 'trial-stop':
      await trialMain([command, ...rest])
      return
    case 'backup':
      await backupMain(rest)
      return
    case 'restore-verify':
      await restoreVerifyMain(rest)
      return
    case 'managed':
      await managedMain(rest)
      return
    case 'console':
      await consoleMain(rest)
      return
    case 'status':
      await statusMain(rest)
      return
    case 'register-repo':
      await registerRepoMain(rest)
      return
    case 'poller':
      await pollerMain(rest)
      return
    case 'unlock':
      unlockMain(rest)
      return
    case '--version':
    case '-v':
      console.log(`keel ${VERSION}`)
      return
    case '--help':
    case '-h':
    case undefined:
      usage()
      return
    default:
      console.error(`未知命令: ${command}`)
      usage()
      process.exitCode = 2
  }
}

export interface RunCliDeps {
  /** 退出前关闭连接池;测试注入假实现断言「真的关了」 */
  readonly closeDb?: () => Promise<void>
  /** 子命令分发;测试注入抛错实现,验证 finally 仍关池。缺省 `dispatch` */
  readonly dispatch?: (argv: readonly string[]) => Promise<void>
}

export async function runCli(argv: readonly string[], deps: RunCliDeps = {}): Promise<void> {
  try {
    await (deps.dispatch ?? dispatch)(argv)
  } finally {
    await (deps.closeDb ?? closePool)().catch(() => undefined)
  }
}
