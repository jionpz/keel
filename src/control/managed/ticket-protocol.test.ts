import { describe, expect, it } from 'vitest'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { fixtureTicketPackage, fixtureToolPolicy } from '../../test-support/ticket-test-utils.js'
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

  it('拒绝旧来源、旧 provider、缺失策略和试图降低验证份数的重签包', () => {
    const original = fixtureTicketPackage()
    const oldProvider = structuredClone(original)
    oldProvider.stages[1]!.provider = 'pstack:principle-prove-it-works'
    const weak = structuredClone(original)
    weak.obligations.independent_gates[0]!.required_reports_by_size!.L = 1
    for (const pkg of [
      { ...original, source_commit: 'a'.repeat(40) },
      { ...original, protocol_version: '1.0' },
      { ...original, tool_policy: undefined },
      oldProvider,
      weak,
    ]) {
      expect(
        validateTicketPackage({
          ...pkg,
          content_digest: ticketPackageDigest(pkg as typeof original),
        }).ok,
      ).toBe(false)
    }
    expect(stageHasShellCapability({ tool_profile: 'verifier' }, fixtureToolPolicy())).toBe(true)
    expect(stageHasShellCapability({ tool_profile: 'router' }, fixtureToolPolicy())).toBe(false)
  })

  it('拒绝篡改的 must_stop 和已移除的 must-stop.md', () => {
    const badMustStopDigest = fixtureTicketPackage()
    if (badMustStopDigest.must_stop === undefined) throw new Error('missing must_stop')
    badMustStopDigest.must_stop = {
      ...badMustStopDigest.must_stop,
      content_digest: sha256Text('tampered must stop'),
    }
    badMustStopDigest.content_digest = ticketPackageDigest(badMustStopDigest)
    expect(validateTicketPackage(badMustStopDigest).ok).toBe(false)

    const badMustStopSource = fixtureTicketPackage()
    badMustStopSource.sources.push({
      path: 'src/flow/skills/route/must-stop.md',
      sha256: sha256Text('wrong'),
      bytes: 5,
    })
    badMustStopSource.content_digest = ticketPackageDigest(badMustStopSource)
    expect(validateTicketPackage(badMustStopSource).ok).toBe(false)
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
      expect(pollutedRes.error.detail).toContain('工具策略与锁定的 JStack 导出不一致')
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
