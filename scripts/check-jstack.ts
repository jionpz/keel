import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { loadDefaultRoutePackage } from '../src/control/managed/default-route-package.js'
import {
  buildTicketPackageForNode,
  type ValidatedRoutePackage,
  validateRoutePackage,
} from '../src/control/managed/route-protocol.js'
import { validateTicketPackage } from '../src/control/managed/ticket-protocol.js'
import { BUILTIN_HARNESS_TOOL_MAPPINGS, resolveToolPolicy } from '../src/execution/tool-policy.js'
import { MANAGED_SKIP_PROJECT_JSTACK_DIRECTIVE } from '../src/shared/jstack-session-directive.js'

const REQUIRED_MODERN_HARNESSES = ['claude-code', 'codex', 'pi', 'omp', 'opencode'] as const
const CHECKED_STAGES = ['plan', 'execute', 'verify', 'review', 'land'] as const
const TICKET_SIZES = ['XS', 'S', 'M', 'L', 'XL'] as const

function verifyRoutePackageMatrix(validated: ValidatedRoutePackage, label: string): number {
  const { package: pkg, toolPolicy } = validated
  for (const [harness, mapping] of Object.entries(BUILTIN_HARNESS_TOOL_MAPPINGS)) {
    const inventory = Object.values(mapping).flatMap((tool) => tool.native)
    for (const stage of CHECKED_STAGES) {
      const result = resolveToolPolicy(toolPolicy, {
        stage,
        harness,
        inventory,
        allowGrantedSearchFallback: true,
      })
      if (!result.ok) {
        throw new Error(`${label} ${harness}/${stage}: ${result.error.detail}`)
      }
    }
  }
  let tickets = 0
  for (const size of TICKET_SIZES) {
    const derived = buildTicketPackageForNode(pkg, {
      key: `keel-${size.toLowerCase()}`,
      ticket_id: `JT-KEEL-${size}`,
      title: `检查兼容包 ${size}`,
      size,
      scope_paths: ['src'],
      acceptance: ['验证协议 2.x 兼容'],
      depends_on: [],
    })
    if (!derived.ok) {
      throw new Error(`${label} ${size}: ${derived.error.detail}`)
    }
    const checked = validateTicketPackage(derived.value)
    if (!checked.ok) {
      throw new Error(`${label} ticket ${size}: ${checked.error.detail}`)
    }
    assert.equal(derived.value.completion_target, pkg.completion_target)
    tickets++
  }
  return tickets
}

function checkBuiltinDefaultPackage(): ValidatedRoutePackage {
  const loaded = loadDefaultRoutePackage()
  if (!loaded.ok) throw new Error(`内置默认 route 包校验失败：${loaded.error.detail}`)
  const tickets = verifyRoutePackageMatrix(loaded.value, 'builtin-default')
  console.log(
    `内置默认 route 包兼容检查通过：protocol=${loaded.value.package.protocol_version}，` +
      `target=${loaded.value.package.completion_target}，5 个内置 Harness × 5 阶段，${tickets} 个派生 ticket 包通过。`,
  )
  return loaded.value
}

function checkExternalRouteJson(filePath: string): void {
  const absPath = resolve(filePath)
  const raw = JSON.parse(readFileSync(absPath, 'utf8')) as unknown
  const route = validateRoutePackage(raw)
  if (!route.ok) throw new Error(`外部 route 包校验失败（${absPath}）：${route.error.detail}`)
  const tickets = verifyRoutePackageMatrix(route.value, absPath)
  console.log(
    `外部 route JSON 兼容检查通过：${absPath}（protocol=${route.value.package.protocol_version}，${tickets} 个派生 ticket 包通过）。`,
  )
}

function resolveModernJstackTarget(
  targetPath: string,
): { readonly bin: string; readonly root: string } | null {
  const realTarget = realpathSync(targetPath)
  const stat = statSync(realTarget)
  if (stat.isDirectory()) {
    const manifest = join(realTarget, 'jstack.json')
    const bin = join(realTarget, 'jstack')
    if (existsSync(manifest) && existsSync(bin)) {
      return { bin, root: realTarget }
    }
    return null
  }
  const dir = dirname(realTarget)
  if (existsSync(join(dir, 'jstack.json'))) {
    return { bin: realTarget, root: dir }
  }
  return null
}

