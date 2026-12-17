import { makeError } from '../../contracts/errors.js'
import type { ModelCallObservation, ProgressEvent } from '../../contracts/harness-adapter.js'
import { ModelSilenceInterruption } from '../../contracts/harness-adapter.js'
import { asRole } from '../../fact/db.js'
import { isPureHeartbeatProgressKind } from './liveness-policy.js'
import type { ManagedTicketStageWorker } from './ticket-gates.js'
import type { ManagedTicketClaim } from './ticket-store.js'

const MIN_COHORT = 100
const FLOOR_MS = 3 * 60_000
type Threshold = { first: number | null; next: number | null }
type Sample = Pick<ModelCallObservation, 'firstOutputLatencyMs' | 'maxInterOutputMs'>

// 用每个已完成调用的最长间隔，避免持续碎片很多的快调用淹没少数慢调用。
export function callThresholds(samples: readonly Sample[]): Threshold {
  const threshold = (values: (number | null)[]) => {
    const valid = values
      .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0)
      .sort((a, b) => a - b)
    return valid.length < MIN_COHORT
      ? null
      : Math.max(FLOOR_MS, 3 * (valid[Math.ceil(0.99 * valid.length) - 1] ?? Infinity))
  }
  return {
    first: threshold(samples.map((s) => s.firstOutputLatencyMs)),
    next: threshold(samples.map((s) => s.maxInterOutputMs)),
  }
}

const CURRENT = `FROM managed_ticket_task t JOIN managed_ticket_stage s ON s.task_id=t.id
  WHERE t.id=$1 AND t.lease_token=$2 AND t.control_generation=$3 AND t.status='RUNNING'
    AND t.lease_until > now() AND s.id=$4 AND s.status='RUNNING' FOR SHARE OF t,s`
type ObserverDeps = {
  readonly now: () => number
  readonly intervalMs: number
  readonly history: (
    repo: string,
    stage: string,
    harness: string,
    route: string,
    model: string,
  ) => Promise<Threshold>
  readonly write: (
    claim: ManagedTicketClaim,
    stageId: string,
    payload: Record<string, unknown>,
    type: string,
  ) => Promise<boolean>
}

const TELEMETRY_BUDGET_MS = 1500
const MAX_PENDING_WRITES = 12
const NO_THRESHOLDS: Threshold = { first: null, next: null }

// 限界来自 seq 主键的近期窗口。不改历史事件表，不用等待用户的生产库建索引。
export const recentCohortSql = `WITH recent AS MATERIALIZED (
    SELECT seq,type,payload FROM managed_ticket_event ORDER BY seq DESC LIMIT 8192
  ) SELECT payload->'modelCall' AS sample FROM recent
  WHERE type='ManagedTicketProgress' AND payload->'modelCall'->>'phase'='complete'
    AND payload->>'repoId'=$1 AND payload->>'stage'=$2 AND payload->>'harness'=$3 AND payload->>'modelRoute'=$4 AND payload->'modelCall'->>'model'=$5
  ORDER BY seq DESC LIMIT 256`

// 尊重更短的操作者配置；在未配置 statement_timeout 的库上，遥测事务也不能长时间持锁。
const telemetryDeadlineSql = `SELECT set_config('statement_timeout',
  LEAST(COALESCE(NULLIF(setting::bigint,0),1000),1000)::text,true)
  FROM pg_settings WHERE name='statement_timeout'`

