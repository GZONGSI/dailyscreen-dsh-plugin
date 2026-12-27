import * as React from 'react'
import { HubIcon } from './hub-icons.tsx'
import { ToolbarPopup } from './toolbar-popup.tsx'
import { PlanControls } from './hub-plans.tsx'
import { beijingStamp } from './time.ts'
import { HubReference } from './hub-reference.tsx'
import { messageOf } from './error.ts'
import {
  commit,
  derived,
  previewCoverage,
  query,
  ruleFor,
  type Hub,
  type Params,
  type Plan,
  type Preview,
} from './hub-model.ts'
import { Differences, ParameterFields, Parameters } from './hub-fields.tsx'
import { ReadingDetails } from './studio-inspector.tsx'
import { normalized, type StudyRow, type Trial } from './studio-model.ts'
import type { Stock, Board } from './daily-model.ts'
import type { TrackSource } from './tracking-model.ts'

export function BoardSettings({ hub }: { hub: Hub }) {
  const [open, setOpen] = React.useState(false)
  return (
    <div className="ih-board-settings">
      <button
        aria-label="更多操作"
        aria-haspopup="dialog"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <HubIcon name="more" />
      </button>
      {open && (
        <ToolbarPopup label="更多操作" onClose={() => setOpen(false)}>
          <header className="ih-head">
            <h3>
              {hub.plan.name} · v{hub.plan.version}
            </h3>
            <button aria-label="关闭更多操作" onClick={() => setOpen(false)}>
              <HubIcon name="close" />
            </button>
          </header>
          <PlanControls plan={hub.plan} hub={hub} />
          <button onClick={() => hub.go({ section: 'plans', detail: hub.plan.id, planId: hub.plan.id })}>
            在工坊管理方案
            <HubIcon name="next" size={14} />
          </button>
        </ToolbarPopup>
      )}
    </div>
  )
}

export function BoardChanges({ hub, changes }: { hub: Hub; changes: NonNullable<Board['changes']> }) {
  const [open, setOpen] = React.useState(false)
  const { added, removed, names, previousAt, currentAt } = changes
  const time = (stamp: string) => beijingStamp(stamp).replace(hub.date + ' ', '')
  return (
    <div className="ih-changes">
      <button aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>
        <HubIcon name="review" />
        名单变化
      </button>
      {open && (
        <ToolbarPopup label="名单变化" onClose={() => setOpen(false)}>
          <header className="ih-head">
            <b>全部符合 · {hub.date}</b>
            <button aria-label="关闭名单变化" onClick={() => setOpen(false)}>
              <HubIcon name="close" />
            </button>
          </header>
          <small>
            {time(previousAt) === time(currentAt)
              ? '最近一次名单变化'
              : '最近一次变化 · ' + time(previousAt) + ' → ' + time(currentAt)}
          </small>
          {[added, removed].map(
            (ids, i) =>
              ids.length > 0 && (
                <section key={i}>
                  <b>
                    {i ? '移出' : '新增'} {ids.length} 只
                  </b>
                  <div className="ih-members">
                    {ids.map((id) => (
                      <button
                        key={id}
                        onClick={() => {
                          setOpen(false)
                          hub.openStock(id)
                        }}
                      >
                        {names[id] ?? id}
                        {names[id] && names[id] !== id && <small>{id}</small>}
                      </button>
                    ))}
                  </div>
                </section>
              ),
          )}
        </ToolbarPopup>
      )}
    </div>
  )
}

export function tunePlan(plan: Plan, params: Params) {
  return { ...plan, params }
}