function checkModernJstack(bin: string, root: string): void {
  checkBuiltinDefaultPackage()
  assert.ok(
    MANAGED_SKIP_PROJECT_JSTACK_DIRECTIVE.startsWith('本次会话不用 jstack'),
    '受管会话跳过指令必须以“本次会话不用 jstack”开头',
  )

  const config = JSON.parse(readFileSync(join(root, 'jstack.json'), 'utf8')) as {
    sources?: Record<string, { pick?: unknown }>
    workflow?: unknown
  }
  assert.ok(config.sources && typeof config.sources === 'object', 'jstack.json 缺少 sources')
  assert.ok('pstack' in config.sources, 'jstack.json sources 缺少 pstack')
  assert.ok('matt' in config.sources, 'jstack.json sources 缺少 matt')
  assert.ok(
    Array.isArray(config.workflow) && config.workflow.length > 0,
    'jstack.json workflow 必须为非空数组',
  )
  const workflowRefs = new Set<string>()
  for (const [index, entry] of config.workflow.entries()) {
    assert.ok(
      entry !== null && typeof entry === 'object',
      `jstack.json workflow[${index}] 必须是对象`,
    )
    const use = (entry as { use?: unknown }).use
    assert.ok(
      Array.isArray(use) && use.length > 0,
      `jstack.json workflow[${index}].use 必须为非空数组`,
    )
    for (const ref of use) {
      assert.ok(
        typeof ref === 'string' && (ref.startsWith('pstack:') || ref.startsWith('matt:')),
        `jstack.json workflow[${index}].use 项必须以 pstack: 或 matt: 开头：${String(ref)}`,
      )
      workflowRefs.add(ref)
    }
  }
  const pstackPick = Array.isArray(config.sources.pstack?.pick)
    ? config.sources.pstack.pick.filter((item): item is string => typeof item === 'string')
    : []
  const mattPick = Array.isArray(config.sources.matt?.pick)
    ? config.sources.matt.pick.filter((item): item is string => typeof item === 'string')
    : []
  if (pstackPick.includes('skills/teach') || mattPick.includes('skills/engineering/code-review')) {
    assert.ok(pstackPick.includes('skills/teach'), 'JStack v7.5+ pstack 缺少 skills/teach')
    for (const mattRel of [
      'skills/engineering/code-review',
      'skills/engineering/triage',
      'skills/engineering/retro',
      'skills/productivity/writing-for-agents',
    ]) {
      assert.ok(mattPick.includes(mattRel), `JStack v7.5+ matt 缺少 ${mattRel}`)
    }
    const pstackSkills = pstackPick.filter((item) => item.startsWith('skills/'))
    const mattSkills = mattPick.filter((item) => item.startsWith('skills/'))
    assert.ok(
      pstackSkills.length + mattSkills.length + 1 >= 62,
      `JStack v7.5+ 精选技能总数必须 >= 62，实际为 ${pstackSkills.length + mattSkills.length + 1}`,
    )
    for (const ref of [
      'pstack:skills/teach/SKILL.md',
      'matt:skills/engineering/code-review/SKILL.md',
      'matt:skills/engineering/triage/SKILL.md',
      'matt:skills/engineering/retro/SKILL.md',
      'matt:skills/productivity/writing-for-agents/SKILL.md',
    ]) {
      assert.ok(workflowRefs.has(ref), `JStack v7.5+ workflow 缺少入口引用：${ref}`)
    }
  }

  for (const harness of REQUIRED_MODERN_HARNESSES) {
    const adapterPath = join(root, 'skills', 'route', 'harness', `${harness}.md`)
    assert.ok(existsSync(adapterPath), `现代 JStack 缺少宿主对照表：${adapterPath}`)
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'keel-jstack-modern-check-'))
  try {
    const exportedDir = join(tmpDir, 'exported')
    const isolatedEnv = {
      ...process.env,
      HOME: join(tmpDir, 'home'),
      XDG_CONFIG_HOME: join(tmpDir, 'xdg-config'),
      JSTACK_CONFIG: join(tmpDir, 'jstack-config.json'),
    }
    execFileSync(bin, ['install', '--harness', 'generic', '--dest', exportedDir], {
      encoding: 'utf8',
      env: isolatedEnv,
      stdio: 'pipe',
    })
    const routeSkill = join(exportedDir, 'route', 'SKILL.md')
    const hereMd = join(exportedDir, 'route', 'here.md')
    assert.ok(existsSync(routeSkill), `generic 导出缺少 ${routeSkill}`)
    assert.ok(existsSync(hereMd), `generic 导出缺少 ${hereMd}`)
    assert.ok(readFileSync(hereMd, 'utf8').trim().length > 0, `generic 导出 ${hereMd} 为空`)
    const genericRouteText = readFileSync(routeSkill, 'utf8')
    if (genericRouteText.includes('](upstream/')) {
      assert.equal(
        genericRouteText.includes('<pstack>/skills/') ||
          genericRouteText.includes('<matt>/skills/'),
        false,
        'generic v7.6+ route/SKILL.md 路径投影后不应残留 <pstack>/<matt> 占位符',
      )
    }

    const doctorRaw = execFileSync(
      bin,
      ['doctor', '--harness', 'generic', '--dest', exportedDir, '--json'],
      {
        encoding: 'utf8',
        env: isolatedEnv,
        stdio: 'pipe',
      },
    )
    const doctorJson = JSON.parse(doctorRaw) as Record<string, unknown>
    const doctorText = JSON.stringify(doctorJson)
    assert.ok(doctorText.length > 2, 'jstack doctor --json 输出为空')

    const genericEntry = findHarnessDoctorEntry(doctorJson, 'generic')
    if (genericEntry !== null) {
      assert.notEqual(
        genericEntry.status,
        'broken',
        `jstack doctor 报告 generic 导出损坏：${JSON.stringify(genericEntry)}`,
      )
      const here = genericEntry.here as { ok?: unknown } | undefined
      if (here !== undefined && 'ok' in here) {
        assert.equal(
          here.ok,
          true,
          `jstack doctor 报告 here.md 校验未通过：${JSON.stringify(here)}`,
        )
      }
    }
    const hasAgentsHarness = existsSync(join(root, 'skills', 'route', 'harness', 'agents.md'))
    if (hasAgentsHarness) {
      checkModernAgentsPersonalInstall(bin, tmpDir)
    }
    const hasProjectInstall = existsSync(join(root, 'scripts', 'project-install.py'))
    if (hasProjectInstall) {
      checkModernProjectInstall(bin, tmpDir)
    }
    const agentsSuffix = hasAgentsHarness ? '、--harness agents 平铺软链隔离安装/诊断/卸载' : ''
    const projectSuffix = hasProjectInstall ? '、--project 隔离安装/诊断/卸载' : ''
    console.log(
      `现代 JStack（v6/v7+）兼容检查通过：已校验 ${REQUIRED_MODERN_HARNESSES.join(', ')} 对照表、workflow 入口引用、generic 隔离导出与 doctor --json 完整性${agentsSuffix}${projectSuffix}。`,
    )
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

const PROJECT_ALL_HARNESSES = ['claude-code', 'codex', 'cursor', 'omp', 'opencode', 'pi'] as const

const PROJECT_AGENT_DIRS = [
  '.claude/agents',
  '.cursor/agents',
  '.omp/agents',
  '.opencode/agents',
  '.pi/agents',
] as const

function checkModernProjectInstall(bin: string, tmpDir: string): void {
  const projectDir = join(tmpDir, 'project-repo')
  mkdirSync(projectDir, { recursive: true })
  const projectEnv = {
    ...process.env,
    HOME: join(tmpDir, 'project-home'),
    XDG_CONFIG_HOME: join(tmpDir, 'project-xdg-config'),
    JSTACK_CONFIG: join(tmpDir, 'project-jstack-config.json'),
  }
  execFileSync(bin, ['install', '--project', projectDir], {
    encoding: 'utf8',
    env: projectEnv,
    stdio: 'pipe',
  })
  assert.equal(
    existsSync(projectEnv.JSTACK_CONFIG),
    false,
    `--project 安装不应写入个人 JSTACK_CONFIG：${projectEnv.JSTACK_CONFIG}`,
  )

  const lockPath = join(projectDir, '.claude', 'jstack.lock.json')
  assert.ok(
    existsSync(lockPath) && lstatSync(lockPath).isFile(),
    `--project 缺少普通文件锁：${lockPath}`,
  )
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
    schema?: unknown
    state?: unknown
    harnesses?: unknown
    files?: unknown
    symlinks?: unknown
  }
  assert.ok(
    lock.schema === 1 || lock.schema === 2,
    `--project 锁文件 schema 必须为 1 或 2，实际为：${String(lock.schema)}`,
  )
  assert.ok(
    lock.files !== null && typeof lock.files === 'object' && !Array.isArray(lock.files),
    '--project 锁文件缺少 files 对象',
  )
  const lockedPaths = Object.keys(lock.files as Record<string, unknown>)
  assert.ok(lockedPaths.length > 0, '--project 锁文件 files 为空')

  for (const rel of ['.claude/skills/route/SKILL.md', '.claude/rules/jstack.md']) {
    const filePath = join(projectDir, rel)
    assert.ok(
      existsSync(filePath) && lstatSync(filePath).isFile(),
      `--project 缺少普通文件：${filePath}`,
    )
  }
  const projectHerePath = join(projectDir, '.claude', 'skills', 'route', 'here.md')
  const projectRouteText = readFileSync(
    join(projectDir, '.claude', 'skills', 'route', 'SKILL.md'),
    'utf8',
  )
  const isProjectedProjectRoute = projectRouteText.includes('.claude/skills/poteto-mode/SKILL.md')
  let projectHereMd = ''
  if (isProjectedProjectRoute) {
    assert.equal(
      existsSync(projectHerePath),
      false,
      '--project v7.6+ 已在 route/SKILL.md 直接投影路径，不应生成 .claude/skills/route/here.md',
    )
    assert.equal(
      projectRouteText.includes('<pstack>/skills/') || projectRouteText.includes('<matt>/skills/'),
      false,
      '--project v7.6+ route/SKILL.md 不应残留 <pstack>/<matt> 路径占位符',
    )
    for (const projectedSkill of [
      '.claude/skills/teach/SKILL.md',
      '.claude/skills/code-review/SKILL.md',
      '.claude/skills/triage/SKILL.md',
    ]) {
      assert.ok(
        projectRouteText.includes(projectedSkill),
        `--project v7.6+ route/SKILL.md 缺少具体技能路径投影：${projectedSkill}`,
      )
    }
    for (const harnessDoc of [
      'claude-code.md',
      'codex.md',
      'agents.md',
      'omp.md',
      'pi.md',
      'opencode.md',
      'cursor.md',
    ]) {
      const adapterFile = join(projectDir, '.claude', 'skills', 'route', 'harness', harnessDoc)
      assert.ok(
        existsSync(adapterFile) && lstatSync(adapterFile).isFile(),
        `--project v7.6+ 缺少宿主对照表文件：${adapterFile}`,
      )
    }
    const claudePotetoAgent = readFileSync(
      join(projectDir, '.claude', 'agents', 'poteto-agent.md'),
      'utf8',
    )
    const claudeFrontmatter = claudePotetoAgent.split('---')[1] ?? ''
    assert.equal(
      /^(model|is_background)\s*:/m.test(claudeFrontmatter),
      false,
      '--project v7.6+ .claude/agents/poteto-agent.md 不应保留 Cursor 专属 model/is_background 字段',
    )
    const cursorPotetoAgent = readFileSync(
      join(projectDir, '.cursor', 'agents', 'poteto-agent.md'),
      'utf8',
    )
    const cursorFrontmatter = cursorPotetoAgent.split('---')[1] ?? ''
    assert.equal(
      /^model\s*:/m.test(cursorFrontmatter) && /^is_background\s*:/m.test(cursorFrontmatter),
      true,
      '--project v7.6+ .cursor/agents/poteto-agent.md 应保留 Cursor model/is_background 字段',
    )
  } else {
    assert.ok(
      existsSync(projectHerePath) && lstatSync(projectHerePath).isFile(),
      `--project 缺少普通文件：${projectHerePath}`,
    )
    projectHereMd = readFileSync(projectHerePath, 'utf8')
    assert.ok(projectHereMd.trim().length > 0, '--project .claude/skills/route/here.md 为空')
    for (const harnessDoc of [
      'harness/claude-code.md',
      'harness/omp.md',
      'harness/pi.md',
      'harness/opencode.md',
      'harness/cursor.md',
    ]) {
      assert.ok(
        projectHereMd.includes(harnessDoc),
        `--project here.md 缺少宿主对照表引用：${harnessDoc}`,
      )
    }
  }

  const claudeRule = readFileSync(join(projectDir, '.claude', 'rules', 'jstack.md'), 'utf8').trim()
  assert.ok(claudeRule.length > 0, '--project .claude/rules/jstack.md 为空')
  if (!isProjectedProjectRoute && claudeRule.includes('跳过 jstack')) {
    assert.ok(
      projectHereMd.includes('harness/codex.md'),
      '--project v7.2+ here.md 缺少 harness/codex.md 引用',
    )
  }

  const piSettingsPath = join(projectDir, '.pi', 'settings.json')
  assert.ok(
    existsSync(piSettingsPath) && lstatSync(piSettingsPath).isFile(),
    `--project 缺少普通文件：${piSettingsPath}`,
  )
  const piSettings = JSON.parse(readFileSync(piSettingsPath, 'utf8')) as { skills?: unknown }
  assert.ok(
    Array.isArray(piSettings.skills) && piSettings.skills.includes('../.claude/skills'),
    '--project .pi/settings.json skills 未包含 ../.claude/skills',
  )

  for (const relDir of PROJECT_AGENT_DIRS) {
    const agentDir = join(projectDir, relDir)
    assert.ok(
      existsSync(agentDir) && lstatSync(agentDir).isDirectory(),
      `--project 缺少子代理目录：${agentDir}`,
    )
    assert.ok(readdirSync(agentDir).length > 0, `--project 子代理目录为空：${agentDir}`)
  }

  const agentsMdPath = join(projectDir, 'AGENTS.md')
  assert.ok(
    existsSync(agentsMdPath) && lstatSync(agentsMdPath).isFile(),
    `--project 缺少普通文件：${agentsMdPath}`,
  )
  const agentsMd = readFileSync(agentsMdPath, 'utf8')
  const startMarker = '<!-- jstack:start -->'
  const endMarker = '<!-- jstack:end -->'
  const startIdx = agentsMd.indexOf(startMarker)
  const endIdx = agentsMd.indexOf(endMarker)
  assert.ok(startIdx !== -1, '--project AGENTS.md 缺少受管起始标记')
  assert.ok(endIdx !== -1 && endIdx > startIdx, '--project AGENTS.md 缺少受管结束标记')
  const agentsRule = agentsMd.slice(startIdx + startMarker.length, endIdx).trim()
  assert.ok(agentsRule.length > 0, '--project AGENTS.md 受管块正文为空')
  const isExactSameRule = claudeRule === agentsRule
  const isClaudeSupplementedRule = claudeRule.startsWith(
    `${agentsRule}\n\nClaude Code 项目布局补充：`,
  )
  assert.ok(
    isExactSameRule || isClaudeSupplementedRule,
    '--project AGENTS.md 受管块正文与 .claude/rules/jstack.md 同源前缀不一致',
  )
  if (claudeRule.includes('跳过 jstack')) {
    assert.ok(
      agentsRule.includes('跳过 jstack'),
      '--project AGENTS.md 受管块与 .claude/rules/jstack.md 跳过 jstack 规则不一致',
    )
  }

  if (lock.schema === 2) {
    assert.equal(lock.state, 'active', '--project schema 2 锁文件 state 必须为 active')
    assert.deepEqual(
      lock.harnesses,
      [...PROJECT_ALL_HARNESSES],
      '--project 默认全宿主安装 harnesses 列表不匹配',
    )
    const codexDocsAgentsDir = join(projectDir, '.claude', 'docs', 'agents')
    assert.ok(
      existsSync(codexDocsAgentsDir) && lstatSync(codexDocsAgentsDir).isDirectory(),
      `--project v7.3+ 缺少 Codex 代理投影目录：${codexDocsAgentsDir}`,
    )
    assert.ok(
      readdirSync(codexDocsAgentsDir).length > 0,
      `--project v7.3+ Codex 代理投影目录为空：${codexDocsAgentsDir}`,
    )
    const projectRouteSkill = readFileSync(
      join(projectDir, '.claude', 'skills', 'route', 'SKILL.md'),
      'utf8',
    )
    assert.equal(
      projectRouteSkill.includes('poteto-help'),
      false,
      '--project v7.3+ route/SKILL.md 不应包含已移除的 poteto-help',
    )
  }

  for (const rel of [
    ...lockedPaths,
    '.claude',
    '.claude/skills',
    '.pi/settings.json',
    'AGENTS.md',
  ]) {
    const target = join(projectDir, rel)
    assert.equal(
      lstatSync(target).isSymbolicLink(),
      false,
      `--project 普通受管产物不得为符号链接：${target}`,
    )
  }

  if (lock.symlinks !== undefined) {
    assert.ok(
      lock.symlinks !== null && typeof lock.symlinks === 'object' && !Array.isArray(lock.symlinks),
      '--project v7.4+ 锁文件 symlinks 必须为对象',
    )
    const symlinkPaths = Object.keys(lock.symlinks as Record<string, unknown>)
    assert.ok(
      symlinkPaths.includes('.agents/skills/route'),
      '--project v7.4+ symlinks 缺少 .agents/skills/route',
    )
    assert.ok(symlinkPaths.includes('.agents/docs'), '--project v7.4+ symlinks 缺少 .agents/docs')
    for (const rel of symlinkPaths) {
      const linkPath = join(projectDir, rel)
      assert.equal(
        lstatSync(linkPath).isSymbolicLink(),
        true,
        `--project v7.4+ symlinks 项必须为符号链接：${linkPath}`,
      )
      assert.equal(existsSync(linkPath), true, `--project v7.4+ 符号链接目标不可达：${linkPath}`)
    }
    if (!isProjectedProjectRoute) {
      assert.ok(
        projectHereMd.includes('harness/agents.md'),
        '--project v7.4+ here.md 缺少 harness/agents.md 引用',
      )
    }
    if (existsSync(join(projectDir, '.claude', 'skills', 'teach', 'SKILL.md'))) {
      const minExpectedFiles = isProjectedProjectRoute ? 158 : 159
      assert.ok(
        lockedPaths.length >= minExpectedFiles,
        `--project v7.5+ 锁文件 files 数量必须 >= ${minExpectedFiles}，实际为 ${lockedPaths.length}`,
      )
      assert.ok(
        symlinkPaths.length >= 63,
        `--project v7.5+ 锁文件 symlinks 数量必须 >= 63，实际为 ${symlinkPaths.length}`,
      )
      for (const skillName of ['teach', 'code-review', 'triage', 'retro', 'writing-for-agents']) {
        const linkPath = join(projectDir, '.agents', 'skills', skillName)
        assert.equal(
          lstatSync(linkPath).isSymbolicLink(),
          true,
          `--project v7.5+ 缺少 .agents/skills/${skillName} 符号链接`,
        )
        assert.equal(
          existsSync(join(linkPath, 'SKILL.md')),
          true,
          `--project v7.5+ .agents/skills/${skillName}/SKILL.md 不可达`,
        )
      }
    }
  }

  execFileSync(bin, ['doctor', '--project', projectDir], {
    encoding: 'utf8',
    env: projectEnv,
    stdio: 'pipe',
  })
  execFileSync(bin, ['uninstall', '--project', projectDir], {
    encoding: 'utf8',
    env: projectEnv,
    stdio: 'pipe',
  })
  assert.equal(existsSync(lockPath), false, `--project 卸载后不应保留锁文件：${lockPath}`)
  assert.equal(
    existsSync(join(projectDir, '.claude', 'skills', 'route', 'SKILL.md')),
    false,
    '--project 卸载后不应保留 route/SKILL.md',
  )
  assert.equal(
    existsSync(join(projectDir, '.agents', 'skills', 'route')),
    false,
    '--project 卸载后不应保留 .agents/skills/route 软链',
  )
  assert.equal(
    existsSync(join(projectDir, '.agents', 'docs')),
    false,
    '--project 卸载后不应保留 .agents/docs 软链',
  )

  if (lock.schema === 2) {
    checkModernCroppedProjectInstall(bin, tmpDir, projectEnv)
  }
}

