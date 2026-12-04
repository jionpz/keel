import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, errorFrom, makeError, ok, type Result } from '../../contracts/errors.js'
import { asRole } from '../../fact/db.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RAW_TOKEN_RE = /^keel_at_([a-f0-9]{48}|[A-Za-z0-9]{24,64})$/

export const AUTOMATION_SCOPES = [
  'read_pending',
  'decide:approve',
  'decide:reject',
  'decide:rework',
  'submit_evidence',
] as const

export type AutomationScope = (typeof AUTOMATION_SCOPES)[number]

export interface ManagedAutomationTokenRecord {
  readonly id: string
  readonly repo_id: string
  readonly name: string
  readonly token_prefix: string
  readonly scopes: readonly AutomationScope[]
  readonly created_by: string
  readonly expires_at: string | null
  readonly revoked_at: string | null
  readonly revoked_reason: string | null
  readonly last_used_at: string | null
  readonly created_at: string
}

export interface CreateAutomationTokenInput {
  readonly repoId: string
  readonly name: string
  readonly scopes: readonly AutomationScope[]
  readonly createdBy: string
  readonly expiresAt?: string | null
  readonly now: string
}

export interface CreatedAutomationToken {
  readonly token: ManagedAutomationTokenRecord
  readonly rawToken: string
}

export interface AuthenticatedAutomationToken {
  readonly token: ManagedAutomationTokenRecord
}

export type AutomationAuthFailure = {
  readonly ok: false
  readonly statusCode: 401 | 403
  readonly kind: 'AUTH_FAILED' | 'PERMISSION_DENIED'
  readonly detail: string
  readonly tokenId: string | null
  readonly tokenRepoId: string | null
}

export interface AutomationAuditInput {
  readonly tokenId?: string | null
  readonly repoId?: string | null
  readonly endpoint: string
  readonly method: string
  readonly scopeRequired: string
  readonly targetId?: string | null
  readonly headSha?: string | null
  readonly outcome: 'accepted' | 'rejected'
  readonly statusCode: number
  readonly reason?: string | null
  readonly requestPayload?: unknown
  readonly now: string
}

function validTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value))
}

function generateRawAutomationToken(): { readonly rawToken: string; readonly prefix: string } {
  const secret = randomBytes(24).toString('hex')
  const rawToken = `keel_at_${secret}`
  return { rawToken, prefix: rawToken.slice(0, 16) }
}

function mapTokenRow(row: {
  id: string
  repo_id: string
  name: string
  token_prefix: string
  scopes: unknown
  created_by: string
  expires_at: Date | string | null
  revoked_at: Date | string | null
  revoked_reason: string | null
  last_used_at: Date | string | null
  created_at: Date | string
}): ManagedAutomationTokenRecord {
  const iso = (v: Date | string | null): string | null =>
    v === null ? null : v instanceof Date ? v.toISOString() : String(v)
  return {
    id: row.id,
    repo_id: row.repo_id,
    name: row.name,
    token_prefix: row.token_prefix,
    scopes: Array.isArray(row.scopes) ? (row.scopes as AutomationScope[]) : [],
    created_by: row.created_by,
    expires_at: iso(row.expires_at),
    revoked_at: iso(row.revoked_at),
    revoked_reason: row.revoked_reason,
    last_used_at: iso(row.last_used_at),
    created_at: iso(row.created_at) ?? '',
  }
}

function normalizeScopes(scopes: readonly string[]): Result<readonly AutomationScope[]> {
  if (scopes.length === 0) {
    return err(makeError('SCHEMA_VIOLATION', '至少需要声明 1 个自动化令牌作用域'))
  }
  const unique: AutomationScope[] = []
  const seen = new Set<string>()
  for (const raw of scopes) {
    const scope = raw.trim()
    if (!(AUTOMATION_SCOPES as readonly string[]).includes(scope)) {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          `不支持的自动化作用域 ${scope}；允许值：${AUTOMATION_SCOPES.join(', ')}`,
        ),
      )
    }
    if (!seen.has(scope)) {
      seen.add(scope)
      unique.push(scope as AutomationScope)
    }
  }
  if (unique.length > 8) {
    return err(makeError('SCHEMA_VIOLATION', '自动化令牌作用域数量不能超过 8 个'))
  }
  return ok(unique)
}