export function Tune({
  hub,
  restored,
  window,
  onTrial,
}: {
  hub: Hub
  restored?: Params
  window: { slice: string; chartDays: number }
  onTrial: (p?: Params, board?: Board) => void
}) {
  const p = hub.plan
  const r = ruleFor(hub.catalog, p)
  // 同一规则在别处调参时，仅保留用户碰过的字段。旧预览不可用于新版本。
  const [edits, setEdits] = React.useState<Params>(() =>
    Object.fromEntries(Object.entries(restored ?? {}).filter(([k, value]) => value !== p.params[k])),
  )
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
        const { board, ...t } = await query<Preview & { board: Board }>('previewPlan', {
          ...input,
          board: { ...window, paged: true },
        })
        setPreview(t)
        onTrial(values, board)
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
  const editable = Object.values(r.fields).some((f) => f.open !== false)
  return (
    <div className="ih-tune">
      <button aria-expanded={editing} aria-haspopup="dialog" onClick={() => setEditing(!editing)}>
        <HubIcon name="adjust" />
        条件与试调
      </button>
      {(preview || restored) && !editing && (
        <button disabled={busy} onClick={reset}>
          退出试调
        </button>
      )}
      {editing && (
        <ToolbarPopup label="条件与试调" onClose={() => setEditing(false)}>
          <div className="ih-tune-form">
            <header className="ih-head">
              <h3>{r.name}</h3>
              <button aria-label="关闭条件与试调" onClick={() => setEditing(false)}>
                <HubIcon name="close" />
              </button>
            </header>
            <p>{r.formula}</p>
            {!editable ? (
              <Parameters rule={r} params={p.params} />
            ) : (
              <>
                <fieldset disabled={busy}>
                  <ParameterFields
                    openOnly
                    rule={r}
                    params={values}
                    baseline={p.params}
                    change={(v) => {
                      setPreview(undefined)
                      onTrial()
                      setEdits(
                        Object.fromEntries(Object.entries(v).filter(([k, value]) => value !== p.params[k])),
                      )
                    }}
                  />
                </fieldset>
                {trial && !preview && <p role="status">方案已更新。已保留试调值，请核对后重新试算。</p>}
                {preview && (
                  <div className="ih-tune-result" role="status">
                    <p>
                      同日同范围 · {preview.targetDate} · 符合 {preview.matched} · 同版信号 {preview.changed}
                      {previewCoverage(preview)}
                    </p>
                    <p>
                      {changed
                        .map(
                          (k) =>
                            r.fields[k]?.label + ' ' + p.params[k] + ' → ' + values[k] + r.fields[k]!.unit,
                        )
                        .join('，')}
                      。应用后按新值重算前一交易日，原跟踪不变。
                    </p>
                  </div>
                )}
                {error && <p role="alert">{error}</p>}
                <div className="ih-head">
                  {preview?.diff && (
                    <Differences
                      diff={preview.diff}
                      name={(id) => preview.names?.[id]}
                      open={hub.openStock}
                    />
                  )}
                  <div className="ih-actions">
                    <button disabled={busy} onClick={reset}>
                      恢复原值
                    </button>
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
              </>
            )}
          </div>
        </ToolbarPopup>
      )}
    </div>
  )
}