function checkModernCroppedProjectInstall(
  bin: string,
  tmpDir: string,
  projectEnv: NodeJS.ProcessEnv,
): void {
  const croppedDir = join(tmpDir, 'project-cropped-codex')
  mkdirSync(croppedDir, { recursive: true })
  execFileSync(bin, ['install', '--project', croppedDir, '--harnesses', 'codex'], {
    encoding: 'utf8',
    env: projectEnv,
    stdio: 'pipe',
  })

  const lockPath = join(croppedDir, '.claude', 'jstack.lock.json')
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
    schema?: unknown
    harnesses?: unknown
    symlinks?: unknown
  }
  assert.equal(lock.schema, 2, '--harnesses 裁剪安装锁 schema 必须为 2')
  assert.deepEqual(lock.harnesses, ['codex'], '--harnesses codex 锁文件 harnesses 必须仅为 [codex]')

  const croppedHerePath = join(croppedDir, '.claude', 'skills', 'route', 'here.md')
  const croppedRouteText = readFileSync(
    join(croppedDir, '.claude', 'skills', 'route', 'SKILL.md'),
    'utf8',
  )
  const isProjectedCroppedRoute = croppedRouteText.includes('.claude/skills/poteto-mode/SKILL.md')
  if (isProjectedCroppedRoute) {
    assert.equal(
      existsSync(croppedHerePath),
      false,
      '--harnesses codex v7.6+ 不应生成 .claude/skills/route/here.md',
    )
    assert.ok(
      existsSync(join(croppedDir, '.claude', 'skills', 'route', 'harness', 'codex.md')),
      '--harnesses codex v7.6+ 缺少 .claude/skills/route/harness/codex.md',
    )
  } else {
    const hereMd = readFileSync(croppedHerePath, 'utf8')
    assert.ok(
      hereMd.includes('harness/codex.md'),
      '--harnesses codex here.md 缺少 harness/codex.md',
    )
    assert.equal(
      hereMd.includes('harness/claude-code.md'),
      false,
      '--harnesses codex here.md 不应包含未启用的 harness/claude-code.md',
    )
    if (lock.symlinks !== undefined) {
      assert.ok(
        hereMd.includes('harness/agents.md'),
        '--harnesses codex v7.4+ here.md 缺少 harness/agents.md',
      )
    }
  }
  assert.ok(
    existsSync(join(croppedDir, '.claude', 'docs', 'agents')) &&
      readdirSync(join(croppedDir, '.claude', 'docs', 'agents')).length > 0,
    '--harnesses codex 缺少 .claude/docs/agents 代理投影',
  )
  assert.ok(
    existsSync(join(croppedDir, 'AGENTS.md')) &&
      readFileSync(join(croppedDir, 'AGENTS.md'), 'utf8').includes('<!-- jstack:start -->'),
    '--harnesses codex 缺少 AGENTS.md 受管块',
  )
  if (lock.symlinks !== undefined) {
    assert.equal(
      lstatSync(join(croppedDir, '.agents', 'skills', 'route')).isSymbolicLink(),
      true,
      '--harnesses codex v7.4+ 缺少 .agents/skills/route 符号链接',
    )
    assert.equal(
      lstatSync(join(croppedDir, '.agents', 'docs')).isSymbolicLink(),
      true,
      '--harnesses codex v7.4+ 缺少 .agents/docs 符号链接',
    )
  }
  for (const excluded of ['.claude/rules/jstack.md', '.pi/settings.json', ...PROJECT_AGENT_DIRS]) {
    assert.equal(
      existsSync(join(croppedDir, excluded)),
      false,
      `--harnesses codex 不应生成裁剪外宿主产物：${excluded}`,
    )
  }

  execFileSync(bin, ['doctor', '--project', croppedDir], {
    encoding: 'utf8',
    env: projectEnv,
    stdio: 'pipe',
  })
  execFileSync(bin, ['uninstall', '--project', croppedDir], {
    encoding: 'utf8',
    env: projectEnv,
    stdio: 'pipe',
  })
  assert.equal(existsSync(lockPath), false, '--harnesses codex 卸载后不应保留锁文件')
  assert.equal(
    existsSync(join(croppedDir, '.agents', 'skills', 'route')),
    false,
    '--harnesses codex 卸载后不应保留 .agents/skills/route 软链',
  )

  if (lock.symlinks !== undefined) {
    const claudeOnlyDir = join(tmpDir, 'project-cropped-claude')
    mkdirSync(claudeOnlyDir, { recursive: true })
    execFileSync(bin, ['install', '--project', claudeOnlyDir, '--harnesses', 'claude-code'], {
      encoding: 'utf8',
      env: projectEnv,
      stdio: 'pipe',
    })
    assert.equal(
      existsSync(join(claudeOnlyDir, '.claude', 'rules', 'jstack.md')),
      true,
      '--harnesses claude-code 缺少 .claude/rules/jstack.md',
    )
    assert.equal(
      existsSync(join(claudeOnlyDir, 'AGENTS.md')),
      false,
      '--harnesses claude-code 不应生成 AGENTS.md 受管块',
    )
    assert.equal(
      existsSync(join(claudeOnlyDir, '.agents')),
      false,
      '--harnesses claude-code 不应生成 .agents 软链目录',
    )
    execFileSync(bin, ['doctor', '--project', claudeOnlyDir], {
      encoding: 'utf8',
      env: projectEnv,
      stdio: 'pipe',
    })
    execFileSync(bin, ['uninstall', '--project', claudeOnlyDir], {
      encoding: 'utf8',
      env: projectEnv,
      stdio: 'pipe',
    })
  }

  if (isProjectedCroppedRoute) {
    const ignoredRepoDir = join(tmpDir, 'project-gitignored-agents')
    mkdirSync(ignoredRepoDir, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: ignoredRepoDir, stdio: 'pipe' })
    writeFileSync(join(ignoredRepoDir, '.gitignore'), '.agents/\n', 'utf8')
    let blockedByGitignore = false
    try {
      execFileSync(bin, ['install', '--project', ignoredRepoDir, '--harnesses', 'codex'], {
        encoding: 'utf8',
        env: projectEnv,
        stdio: 'pipe',
      })
    } catch {
      blockedByGitignore = true
    }
    assert.equal(
      blockedByGitignore,
      true,
      '--project v7.6+ 必须拦截被 .gitignore 忽略的 .agents 受管路径',
    )
  }
}