function bounded<T>(work: Promise<T>, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v: T) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(v)
      }
    }
    const timer = setTimeout(() => finish(fallback), TELEMETRY_BUDGET_MS)
    timer.unref()
    void work.then(finish, () => finish(fallback))
  })
}
const defaults: ObserverDeps = {
  now: () => performance.now(),
  intervalMs: 1000,
  history: (repo, stage, harness, route, model) =>
    asRole('keel_control', async (c) => {
      await c.query(telemetryDeadlineSql)
      const { rows } = await c.query<{ sample: Sample }>(recentCohortSql, [
        repo,
        stage,
        harness,
        route,
        model,
      ])
      return callThresholds(rows.map((r) => r.sample))
    }),
  write: (claim, stageId, payload, type) => {
    const started = performance.now()
    return asRole('keel_control', async (c) => {
      await c.query(telemetryDeadlineSql)
      // 排队等池连接的时间也算；迟到遥测不应给后续执行续命。
      if (performance.now() - started > TELEMETRY_BUDGET_MS) return false
      const res = await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload)
      SELECT t.id,$6,$5::jsonb ${CURRENT}`,
        [
          claim.task.id,
          claim.token,
          claim.task.control_generation,
          stageId,
          JSON.stringify(payload),
          type,
        ],
      )
      return res.rowCount === 1
    })
  },
}

/** 只包装真实 run，每个并行 verifier、review 与重试有独立时钟、撤回信号和原生 callId。 */
export function observedStageWorker(
  worker: ManagedTicketStageWorker,
  claim: ManagedTicketClaim,
  stageId: string,
  deps: ObserverDeps = defaults,
): ManagedTicketStageWorker {
  return {
    ...worker,
    run: async (input) => {
      let closed = false
      let lastOutputWrite = -Infinity
      let lastOther = -Infinity
      let lastHeartbeat = -Infinity
      let queue = Promise.resolve()
      let acceptingWrites = true
      let queued = 0
      const abort = new AbortController()
      const signal = input.signal ? AbortSignal.any([abort.signal, input.signal]) : abort.signal
      const base = {
        stageId,
        stage: input.stage,
        repoId: input.repo_id,
        harness: worker.harness,
        executionId: input.execution?.execution_id ?? input.attempt_id,
      }
      const thresholds = new Map<string, Promise<Threshold>>()
      let live: { call: ModelCallObservation; tick: number; limit: Threshold | null } | null = null
      let interrupted: string | null = null
      let checking = false
      const save = (event: ProgressEvent) => {
        if (!acceptingWrites || queued >= MAX_PENDING_WRITES) return
        queued++
        const enqueued = deps.now()
        const wall = new Date().toISOString()
        const call = event.modelCall
        const route = call ? JSON.stringify([call.protocol, call.provider]) : ''
        const limits = call?.model ? thresholds.get(JSON.stringify([route, call.model])) : null
        const payload = {
          ...base,
          kind:
            call && (call.phase === 'open' || call.phase === 'abandoned' || call.outputDeltas === 0)
              ? 'model_stream_meta'
              : event.kind,
          observedAt: wall,
          ...(event.sessionRef === undefined ? {} : { sessionRef: event.sessionRef }),
          ...(event.modelCall === undefined ? {} : { modelCall: event.modelCall }),
        }
        queue = queue
          .then(async () => {
            const policy = (await limits?.catch(() => null)) ?? null
            if (!acceptingWrites || deps.now() - enqueued > TELEMETRY_BUDGET_MS) return
            await deps.write(
              claim,
              stageId,
              {
                ...payload,
                ...(call
                  ? {
                      modelRoute: route,
                      modelSilenceLimitMs:
                        call.firstOutputAt === null
                          ? (policy?.first ?? null)
                          : (policy?.next ?? null),
                    }
                  : {}),
              },
              'ManagedTicketProgress',
            )
          })
          .catch(() => {})
          .finally(() => {
            queued--
          })
      }
      const timer = setInterval(() => {
        const entry = live
        if (closed || signal.aborted || checking || !entry?.limit) return
        const ms = entry.call.firstOutputAt === null ? entry.limit.first : entry.limit.next
        if (ms === null || deps.now() - entry.tick < ms) return
        checking = true
        // 锁代次/阶段复核后，再检查同一调用、同一输出快照。延迟的检查不能中断新调用或相邻 verifier。
        void bounded(
          deps.write(
            claim,
            stageId,
            { ...base, callId: entry.call.callId, limitMs: ms },
            'ManagedModelCallSilenceObserved',
          ),
          false,
        )
          .then((current) => {
            if (!current && live === entry) entry.limit = null
            if (
              current &&
              !closed &&
              !signal.aborted &&
              live === entry &&
              deps.now() - entry.tick >= ms
            ) {
              interrupted = `模型输出静默超过同阶段同模型校准阈值（${Math.round(ms / 1000)} 秒）；撤回本次调用，未判定提供方故障`
              abort.abort(new ModelSilenceInterruption(interrupted))
            }
          })
          .catch(() => {})
          .finally(() => {
            checking = false
          })
      }, deps.intervalMs)
      timer.unref()
      try {
        const result = await worker.run({
          ...input,
          signal,
          onProgress: (event) => {
            if (closed || signal.aborted) return
            // 串行写进程元数据仍由原归属方处理；心跳与空的 SSE 元数据不刷新业务期限。
            input.onProgress?.(event)
            if (event.transportOnly) return
            if (event.kind === 'spawn') {
              if (live) {
                save({
                  kind: 'model_call',
                  at: deps.now(),
                  modelCall: { ...live.call, phase: 'abandoned' },
                })
                live = null
              }
              return
            }
            const call = event.modelCall
            if (call) {
              if (call.phase === 'open') {
                const entry = { call, tick: deps.now(), limit: null as Threshold | null }
                live = entry
                if (call.model !== null) {
                  const route = JSON.stringify([call.protocol, call.provider])
                  const key = JSON.stringify([route, call.model])
                  let limits = thresholds.get(key)
                  if (!limits) {
                    limits = bounded(
                      deps.history(input.repo_id, input.stage, worker.harness, route, call.model),
                      NO_THRESHOLDS,
                    )
                    thresholds.set(key, limits)
                  }
                  void limits
                    .then((limit) => {
                      entry.limit = limit
                      if (live?.call.callId === call.callId) live.limit = limit
                    })
                    .catch(() => {})
                }
              } else if (live?.call.callId === call.callId) {
                live =
                  call.phase === 'output' ? { call, tick: deps.now(), limit: live.limit } : null
              } else {
                return
              }
              if (
                call.phase !== 'output' ||
                call.outputDeltas === 1 ||
                deps.now() - lastOutputWrite >= 10_000
              ) {
                if (call.phase === 'output') lastOutputWrite = deps.now()
                save(event)
              }
            } else if (isPureHeartbeatProgressKind(event.kind)) {
              if (deps.now() - lastHeartbeat >= 10_000) {
                lastHeartbeat = deps.now()
                save(event)
              }
            } else if (deps.now() - lastOther >= 10_000) {
              lastOther = deps.now()
              save(event)
            }
          },
        })
        if (
          interrupted !== null &&
          !input.signal?.aborted &&
          !result.ok &&
          result.error.kind === 'RUN_CANCELLED'
        )
          return {
            ok: false,
            error: makeError('RUN_STALLED', interrupted),
            usage: result.usage,
            ...(result.provenance ? { provenance: result.provenance } : {}),
          }
        return result
      } finally {
        closed = true
        clearInterval(timer)
        const unfinished = live as { call: ModelCallObservation } | null
        if (unfinished)
          save({
            kind: 'model_call',
            at: deps.now(),
            modelCall: { ...unfinished.call, phase: 'abandoned' },
          })
        await bounded(queue, undefined)
        acceptingWrites = false
      }
    },
  }
}
