/** #589：同一份校验后配置既参与指纹也交给验收子进程；不读登录态或写凭据。 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseManagedHarnessRouting } from '../cli/managed-harness-routing.js'
import { parseModelProfilesDocument, parseProfile } from '../execution/model-routing.js'
import { canonicalJson, sha256Text } from '../shared/canonical-json.js'

const PROFILES = 'KEEL_MODEL_PROFILES_FILE'
const HARNESSES = 'KEEL_MANAGED_HARNESS_ROUTING_FILE'

export function freezeAcceptanceRouting(env: NodeJS.ProcessEnv, workRoot?: string) {
  const profile = parseProfile(env.KEEL_MODEL_PROFILE?.trim() || undefined)
  if (!profile.ok) throw new Error('KEEL_MODEL_PROFILE 配置无效')
  const snapshotEnv = { ...env }
  const digests: Partial<Record<typeof PROFILES | typeof HARNESSES, string>> = {}
  for (const key of [PROFILES, HARNESSES] as const) {
    const file = env[key]?.trim()
    if (!file) {
      delete snapshotEnv[key]
      if (key === PROFILES && profile.value !== undefined)
        throw new Error('KEEL_MODEL_PROFILE 缺少对应 profile 文件')
      continue
    }
    let snapshot: string
    try {
      const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (key === PROFILES) {
        const parsed = parseModelProfilesDocument(raw)
        if (!parsed.ok || (profile.value && !Object.hasOwn(parsed.value.profiles, profile.value)))
          throw new Error('invalid profiles')
        snapshot = canonicalJson(parsed.value)
      } else {
        // serve --harness 仍按原先优先级覆盖文件；若提供文件则单独绑定，
        // 防止把未检测到的阶段配置变更作为同一次实验。
        const parsed = parseManagedHarnessRouting(raw, env)
        snapshot = canonicalJson({
          default_harness: parsed.defaultHarness,
          stage_harnesses: parsed.stages,
        })
      }
    } catch {
      // JSON 解码/校验失败时不把文件路径、值或解析器原始错误写入验收报告。
      throw new Error(`${key} 指定文件不可读、格式错误或所选配置不存在`)
    }
    digests[key] = `sha256:${sha256Text(snapshot)}`
    if (workRoot !== undefined) {
      const path = join(workRoot, `${key}.json`)
      writeFileSync(path, snapshot, { flag: 'wx', mode: 0o400 })
      snapshotEnv[key] = path
    }
  }
  return { digests, env: snapshotEnv }
}