function checkModernAgentsPersonalInstall(bin: string, tmpDir: string): void {
  const agentsHome = join(tmpDir, 'agents-home')
  const customSkillPath = join(agentsHome, 'skills', 'custom-user-skill', 'SKILL.md')
  mkdirSync(dirname(customSkillPath), { recursive: true })
  writeFileSync(customSkillPath, '# custom user skill\n', 'utf8')

  const agentsEnv = {
    ...process.env,
    HOME: join(tmpDir, 'agents-user-home'),
    AGENTS_HOME: agentsHome,
    XDG_CONFIG_HOME: join(tmpDir, 'agents-xdg-config'),
    JSTACK_CONFIG: join(tmpDir, 'agents-jstack-config.json'),
  }
  execFileSync(bin, ['install', '--harness', 'agents'], {
    encoding: 'utf8',
    env: agentsEnv,
    stdio: 'pipe',
  })
  const routeSymlink = join(agentsHome, 'skills', 'route')
  assert.equal(
    lstatSync(routeSymlink).isSymbolicLink(),
    true,
    '--harness agents 未在 AGENTS_HOME/skills/route 建立符号链接',
  )
  assert.equal(
    existsSync(join(routeSymlink, 'SKILL.md')),
    true,
    '--harness agents route/SKILL.md 不可达',
  )
  const agentsRouteText = readFileSync(join(routeSymlink, 'SKILL.md'), 'utf8')
  const expectedPotetoAbs = join(
    agentsHome,
    'jstack',
    'pstack',
    'skills',
    'poteto-mode',
    'SKILL.md',
  )
  if (agentsRouteText.includes(expectedPotetoAbs)) {
    assert.equal(
      agentsRouteText.includes('<pstack>/skills/') || agentsRouteText.includes('<matt>/skills/'),
      false,
      '--harness agents v7.6+ route/SKILL.md 路径投影后不应残留 <pstack>/<matt> 占位符',
    )
  }
  assert.equal(
    existsSync(join(agentsHome, 'jstack', 'route', 'here.md')),
    true,
    '--harness agents 缺少 jstack/route/here.md',
  )
  if (existsSync(join(agentsHome, 'jstack', 'pstack', 'skills', 'teach', 'SKILL.md'))) {
    for (const skillName of ['teach', 'code-review', 'triage', 'retro', 'writing-for-agents']) {
      const skillLink = join(agentsHome, 'skills', skillName)
      assert.equal(
        lstatSync(skillLink).isSymbolicLink(),
        true,
        `--harness agents v7.5+ 未建立 skills/${skillName} 符号链接`,
      )
      assert.equal(
        existsSync(join(skillLink, 'SKILL.md')),
        true,
        `--harness agents v7.5+ skills/${skillName}/SKILL.md 不可达`,
      )
    }
  }
  assert.equal(existsSync(customSkillPath), true, '--harness agents 安装不应破坏用户自有技能目录')

  const doctorRaw = execFileSync(bin, ['doctor', '--harness', 'agents', '--json'], {
    encoding: 'utf8',
    env: agentsEnv,
    stdio: 'pipe',
  })
  const doctorJson = JSON.parse(doctorRaw) as Record<string, unknown>
  const agentsEntry = findHarnessDoctorEntry(doctorJson, 'agents')
  if (agentsEntry !== null) {
    assert.notEqual(
      agentsEntry.status,
      'broken',
      `jstack doctor 报告 agents 安装损坏：${JSON.stringify(agentsEntry)}`,
    )
    const here = agentsEntry.here as { ok?: unknown } | undefined
    if (here !== undefined && 'ok' in here) {
      assert.equal(
        here.ok,
        true,
        `jstack doctor 报告 agents here.md 校验未通过：${JSON.stringify(here)}`,
      )
    }
  }

  execFileSync(bin, ['uninstall', '--harness', 'agents'], {
    encoding: 'utf8',
    env: agentsEnv,
    stdio: 'pipe',
  })
  assert.equal(
    existsSync(routeSymlink),
    false,
    '--harness agents 卸载后不应保留 skills/route 符号链接',
  )
  assert.equal(existsSync(customSkillPath), true, '--harness agents 卸载后必须保留用户自有技能目录')
}

