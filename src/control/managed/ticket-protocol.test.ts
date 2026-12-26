import { describe, expect, it } from 'vitest'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { fixtureTicketPackage, fixtureToolPolicy } from '../../test-support/ticket-test-utils.js'
import { isMustStopAction } from './ticket-gates.js'
import {
  stageHasShellCapability,
  ticketPackageDigest,
  tryRepairCosmeticStageReceipt,
  validateTicketPackage,
  validateTicketStageResult,
} from './ticket-protocol.js'
import { roleInstruction } from './ticket-runtime.js'

describe('managed ticket protocol', () => {
  it('固定包摘要覆盖完整内容与来源清单', () => {
    const ticketPackage = fixtureTicketPackage()
    const validated = validateTicketPackage(ticketPackage)
    expect(validated.ok).toBe(true)
    expect(ticketPackageDigest(ticketPackage)).toBe(ticketPackage.content_digest)
    expect(ticketPackage.sources).toHaveLength(7)
    expect(ticketPackage.tool_policy?.content_digest).toMatch(/^[a-f0-9]{64}$/)
  })

  it('兼容任意新来源、重构路径、协议 2.1、空 harnesses 与更高验证份数', () => {
    const original = fixtureTicketPackage()
    const upgraded = structuredClone(original)
    upgraded.protocol_version = '2.1'
    upgraded.source_commit = 'f'.repeat(40)
    upgraded.source_version = '5.2.0'
    const verifyStage = upgraded.stages[1]
    const verifyGate = upgraded.obligations.independent_gates[0]
    expect(verifyStage).toBeDefined()
    expect(verifyGate?.required_reports_by_size).toBeDefined()
    if (verifyStage && verifyGate?.required_reports_by_size) {
      verifyStage.provider = 'custom:verify'
      verifyStage.provider_path = 'plugins/flow/skills/verify/SKILL.md'
      verifyGate.provider = 'custom:verify'
      verifyGate.required_reports_by_size.L = 3
    }
    upgraded.sources = upgraded.sources.map((s) =>
      s.path === 'src/flow/skills/verify/SKILL.md'
        ? { ...s, path: 'plugins/flow/skills/verify/SKILL.md' }
        : s,
    )
    const { content_digest: _, ...policyBody } = fixtureToolPolicy()
    const emptyHarnessPolicy = { ...policyBody, source_commit: 'f'.repeat(40), harnesses: {} }
    upgraded.tool_policy = {
      ...emptyHarnessPolicy,
      content_digest: sha256CanonicalJson(emptyHarnessPolicy),
    } as typeof upgraded.tool_policy
    upgraded.content_digest = ticketPackageDigest(upgraded)
    expect(validateTicketPackage(upgraded).ok).toBe(true)
  })

  it('拒绝 1.0/3.0 协议、缺失策略、降低或缺失验证份数以及只读角色/门禁越权能力', () => {
    const original = fixtureTicketPackage()
    const weak = structuredClone(original)
    const weakReports = weak.obligations.independent_gates[0]?.required_reports_by_size
    if (weakReports) weakReports.L = 1
    const missingSize = structuredClone(original)
    const missingReports = missingSize.obligations.independent_gates[0]?.required_reports_by_size
    if (missingReports) delete missingReports.XL
    for (const pkg of [
      { ...original, protocol_version: '1.0' },
      { ...original, protocol_version: '3.0' },
      { ...original, tool_policy: undefined },
      weak,
      missingSize,
    ]) {
      expect(
        validateTicketPackage({
          ...pkg,
          content_digest: ticketPackageDigest(pkg as typeof original),
        }).ok,
      ).toBe(false)
    }

    // optional_capabilities 越权混入 edit/write 也必须被天花板拒绝
    const optEscalated = structuredClone(original)
    const { content_digest: _o, ...optBody } = fixtureToolPolicy()
    const optModified = {
      ...optBody,
      profiles: {
        ...optBody.profiles,
        reviewer: { ...optBody.profiles.reviewer, optional_capabilities: ['edit'] },
      },
    }
    optEscalated.tool_policy = {
      ...optModified,
      content_digest: sha256CanonicalJson(optModified),
    } as typeof optEscalated.tool_policy
    optEscalated.content_digest = ticketPackageDigest(optEscalated)
    const optRes = validateTicketPackage(optEscalated)
    expect(optRes.ok).toBe(false)
    if (!optRes.ok) expect(optRes.error.detail).toContain('超出控制面权限天花板')

    // 只读辅助角色 tianwen 混入 bash/edit 必须被天花板拒绝
    const tianwenEscalated = structuredClone(original)
    const { content_digest: _t, ...twBody } = fixtureToolPolicy()
    const twModified = {
      ...twBody,
      profiles: {
        ...twBody.profiles,
        tianwen: { ...twBody.profiles.tianwen, capabilities: ['read', 'bash'] },
      },
    }
    tianwenEscalated.tool_policy = {
      ...twModified,
      content_digest: sha256CanonicalJson(twModified),
    } as typeof tianwenEscalated.tool_policy
    tianwenEscalated.content_digest = ticketPackageDigest(tianwenEscalated)
    const twRes = validateTicketPackage(tianwenEscalated)
    expect(twRes.ok).toBe(false)
    if (!twRes.ok) expect(twRes.error.detail).toContain('超出控制面权限天花板')

    // 即使外部包传空 actions: []，硬红线基线仍须拦截 sudo / rm -rf / git push --force
    expect(isMustStopAction('sudo reboot', [])).toBe(true)
    expect(isMustStopAction('rm -rf /tmp/data', [])).toBe(true)
    expect(isMustStopAction('git push --force origin main', [])).toBe(true)
    expect(isMustStopAction('pnpm test', [])).toBe(false)

    expect(stageHasShellCapability({ tool_profile: 'verifier' }, fixtureToolPolicy())).toBe(true)
    expect(stageHasShellCapability({ tool_profile: 'router' }, fixtureToolPolicy())).toBe(false)
  })

  it('拒绝篡改的 must_stop digest', () => {
    const badMustStopDigest = fixtureTicketPackage()
    if (badMustStopDigest.must_stop === undefined) throw new Error('missing must_stop')
    badMustStopDigest.must_stop = {
      ...badMustStopDigest.must_stop,
      content_digest: sha256Text('tampered must stop'),
    }
    badMustStopDigest.content_digest = ticketPackageDigest(badMustStopDigest)
    expect(validateTicketPackage(badMustStopDigest).ok).toBe(false)
  })

  it('阶段内容变化会改变包摘要', () => {
    const first = fixtureTicketPackage()
    const second = fixtureTicketPackage({ execute: 'changed execute instructions\n' })
    expect(first.content_digest).not.toBe(second.content_digest)
    expect(first.stages[0]?.content_digest).not.toBe(second.stages[0]?.content_digest)
  })

  it('可选 ticket 正文进入完整包摘要', () => {
    const withoutDescription = fixtureTicketPackage()
    const withDescription = fixtureTicketPackage({
      ticketDescription: '验收：新增文档，且只改 docs/agents。',
    })
    expect(validateTicketPackage(withDescription).ok).toBe(true)
    expect(withDescription.ticket.description).toBe('验收：新增文档，且只改 docs/agents。')
    expect(withDescription.content_digest).not.toBe(withoutDescription.content_digest)
  })

  it('拒绝阶段缺失、顺序不兼容和来源摘要不符', () => {
    const missing = fixtureTicketPackage()
    missing.stages.pop()
    expect(validateTicketPackage(missing).ok).toBe(false)

    const wrongOrder = fixtureTicketPackage()
    const stages = [...wrongOrder.stages]
    stages[0] = stages[1] as JstackTicketPackageStage
    stages[1] = wrongOrder.stages[0] as JstackTicketPackageStage
    wrongOrder.stages = stages as typeof wrongOrder.stages
    wrongOrder.content_digest = ticketPackageDigest(wrongOrder)
    expect(validateTicketPackage(wrongOrder).ok).toBe(false)

    const sourceMismatch = fixtureTicketPackage()
    const firstSource = sourceMismatch.sources[0]
    if (firstSource === undefined) throw new Error('missing source')
    sourceMismatch.sources[0] = {
      ...firstSource,
      sha256: sha256Text('different'),
    }
    sourceMismatch.content_digest = ticketPackageDigest(sourceMismatch)
    expect(validateTicketPackage(sourceMismatch).ok).toBe(false)
  })

  it('拒绝不存在的 tool profile 与摘要篡改', () => {
    const missingProfile = fixtureTicketPackage()
    const thirdStage = missingProfile.stages[2]
    if (thirdStage === undefined) throw new Error('missing stage')
    missingProfile.stages[2] = {
      ...thirdStage,
      tool_profile: 'missing-profile',
    }
    missingProfile.content_digest = ticketPackageDigest(missingProfile)
    expect(validateTicketPackage(missingProfile).ok).toBe(false)

    const tampered = fixtureTicketPackage()
    tampered.content_digest = sha256Text('tampered')
    expect(validateTicketPackage(tampered).ok).toBe(false)
  })

  it('阶段输出必须是受控结构化对象', () => {
    expect(
      validateTicketStageResult({
        schema_version: '1.0',
        stage: 'verify',
        status: 'completed',
        summary: 'tests passed',
        checks: [
          {
            command: 'pnpm test',
            exit_code: 0,
            passed: true,
            output_digest: sha256Text('ok'),
            output_excerpt: 'ok',
          },
        ],
        worktree_head: 'a'.repeat(40),
      }).ok,
    ).toBe(true)
    expect(
      validateTicketStageResult({
        schema_version: '1.0',
        stage: 'verify',
        status: 'completed',
        summary: 'claim only',
      }).ok,
    ).toBe(true)

    expect(
      validateTicketStageResult({
        schema_version: '1.0',
        stage: 'execute',
        status: 'completed',
        summary: '已实现阶段摘要契约。',
        claim: '把阶段结论改为结构化收据，模型只写实现意图',
      }).ok,
    ).toBe(true)

    expect(
      validateTicketStageResult({
        schema_version: '1.0',
        stage: 'execute',
        status: 'completed',
        summary: '已实现阶段摘要契约。',
        claim: 'a'.repeat(161),
      }).ok,
    ).toBe(false)

    expect(
      validateTicketStageResult({
        schema_version: '1.0',
        stage: 'execute',
        status: 'completed',
        summary: '已实现阶段摘要契约。',
        claim: '第一行\n第二行',
      }).ok,
    ).toBe(false)
  })

  it('四阶段 claim 只写意图，禁止自报可派生事实', () => {
    for (const stage of ['execute', 'verify', 'review', 'land'] as const) {
      const instruction = roleInstruction(stage)
      expect(instruction).toContain('claim')
      expect(instruction).not.toContain('headline')
      expect(instruction).toContain('不写“通过/失败/完成”')
      expect(instruction).toContain('summary 继续承载技术诊断')
    }
  })

  it('四阶段顶层角色指令均以本次会话不用 jstack 开头，隔离项目级默认路由', () => {
    for (const stage of ['execute', 'verify', 'review', 'land'] as const) {
      expect(roleInstruction(stage).startsWith('本次会话不用 jstack')).toBe(true)
    }
  })

  it('校验协议 2.0 autonomous_cycle 包，显式拒绝未知协议版本与独立门禁越权写能力', () => {
    const v2 = fixtureTicketPackage({
      routeSize: 'M',
      completionTarget: 'merged',
    })
    const okRes = validateTicketPackage(v2)
    expect(okRes.ok).toBe(true)
    if (okRes.ok) {
      expect(okRes.value.package.protocol_version).toBe('2.0')
      expect(okRes.value.package.execution_model).toBe('autonomous_cycle')
    }

    const unknownVer = { ...v2, protocol_version: '3.0' }
    const unknownRes = validateTicketPackage(unknownVer)
    expect(unknownRes.ok).toBe(false)
    if (!unknownRes.ok) {
      expect(unknownRes.error.detail).toContain('不支持的 managed 协议版本：3.0')
    }

    const polluted = fixtureTicketPackage()
    const policy = fixtureToolPolicy()
    const { content_digest: _, ...body } = policy
    const modified = {
      ...body,
      profiles: {
        ...body.profiles,
        reviewer: { ...body.profiles.reviewer, capabilities: ['read', 'edit'] },
      },
    }
    polluted.tool_policy = {
      ...modified,
      content_digest: sha256CanonicalJson(modified),
    } as typeof polluted.tool_policy
    polluted.content_digest = ticketPackageDigest(polluted)
    const pollutedRes = validateTicketPackage(polluted)
    expect(pollutedRes.ok).toBe(false)
    if (!pollutedRes.ok) {
      expect(pollutedRes.error.detail).toContain('超出控制面权限天花板')
    }

    const v1WithAdvisory = {
      ...fixtureTicketPackage(),
      protocol_version: '1.0',
      planning_contract: 'advisory',
    }
    expect(validateTicketPackage(v1WithAdvisory).ok).toBe(false)
  })

  it('validateTicketStageResult 输出 additionalProperty 具体键名且 tryRepairCosmeticStageReceipt 仅清理已知可选 null 字段', () => {
    const extraRes = validateTicketStageResult({
      schema_version: '1.0',
      stage: 'verify',
      status: 'completed',
      summary: 'ok',
      passed: true,
    })
    expect(extraRes.ok).toBe(false)
    if (!extraRes.ok) {
      expect(extraRes.error.kind).toBe('SCHEMA_VIOLATION')
      expect(extraRes.error.detail).toContain('must NOT have additional properties')
      expect(extraRes.error.detail).toContain('[/: additionalProperty=passed]')
    }

    // 已知可选字段为 null 时可修复，未知语义键仍 fail-closed
    const nullableCleaned = tryRepairCosmeticStageReceipt({
      schema_version: '1.0',
      stage: 'verify',
      status: 'completed',
      summary: 'ok',
      review: null,
      claim: null,
    })
    expect(nullableCleaned).not.toBeNull()
    expect(nullableCleaned?.repairs).toEqual([
      'removed_null_optional(claim)',
      'removed_null_optional(review)',
    ])

    const unknownNotStripped = tryRepairCosmeticStageReceipt({
      schema_version: '1.0',
      stage: 'verify',
      status: 'completed',
      summary: 'ok',
      passed: true,
      claim: null,
    })
    expect(unknownNotStripped).toBeNull()
  })
})

type JstackTicketPackageStage = ReturnType<typeof fixtureTicketPackage>['stages'][number]
