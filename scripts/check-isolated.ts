import { type ChildProcess, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { delimiter, join } from 'node:path'

const KEEP_KEYS = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TERM',
  'NO_COLOR',
  'KEEL_TEST_WORKERS',
]
const REQUIRED_PG_TOOLS = ['initdb', 'pg_ctl', 'createdb', 'pg_dump', 'pg_restore'] as const

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** 一次检查必需外部工具是否都在 PATH 中可执行，避免验证尚未开始就因单个 ENOENT 报错。 */
async function findMissingTools(
  tools: readonly string[],
  pathEnv: string | undefined,
): Promise<readonly string[]> {
  const dirs = (pathEnv ?? '').split(delimiter).filter((dir) => dir.trim() !== '')
  const missing: string[] = []
  for (const tool of tools) {
    let found = false
    for (const dir of dirs) {
      if (await isExecutable(join(dir, tool))) {
        found = true
        break
      }
    }
    if (!found) missing.push(tool)
  }
  return missing
}

function buildIsolatedCheckEnv(home: string, tmpdir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    KEEL_HOME: join(home, '.keel'),
    TMPDIR: tmpdir,
  }
  for (const key of KEEP_KEYS) {
    const value = process.env[key]
    if (value !== undefined && value.trim() !== '') env[key] = value
  }
  return env
}

/** 每次检查自带 PostgreSQL、存储和临时目录；不连接宿主开发库或测试库。 */
async function main(): Promise<void> {
  const missingTools = await findMissingTools(REQUIRED_PG_TOOLS, process.env.PATH)
  if (missingTools.length > 0) {
    console.error(
      `VERIFY_ENV_MISSING_TOOLS: 隔离验证尚未开始，PATH 中缺少必需的 PostgreSQL 工具: ${missingTools.join(', ')}`,
    )
    console.error(
      '补齐上述工具并加入 PATH 后，可在同一提交上直接重新运行 `pnpm run check:isolated`（无需修改代码）。',
    )
    process.exitCode = 127
    return
  }

  const base = process.env.TMPDIR?.startsWith('/tmp/') ? process.env.TMPDIR : '/tmp'
  const root = await mkdtemp(join(base, 'kv-'))
  const home = join(root, 'home')
  const tmpdir = join(root, 'tmp')
  const socket = join(root, 'pg')
  const data = join(root, 'data')
  await Promise.all([home, tmpdir, socket].map((path) => mkdir(path, { mode: 0o700 })))
  const env = buildIsolatedCheckEnv(home, tmpdir)
  env.KEEL_DATABASE_URL = `postgres://keel@localhost/keel_verify?host=${encodeURIComponent(socket)}`
  env.DATABASE_URL = env.KEEL_DATABASE_URL
  env.KEEL_BLOB_DIR = join(home, '.keel', 'blob')
  let active: ChildProcess | undefined
  const onInterrupt = () => active?.kill('SIGTERM')
  process.on('SIGINT', onInterrupt)
  process.on('SIGTERM', onInterrupt)
  const run = (command: string, args: readonly string[], stdio: 'inherit' | 'ignore' = 'inherit') =>
    new Promise<number>((resolve, reject) => {
      const child = spawn(command, args, { env, stdio })
      active = child
      child.once('error', reject)
      child.once('exit', (code, signal) => {
        active = undefined
        if (signal !== null) reject(new Error(`${command} 被 ${signal} 中断`))
        else resolve(code ?? 1)
      })
    })
  const required = async (command: string, args: readonly string[]) => {
    if ((await run(command, args, 'ignore')) !== 0) throw new Error(`${command} 失败`)
  }
  let started = false
  let passed = false
  try {
    await required('initdb', ['-D', data, '-A', 'trust', '-U', 'keel', '--no-locale', '-E', 'UTF8'])
    await required('pg_ctl', [
      '-D',
      data,
      '-l',
      join(root, 'postgres.log'),
      '-o',
      `-k '${socket.replaceAll("'", "'\\''")}' -h '' -c fsync=off -c synchronous_commit=off -c full_page_writes=off`,
      '-w',
      'start',
    ])
    started = true
    await required('createdb', ['-h', socket, '-U', 'keel', 'keel_verify'])
    const args = process.argv.slice(2).filter((arg, index) => index !== 0 || arg !== '--')
    if (args.length === 0) args.push('pnpm', 'run', 'check')
    const command = args.shift()
    if (command === undefined) throw new Error('缺少验证命令')
    const code = await run(command, args)
    passed = code === 0
    process.exitCode = code
  } catch (error) {
    process.exitCode = 1
    console.error(error instanceof Error ? error.message : String(error))
    const log = await readFile(join(root, 'postgres.log'), 'utf8').catch(() => '')
    if (log !== '') console.error(log)
  } finally {
    if (started) await required('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop'])
    process.off('SIGINT', onInterrupt)
    process.off('SIGTERM', onInterrupt)
    if (passed) await rm(root, { recursive: true, force: true })
    else console.error(`隔离验证失败，现场保留在 ${root}`)
  }
}

await main()