/**
 * 为指定仓库签发受限自动化令牌：仅持久化 prefix 与 SHA-256 摘要，明文仅本次返回一次。
 */
export async function createAutomationToken(
  input: CreateAutomationTokenInput,
): Promise<Result<CreatedAutomationToken>> {
  if (!UUID.test(input.repoId)) {
    return err(makeError('SCHEMA_VIOLATION', 'repoId 必须是合法 UUID'))
  }
  const name = input.name.trim()
  if (name === '' || name.length > 128) {
    return err(makeError('SCHEMA_VIOLATION', '令牌名称必须为 1..128 字符'))
  }
  const createdBy = input.createdBy.trim()
  if (createdBy === '' || createdBy.length > 128) {
    return err(makeError('SCHEMA_VIOLATION', 'createdBy 必须为 1..128 字符'))
  }
  if (!validTimestamp(input.now)) {
    return err(makeError('SCHEMA_VIOLATION', 'now 不是合法时间戳'))
  }
  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    if (!validTimestamp(input.expiresAt) || Date.parse(input.expiresAt) <= Date.parse(input.now)) {
      return err(makeError('SCHEMA_VIOLATION', 'expiresAt 必须是晚于当前时间的合法时间戳'))
    }
  }
  const checkedScopes = normalizeScopes(input.scopes)
  if (!checkedScopes.ok) return checkedScopes

  const { rawToken, prefix } = generateRawAutomationToken()
  const digest = sha256Text(rawToken)
  const id = randomUUID()

  try {
    return await asRole('keel_control', async (c) => {
      const repoExists = await c.query('SELECT id FROM repo WHERE id=$1', [input.repoId])
      if (repoExists.rowCount !== 1) {
        return err(makeError('NOT_FOUND', `找不到仓库 ${input.repoId}`))
      }
      const inserted = await c.query<{
        id: string
        repo_id: string
        name: string
        token_prefix: string
        scopes: unknown
        created_by: string
        expires_at: Date | string | null
        revoked_at: Date | string | null
        revoked_reason: string | null
        last_used_at: Date | string | null
        created_at: Date | string
      }>(
        `INSERT INTO managed_automation_token(
           id, repo_id, name, token_prefix, token_sha256, scopes, created_by, expires_at, created_at
         ) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)
         RETURNING id, repo_id, name, token_prefix, scopes, created_by, expires_at,
                   revoked_at, revoked_reason, last_used_at, created_at`,
        [
          id,
          input.repoId,
          name,
          prefix,
          digest,
          JSON.stringify(checkedScopes.value),
          createdBy,
          input.expiresAt ?? null,
          input.now,
        ],
      )
      const row = inserted.rows[0]
      if (row === undefined) {
        return err(makeError('CONFLICT', '自动化令牌创建回读失败'))
      }
      return ok({ token: mapTokenRow(row), rawToken })
    })
  } catch (error) {
    return err(errorFrom(error, 'CONFLICT', '创建自动化令牌失败'))
  }
}

export async function listAutomationTokens(
  repoId: string,
): Promise<Result<readonly ManagedAutomationTokenRecord[]>> {
  if (!UUID.test(repoId)) {
    return err(makeError('SCHEMA_VIOLATION', 'repoId 必须是合法 UUID'))
  }
  return asRole('keel_control', async (c) => {
    const rows = await c.query<{
      id: string
      repo_id: string
      name: string
      token_prefix: string
      scopes: unknown
      created_by: string
      expires_at: Date | string | null
      revoked_at: Date | string | null
      revoked_reason: string | null
      last_used_at: Date | string | null
      created_at: Date | string
    }>(
      `SELECT id, repo_id, name, token_prefix, scopes, created_by, expires_at,
              revoked_at, revoked_reason, last_used_at, created_at
       FROM managed_automation_token
       WHERE repo_id=$1
       ORDER BY created_at DESC`,
      [repoId],
    )
    return ok(rows.rows.map(mapTokenRow))
  })
}