export function sliceTitle(board: Board, slice: string) {
  if (slice === 'insufficient') return '样本不足'
  if (slice.startsWith('near:'))
    return '仅差' + (board.funnel?.find((i) => i.id === slice.slice(5))?.name ?? '指定条件')
  if (slice.startsWith('public:')) return board.public?.find((i) => i.id === slice.slice(7))?.name ?? '公开项'
  return slice === 'scope'
    ? '全部范围'
    : slice === 'unknown'
      ? '数据缺口'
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

export function SlicePicker({
  hub,
  board,
  slice,
  choose,
  wide,
}: {
  hub: Hub
  board?: Board
  slice: string
  choose: (s: string) => void
  wide: boolean
}) {
  const funnel = board?.funnel ?? []
  const count = board?.counts[hub.plan.id]
  // 切换方案时保留名单控件的位置，不沿用上个方案的数字。
  const changed = count?.changed ?? '—'
  const matched = count?.matched ?? '—'
  const extra =
    count && board?.meta?.plan
      ? [
          ...funnel.map((t) => ['near:' + t.id, '仅差' + t.name, t.near]),
          ...(board.public ?? []).map((t) => ['public:' + t.id, t.name, t.count]),
          ['unknown', '数据缺口', board.gaps.length],
          ...(count.insufficient || slice === 'insufficient'
            ? [['insufficient', '样本不足', count.insufficient]]
            : []),
          ['scope', '全部范围', count.subjects],
        ]
      : []
  // 宽屏已有两个常用名单按钮，窄屏由下拉框承担全部切换。
  const options = wide
    ? extra
    : [['matched', '全部符合', matched], ['changed', '当日信号', changed], ...extra]

  const common = slice === 'changed' || slice === 'matched'
  return (
    <>
      {wide && (
        <div className="db-segment db-common" role="group" aria-label="常用名单">
          <button aria-pressed={slice === 'changed'} onClick={() => choose('changed')}>
            当日信号 <b>{changed}</b>
          </button>
          <button aria-pressed={slice === 'matched'} onClick={() => choose('matched')}>
            全部符合 <b>{matched}</b>
          </button>
        </div>
      )}
      <select
        className="db-slices"
        disabled={wide && !extra.length}
        data-near={slice.startsWith('near:') || undefined}
        value={wide && common ? '' : slice}
        onChange={(e) => choose(e.target.value)}
        aria-label="查看名单"
        aria-description={board ? '查看名单 · ' + sliceTitle(board, slice) : '查看名单'}
      >
        {wide && common && (
          <option value="" disabled hidden>
            更多名单
          </option>
        )}
        {options.map(([id, label, n]) => (
          <option key={id} value={id}>
            {label} · {n}
          </option>
        ))}
      </select>
    </>
  )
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
  const expands = funnel.some((f, i) => i > 0 && f.remaining > funnel[i - 1]!.remaining)
  const p = board.meta?.plan
  const [open, setOpen] = React.useState(false)
  if (!count || !p) return null
  const marked = new Set(checked)
  const selected = rows.filter((s) => marked.has(s.securityId))
  const ids = (selected.length ? selected : rows).map((s) => s.securityId)
  return (
    <div className="ih ih-slices">
      <header className="ih-head">
        <div className="ih-actions">
          {!!rows.length && (
            <label>
              <input
                type="checkbox"
                ref={(el) => {
                  if (el) el.indeterminate = selected.length > 0 && selected.length < rows.length
                }}
                checked={selected.length === rows.length}
                aria-label={selected.length === rows.length ? '取消全选' : '全选当前名单'}
                onChange={() => check(selected.length === rows.length ? [] : rows.map((s) => s.securityId))}
              />
              {selected.length ? '已选 ' + selected.length + ' 只' : '全选当前 ' + rows.length + ' 只'}
            </label>
          )}
          {!!funnel.length && (
            <div className="ih-funnel">
              <button
                aria-haspopup="dialog"
                aria-expanded={open}
                aria-label="逐步剩余"
                aria-description="查看每个条件通过与剩余的证券"
                onClick={() => setOpen(!open)}
              >
                <HubIcon name="filter" size={14} />
                逐步剩余{' '}
                <span>
                  {count.subjects} → {funnel.map((f) => f.remaining).join(' → ')}
                </span>
              </button>
              {open && (
                <ToolbarPopup label="逐步剩余" onClose={() => setOpen(false)}>
                  <h3>逐步筛选 · {count.subjects} 只</h3>
                  <p>
                    按规则顺序逐项加入条件，重新判定整个范围。
                    {expands && '加入“任一满足”分支或调整排除范围时，符合数可能回升。'}
                  </p>
                  <p>仅差某项指原本未达标，单独移除这一项后达标。各项名单可能重叠。</p>
                  {funnel.map((c) => (
                    <div className="ih-head" key={c.id}>
                      <div>
                        <b>{c.name}</b>
                        <small>
                          本项通过 {c.passed} · 组合符合 {c.remaining}
                        </small>
                        <div className="ih-progress">
                          <i style={{ width: (100 * c.remaining) / Math.max(1, count.subjects) + '%' }} />
                        </div>
                      </div>
                      <button
                        aria-pressed={slice === 'near:' + c.id}
                        onClick={() => {
                          setOpen(false)
                          choose('near:' + c.id)
                        }}
                      >
                        仅差{c.name} {c.near}
                      </button>
                    </div>
                  ))}
                </ToolbarPopup>
              )}
            </div>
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
            <HubIcon name="rules" />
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
                slice: sliceTitle(board, slice),
                conditions,
              }}
            />
          )}
          {!hub.route.version && (
            <button
              disabled={!ids.length}
              className="ih-primary"
              onClick={() => hub.go({ section: 'tracking', track: boardTrack(board, slice, ids, adjust) })}
            >
              <HubIcon name="plus" />
              发起跟踪 · {ids.length} 只
            </button>
          )}
        </div>
      </header>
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
