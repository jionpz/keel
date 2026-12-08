import { afterEach, describe, expect, it } from 'vitest'
import { redactedConnectionString } from '../fact/db.js'
import { sanitizeCiDiagnosticText } from './ci.js'
import { redactDatabaseUrl, redactError, redactSecretsInText } from './redact.js'

describe('redact · DSN 与凭据脱敏', () => {
  const savedKeelDb = process.env.KEEL_DATABASE_URL
  const savedDb = process.env.DATABASE_URL

  afterEach(() => {
    if (savedKeelDb === undefined) delete process.env.KEEL_DATABASE_URL
    else process.env.KEEL_DATABASE_URL = savedKeelDb
    if (savedDb === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = savedDb
  })

  it('redactDatabaseUrl 保留协议、主机、端口与库名并隐藏用户名密码与查询凭据', () => {
    expect(
      redactDatabaseUrl(
        'postgres://keel_user:super_secret_pw@db.internal:5432/keel_prod?sslmode=require&sslpassword=key_secret',
      ),
    ).toBe('postgres://***@db.internal:5432/keel_prod?sslmode=require&sslpassword=***')

    expect(redactDatabaseUrl('postgresql://u:p@localhost/keel_test')).toBe(
      'postgresql://***@localhost/keel_test',
    )
    expect(redactDatabaseUrl('postgres://localhost/keel_dev')).toBe(
      'postgres://***@localhost/keel_dev',
    )
  })

  it('redactDatabaseUrl 对畸形含空格连接串彻底脱敏，不回吐空格后密码片段', () => {
    const out = redactDatabaseUrl('postgresql://user:p@ss word@bad host/db')
    expect(out).toBe('postgresql://***')
    expect(out).not.toContain('word')
    expect(out).not.toContain('p@ss')

    expect(
      redactDatabaseUrl('postgresql://user:bad pass@db.internal:5432/keel_prod?sslpassword=abc'),
    ).toBe('postgresql://***@db.internal:5432/keel_prod?sslpassword=***')
  })

  it('redactSecretsInText、sanitizeCiDiagnosticText 与 redactError 清理 DSN、libpq 口令与 Bearer/Token', () => {
    const raw =
      'connect failed for postgresql://admin:pw123@10.0.0.5:5432/keel ' +
      'host=pg.internal password=libpq-secret sslpassword="tls secret" PGPASSWORD=envpw; ' +
      'Authorization: Bearer ghp_1234567890abcdef and https://bot:s3cr3t@ghe.corp.example/o/r ' +
      'custom=my-enterprise-secret-value'
    const cleaned = redactSecretsInText(raw, ['my-enterprise-secret-value'])
    expect(cleaned).not.toContain('pw123')
    expect(cleaned).not.toContain('admin')
    expect(cleaned).not.toContain('libpq-secret')
    expect(cleaned).not.toContain('tls secret')
    expect(cleaned).not.toContain('envpw')
    expect(cleaned).not.toContain('ghp_1234567890abcdef')
    expect(cleaned).not.toContain('s3cr3t')
    expect(cleaned).not.toContain('my-enterprise-secret-value')
    expect(cleaned).toContain('postgres://***')
    expect(cleaned).toContain('password=***')
    expect(cleaned).toContain('https://***@ghe.corp.example/o/r')

    const ciCleaned = sanitizeCiDiagnosticText(
      'pg error: postgres://ci_user:ci_secret_pw@10.0.1.8:5432/ci_db token=ghp_1234567890abcdef',
    )
    expect(ciCleaned).not.toContain('ci_secret_pw')
    expect(ciCleaned).not.toContain('ci_user')
    expect(ciCleaned).toContain('postgres://***')

    const errMsg = redactError(new Error('postgresql://u:pw@db.local/keel connection refused'))
    expect(errMsg).toBe('postgres://*** connection refused')
  })

  it('redactedConnectionString 对环境中的 KEEL_DATABASE_URL / DATABASE_URL 脱敏', () => {
    process.env.KEEL_DATABASE_URL = 'postgres://prod_user:top_secret_pw@pg.internal:6432/keel_main'
    delete process.env.DATABASE_URL
    const out = redactedConnectionString()
    expect(out).toBe('postgres://***@pg.internal:6432/keel_main')
    expect(out).not.toContain('prod_user')
    expect(out).not.toContain('top_secret_pw')
  })
})
