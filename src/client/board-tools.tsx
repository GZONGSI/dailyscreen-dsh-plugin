import * as React from 'react'
import { dailyRules } from './api.ts'
import { origins } from './daily-model.ts'
import { formatTime } from './time.ts'
import { HubReference } from './hub-reference.tsx'
import { messageOf } from './error.ts'
import { commit, derived, query, ruleFor, type Hub, type Params, type Plan, type Preview } from './hub-model.ts'
import { Differences, ParameterFields, Parameters } from './hub-fields.tsx'
import { ReadingDetails } from './studio-inspector.tsx'
import { normalized, type StudyRow, type Trial } from './studio-model.ts'
import type { Stock, Board } from './daily-model.ts'
import type { TrackSource } from './tracking-model.ts'

type Publication = {
  evaluationId: string
  publishedAt: string
  version: number
  source: string
  subjects: number
  matched: number
  changed: number
}

/** 一次发布绑定 evaluationId。回算只指定方案版本，不替换当时的发布。 */
export function BoardHistory({ hub, board }: { hub: Hub; board: Board }) {
  const key = hub.plan.id
  const [open, setOpen] = React.useState(false)
  const [error, setError] = React.useState('')
  const [working, setWorking] = React.useState(false)
  const [data, setData] = React.useState<{ records: Publication[]; versions: number[] }>()
  const paused = board.job.state === 'paused'
  React.useEffect(() => {
    if (!open) return
    let ignore = false
    setError('')
    setData(undefined)
    Promise.all([
      dailyRules<{ evaluations: Publication[] }>('results', {
        ruleKey: key,
        targetDate: hub.date,
        history: true,
        summary: true,
      }),
      dailyRules<{ history: { version: number }[] }>('parameters', { ruleKey: key }),
    ])
      .then(([actual, params]) => {
        if (!ignore)
          setData({ records: actual.evaluations, versions: params.history.map((h) => h.version).reverse() })
      })
      .catch((e) => {
        if (!ignore) setError(messageOf(e))
      })
    return () => {
      ignore = true
    }
  }, [open, key, hub.date, hub.refresh, board.meta?.evaluationId])
  async function control() {
    setWorking(true)
    try {
      await dailyRules('control', { ruleKey: key, action: paused || board.job.error ? 'resume' : 'pause' })
      hub.reload()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setWorking(false)
    }
  }
  function read(record: { evaluationId: string } | { version: number }) {
    hub.replace({ section: 'board', planId: key, slice: 'matched', ...record })
    setOpen(false)
  }
  return (
    <div className="ih ih-board-head">
      <button onClick={() => setOpen(!open)} aria-expanded={open}>
        发布历史与回算
      </button>
      {open && (
        <section className="ih-card">
          <div className="ih-head">
            <b>
              {hub.date} · {hub.plan.name} · 历史实际
            </b>
            <button disabled={working} onClick={() => void control()}>
              {paused ? '继续补算' : board.job.error ? '重试补算' : '暂停补算'}
            </button>
          </div>
          {error && <p role="alert">{error}</p>}
          {!data && !error && <p role="status">正在读取发布记录…</p>}
          {data?.records.map((p, i) => (
            <div className="ih-head" key={p.evaluationId}>
              <span>
                {formatTime(p.publishedAt)} · {origins[p.source] ?? '正式发布'} · v{p.version} · 范围 {p.subjects}{' '}
                · 符合 {p.matched} · 信号 {p.changed}
              </span>
              <button
                onClick={() => read({ evaluationId: p.evaluationId })}
                aria-pressed={board.meta?.evaluationId === p.evaluationId}
              >
                {i === 0 ? '查看首次发布' : '查看第 ' + (i + 1) + ' 次发布'}
              </button>
            </div>
          ))}
          {data && !data.records.length && <p>当天没有正式发布。可按保存的方案版本回算。</p>}
          <h3>统一回算</h3>
          <p>用所选版本和当前可用资料重算当日范围。只供比较，不发布、不发起跟踪。</p>
          <div className="ih-actions">
            {data?.versions.map((v) => (
              <button key={v} onClick={() => read({ version: v })} aria-pressed={hub.route.version === v}>
                回算 v{v}
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}

export function tunePlan(plan: Plan, params: Params) {
  return { ...plan, params }
}

export function Tune({ hub, onTrial }: { hub: Hub; onTrial: (p?: Params) => void }) {
  const p = hub.plan
  const r = ruleFor(hub.catalog, p)
  // 同一规则在别处调参时，仅保留用户碰过的字段。旧预览不可用于新版本。
  const [edits, setEdits] = React.useState<Params>({})
  const values = { ...p.params, ...edits }
  const [trial, setPreview] = React.useState<Preview>()
  const preview = trial?.before?.version === p.version ? trial : undefined
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [editing, setEditing] = React.useState(false)
  const changed = Object.keys(values).filter((k) => values[k] !== p.params[k])
  const plan = tunePlan(p, values)
  function reset() {
    setPreview(undefined)
    setEdits({})
    setEditing(false)
    onTrial()
    setError('')
  }
  async function submit() {
    setBusy(true)
    setError('')
    try {
      const input = { plan, targetDate: hub.date }
      if (!preview) {
        const t = await query<Preview>('previewPlan', input)
        setPreview(t)
        onTrial(values)
      } else {
        await commit('savePlan', { ...input, snapshot: preview.snapshot })
        reset()
        hub.reload()
      }
    } catch (e) {
      setError(messageOf(e))
      setPreview(undefined)
      onTrial()
    } finally {
      setBusy(false)
    }
  }
  if (!r) return null
  if (!editing)
    return (
      <div className="ih-head">
        <Parameters rule={r} params={p.params} />
        <button disabled={!Object.values(r.fields).some((f) => f.open !== false)} onClick={() => setEditing(true)}>
          试调参数
        </button>
      </div>
    )
  return (
    <div className="ih-summary">
      <header className="ih-head">
        <b>仅试调本方案 · v{p.version}</b>
        <button disabled={busy} onClick={reset}>
          恢复原值
        </button>
      </header>
      <fieldset disabled={busy}>
        <ParameterFields
          openOnly
          rule={r}
          params={values}
          change={(v) => {
            setPreview(undefined)
            onTrial()
            setEdits(Object.fromEntries(Object.entries(v).filter(([k, value]) => value !== p.params[k])))
          }}
        />
      </fieldset>
      {trial && !preview && <p role="status">方案已更新。已保留试调值，请核对后重新试算。</p>}
      {preview && (
        <>
          <p>
            同日同范围 · {preview.targetDate} · 符合 {preview.matched} · 同版信号 {preview.changed} · 未知{' '}
            {preview.unknown}
          </p>
          <p>
            {changed
              .map((k) => r.fields[k]?.label + ' ' + p.params[k] + ' → ' + values[k] + r.fields[k]!.unit)
              .join('，')}
            。应用后按新值重算前一交易日，原跟踪不变。
          </p>
          {preview.diff && <Differences diff={preview.diff} open={hub.openStock} />}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="ih-actions">
        <button
          disabled={!changed.length || busy || !hub.date}
          className="ih-primary"
          onClick={() => void submit()}
        >
          {busy ? '处理中…' : preview ? '应用到当前方案' : '试算变化'}
        </button>
        <button
          disabled={busy}
          onClick={() => hub.go({ section: 'plans', edit: 'derive', template: derived(plan) })}
        >
          另存方案
        </button>
      </div>
    </div>
  )
}

export function sliceTitle(board: Board, slice: string) {
  if (slice.startsWith('near:'))
    return '仅差' + (board.funnel?.find((i) => i.id === slice.slice(5))?.name ?? '指定条件')
  if (slice.startsWith('public:')) return board.public?.find((i) => i.id === slice.slice(7))?.name ?? '公开项'
  return slice === 'scope'
    ? '全部范围'
    : slice === 'unknown'
      ? '资料缺口'
      : slice === 'changed'
        ? '当日信号'
        : '全部符合'
}
export function boardTrack(board: Board, slice: string, ids: string[], adjust?: Params): TrackSource {
  const meta = board.meta!
  const p = meta.plan!
  return {
    source: sliceTitle(board, slice),
    securityIds: ids,
    planId: p.id,
    planVersion: p.version,
    evaluationId: meta.evaluationId,
    start: board.targetDate,
    adjust,
    basis: { ruleId: p.ruleId, ruleVersion: p.ruleVersion, params: p.params },
  }
}

export function Slices({
  hub,
  board,
  rows,
  current,
  slice,
  choose,
  checked,
  check,
  adjust,
  conditions,
}: {
  current: Stock | undefined
  hub: Hub
  board: Board
  rows: Stock[]
  conditions: object
  slice: string
  choose: (s: string) => void
  checked: string[]
  check: (ids: string[]) => void
  adjust?: Params
}) {
  const funnel = board.funnel ?? []
  const count = board.counts[hub.plan.id]
  const p = board.meta?.plan
  if (!count || !p) return null
  const selected = rows.filter((s) => checked.includes(s.securityId))
  const ids = (selected.length ? selected : rows).map((s) => s.securityId)
  const options = [
    ['matched', '全部符合', count.matched],
    ['changed', '当日信号', count.changed],
    ...funnel.map((t) => ['near:' + t.id, '仅差' + t.name, t.near]),
    ...(board.public ?? []).map((t) => ['public:' + t.id, t.name, t.count]),
    ['unknown', '资料缺口', count.subjects - count.evaluated],
    ['scope', '全部范围', count.subjects],
  ] as const
  return (
    <div className="ih ih-board-head">
      <header className="ih-head">
        <div className="ih-actions">
          <label>
            查看名单{' '}
            <select value={slice} onChange={(e) => choose(e.target.value)}>
              {options.map(([id, label, n]) => (
                <option key={id} value={id}>
                  {label} · {n}
                </option>
              ))}
            </select>
          </label>
          {!!rows.length && (
            <label>
              <input
                type="checkbox"
                checked={selected.length === rows.length}
                onChange={() => check(selected.length === rows.length ? [] : rows.map((s) => s.securityId))}
              />
              全选当前 {rows.length} 只
            </label>
          )}
        </div>
        <div className="ih-actions">
          <button
            onClick={() =>
              hub.go({
                section: 'rules',
                detail: p.ruleId,
                version: p.ruleVersion,
                securityId: current?.securityId ?? ids[0],
                evaluationId: adjust ? undefined : board.meta?.evaluationId,
                basis: { name: p.name, scope: p.scope, params: adjust ?? p.params },
              })
            }
          >
            查看原规则
          </button>
          {!!ids.length && (
            <HubReference
              label={p.name + ' · ' + board.targetDate + ' · ' + ids.length + ' 只'}
              object={{
                kind: 'result',
                id: p.id,
                version: p.version,
                securityIds: ids,
                adjust,
                targetDate: board.targetDate,
                evaluationId: board.meta?.evaluationId,
                slice: String(options.find(([id]) => slice === id)?.[1] ?? slice),
                conditions,
              }}
            />
          )}
          <button
            disabled={!ids.length}
            className="ih-primary"
            onClick={() => hub.go({ section: 'tracking', track: boardTrack(board, slice, ids, adjust) })}
          >
            发起跟踪 · {ids.length} 只
          </button>
        </div>
      </header>
      {!!funnel.length && (
        <details className="ih-block">
          <summary>
            逐步剩余 · {count.subjects} → {funnel.map((f) => f.remaining).join(' → ')}
          </summary>
          <p>逐步剩余按当前条件顺序计算。仅差某项要求原结果明确为否，单独移除这一项后明确为真。各项可能重叠。</p>
          {funnel.map((c) => (
            <div className="ih-head" key={c.id}>
              <span>
                {c.name} · 通过 {c.passed} · 剩余 {c.remaining}
              </span>
              <button aria-pressed={slice === 'near:' + c.id} onClick={() => choose('near:' + c.id)}>
                仅差{c.name} {c.near}
              </button>
            </div>
          ))}
        </details>
      )}
    </div>
  )
}

export function BoardEvidence({
  hub,
  stock,
  board,
  day,
  choose,
}: {
  hub: Hub
  stock: Stock
  board: Board
  day: string
  choose: (d: string) => void
}) {
  const plan = board.meta?.plan
  const rule = plan && ruleFor(hub.catalog, plan)
  const [row, setRow] = React.useState<StudyRow>()
  const [error, setError] = React.useState('')
  const replay = day !== board.targetDate || !stock.readings
  React.useEffect(() => {
    let ignore = false
    setError('')
    setRow(undefined)
    if (!plan || !rule?.definition?.kind || !replay) return
    query<Trial>('inspectRule', {
      id: plan.ruleId,
      version: plan.ruleVersion,
      params: plan.params,
      targetDate: day,
      scope: { kind: 'fixed', selectedAt: day, source: '图上核对', securityIds: [stock.securityId] },
    })
      .then((t) => {
        if (!ignore) setRow(t.items[0])
      })
      .catch((e) => {
        if (!ignore) setError(messageOf(e))
      })
    return () => {
      ignore = true
    }
  }, [day, plan, stock.securityId, replay])
  if (!rule?.definition?.kind || !plan) return null
  const d = normalized(rule.definition)
  for (const [key, v] of Object.entries(plan.params)) if (d.params[key]) d.params[key]!.default = v
  const evidence = replay ? row : stock
  const bar = stock.chart.find((b) => b[0] === day)
  return (
    <div className="ih">
      <div className="ih-head">
        <label>
          图上核对{' '}
          <select value={day} onChange={(e) => choose(e.target.value)}>
            {stock.chart.map(([v]) => (
              <option key={v}>{v}</option>
            ))}
            {!stock.chart.length && <option value={day}>{day}</option>}
          </select>
        </label>
        <span>
          {replay ? '原版单股回算' : board.meta?.source === 'replay' ? '统一回算' : '原发布'} · 方案 v
          {plan.version}
        </span>
      </div>
      {bar && (
        <p>
          前复权收盘 {bar[1] ?? '缺失'} · 原始成交量 {bar[2] ?? '缺失'} 手
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {evidence && <ReadingDetails hub={hub} study={d} row={evidence} day={day} />}
    </div>
  )
}
