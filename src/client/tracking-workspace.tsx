import * as React from 'react'
import { HubReference } from './hub-reference.tsx'
import { messageOf } from './error.ts'
import { commit, query, type Hub, type PlanDraft } from './hub-model.ts'
import { Parameters, ParameterFields } from './hub-fields.tsx'
import { RulePick, Stages } from './tracking-stages.tsx'
import {
  active,
  binding,
  initialTrack,
  ops,
  rolling,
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
    <article className="ih-card">
      <header className="ih-head">
        <div>
          <h2>发起跟踪</h2>
          <p>固定这次选中的 {d.securityIds.length} 只证券。起点和每日读数分别指定。</p>
        </div>
        <button onClick={hub.back}>取消</button>
      </header>
      <fieldset disabled={busy}>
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
            <select value={d.start} disabled={!!d.evaluationId} onChange={(e) => patch({ start: e.target.value })}>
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
                  securityIds: Array.from(
                    new Set(
                      e.target.value
                        .trim()
                        .toUpperCase()
                        .split(/[,，、\s]+/)
                        .filter(Boolean),
                    ),
                  ),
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
        <Stages catalog={hub.catalog} base={base} stages={d.stages} change={(stages) => patch({ stages })} />
        <label>
          <input type="checkbox" checked={d.subscribed} onChange={() => patch({ subscribed: !d.subscribed })} />
          跟踪变化纳入今日关注
        </label>
      </fieldset>
      {preview && (
        <section className="ih-summary">
          <h3>
            发起前核对 · {preview.batch.start} · {included.length} 只
          </h3>
          {d.stages.map((s, i) => (
            <p key={i}>
              {i + 1} · {s.name} · {stageLabel(hub.catalog, base, s)}
            </p>
          ))}
          <div className="ih-scroll">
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
                  {preview.names[o.securityId]} · {o.start} · {o.goal} · {o.stage} 第 {o.age} 天，剩 {o.remaining}{' '}
                  天
                </p>
              ))}
              <select aria-label="处理重叠成员" value={overlap} onChange={(e) => setOverlap(e.target.value)}>
                <option value="">请选择处理方式</option>
                <option value="skip">跳过重叠成员</option>
                <option value="separate">为重叠成员另开一轮</option>
              </select>
              {!included.length && <p role="alert">跳过已有轮次后没有需要发起的成员。</p>}
            </>
          )}
        </section>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="ih-actions">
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
  return (
    <div>
      <span>
        {title} · <b>{t.passed == null ? '未知' : t.passed ? '成立' : '否'}</b>{' '}
      </span>
      {numeric && (
        <span>
          {format(Number(t.actual))}
          {t.unit}，要求{ops[t.op!]} {t.value}
          {t.unit}
        </span>
      )}
      {numeric && t.distance != null && (
        <small>
          {' '}
          · 与门槛相差 {format(Math.abs(t.distance))}
          {t.unit}
        </small>
      )}
      {t.evidence?.start && (
        <small>
          {' '}
          · {t.evidence.start} 至 {t.evidence.end}
        </small>
      )}
      {t.reason && <p>{t.reason}</p>}
    </div>
  )
}

function StepView({ s }: { s: Step }) {
  return (
    <div className="ih-event" data-status={s.status}>
      <div className="ih-head">
        <b>
          {s.date} · {states[s.status]}
        </b>
        <span>
          {s.stageName} · 第 {s.age} 日 · 剩 {s.remaining} 日
        </span>
      </div>
      <p>
        {s.reason}
        {s.close != null ? ' · 当日收盘 ' + s.close + ' 元' : ''}
      </p>
      {s.lock && (
        <p>
          固定参照 {s.lock.date} · {showValue(s.lock)}{' '}
          {s.lock.start !== s.lock.end ? ' · 窗口 ' + s.lock.start + ' 至 ' + s.lock.end : ''}
        </p>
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
          <StepView s={s.prior} />
        </details>
      )}
    </div>
  )
}