export async function revokeAutomationToken(
  tokenId: string,
  reason: string,
  now: string,
): Promise<Result<ManagedAutomationTokenRecord>> {
  if (!UUID.test(tokenId)) {
    return err(makeError('SCHEMA_VIOLATION', 'tokenId 必须是合法 UUID'))
  }
  const cleanReason = reason.trim()
  if (cleanReason === '' || cleanReason.length > 500) {
    return err(makeError('SCHEMA_VIOLATION', '撤销原因必须为 1..500 字符'))
  }
  if (!validTimestamp(now)) {
    return err(makeError('SCHEMA_VIOLATION', 'now 不是合法时间戳'))
  }
  return asRole('keel_control', async (c) => {
    const updated = await c.query<{
      id: string
      repo_id: string
      name: string
      token_prefix: string
      scopes: unknown
      created_by: string
      expires_at: Date | string | null
      revoked_at: Date | string | null
      revoked_reason: string | null
      last_used_at: Date | string | null
      created_at: Date | string
    }>(
      `UPDATE managed_automation_token
       SET revoked_at=$2, revoked_reason=$3
       WHERE id=$1 AND revoked_at IS NULL
       RETURNING id, repo_id, name, token_prefix, scopes, created_by, expires_at,
                 revoked_at, revoked_reason, last_used_at, created_at`,
      [tokenId, now, cleanReason],
    )
    if (updated.rows[0] !== undefined) {
      return ok(mapTokenRow(updated.rows[0]))
    }
    const existing = await c.query<{ revoked_at: Date | string | null }>(
      `SELECT revoked_at FROM managed_automation_token WHERE id=$1`,
      [tokenId],
    )
    if (existing.rowCount === 0) {
      return err(makeError('NOT_FOUND', `找不到自动化令牌 ${tokenId}`))
    }
    return err(makeError('CONFLICT', '自动化令牌已被撤销，不可重复撤销'))
  })
}

function sha256EqualHex(a: string, b: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(a) || !/^[a-f0-9]{64}$/.test(b)) return false
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
}

/**
 * 先校验 `Authorization: Bearer keel_at_...` 令牌本身的有效性与仓库绑定，再检查具体作用域。
 */
export async function verifyAutomationBearer(
  authorizationHeader: string | undefined,
  requiredRepoId: string,
  now: string,
): Promise<
  { readonly ok: true; readonly token: ManagedAutomationTokenRecord } | AutomationAuthFailure
> {
  if (authorizationHeader === undefined) {
    return {
      ok: false,
      statusCode: 401,
      kind: 'AUTH_FAILED',
      detail: '缺少 Authorization: Bearer 自动化令牌',
      tokenId: null,
      tokenRepoId: null,
    }
  }
  const match = /^Bearer\s+([^\s]+)$/i.exec(authorizationHeader.trim())
  const rawToken = match?.[1]
  if (rawToken === undefined || !RAW_TOKEN_RE.test(rawToken)) {
    return {
      ok: false,
      statusCode: 401,
      kind: 'AUTH_FAILED',
      detail: 'Bearer 自动化令牌格式无效',
      tokenId: null,
      tokenRepoId: null,
    }
  }
  const prefix = rawToken.slice(0, 16)
  const candidateDigest = sha256Text(rawToken)

  return asRole('keel_control', async (c) => {
    const candidates = await c.query<{
      id: string
      repo_id: string
      name: string
      token_prefix: string
      token_sha256: string
      scopes: unknown
      created_by: string
      expires_at: Date | string | null
      revoked_at: Date | string | null
      revoked_reason: string | null
      last_used_at: Date | string | null
      created_at: Date | string
    }>(
      `SELECT id, repo_id, name, token_prefix, token_sha256, scopes, created_by, expires_at,
              revoked_at, revoked_reason, last_used_at, created_at
       FROM managed_automation_token
       WHERE token_prefix=$1`,
      [prefix],
    )
    const matched = candidates.rows.find((row) => sha256EqualHex(row.token_sha256, candidateDigest))
    if (matched === undefined) {
      return {
        ok: false,
        statusCode: 401,
        kind: 'AUTH_FAILED',
        detail: '自动化令牌无效或不存在',
        tokenId: null,
        tokenRepoId: null,
      }
    }
    const token = mapTokenRow(matched)
    if (token.revoked_at !== null) {
      return {
        ok: false,
        statusCode: 401,
        kind: 'AUTH_FAILED',
        detail: '自动化令牌已撤销',
        tokenId: token.id,
        tokenRepoId: token.repo_id,
      }
    }
    if (token.expires_at !== null && Date.parse(token.expires_at) <= Date.parse(now)) {
      return {
        ok: false,
        statusCode: 401,
        kind: 'AUTH_FAILED',
        detail: '自动化令牌已过期',
        tokenId: token.id,
        tokenRepoId: token.repo_id,
      }
    }
    if (token.repo_id !== requiredRepoId) {
      return {
        ok: false,
        statusCode: 403,
        kind: 'PERMISSION_DENIED',
        detail: '自动化令牌不允许跨仓库访问',
        tokenId: token.id,
        tokenRepoId: token.repo_id,
      }
    }
    return { ok: true, token }
  })
}

