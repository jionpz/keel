/**
 * C1：由 docs/schemas/managed/*.schema.json 生成 TypeScript 产物类型与 schema 常量。
 *
 * 这是 ADR-0002 选择 TypeScript 的实质收益兑现处：
 * 让「文档里的 schema」与「代码里的类型」机械对齐，而不是靠人维护同步。
 *
 * 产出提交进 git（否则 check:generated 的 git diff 无从检查）：
 *   src/generated/managed.ts —— managed 固定包、决策、动作、证据类型与 schema 常量
 *
 * 输出必须确定性（稳定排序、不格式化），否则 git diff 检查会产生假阳性。
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compile } from 'json-schema-to-typescript'

const SCHEMA_DIR = 'docs/schemas/managed'
const OUT_DIR = 'src/generated'

const HEADER = `/**
 * ⚠️ 本文件由 scripts/generate-types.ts 自动生成 —— 请勿手改。
 *
 * 事实来源：docs/schemas/managed/*.schema.json
 * 重新生成：pnpm run generate
 *
 * 手改本文件会立刻产生第二个事实来源，schema 从此不可信。
 * CI 会通过 \`pnpm run check:generated\` 检测手改（ADR-0002 L2/L4）。
 */
`

function kindOf(filename: string): string {
  return filename.replace(/\.schema\.json$/, '').replace(/-/g, '_')
}

async function main(): Promise<void> {
  const managedFiles = readdirSync(SCHEMA_DIR)
    .filter((f) => f.endsWith('.schema.json'))
    .sort() // 确定性输出

  if (managedFiles.length === 0) {
    console.error(`✗ ${SCHEMA_DIR} 下没有 schema —— 拒绝生成空文件`)
    process.exit(1)
  }

  const { jstack } = JSON.parse(readFileSync('.jstack/lock.json', 'utf8')) as {
    jstack: { commit: string; version: string }
  }
  const tools = JSON.parse(readFileSync('config/jstack-tools.json', 'utf8')) as {
    source_commit: string
    content_digest: string
  }
  const verify = JSON.parse(readFileSync('config/jstack-managed-verify.json', 'utf8')) as {
    source_commit: string
    policy: unknown
  }
  if (
    !/^[0-9a-f]{40}$/.test(jstack.commit) ||
    tools.source_commit !== jstack.commit ||
    verify.source_commit !== jstack.commit ||
    !/^[0-9a-f]{64}$/.test(tools.content_digest)
  ) {
    throw new Error('JStack 锁、工具策略和托管验证策略必须来自同一提交')
  }
  const managedTypes: string[] = [
    `export const JSTACK_SOURCE = ${JSON.stringify({ version: jstack.version, commit: jstack.commit })} as const`,
    `export const JSTACK_TOOL_POLICY_DIGEST = ${JSON.stringify(tools.content_digest)} as const`,
    `export const JSTACK_MANAGED_VERIFY_POLICY = ${JSON.stringify(verify.policy)} as const`,
  ]
  const managedSchemas: string[] = []
  for (const file of managedFiles) {
    const schema = JSON.parse(readFileSync(join(SCHEMA_DIR, file), 'utf8'))
    managedTypes.push(
      await compile(schema, schema.title ?? kindOf(file), {
        bannerComment: '',
        additionalProperties: false,
        format: false, // 不格式化 —— 确定性优先于美观，反正是生成物
        ignoreMinAndMaxItems: true,
      }),
    )
    managedSchemas.push(`${JSON.stringify(kindOf(file))}: ${JSON.stringify(schema)}`)
  }
  writeFileSync(
    join(OUT_DIR, 'managed.ts'),
    `${HEADER}\n${managedTypes.join('\n')}\nexport const MANAGED_SCHEMAS = {${managedSchemas.join(',\n')}} as const\n`,
    'utf8',
  )

  console.log(`✓ 由 ${managedFiles.length} 份 schema 生成 ${OUT_DIR}/managed.ts`)
  for (const f of managedFiles) console.log(`    ${f} → kind "${kindOf(f)}"`)
}

main().catch((err) => {
  console.error('✗ 生成失败：', err)
  process.exit(1)
})
