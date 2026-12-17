import { STAGE_TIMEOUT_MAX_S } from '../../execution/model-routing.js'
import { asRole } from '../../fact/db.js'
import { LOCAL_VERIFICATION_PROGRESS_EVENT } from './liveness-policy.js'
import type { ManagedTicketClaim } from './ticket-store.js'

export const STAGE_TELEMETRY_BUDGET_MS = 1500

// 遥测不妨碍执行；尊重数据库已有的更短语句期限。
export const stageTelemetryDeadlineSql =
  "SELECT set_config('statement_timeout', " +
  'LEAST(COALESCE(NULLIF(setting::bigint,0),1000),1000)::text,true) ' +
  "FROM pg_settings WHERE name='statement_timeout'"

export function boundedStageTelemetry<T>(work: Promise<T>, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v: T) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(v)
      }
    }
    const timer = setTimeout(() => finish(fallback), STAGE_TELEMETRY_BUDGET_MS)
    timer.unref()
    void work.then(finish, () => finish(fallback))
  })
}

/** 锁内绑定当前执行权；不写入已暂停、已替换或已撤销阶段的迟到进展。 */
export function writeRunningStageEvent(
  claim: ManagedTicketClaim,
  stageId: string,
  payload: Record<string, unknown> | (() => Record<string, unknown> | null),
  type: string,
): Promise<boolean> {
  const started = performance.now()
  return asRole('keel_control', async (c) => {
    await c.query(stageTelemetryDeadlineSql)
    // 等待池连接的时间也算；在拿到连接后才计算剩余期限。
    if (performance.now() - started > STAGE_TELEMETRY_BUDGET_MS) return false
    const value = typeof payload === 'function' ? payload() : payload
    if (value === null) return false
    const res = await c.query(
      'INSERT INTO managed_ticket_event(task_id,type,payload) ' +
        'SELECT t.id,$6,$5::jsonb FROM managed_ticket_task t ' +
        'JOIN managed_ticket_stage s ON s.task_id=t.id ' +
        "WHERE t.id=$1 AND t.lease_token=$2 AND t.control_generation=$3 AND t.status='RUNNING' " +
        "AND t.lease_until > now() AND s.id=$4 AND s.status='RUNNING' FOR SHARE OF t,s",
      [
        claim.task.id,
        claim.token,
        claim.task.control_generation,
        stageId,
        JSON.stringify(value),
        type,
      ],
    )
    return res.rowCount === 1
  })
}

// 同一 verify 下的每个执行有独立终点；只认当前代次、未结算阶段的最后一步。
export const localVerificationWaitJoin = `LEFT JOIN LATERAL (
  SELECT MAX(CASE WHEN e.payload->>'phase'='started'
       AND e.payload->>'remainingMs' ~ '^[0-9]{1,8}$'
      THEN CASE WHEN (e.payload->>'remainingMs')::int BETWEEN 1 AND ${STAGE_TIMEOUT_MAX_S * 1000}
           THEN e.occurred_at + (e.payload->>'remainingMs')::int * interval '1 millisecond' END
      END) AS deadline
  FROM (
    SELECT DISTINCT ON (s.id, p.payload->>'executionId') p.payload, p.occurred_at
    FROM managed_ticket_stage s
    JOIN managed_ticket_event p ON p.task_id=s.task_id AND p.payload->>'stageId'=s.id::text
    WHERE t.status='RUNNING' AND s.task_id=t.id AND s.stage='verify' AND s.status='RUNNING'
      AND s.attempt=t.attempts AND p.type='${LOCAL_VERIFICATION_PROGRESS_EVENT}'
      AND p.payload->>'controlGeneration'=t.control_generation::text
      AND p.payload ? 'executionId'
    ORDER BY s.id,p.payload->>'executionId',p.seq DESC
  ) e
) lv ON true`
