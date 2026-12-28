import * as React from 'react'
import { dailyRules } from './api.ts'
import type { Board } from './daily-model.ts'
import { messageOf } from './error.ts'
import { HubIcon } from './hub-icons.tsx'
import { PageControls } from './hub-list.tsx'
import { query, type Hub, type Plan } from './hub-model.ts'
import { beijingStamp } from './time.ts'

type View = 'current' | 'changes' | 'all'
type Result = {
  index: number
  evaluationId: string
  publishedAt: string
  version: number
  matched: number
  changed: number
  added?: string[]
  removed?: string[]
  signalAdded?: string[]
  signalRemoved?: string[]
  versionChanged?: boolean
}
type History = {
  current: Result | null
  firstId: string | null
  total: number
  records: Result[]
  names: Record<string, string>
  count: number
  pageSize: number
  versions: number[]
  job: Board['job']
}

function Changes({ row, names, hub }: { row: Result; names: History['names']; hub: Hub }) {
  if (row.index === 1) return <b>首次名单</b>
  const groups = [
    ['新增', row.added],
    ['移出', row.removed],
    ['新增信号', row.signalAdded],
    ['移除信号', row.signalRemoved],
  ] as const
  return (
    <div className="ih-actions">
      {row.versionChanged && <b>切换至 v{row.version}</b>}
      {groups.map(([label, ids]) =>
        ids?.length ? (
          <details key={label}>
            <summary>
              {label} {ids.length}
            </summary>
            <div className="ih-actions">
              {ids.map((id) => (
                <button key={id} onClick={() => hub.openStock(id)}>
                  {names[id] ?? id}
                </button>
              ))}
            </div>
          </details>
        ) : null,
      )}
    </div>
  )
}

export function PlanHistory({ hub, plan }: { hub: Hub; plan: Plan }) {
  const open = !!hub.route.history
  return (
    <section className="ih-plan-history">
      <button aria-expanded={open} onClick={() => hub.replace({ ...hub.route, history: !open })}>
        <HubIcon name="tracking" />
        历史名单
        <HubIcon name="next" size={14} />
      </button>
      {open && <HistoryDay key={hub.date} hub={hub} plan={plan} />}
    </section>
  )
}

function HistoryDay({ hub, plan }: { hub: Hub; plan: Plan }) {
  const { date } = hub
  const [view, setView] = React.useState<View>('current')
  const [page, setPage] = React.useState(0)
  const [data, setData] = React.useState<History & { view: View; page: number }>()
  const [version, setVersion] = React.useState(plan.version)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  React.useEffect(() => {
    let ignore = false
    setError('')
    query<History>('planHistory', { ruleKey: plan.id, targetDate: date, view, page })
      .then((value) => {
        if (!ignore) setData({ ...value, view, page })
      })
      .catch((e) => {
        if (!ignore) setError(messageOf(e))
      })
    return () => {
      ignore = true
    }
  }, [plan.id, date, hub.refresh, view, page])
  const job = data?.job
  const resume = job?.state === 'paused' || job?.error
  async function control() {
    setBusy(true)
    try {
      await dailyRules('control', { ruleKey: plan.id, action: resume ? 'resume' : 'pause' })
      hub.reload()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }
  function show(record: { evaluationId: string } | { version: number }) {
    hub.go({ section: 'board', planId: plan.id, slice: 'matched', ...record }, date)
  }
  function stamp(row: Result) {
    return beijingStamp(row.publishedAt).replace(date + ' ', '') + ' · v' + row.version
  }
  const current = data?.current
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {!data && !error && <small role="status">正在读取名单…</small>}
      {data && (
        <>
          {current && date ? (
            <div className="ih-head ih-history-current">
              <div>
                <b>
                  符合 {current.matched} 只 · 信号 {current.changed} 只
                </b>
                <small>
                  {date} · {stamp(current)}
                </small>
              </div>
              <button className="ih-primary" onClick={() => show({ evaluationId: current.evaluationId })}>
                查看名单
              </button>
            </div>
          ) : (
            <small>
              {!date ? '暂无可用交易日。' : date + (data.total ? ' 仅有历史记录。' : ' 没有保存的名单。')}
            </small>
          )}
          <div className="ih-actions">
            <label>
              方案版本{' '}
              <select value={version} onChange={(e) => setVersion(Number(e.target.value))}>
                {data.versions.map((v) => (
                  <option key={v} value={v}>
                    v{v}
                    {v === plan.version && '（当前）'}
                  </option>
                ))}
              </select>
            </label>
            <button disabled={!date} onClick={() => show({ version })}>
              按此版本试算
            </button>
            <small>仅预览，不覆盖原结果</small>
          </div>
          {job && job.state !== 'idle' && (
            <div className="ih-head">
              <span>
                历史补算 {job.done}/{job.total} ·{' '}
                {job.error || (resume ? '已暂停' : job.state === 'waiting' ? '等待中' : '进行中')}
              </span>
              <button disabled={busy} onClick={() => void control()}>
                {job.state === 'paused' ? '继续补算' : job.error ? '重试补算' : '暂停补算'}
              </button>
            </div>
          )}
          {date && data.total > (current ? 1 : 0) && (
            <>
              <div className="ih-actions">
                {(['changes', 'all'] as const).map((k) => (
                  <button
                    key={k}
                    aria-expanded={view === k}
                    aria-pressed={view === k}
                    onClick={() => {
                      setView(view === k ? 'current' : k)
                      setPage(0)
                    }}
                  >
                    {k === 'changes' ? '查看变化' : '全部评估 · ' + data.total}
                  </button>
                ))}
                {data.firstId && data.firstId !== current?.evaluationId && (
                  <button className="ih-inline-link" onClick={() => show({ evaluationId: data.firstId! })}>
                    查看首次名单
                  </button>
                )}
              </div>
              {view !== 'current' && (
                <div className="ih-history-list">
                  {data.view !== view || data.page !== page ? (
                    !error && <small role="status">正在读取记录…</small>
                  ) : (
                    <>
                      {view === 'changes' && data.count === 1 && <small>名单、信号和版本均未变化。</small>}
                      {data.records.map((r) => (
                        <div className="ih-head" key={r.evaluationId}>
                          <div>
                            <small>
                              第 {r.index} 次 · {stamp(r)}
                              {r.evaluationId === current?.evaluationId && ' · 当前'}
                            </small>
                            {view === 'changes' ? (
                              <Changes row={r} names={data.names} hub={hub} />
                            ) : (
                              <b>
                                符合 {r.matched} 只 · 信号 {r.changed} 只
                              </b>
                            )}
                          </div>
                          <button
                            aria-label={'查看第 ' + r.index + ' 次名单'}
                            onClick={() => show({ evaluationId: r.evaluationId })}
                          >
                            查看
                          </button>
                        </div>
                      ))}
                      <PageControls
                        index={page}
                        total={data.count}
                        pageSize={data.pageSize}
                        unit="条"
                        go={setPage}
                      />
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
    </>
  )
}