function findHarnessDoctorEntry(
  doc: Record<string, unknown>,
  harnessName: string,
): Record<string, unknown> | null {
  const harnesses = doc.harnesses
  if (Array.isArray(harnesses)) {
    const found = harnesses.find(
      (item): item is Record<string, unknown> =>
        item !== null &&
        typeof item === 'object' &&
        (item as { harness?: unknown }).harness === harnessName,
    )
    if (found) return found
  } else if (harnesses !== null && typeof harnesses === 'object') {
    const entry = (harnesses as Record<string, unknown>)[harnessName]
    if (entry !== null && typeof entry === 'object') return entry as Record<string, unknown>
  }
  return null
}

function checkLegacyJstack3x(jstackBin: string): void {
  const exported = (...args: string[]): unknown =>
    JSON.parse(execFileSync(jstackBin, args, { encoding: 'utf8' }))

  const ticket = ['--ticket-id', 'JT-KEEL', '--ticket-title', '检查兼容包']
  assert.equal(validateRoutePackage(exported('managed-export', '--route')).ok, false)
  assert.equal(validateTicketPackage(exported('managed-export', ...ticket)).ok, false)

  let routes = 0
  let tickets = 0
  for (const target of ['branch_ready', 'pr_ready', 'merged']) {
    for (const mode of ['strict', 'advisory']) {
      const flags = [
        '--protocol-version',
        '2.0',
        '--planning-contract',
        mode,
        '--completion-target',
        target,
      ]
      if (mode === 'advisory') flags.push('--with-stage-tiers')
      const route = validateRoutePackage(exported('managed-export', '--route', ...flags))
      if (!route.ok) throw new Error(route.error.detail)
      routes++
      const { package: pkg, toolPolicy } = route.value
      for (const [harness, mapping] of Object.entries(BUILTIN_HARNESS_TOOL_MAPPINGS)) {
        const inventory = Object.values(mapping).flatMap((tool) => tool.native)
        for (const stage of CHECKED_STAGES) {
          const result = resolveToolPolicy(toolPolicy, {
            stage,
            harness,
            inventory,
            allowGrantedSearchFallback: true,
          })
          if (!result.ok) throw new Error(`${harness}/${stage}: ${result.error.detail}`)
        }
      }
      for (const size of TICKET_SIZES) {
        if (mode === 'strict' && (size === 'L' || size === 'XL')) continue
        const direct = validateTicketPackage(
          exported('managed-export', ...ticket, ...flags, '--size', size),
        )
        if (!direct.ok) throw new Error(direct.error.detail)
        const derived = buildTicketPackageForNode(pkg, {
          key: 'keel',
          ticket_id: 'JT-KEEL',
          title: '检查兼容包',
          size,
          scope_paths: ['src'],
          acceptance: ['验证协议 2.x 兼容'],
          depends_on: [],
        })
        if (!derived.ok) throw new Error(derived.error.detail)
        assert.deepEqual(derived.value.obligations, direct.value.package.obligations)
        assert.deepEqual(derived.value.stage_tiers, direct.value.package.stage_tiers)
        assert.equal(derived.value.completion_target, target)
        tickets++
      }
    }
  }
  console.log(
    `外部 JStack 3.x 兼容检查通过：${routes} 个 route 包、${tickets} 对直接导出与派生 ticket 包通过协议 2.x 校验，默认 1.0 包已拒绝。`,
  )
}

const targetArg = process.argv[2]
if (!targetArg) {
  checkBuiltinDefaultPackage()
} else if (targetArg.endsWith('.json')) {
  checkExternalRouteJson(targetArg)
} else {
  const modern = resolveModernJstackTarget(targetArg)
  if (modern !== null) {
    checkModernJstack(modern.bin, modern.root)
  } else {
    checkLegacyJstack3x(targetArg)
  }
}