function Timeline({ hub, batch: b, row: r }: { hub: Hub; batch: Batch; row: TrackRow }) {
  const [reason, setReason] = React.useState('')
  const [stop, setStop] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const latest = hub.date === hub.catalog.latest
  async function action(op: string, event?: string) {
    setBusy(true)
    setError('')
    try {
      if (op === 'template') {
        const template = await query<PlanDraft>('trackTemplate', { batchId: b.batchId })
        hub.go({ section: 'plans', edit: 'new', template, securityId: r.securityId })
        return
      }
      await commit(
        op,
        op === 'stopTrack'
          ? {
              batchId: b.batchId,
              securityId: r.securityId,
              expectedDate: r.current.date,
              expectedStatus: r.current.status,
              reason,
            }
          : {
              batchId: b.batchId,
              subscribed: event ? b.subscribed : !b.subscribed,
              ...(event
                ? {
                    events: b.events.some((k) => k === event)
                      ? b.events.filter((k) => k !== event)
                      : [...b.events, event],
                  }
                : {}),
            },
      )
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
    <article className="ih-card">
      <header className="ih-head">
        <div>
          <h2>
            {r.name} <small>{r.securityId}</small>
          </h2>
          <p>
            {b.goal} · 发起于 {b.start} · {b.source}
          </p>
        </div>
        <span className="ih-tag" data-active={active(current.status)}>
          {states[current.status]}
        </span>
      </header>
      <div className="ih-summary">
        <strong>
          第 {current.stage + 1} 段 · {current.stageName} · {current.entered} 进入
        </strong>
        <p>{stageLabel(hub.catalog, b.binding, b.stages[current.stage]!)}</p>
        {current.lock && (
          <p>
            固定参照 {current.lock.date} · {showValue(current.lock)}
          </p>
        )}
        {current.calendarGap && <p>{current.reason}</p>}
        {active(current.status) && current.status !== 'gap' && current.date < hub.date && (
          <p>已核对至 {current.date}，后续交易日待推进。</p>
        )}
      </div>
      <div className="ih-actions">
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
        <button onClick={() => hub.openStock(r.securityId)}>证券详情</button>
        {b.planId && (
          <button
            onClick={() =>
              hub.go(
                {
                  section: 'board',
                  planId: b.planId,
                  securityId: r.securityId,
                  evaluationId: b.evaluationId,
                  slice: 'scope',
                },
                b.start,
              )
            }
          >
            原方案名单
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
          </button>
        )}
        <button onClick={() => hub.go({ section: 'tracking', batchId: b.batchId })}>
          同批 {b.securityIds.length} 只
        </button>
      </div>
      {rule && <Parameters rule={rule} params={b.binding.params} />}
      <div className="ih-actions">
        <button disabled={busy} onClick={() => void action('template')}>
          保存为研究方案
        </button>
        <label>
          <input
            type="checkbox"
            checked={b.subscribed}
            disabled={busy}
            onChange={() => void action('followTrack')}
          />
          关注本批变化
        </label>
        {latest && active(current.status) && (
          <button disabled={busy} onClick={() => setStop(!stop)}>
            主动结束
          </button>
        )}
      </div>
      {b.subscribed && (
        <details className="ih-block">
          <summary>关注的变化 · {b.events.length} 项</summary>
          <div className="ih-actions">
            {Object.entries(states)
              .filter(([k]) => k !== 'waiting')
              .map(([k, label]) => (
                <label key={k}>
                  <input
                    type="checkbox"
                    checked={b.events.some((e) => e === k)}
                    disabled={busy}
                    onChange={() => void action('followTrack', k)}
                  />
                  {label}
                </label>
              ))}
          </div>
        </details>
      )}
      {stop && (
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
      <h3>逐日依据 · 截至 {hub.date}</h3>
      <div>
        {r.timeline.map((s) => (
          <StepView key={s.date} s={s} />
        ))}
      </div>
    </article>
  )
}

export function TrackingWorkspace({ hub }: { hub: Hub }) {
  const { route } = hub
  const [data, setData] = React.useState<Tracking>()
  const [problem, setProblem] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const {
    status = '',
    search = '',
    stage = '',
    pid = route.detail === 'plan' ? (route.planId ?? '') : '',
    expiry = '',
  } = route.filter ?? {}
  const page = route.page ?? 0
  const chosen = route.selectedId
  function apply(filter: Record<string, string>) {
    hub.replace({ ...route, filter: { ...route.filter, ...filter }, page: 0, selectedId: undefined })
  }
  function setPage(page: number) {
    hub.replace({ ...route, page, selectedId: undefined })
  }
  const review = route.section === 'review'
  React.useEffect(() => {
    if (route.track || !hub.date) return
    let ignore = false
    setProblem('')
    query<Tracking>('tracking', { targetDate: hub.date, batchId: route.batchId, securityId: route.securityId })
      .then((t) => {
        if (!ignore) setData(t)
      })
      .catch((e) => {
        if (!ignore) setProblem(messageOf(e))
      })
    return () => {
      ignore = true
    }
  }, [hub.date, hub.refresh, route.track, route.batchId, route.securityId])
  if (route.track) return <Start key={JSON.stringify(route.track)} origin={route.track} hub={hub} />
  const result = data?.targetDate === hub.date ? data : undefined
  const batches = result?.batches ?? {}
  const all = result?.rows ?? []
  const visible = all.filter((r) => {
    const b = batches[r.batchId]!
    return (
      (!status || r.current.status === status) &&
      (!stage || r.current.stageName === stage) &&
      (!pid || b.planId === pid) &&
      (!expiry || (active(r.current.status) && r.current.remaining <= +expiry)) &&
      [r.securityId, r.name, b.source, b.goal, b.planName, b.start]
        .join(' ')
        .toLowerCase()
        .includes(search.toLowerCase().trim())
    )
  })
  const n = Math.min(page, Math.max(0, Math.ceil(visible.length / 12) - 1))
  const group = visible.slice(n * 12, n * 12 + 12)
  const selected = group.find((r) => r.batchId + '|' + r.securityId === chosen) ?? group[0]
  const confirmed = result?.counts.confirmed ?? 0
  const settled = confirmed + (result?.counts.expired ?? 0) + (result?.counts.invalidated ?? 0)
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
  return (
    <div className="ih-stack">
      <header className="ih-head">
        <div>
          <h2>{review ? '跟踪复盘' : '持续跟踪'}</h2>
          <p>
            {hub.date} · {all.length} 轮 · {new Set(all.map((r) => r.securityId)).size} 只证券 ·{' '}
            {Object.keys(batches).length} 批
          </p>
        </div>
        <div className="ih-actions">
          {(route.batchId || route.securityId) && (
            <button onClick={() => hub.go({ section: route.section })}>全部批次</button>
          )}
          {!review && (
            <>
              <button disabled={busy || hub.date !== hub.catalog.latest} onClick={() => void advance()}>
                {busy ? '推进中…' : '推进至最新收盘'}
              </button>
              <button
                className="ih-primary"
                onClick={() => hub.go({ section: 'tracking', track: { source: '手动发起', securityIds: [] } })}
              >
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
      {review && (
        <section className="ih-summary">
          <b>
            已按条件结束 {settled} 轮 · 确认 {confirmed} 轮 · 确认率{' '}
            {settled ? ((100 * confirmed) / settled).toFixed(1) + '%' : '暂无分母'}
          </b>
          <p>
            分母包括确认、失效、到期。等待与已推进 {(result?.counts.waiting ?? 0) + (result?.counts.advanced ?? 0)}{' '}
            轮， 证据不足 {result?.counts.gap ?? 0} 轮，主动结束 {result?.counts.stopped ?? 0} 轮，分别列示。
          </p>
        </section>
      )}
      <div className="ih-figures">
        <button
          aria-pressed={!status}
          onClick={() => {
            apply({ status: '' })
          }}
        >
          全部<b>{all.length}</b>
        </button>
        {Object.entries(states).map(([key, name]) => (
          <button
            key={key}
            aria-pressed={status === key}
            onClick={() => {
              apply({ status: key })
            }}
          >
            {name}
            <b>{result?.counts[key as Step['status']] ?? 0}</b>
          </button>
        ))}
      </div>
      <div className="ih-fields">
        <label>
          证券、目标或发起日
          <input
            type="search"
            placeholder="名称、代码、批次来源"
            value={search}
            onChange={(e) => {
              apply({ search: e.target.value })
            }}
          />
        </label>
        <label>
          方案
          <select
            value={pid}
            onChange={(e) => {
              apply({ pid: e.target.value })
            }}
          >
            <option value="">全部方案</option>
            {hub.catalog.plans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          阶段
          <select
            value={stage}
            onChange={(e) => {
              apply({ stage: e.target.value })
            }}
          >
            <option value="">全部阶段</option>
            {Array.from(new Set(all.map((r) => r.current.stageName))).map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        <label>
          剩余期限
          <select
            value={expiry}
            onChange={(e) => {
              apply({ expiry: e.target.value })
            }}
          >
            <option value="">不限</option>
            {[1, 2, 3, 5, 10].map((day) => (
              <option key={day} value={day}>
                {day} 个交易日内
              </option>
            ))}
          </select>
        </label>
      </div>
      {!result && !problem && <p role="status">{hub.date ? '正在核对跟踪…' : '暂无已收盘行情。'}</p>}
      {result && !visible.length && (
        <p>{all.length ? '没有符合筛选条件的轮次。' : '截至当日暂无跟踪。可从方案看板选择名单，或直接发起。'}</p>
      )}
      {selected && (
        <div className="ih-split ih-timeline">
          <section className="ih-card">
            <h3>逐股进度 · {visible.length} 轮</h3>
            <div>
              {group.map((r) => {
                const id = r.batchId + '|' + r.securityId
                const b = batches[r.batchId]!
                return (
                  <button
                    className="ih-sample"
                    key={id}
                    aria-pressed={selected === r}
                    onClick={() => hub.replace({ ...route, selectedId: id })}
                  >
                    <span>
                      <b>{r.name}</b> {r.securityId}
                      <small>
                        {b.start} · {b.goal} · {r.current.stageName}
                      </small>
                    </span>
                    <span>
                      {states[r.current.status]}
                      <small>
                        {active(r.current.status) ? '剩 ' + r.current.remaining + ' 日' : r.current.date}
                      </small>
                    </span>
                  </button>
                )
              })}
            </div>
            {visible.length > 12 && (
              <div className="ih-actions">
                <button disabled={!n} onClick={() => setPage(n - 1)}>
                  上一页
                </button>
                <span>
                  {n + 1} / {Math.ceil(visible.length / 12)}
                </span>
                <button disabled={(n + 1) * 12 >= visible.length} onClick={() => setPage(n + 1)}>
                  下一页
                </button>
              </div>
            )}
          </section>
          <Timeline
            key={selected.batchId + selected.securityId + hub.date}
            row={selected}
            batch={batches[selected.batchId]!}
            hub={hub}
          />
        </div>
      )}
    </div>
  )
}
