import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { DoctorReportResponse } from '../types.js'
import { HarnessStatusPanel } from './HarnessStatusPanel.js'

it('#629 存在尚未核验的实际工作分支时，配置通过展示中性标签而不亮绿灯', () => {
  const now = '2026-12-08T12:00:00Z'
  const row = {
    repo_id: 'scope-fixture',
    remote_url: 'https://github.com/example/scope-fixture',
    host: 'github.com',
    probed_at: now,
  }
  const doctor: DoctorReportResponse = {
    format: 'keel-doctor/v1',
    observed_at: now,
    scope: 'ticket',
    selected_harness: 'omp',
    ok: true,
    blockers: [],
    warnings: [],
    managed_write: { supported: true, backend: 'host', detail: 'fixture' },
    harnesses: [],
    autonomy_readiness: {
      format: 'keel-readiness/v1',
      overall_status: 'ready',
      human_attention: { total_decisions: 0, total_human_action_ms: 0, total_human_wait_ms: 0 },
      repos: [
        {
          ...row,
          ingress_engine: 'managed',
          autonomy_preset: 'high_autonomy',
          status: 'ready',
          findings: [
            {
              ...row,
              code: 'delegation_scope_push_and_pr',
              severity: 'unverified',
              fact: '实际工作分支和更严规则尚需匹配',
              impact: '仅查看范围',
              remediation: '实际动作由网关核验',
            },
          ],
        },
      ],
    },
  }
  const html = renderToStaticMarkup(<HarnessStatusPanel doctor={doctor} />)
  const repo = html.split('data-testid="repo-readiness-scope-fixture"')[1]
  expect(repo).toContain('配置通过 · 运行未核验')
  expect(repo).toContain('实际工作分支和更严规则尚需匹配')
  expect(repo).not.toContain('ant-tag-success')
})
