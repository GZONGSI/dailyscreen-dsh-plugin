import * as React from 'react'
import { HubIcon } from './hub-icons.tsx'
import { OriginLink } from './hub-navigation.tsx'
import { StockTrend, useTrends } from './hub-trend.tsx'
import { HubSearch, PageControls, SampleList } from './hub-list.tsx'
import { TodaySettings } from './today-settings.tsx'
import { ToolbarPopup } from './toolbar-popup.tsx'
import { HubReference } from './hub-reference.tsx'
import { messageOf } from './error.ts'
import { commit, query, type Hub, type PlanDraft } from './hub-model.ts'
import { Parameters, ParameterFields, parseSecurityIds } from './hub-fields.tsx'
import { RulePick, Stages } from './tracking-stages.tsx'
import {
  active,
  binding,
  initialTrack,
  ops,
  rolling,
  reviewOutcomes,
  sourceRule,
  states,
  stageLabel,
  type Batch,
  type Track,
  type Tracking,
  type TrackPreview,
  type TrackRow,
  type Test,
  type Step,
  type TrackSource,
} from './tracking-model.ts'
import { showValue } from './studio-model.ts'

function Start({ hub, origin }: { hub: Hub; origin: TrackSource }) {
  const [d, setDraft] = React.useState<Track>(() => initialTrack(hub.catalog, origin, hub.date))
  const [ids, setIds] = React.useState(origin.securityIds.join(' '))
  const [preview, setPreview] = React.useState<TrackPreview>()
  const proof = React.useRef<HTMLElement>(null)
  React.useLayoutEffect(() => {
    if (preview) proof.current?.scrollIntoView({ block: 'nearest' })
  }, [preview])
  const [overlap, setOverlap] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const p = hub.catalog.plans.find((p) => p.id === d.planId)
  const root = origin.basis ?? p ?? d
  const rule = sourceRule(hub.catalog, root)
  if (!rule) return <p role="alert">原规则版本不可用，请重新选择来源。</p>
  const base = { ...binding(rule), params: { ...rule.params, ...root.params, ...d.adjust } }
  function patch(changes: Partial<Track>) {
    setPreview(undefined)
    setError('')
    setOverlap('')
    setDraft({ ...d, ...changes })
    hub.guard(true)
  }
  async function submit() {
    setError('')
    setBusy(true)
    try {
      const { basis, ...track } = d
      if (!preview) {
        setPreview(await query<TrackPreview>('previewTrack', { track }))
        return
      }
      const result = await commit<{ batchId: string }>('startTrack', {
        track,
        snapshot: preview.snapshot,
        overlap: overlap || undefined,
      })
      hub.guard(false)
      hub.reload()
      hub.replace({ section: 'tracking', batchId: result.batchId, planId: p?.id }, d.start)
    } catch (e) {
      setError(messageOf(e))
      setPreview(undefined)
    } finally {
      setBusy(false)
    }
  }
  const gaps = Object.keys(preview?.gaps ?? {})
  const skipping = new Set(overlap === 'skip' ? preview?.overlaps.map((o) => o.securityId) : [])
  const included = preview?.batch.securityIds.filter((sid) => !skipping.has(sid)) ?? []
  return (
    <article className="ih-start">
      <header className="ih-head ih-heading">
        <div>
          <h2>发起跟踪</h2>
          <p>固定这次选中的 {d.securityIds.length} 只证券。起点和每日读数分别指定。</p>
        </div>
        <button onClick={hub.back}>取消</button>
      </header>
      <fieldset disabled={busy} className="ih-start-grid">
        <section className="ih-card ih-start-meta">
          <h3>
            <HubIcon name="plans" />
            对象与来源
          </h3>
          <div className="ih-fields">
            <label>
              研究目标
              <input value={d.goal} onChange={(e) => patch({ goal: e.target.value })} />
            </label>
            <label>
              发起理由
              <input value={d.source} onChange={(e) => patch({ source: e.target.value })} />
            </label>
            <label>
              发起日
              <select
                value={d.start}
                disabled={!!d.evaluationId}
                onChange={(e) => patch({ start: e.target.value })}
              >
                {[...hub.catalog.dates].reverse().map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
            {!p && (
              <RulePick
                catalog={hub.catalog}
                value={rule}
                change={(r) => patch({ ...binding(r), stages: [rolling()] })}
              />
            )}
            <label className="ih-wide">
              实际成员（含市场的证券代码）
              <textarea
                rows={Math.min(5, 2 + Math.floor(d.securityIds.length / 8))}
                value={ids}
                placeholder="000001.SZ 600519.SH"
                onChange={(e) => {
                  setIds(e.target.value)
                  patch({
                    securityIds: parseSecurityIds(e.target.value),
                  })
                }}
              />
            </label>
          </div>
          <div>
            <b>
              {p ? p.name + ' v' + d.planVersion + ' · ' : ''}
              {rule.name} v{rule.version}
            </b>
            {d.adjust && <small> · 采用未发布的试调值</small>}
          </div>
          {p ? (
            <Parameters rule={rule} params={base.params} />
          ) : (
            <details className="ih-block">
              <summary>规则参数</summary>
              <ParameterFields rule={rule} params={base.params} change={(params) => patch({ params })} />
            </details>
          )}
          <label>
            <input
              type="checkbox"
              checked={d.subscribed}
              onChange={() => patch({ subscribed: !d.subscribed })}
            />
            在今日关注显示本批次的进展
          </label>
        </section>
        <section className="ih-card">
          <h3>
            <HubIcon name="tracking" />
            跟踪条件
          </h3>
          <Stages
            catalog={hub.catalog}
            base={base}
            stages={d.stages}
            change={(stages) => patch({ stages })}
          />
        </section>
      </fieldset>
      {preview && (
        <section className="ih-summary ih-start-review" ref={proof}>
          <h3>
            发起前核对 · {preview.batch.start} · {included.length} 只
          </h3>
          {d.stages.map((s, i) => (
            <p key={i}>
              {i + 1} · {s.name} · {stageLabel(hub.catalog, base, s)}
            </p>
          ))}
          <div className="ih-scroll ih-members">
            {Object.entries(preview.members)
              .filter(([sid]) => !skipping.has(sid))
              .map(([sid, step]) => (
                <div className="ih-head" key={sid}>
                  <b>
                    {preview.names[sid]} <small>{sid}</small>
                  </b>
                  {step.lock ? (
                    <span>
                      {step.lock.date} · {showValue(step.lock)} {step.lock.reason}
                    </span>
                  ) : (
                    <small>逐日滚动</small>
                  )}
                </div>
              ))}
          </div>
          {gaps.length > 0 && (
            <div className="ih-actions">
              <p role="alert">{gaps.length} 只缺少参照。请补齐或调整名单。</p>
              <button
                onClick={() => {
                  const securityIds = d.securityIds.filter((id) => !gaps.includes(id))
                  setIds(securityIds.join(' '))
                  patch({ securityIds })
                }}
              >
                移除缺参照成员
              </button>
            </div>
          )}
          {preview.overlaps.length > 0 && (
            <>
              <strong>与活动轮重叠</strong>
              {preview.overlaps.map((o) => (
                <p key={o.batchId + o.securityId}>
                  {preview.names[o.securityId]} · {o.start} · {o.goal} · {o.stage} 第 {o.age} 天，剩{' '}
                  {o.remaining} 天
                </p>
              ))}
              <select aria-label="处理重叠成员" value={overlap} onChange={(e) => setOverlap(e.target.value)}>
                <option value="" hidden={!overlap}>
                  {overlap ? '取消选择' : '请选择处理方式'}
                </option>
                <option value="skip">跳过重叠成员</option>
                <option value="separate">为重叠成员另开一轮</option>
              </select>
              {!included.length && <p role="alert">跳过已有轮次后没有需要发起的成员。</p>}
            </>
          )}
        </section>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="ih-actions ih-submit">
        <small>{preview ? '已核对 ' + included.length + ' 只 · 确认后建立跟踪' : '核对后再确认发起'}</small>
        <button
          className="ih-primary"
          disabled={
            busy ||
            !d.start ||
            !d.stages.length ||
            !d.securityIds.length ||
            !!gaps.length ||
            (!!preview && (!included.length || (!!preview.overlaps.length && !overlap)))
          }
          onClick={() => void submit()}
        >
          {busy ? '处理中…' : preview ? '确认发起跟踪' : '核对成员与参照'}
        </button>
        {preview && <button onClick={() => setPreview(undefined)}>修改条件</button>}
      </div>
    </article>
  )
}

const format = (v?: number | null) => (v == null ? '未知' : Number(v.toFixed(4)))
function CriterionResult({ t, title }: { t?: Test; title: string }) {
  if (!t) return null
  const numeric = typeof t.actual === 'number'
  const unit = t.unit === '%' ? ' 个百分点' : t.unit
  return (
    <div className="ih-test" data-passed={t.passed}>
      <span className="ih-tag" data-active={t.passed === true}>
        {title} · {t.passed == null ? '未知' : t.passed ? '成立' : '未满足'}
      </span>
      <div>
        {numeric && (
          <span>
            <b>
              {format(Number(t.actual))}
              {t.unit}
            </b>
            ，要求{ops[t.op!]} {t.value}
            {t.unit}
          </span>
        )}
        {numeric && t.distance != null && (
          <small>
            相差 {format(Math.abs(t.distance))}
            {unit}
          </small>
        )}
        {t.evidence?.start && (
          <small>
            {t.evidence.start}
            {t.evidence.end && t.evidence.end !== t.evidence.start ? ' 至 ' + t.evidence.end : ''}
          </small>
        )}
        {t.reason && <p>{t.reason}</p>}
      </div>
    </div>
  )
}

function StepView({ s, latest = false }: { s: Step; latest?: boolean }) {
  return (
    <details className="ih-event" data-status={s.status} open={latest || s.age === 0}>
      <summary>
        <time>{s.date}</time>
        <span className="ih-tag" data-status={s.status}>
          {states[s.status]}
        </span>
        <small>
          {s.stageName} · 第 {s.age} 日{active(s.status) ? ' · 剩 ' + s.remaining + ' 日' : ''}
        </small>
      </summary>
      <div className="ih-record">
        <p>
          {s.reason}
          {s.close != null ? ' · 收盘 ' + s.close + ' 元' : ''}
        </p>
        {s.lock && (
          <p>
            固定参照 {s.lock.date} · {showValue(s.lock)}
            {s.lock.start !== s.lock.end ? ' · 窗口 ' + s.lock.start + ' 至 ' + s.lock.end : ''}
          </p>
        )}
        {s.invalidate?.passed && s.confirm?.passed && (
          <p className="ih-priority">同日满足两项，按失效优先结束本轮。</p>
        )}
        <CriterionResult t={s.invalidate} title="失效" />
        <CriterionResult t={s.confirm} title="确认" />
        {s.completed && (
          <details>
            <summary>上一阶段 · {s.completed.stageName} 确认依据</summary>
            <CriterionResult t={s.completed.invalidate} title="失效" />
            <CriterionResult t={s.completed.confirm} title="确认" />
          </details>
        )}
        {s.prior && (
          <details>
            <summary>主动结束前的进度</summary>
            <StepView s={s.prior} latest />
          </details>
        )}
      </div>
    </details>
  )
}

function Round({ hub, batch, row }: { hub: Hub; batch: Batch; row: TrackRow }) {
  const [loaded, setDetail] = React.useState<TrackRow>()
  const detail = row.timeline.length ? row : loaded
  const [error, setError] = React.useState('')
  const { batchId, securityId } = row
  React.useEffect(() => {
    let current = true
    setError('')
    if (row.timeline.length) return
    query<Tracking>('tracking', { targetDate: hub.date, batchId, securityId, timelineOnly: true })
      .then((result) => {
        if (!current) return
        if (!result.rows[0]) setError('该轮次在所选日期没有记录。')
        setDetail(result.rows[0])
      })
      .catch((e) => {
        if (current) setError(messageOf(e))
      })
    return () => {
      current = false
    }
  }, [hub.date, hub.refresh, batchId, securityId, row.timeline.length])
  const tracks = useTrends(hub, [securityId], row.current.date)
  const trend = tracks.items?.[securityId]
  const step = detail?.current
  const digest = step?.basis?.digest ?? (step?.date === batch.start ? step?.lock?.digest : undefined)
  const date = step?.date ?? row.current.date
  const markers = [
    { label: '发起', date: batch.start },
    ...(step?.lock?.date ? [{ label: '固定参照', date: step.lock.date, fixed: true }] : []),
  ]
  if (error)
    return (
      <div className="ih-card" role="alert">
        {error} <button onClick={hub.reload}>重新读取</button>
      </div>
    )
  return (
    <article className="ih-list ih-details ih-round">
      <StockTrend
        hub={hub}
        sid={securityId}
        name={row.name}
        trend={trend}
        date={date}
        markers={markers}
        error={tracks.error}
        corrected={!!trend && ((!!digest && trend.digest !== digest) || date !== row.current.date)}
      />
      {detail ? <Timeline hub={hub} batch={batch} row={detail} /> : <p role="status">正在读取逐日依据…</p>}
    </article>
  )
}

function Timeline({ hub, batch: b, row: r }: { hub: Hub; batch: Batch; row: TrackRow }) {
  const review = hub.route.section === 'review'
  const [reason, setReason] = React.useState('')
  const [stop, setStop] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const latest = hub.date === hub.catalog.latest
  async function action(op: 'template' | 'stopTrack') {
    setBusy(true)
    setError('')
    try {
      if (op === 'template') {
        const template = await query<PlanDraft>('trackTemplate', { batchId: b.batchId })
        hub.go({ section: 'plans', edit: 'new', template, securityId: r.securityId })
        return
      }
      await commit(op, {
        batchId: b.batchId,
        securityId: r.securityId,
        expectedDate: r.current.date,
        expectedStatus: r.current.status,
        reason,
      })
      setStop(false)
      hub.reload()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }
  const rule = sourceRule(hub.catalog, b.binding)
  const current = r.current
  return (
    <div className="ih-round-body">
      <header className="ih-head">
        <h3>
          {b.goal}{' '}
          <span className="ih-tag" data-status={current.status}>
            {states[current.status]}
          </span>
        </h3>
        <small>
          {b.start} 发起 · {b.automatic ? '自动' : '手动'} · {b.source}
          {b.planName && ' · ' + b.planName + ' v' + b.planVersion}
        </small>
      </header>
      <div className="ih-phase">
        {review && (
          <details>
            <summary>原发起记录与首次结局</summary>
            <p>
              批次 {b.batchId} · {b.start} · {b.securityIds.length} 只
            </p>
            {b.evaluationId && <p>原发布 {b.evaluationId}</p>}
            {b.adjust && (
              <p>
                发起时临时值　
                {Object.entries(b.adjust)
                  .map(([k, v]) => (rule?.fields[k]?.label ?? k) + ' ' + v)
                  .join(' · ')}
              </p>
            )}
            <p>
              {active(current.status)
                ? '截至观察日尚未结束'
                : '首次结局 · ' + current.date + ' · ' + states[current.status] + ' · ' + current.reason}
            </p>
          </details>
        )}
        <div className="ih-head">
          <b>
            第 {current.stage + 1} 段 · {current.stageName}
          </b>
          <small>
            {current.entered} 进入 ·{' '}
            {active(current.status) ? '剩 ' + current.remaining + ' 个交易日' : current.reason}
          </small>
        </div>
        {current.lock && (
          <p>
            固定参照 {current.lock.date} · <b>{showValue(current.lock)}</b>
          </p>
        )}
        {current.calendarGap && <p>{current.reason}</p>}
        {active(current.status) && current.status !== 'gap' && current.date < hub.date && (
          <p>已核对至 {current.date}，后续交易日待推进。</p>
        )}
        <details>
          <summary>本轮条件与参数</summary>
          {b.stages.map((s, i) => (
            <p key={i}>
              第 {i + 1} 段 · {stageLabel(hub.catalog, b.binding, s)}
            </p>
          ))}
          {rule && <Parameters rule={rule} params={b.binding.params} />}
        </details>
      </div>
      <div className="ih-actions ih-round-actions">
        {!review && (
          <>
            <button disabled={busy} onClick={() => void action('template')}>
              <HubIcon name="plans" />
              保存为研究方案
            </button>
            <TodaySettings hub={hub} batchId={b.batchId} />
            {latest && active(current.status) && (
              <button disabled={busy} onClick={() => setStop(!stop)}>
                主动结束
              </button>
            )}
          </>
        )}
        <HubReference
          label={b.goal + ' · ' + r.name + ' · ' + hub.date}
          object={{
            kind: 'track',
            id: r.batchId,
            targetDate: hub.date,
            securityIds: [r.securityId],
            conditions: hub.route.filter,
          }}
        />
      </div>
      {!review && stop && (
        <div className="ih-summary">
          <b>只结束 {r.name} 的这轮跟踪。其他成员和方案扫描继续运行。</b>
          <input
            aria-label="结束原因"
            placeholder="填写结束原因"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <div className="ih-actions">
            <button onClick={() => setStop(false)}>取消</button>
            <button disabled={busy || !reason.trim()} onClick={() => void action('stopTrack')}>
              确认结束
            </button>
          </div>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="ih-head ih-subhead">
        <h3>
          <HubIcon name="tracking" />
          逐日依据
        </h3>
        <small>
          截至 {hub.date} · {r.timeline.length} 条
        </small>
      </div>
      <div className="ih-history-steps">
        {[...r.timeline].reverse().map((s, i) => (
          <StepView key={s.date} s={s} latest={!i} />
        ))}
      </div>
      <div className="ih-actions ih-round-links">
        {b.planId && (b.evaluationId || (!review && !b.adjust)) && (
          <button
            onClick={() =>
              hub.go(
                {
                  section: 'board',
                  planId: b.planId,
                  securityId: r.securityId,
                  evaluationId: b.evaluationId,
                  version: b.evaluationId ? undefined : b.planVersion,
                  slice: 'scope',
                },
                b.start,
              )
            }
          >
            原方案名单
            <HubIcon name="next" size={14} />
          </button>
        )}
        {rule && (
          <button
            onClick={() =>
              hub.go({
                section: 'rules',
                detail: rule.id,
                version: rule.version,
                securityId: r.securityId,
                basis: {
                  name: b.goal,
                  params: b.binding.params,
                  scope: { kind: 'fixed', selectedAt: b.start, source: b.source, securityIds: b.securityIds },
                },
              })
            }
          >
            {rule.name} v{rule.version}
            <HubIcon name="next" size={14} />
          </button>
        )}
        {!review && (
          <>
            <button onClick={() => hub.go({ section: 'tracking', batchId: b.batchId })}>
              同批 {b.securityIds.length} 只
            </button>
            <button
              onClick={() => hub.go({ section: 'review', batchId: b.batchId, securityId: r.securityId })}
            >
              复盘本批
            </button>
          </>
        )}
      </div>
    </div>
  )
}

function OutcomeBar({ counts }: { counts: Tracking['counts'] }) {
  const segments = Object.entries(states)
    .map(([key, name]) => ({ key, name, value: counts[key as Step['status']] ?? 0 }))
    .filter((s) => s.value > 0)
  if (!segments.length) return null
  return (
    <div
      className="ih-bar"
      role="img"
      aria-label={segments.map((s) => s.name + ' ' + s.value + ' 轮').join('，')}
    >
      {segments.map(({ key, value }) => (
        <i key={key} data-status={key} style={{ flexGrow: value }} />
      ))}
    </div>
  )
}

function ReviewBatches({
  hub,
  rows,
  batches,
  filters,
  empty,
  setPage,
}: {
  hub: Hub
  rows: TrackRow[]
  batches: Tracking['batches']
  filters: React.ReactNode
  empty: React.ReactNode
  setPage: (page: number) => void
}) {
  const { route } = hub
  const status = route.filter?.status as Step['status'] | undefined
  const byBatch = new Map<string, { batch: Batch; total: number; counts: Tracking['counts'] }>()
  for (const { batchId, current } of rows) {
    let group = byBatch.get(batchId)
    if (!group) {
      group = { batch: batches[batchId]!, total: 0, counts: {} }
      byBatch.set(batchId, group)
    }
    group.total++
    group.counts[current.status] = (group.counts[current.status] ?? 0) + 1
  }
  // 状态筛选保留批次原有比例，点进批次时带上所选状态。
  const groups = Array.from(byBatch.values())
    .filter((g) => !status || g.counts[status])
    .sort((a, b) => b.batch.start.localeCompare(a.batch.start))
  const size = 8
  const page = Math.min(route.page ?? 0, Math.max(0, Math.ceil(groups.length / size) - 1))
  function open(batchId: string, status = '') {
    hub.go({ section: 'review', batchId, filter: { ...route.filter, status } })
  }
  return (
    <section className="ih-list ih-batches">
      <header className="ih-watch-tools">
        <div>
          <h3>
            发起批次 <small>{groups.length} 批</small>
          </h3>
          <p>
            {status
              ? '仅展示含「' + states[status] + '」的批次，保留同批其他结局。'
              : '同一只证券在不同批次分别计数。'}
          </p>
        </div>
        {filters}
      </header>
      {groups.slice(size * page, size * (page + 1)).map(({ batch: b, total, counts }) => (
        <article className="ih-batch" key={b.batchId}>
          <div className="ih-head">
            <h3>
              {b.goal}{' '}
              <small>
                · {b.start} · {total}
                {total < b.securityIds.length ? ' / ' + b.securityIds.length : ''} 只
              </small>
            </h3>
            <button className="ih-link" onClick={() => open(b.batchId, status)}>
              <HubIcon name="open" size={14} />
              查看本轮
            </button>
          </div>
          <p>
            {b.automatic ? '自动' : '手动'}发起 · {b.planName ? b.planName + ' v' + b.planVersion : b.source}{' '}
            · {b.stages.map((s) => s.name + ' ' + s.days + ' 日').join(' → ')}
            {status && ' · 命中 ' + counts[status] + ' / ' + total + ' 轮'}
          </p>
          <OutcomeBar counts={counts} />
          <div className="ih-actions ih-status">
            {Object.entries(states).map(([key, name]) => {
              const n = counts[key as Step['status']]
              return n ? (
                <button
                  key={key}
                  data-status={key}
                  aria-label={name + ' ' + n + ' 轮'}
                  onClick={() => open(b.batchId, key)}
                >
                  {name} <b>{n}</b>
                </button>
              ) : null
            })}
          </div>
        </article>
      ))}
      {!groups.length && empty}
      <PageControls index={page} total={groups.length} pageSize={size} unit="批" go={setPage} />
    </section>
  )
}

export function TrackingWorkspace({ hub }: { hub: Hub }) {
  const { route } = hub
  const [data, setData] = React.useState<{ key: string; value: Tracking }>()
  const [problem, setProblem] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [more, setMore] = React.useState(false)
  const {
    status = '',
    search = '',
    stage = '',
    pid = route.detail === 'plan' ? (route.planId ?? '') : '',
    expiry = '',
    startedFrom = '',
    startedTo = '',
    source = '',
  } = route.filter ?? {}
  const page = route.page ?? 0
  const chosen =
    route.selectedId ??
    (!route.filter && !page && route.batchId && route.securityId
      ? route.batchId + '|' + route.securityId
      : undefined)
  function apply(filter: Record<string, string>) {
    hub.replace({ ...route, filter: { ...route.filter, ...filter }, page: 0, selectedId: undefined })
  }
  function setPage(page: number) {
    hub.replace({ ...route, page, selectedId: undefined })
  }
  const review = route.section === 'review'
  const request = JSON.stringify({
    targetDate: hub.date,
    batchId: route.batchId,
    securityId: route.batchId ? undefined : route.securityId,
    brief: true,
    focus: route.batchId ? route.securityId : undefined,
    ...(review ? { startedFrom, startedTo, source, planId: pid } : {}),
  })
  React.useEffect(() => {
    if (route.track || !hub.date) return
    let ignore = false
    setProblem('')
    query<Tracking>('tracking', JSON.parse(request))
      .then((t) => {
        if (!ignore) setData({ key: request, value: t })
      })
      .catch((e) => {
        if (!ignore) setProblem(messageOf(e))
      })
    return () => {
      ignore = true
    }
  }, [request, hub.refresh, route.track])
  if (route.track) return <Start key={JSON.stringify(route.track)} origin={route.track} hub={hub} />
  const result = data?.key === request ? data.value : undefined
  const batches = result?.batches ?? {}
  const all = result?.rows ?? []
  const keyword = search.trim().toLowerCase()
  const subset = all.filter((r) => {
    const b = batches[r.batchId]!
    return (
      (!stage || r.current.stageName === stage) &&
      (!pid || b.planId === pid) &&
      (!expiry || (active(r.current.status) && r.current.remaining <= +expiry)) &&
      (!keyword ||
        [r.securityId, r.name, b.source, b.goal, b.planName, b.start]
          .join(' ')
          .toLowerCase()
          .includes(keyword))
    )
  })
  // 状态标签只切换逐股列表。方案、阶段、期限和搜索改变复盘分母。
  const counts: Tracking['counts'] = {}
  for (const { current } of subset) counts[current.status] = (counts[current.status] ?? 0) + 1
  const visible = status ? subset.filter((r) => r.current.status === status) : subset
  const focused = visible.findIndex((r) => r.batchId + '|' + r.securityId === chosen)
  const n =
    focused >= 0 ? Math.floor(focused / 12) : Math.min(page, Math.max(0, Math.ceil(visible.length / 12) - 1))
  const group = visible.slice(n * 12, n * 12 + 12)
  const selected = group.find((r) => r.batchId + '|' + r.securityId === chosen) ?? group[0]
  const { confirmed, settled, rate } = reviewOutcomes(counts)
  async function advance() {
    setBusy(true)
    setProblem('')
    try {
      await commit('advanceTracks')
      hub.reload()
    } catch (e) {
      setProblem(messageOf(e))
    } finally {
      setBusy(false)
    }
  }
  const fields = [pid, stage, expiry].filter(Boolean).length
  const waiting = (counts.waiting ?? 0) + (counts.advanced ?? 0)
  const overview = review && !route.batchId && !route.securityId
  const filters = (
    <>
      <div className="ih-filters">
        <HubSearch
          label="证券、目标或发起日"
          placeholder="证券、目标或发起日"
          value={search}
          onChange={(search) => apply({ search })}
        />
        <div className="ih-track-filters">
          <button
            aria-label="筛选轮次"
            aria-expanded={more}
            aria-haspopup="dialog"
            aria-pressed={fields > 0}
            onClick={() => setMore(!more)}
          >
            <HubIcon name="filter" size={15} />
            筛选{fields ? ' ' + fields : ''}
          </button>
          {more && (
            <ToolbarPopup label="筛选轮次" onClose={() => setMore(false)}>
              <label>
                方案
                <select value={pid} onChange={(e) => apply({ pid: e.target.value })}>
                  <option value="">全部方案</option>
                  {hub.catalog.plans.map((p) => (
                    <option value={p.id} key={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                阶段
                <select value={stage} onChange={(e) => apply({ stage: e.target.value })}>
                  <option value="">全部阶段</option>
                  {Array.from(new Set(all.map((r) => r.current.stageName))).map((k) => (
                    <option key={k}>{k}</option>
                  ))}
                </select>
              </label>
              <label>
                剩余期限
                <select value={expiry} onChange={(e) => apply({ expiry: e.target.value })}>
                  <option value="">不限</option>
                  {[1, 2, 3, 5, 10].map((day) => (
                    <option key={day} value={day}>
                      {day} 个交易日内
                    </option>
                  ))}
                </select>
              </label>
              <div className="ih-head">
                <button onClick={() => apply({ pid: '', expiry: '', stage: '' })}>重置</button>
                <button className="ih-primary" onClick={() => setMore(false)}>
                  查看 {visible.length} 轮
                </button>
              </div>
            </ToolbarPopup>
          )}
        </div>
      </div>
      {fields > 0 && (
        <div className="ih-actions ih-chips">
          {!!pid && (
            <button onClick={() => apply({ pid: '' })}>
              {hub.catalog.plans.find((p) => p.id === pid)?.name}
              <HubIcon name="close" size={13} />
            </button>
          )}
          {!!stage && (
            <button onClick={() => apply({ stage: '' })}>
              {stage}
              <HubIcon name="close" size={13} />
            </button>
          )}
          {!!expiry && (
            <button onClick={() => apply({ expiry: '' })}>
              剩 {expiry} 日内
              <HubIcon name="close" size={13} />
            </button>
          )}
        </div>
      )}
    </>
  )
  const empty = (
    <div className="ih-no-results">
      <p>
        {all.length
          ? '没有符合筛选条件的轮次。'
          : review
            ? '此发起区间与观察日下没有对应的真实批次。'
            : '截至当日暂无跟踪。可从方案看板选择名单，或直接发起。'}
      </p>
      {!!all.length && (
        <button onClick={() => apply({ status: '', pid: '', expiry: '', stage: '', search: '' })}>
          清除筛选
        </button>
      )}
    </div>
  )
  return (
    <div className="ih-tracking" data-review={review || undefined}>
      <header className="ih-head ih-heading">
        <div>
          <p>
            {review && '观察至 '}
            {hub.date} · {subset.length} 轮 · {new Set(subset.map((r) => r.securityId)).size} 只证券 ·{' '}
            {new Set(subset.map((r) => r.batchId)).size} 批
          </p>
        </div>
        {review && !route.batchId && (
          <div className="ih-actions ih-review-range">
            <label>
              发起区间{' '}
              <input
                aria-label="发起起日"
                type="date"
                value={startedFrom}
                max={startedTo || hub.date}
                onChange={(e) => apply({ startedFrom: e.target.value })}
              />
            </label>
            <label>
              至{' '}
              <input
                aria-label="发起终日"
                type="date"
                value={startedTo}
                min={startedFrom}
                onChange={(e) => apply({ startedTo: e.target.value })}
              />
            </label>
            <select aria-label="发起来源" value={source} onChange={(e) => apply({ source: e.target.value })}>
              <option value="">全部来源</option>
              <option value="manual">手动发起</option>
              <option value="automatic">自动发起</option>
            </select>
            <button aria-label="全部发起日与来源" aria-description="清除发起区间和来源限制"
              disabled={!startedFrom && !startedTo && !source}
              onClick={() => apply({ startedFrom: '', startedTo: '', source: '' })}>
              重置
            </button>
          </div>
        )}
        <div className="ih-actions">
          <OriginLink hub={hub} />
          {(route.batchId || route.securityId) && !(review && hub.origin?.section === 'review') && (
            <button onClick={() => hub.go({ section: route.section })}>全部批次</button>
          )}
          {!review && (
            <>
              <button
                disabled={busy || hub.date !== hub.catalog.latest}
                onClick={() => void advance()}
                aria-label={busy ? '推进中…' : '推进至最新收盘'}
                aria-description={
                  hub.date === hub.catalog.latest ? '按收盘日逐日推进活动轮次' : '查看最新收盘时可推进跟踪'
                }
              >
                <HubIcon name="arrow" />
                <span>
                  {busy ? (
                    '推进中…'
                  ) : (
                    <>
                      推进<span>至最新收盘</span>
                    </>
                  )}
                </span>
              </button>
              <button
                className="ih-primary"
                onClick={() =>
                  hub.go({ section: 'tracking', track: { source: '手动发起', securityIds: [] } })
                }
              >
                <HubIcon name="plus" />
                发起跟踪
              </button>
            </>
          )}
        </div>
      </header>
      {problem && (
        <p role="alert">
          {problem} <button onClick={hub.reload}>重新读取</button>
        </p>
      )}
      {review && result && (
        <section className="ih-list ih-review">
          <div>
            <h3>
              已按条件结束 {settled} 轮 · 确认 {confirmed} 轮
            </h3>
            <p>
              确认率 <strong>{rate}</strong> · 按确认、失效和到期合计
            </p>
          </div>
          <div>
            {!overview && <OutcomeBar counts={counts} />}
            <small>
              继续跟踪 {waiting} 轮 · 证据不足 {counts.gap ?? 0} 轮 · 主动结束 {counts.stopped ?? 0} 轮
            </small>
          </div>
        </section>
      )}
      <div className="ih-counts ih-figures ih-status">
        <button aria-pressed={!status} onClick={() => apply({ status: '' })}>
          全部 <b>{subset.length}</b>
        </button>
        {Object.entries(states).map(([key, name]) => (
          <button
            key={key}
            data-status={key}
            data-empty={!counts[key as Step['status']]}
            aria-pressed={status === key}
            onClick={() => apply({ status: key === status ? '' : key })}
          >
            {name} <b>{counts[key as Step['status']] ?? 0}</b>
          </button>
        ))}
      </div>
      {!result && !problem && <p role="status">{hub.date ? '正在核对跟踪…' : '暂无已收盘行情。'}</p>}
      {result && overview && (
        <ReviewBatches
          hub={hub}
          rows={subset}
          batches={batches}
          filters={filters}
          empty={empty}
          setPage={setPage}
        />
      )}
      {result && !overview && (
        <div className="ih-focus">
          <section className="ih-list ih-watch">
            <header className="ih-watch-tools">
              <div className="ih-head">
                <h3>
                  逐股进度 <small>{visible.length} 轮</small>
                </h3>
                {route.batchId && batches[route.batchId] && (
                  <small>
                    {batches[route.batchId]!.start} · {batches[route.batchId]!.goal}
                  </small>
                )}
              </div>
              {filters}
            </header>
            <SampleList
              label="逐股进度"
              selected={selected && selected.batchId + '|' + selected.securityId}
              index={n}
              total={visible.length}
              pageSize={12}
              unit="轮"
              pick={(i) => {
                const r = visible[i]!
                hub.replace({
                  ...route,
                  selectedId: r.batchId + '|' + r.securityId,
                  page: Math.floor(i / 12),
                })
              }}
            >
              {group.map((r) => {
                const id = r.batchId + '|' + r.securityId,
                  b = batches[r.batchId]!
                const state = r.current
                return (
                  <button
                    key={id}
                    className="ih-sample ih-stock-row ih-round-row"
                    aria-pressed={selected === r}
                    onClick={() => hub.replace({ ...route, selectedId: id, page: n })}
                  >
                    <span className="ih-stock-name">
                      <b>{r.name}</b>
                      <small>{r.securityId}</small>
                    </span>
                    <span className="ih-track-goal">
                      <b>{b.goal}</b>
                      <small>
                        {b.start.slice(5).replace('-', '/')} · {state.stageName}
                      </small>
                    </span>
                    <span className="ih-stage-status">
                      <small className="ih-tag" data-status={state.status}>
                        {states[state.status]}
                      </small>
                      <small>
                        {active(state.status)
                          ? '剩 ' + state.remaining + ' 日'
                          : state.date.slice(5).replace('-', '/')}
                      </small>
                    </span>
                    <HubIcon name="next" size={14} />
                  </button>
                )
              })}
              {!visible.length && empty}
            </SampleList>
          </section>
          {selected ? (
            <Round
              key={selected.batchId + selected.securityId + hub.date}
              row={selected}
              batch={batches[selected.batchId]!}
              hub={hub}
            />
          ) : (
            <div className="ih-card ih-details ih-no-results">
              <h3>查看每轮依据</h3>
              <p>选择一只证券可核对固定参照、阶段进度和逐日变化。</p>
              <button onClick={() => hub.go({ section: 'board' })}>
                查看方案看板
                <HubIcon name="next" size={14} />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
