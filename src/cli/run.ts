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

import { closePool } from '../fact/db.js'
import { readRuntimeVersion } from '../shared/runtime-version.js'
import { consoleMain } from './console.js'
import { doctorMain } from './doctor.js'
import { managedMain } from './managed.js'
import { migrateMain } from './migrate.js'
import { registerRepoMain } from './register-repo.js'
import { serveMain, serviceHealthMain, serviceStatusMain } from './service.js'
import { statusMain } from './status.js'

export const VERSION = readRuntimeVersion()

export const HELP = `keel — AI Engineering Runtime CLI

用法:
  keel <command> [args]

当前工作流:
  serve [--harness omp|claude|pi|codex|opencode] [--no-ingress]   统一常驻服务（接单、执行、CI 巡检与合并）
  service-status [--stale-ms <ms>]             只读角色、队列与恢复状态
  service-health [--stale-ms <ms>] [--json]    无副作用健康检查（非健康时退出 1）
  doctor [--harness omp|claude|pi|codex|opencode] [--scope full|ticket] [--json]    环境、数据库与 AI 工具就绪检查
  db-migrate [up|down|...] [--allow-empty-init]   仅面向经确认 KEEL_DATABASE_URL 执行受控迁移
  managed <subcommand>                         人工拍板、任务控制、策略与排障命令（keel managed --help 查看分组清单）
  console [--port <port>] [--host <host>]      Web 控制台（默认 http://127.0.0.1:4321）
  register-repo [<remoteUrl>] [--default-branch <name>] [--local-path <dir>] [--issue-label <name>] [--route-package <file>|--clear-route-package]   注册仓库（目录内可省略参数自动推断；路线包默认回退内置 pr_ready 包）
  status [--repo <id|url>] [--json]            只读查询仓库队列、等人工与阻塞/过滤可见性（省略 --repo 自动推断当前或已注册仓库）
  inspect <ref> [-v|--view state|checks|queue] [--json]   只读检查工作项与 PR 证据
  work inspect <ref> [--json]                  inspect 完整别名（支持 -v/--view state|checks|queue）
  mcp                                          通过 stdio 提供 keel_inspect_work

keel serve 统一按 managed 工作流接单与推进；仅推进已有持久化工作可用 serve --no-ingress。

选项:
  --help, -h       显示帮助
  --version, -v    显示版本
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
    case 'db-migrate':
      await migrateMain(rest)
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
    case 'inspect': {
      const { workMain } = await import('./work.js')
      await workMain(['inspect', ...rest])
      return
    }
    case 'work': {
      const { workMain } = await import('./work.js')
      await workMain(rest)
      return
    }
    case 'mcp': {
      const { mcpMain } = await import('./mcp.js')
      await mcpMain(rest, VERSION)
      return
    }
    case 'register-repo':
      await registerRepoMain(rest)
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