/**
 * 核对已认证令牌是否具备指定作用域，并在放行前刷新 `last_used_at`。
 */
export async function authorizeAutomationScope(
  token: ManagedAutomationTokenRecord,
  requiredScope: AutomationScope,
  now: string,
): Promise<
  { readonly ok: true; readonly token: ManagedAutomationTokenRecord } | AutomationAuthFailure
> {
  if (!token.scopes.includes(requiredScope)) {
    return {
      ok: false,
      statusCode: 403,
      kind: 'PERMISSION_DENIED',
      detail: `自动化令牌缺少所需作用域 ${requiredScope}`,
      tokenId: token.id,
      tokenRepoId: token.repo_id,
    }
  }
  await asRole('keel_control', (c) =>
    c.query(`UPDATE managed_automation_token SET last_used_at=$2 WHERE id=$1`, [token.id, now]),
  )
  return { ok: true, token: { ...token, last_used_at: now } }
}

/**
 * 严格校验 `Authorization: Bearer keel_at_...` 令牌的有效性、仓库绑定与作用域权限。
 */
export async function authenticateAutomationToken(
  authorizationHeader: string | undefined,
  requiredRepoId: string,
  requiredScope: AutomationScope,
  now: string,
): Promise<
  { readonly ok: true; readonly token: ManagedAutomationTokenRecord } | AutomationAuthFailure
> {
  const verified = await verifyAutomationBearer(authorizationHeader, requiredRepoId, now)
  if (!verified.ok) return verified
  return authorizeAutomationScope(verified.token, requiredScope, now)
}

export async function appendAutomationAuditInTx(
  c: PoolClient,
  input: AutomationAuditInput,
): Promise<void> {
  const safeRepoId =
    input.repoId !== undefined && input.repoId !== null && UUID.test(input.repoId)
      ? input.repoId
      : null
  const safeTokenId =
    input.tokenId !== undefined && input.tokenId !== null && UUID.test(input.tokenId)
      ? input.tokenId
      : null
  const digest = sha256CanonicalJson({
    method: input.method,
    endpoint: input.endpoint,
    scope: input.scopeRequired,
    target_id: input.targetId ?? null,
    head_sha: input.headSha ?? null,
    payload: input.requestPayload ?? null,
  })
  await c.query(
    `INSERT INTO managed_automation_audit(
       token_id, repo_id, endpoint, method, scope_required, target_id, head_sha,
       outcome, status_code, reason, request_digest, occurred_at
     ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      safeTokenId,
      safeRepoId,
      input.endpoint.slice(0, 256),
      input.method.slice(0, 16),
      input.scopeRequired.slice(0, 64),
      input.targetId ?? null,
      input.headSha ?? null,
      input.outcome,
      input.statusCode,
      input.reason === undefined || input.reason === null ? null : input.reason.slice(0, 1000),
      digest,
      input.now,
    ],
  )
}

export async function appendAutomationAudit(input: AutomationAuditInput): Promise<void> {
  await asRole('keel_control', (c) => appendAutomationAuditInTx(c, input))
}
