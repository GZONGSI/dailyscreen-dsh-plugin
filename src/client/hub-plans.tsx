import * as React from 'react'
import { HubReference } from './hub-reference.tsx'
import { Differences, ParameterFields, Parameters, ScopeFields } from './hub-fields.tsx'
import { forDerivation, forTemplate, StudioEditor } from './studio-workspace.tsx'
import { blank, type Source } from './studio-model.ts'
import { PlanEvents } from './today-workspace.tsx'
import { PlanStages } from './tracking-stages.tsx'
import { stageLabel, triggerLabel } from './tracking-model.ts'
import { messageOf } from './error.ts'
import {
  commit,
  derived,
  planSummary,
  query,
  ruleFor,
  scopeName,
  type Hub,
  type Plan,
  type PlanDraft,
  type Preview,
} from './hub-model.ts'

export function PlanControls({ hub, plan }: { hub: Hub; plan: Plan }) {
  const [note, setNote] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [trial, setTrial] = React.useState<Preview>()
  const preview = trial?.before?.id === plan.id && trial?.before?.version === plan.version ? trial : undefined
  const preference = hub.catalog.preferences[plan.id] ?? { favorite: true, events: ['changed'] }
  async function save(op: string, data: object) {
    setBusy(true)
    try {
      setNote('')
      if (op === 'savePlan' && !preview) {
        setTrial(await query<Preview>('previewPlan', data))
        return
      }
      await commit(op, op === 'savePlan' ? { ...data, snapshot: preview!.snapshot } : data)
      setTrial(undefined)
      hub.reload()
    } catch (e) {
      setTrial(undefined)
      setNote(messageOf(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="ih-actions">
      <label>
        <input
          type="checkbox"
          disabled={busy}
          checked={preference.favorite}
          onChange={() => void save('preferences', { id: plan.id, favorite: !preference.favorite })}
        />
        常用显示
      </label>
      <label>
        <input
          type="checkbox"
          disabled={busy}
          checked={preference.events.includes('changed')}
          onChange={() =>
            void save('preferences', {
              id: plan.id,
              events: preference.events.includes('changed')
                ? preference.events.filter((k) => k !== 'changed')
                : [...preference.events, 'changed'],
            })
          }
        />
        关注信号
      </label>
      {!preview ? (
        <button
          disabled={busy}
          onClick={() => void save('savePlan', { plan: { ...plan, enabled: !plan.enabled } })}
        >
          {plan.enabled ? '暂停' : '启用'}
        </button>
      ) : (
        <div className="ih-summary" role="alertdialog" aria-label="核对方案启停">
          <b>
            {plan.name} ·{' '}
            {plan.enabled
              ? '暂停新扫描和自动发起'
              : plan.schedule === 'manual'
                ? '启用后由你手动运行'
                : '启用并重评最新收盘'}
          </b>
          {preview.targetDate && (
            <p>
              {preview.targetDate} · 范围 {preview.subjects} · 符合 {preview.matched} · 信号 {preview.changed} ·
              未知 {preview.unknown}
            </p>
          )}
          <p>{preview.activeRounds} 轮活动跟踪按原条件继续，历史记录保留。</p>
          <div className="ih-actions">
            <button disabled={busy} onClick={() => setTrial(undefined)}>
              取消
            </button>
            <button
              disabled={busy}
              className="ih-primary"
              onClick={() => void save('savePlan', { plan: { ...plan, enabled: !plan.enabled } })}
            >
              确认{plan.enabled ? '暂停' : '启用'}
            </button>
          </div>
        </div>
      )}
      {note && <span role="alert">{note}</span>}
    </div>
  )
}

function PlanEditor({ hub, initial }: { hub: Hub; initial: PlanDraft }) {
  const { catalog } = hub
  const [draft, setDraft] = React.useState(initial)
  const [child, setChild] = React.useState<Source>()
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [preview, setPreview] = React.useState<Preview>()
  const rule = ruleFor(catalog, draft)
  function patch(value: Partial<PlanDraft>) {
    setDraft({ ...draft, ...value })
    setPreview(undefined)
    setError('')
    hub.guard(true)
  }
  async function submit() {
    setBusy(true)
    setError('')
    try {
      const input = { plan: draft, targetDate: hub.date }
      if (!preview) {
        setPreview(await query<Preview>('previewPlan', input))
        return
      }
      const result = await commit<{ plan: Plan }>('savePlan', { ...input, snapshot: preview.snapshot })
      hub.guard(false)
      hub.reload()
      hub.replace({ section: 'plans', planId: result.plan.id, detail: result.plan.id })
    } catch (e) {
      setPreview(undefined)
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div>
      {child && (
        <StudioEditor
          inside
          hub={hub}
          source={child}
          scope={draft.scope}
          cancel={() => {
            setChild(undefined)
            hub.guard(JSON.stringify(draft) !== JSON.stringify(initial))
          }}
          saved={(d, r) => {
            setChild(undefined)
            patch({
              ruleId: r.id,
              ruleVersion: r.version,
              params: Object.fromEntries(Object.entries(d.params).map(([k, f]) => [k, f.default])),
            })
          }}
        />
      )}
      <div hidden={!!child}>
        {!rule ? (
          <p role="status">正在读取规则版本…</p>
        ) : (
          <article className="ih-card">
            <header className="ih-head">
              <h2>{draft.id ? '编辑方案' : hub.route.edit === 'derive' ? '派生方案' : '新建研究方案'}</h2>
              <button onClick={hub.back}>放弃编辑</button>
            </header>
            <fieldset disabled={busy}>
              <div className="ih-fields">
                <label>
                  方案名称
                  <input
                    aria-label="方案名称"
                    autoFocus
                    value={draft.name}
                    maxLength={48}
                    onChange={(e) => patch({ name: e.target.value })}
                  />
                </label>
                <label>
                  引用规则与版本
                  <select
                    value={catalog.rules.indexOf(rule)}
                    onChange={(e) => {
                      const r = catalog.rules[+e.target.value]!
                      patch({ ruleId: r.id, ruleVersion: r.version, params: r.params })
                    }}
                  >
                    {catalog.rules.map((r, i) => (
                      <option value={i} key={i}>
                        {r.name} · v{r.version}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="ih-actions">
                <button onClick={() => setChild({ definition: blank('rule'), version: 0 })}>新建规则</button>
                {rule.definition?.kind && (
                  <button onClick={() => setChild(forDerivation(rule, draft.params))}>派生当前规则</button>
                )}
                {catalog.templates.map((d) => (
                  <button key={d.id} onClick={() => setChild(forTemplate(d))}>
                    从{d.name}新建
                  </button>
                ))}
              </div>
              <p>{rule.formula}</p>
              <ParameterFields rule={rule} params={draft.params} change={(params) => patch({ params })} />
              <h3>对象与运行安排</h3>
              <ScopeFields
                scope={draft.scope}
                catalog={catalog}
                day={hub.date}
                change={(scope) => patch({ scope })}
              />
              <div className="ih-fields">
                <label>
                  运行方式
                  <select
                    value={draft.schedule}
                    onChange={(e) => patch({ schedule: e.target.value as Plan['schedule'] })}
                  >
                    <option value="close">每日收盘</option>
                    <option value="manual">手动运行</option>
                  </select>
                </label>
                <label>
                  开始日期
                  <input
                    type="date"
                    value={draft.start ?? ''}
                    onChange={(e) => patch({ start: e.target.value })}
                  />
                </label>
                <label>
                  结束日期
                  <input type="date" value={draft.end ?? ''} onChange={(e) => patch({ end: e.target.value })} />
                </label>
              </div>
              <small>留空表示不限日期。导入股票跟踪期限在投研中枢设置中统一管理。</small>
              <PlanStages catalog={catalog} draft={draft} patch={patch} />
              <label>
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(e) => patch({ enabled: e.target.checked })}
                />
                启用此方案
              </label>
            </fieldset>
            {preview && (
              <section className="ih-summary">
                <strong>
                  核对方案 · {draft.name} · v{preview.after.version}
                </strong>
                <p>
                  {scopeName(draft.scope, catalog.groups)} ·{' '}
                  {draft.enabled
                    ? draft.schedule === 'manual'
                      ? '仅手动运行'
                      : '启用并重评最新日'
                    : '保存后不运行'}
                  。其他方案不变。
                </p>
                {preview.subjects != null ? (
                  <p>
                    {preview.targetDate} 试算 · 范围 {preview.subjects} · 符合 {preview.matched} · 信号{' '}
                    {preview.changed} · 未知 {preview.unknown}
                  </p>
                ) : (
                  <p>暂无已收盘行情，保存后可再试算。</p>
                )}
                {!!preview.activeRounds && <p>{preview.activeRounds} 轮活动跟踪仍按发起时的条件推进。</p>}
                {preview.diff && <Differences diff={preview.diff} open={hub.openStock} />}
              </section>
            )}
            {error && <p role="alert">{error}</p>}
            <div className="ih-actions">
              <button className="ih-primary" disabled={!draft.name.trim() || busy} onClick={() => void submit()}>
                {busy ? '处理中…' : preview ? '确认保存方案' : '试算并核对'}
              </button>
              {preview && <button onClick={() => setPreview(undefined)}>继续编辑</button>}
            </div>
          </article>
        )}
      </div>
    </div>
  )
}

export function PlanLibrary({ hub }: { hub: Hub }) {
  const { catalog, route, plan } = hub
  const [search, setSearch] = React.useState('')
  if (route.edit) {
    const first = catalog.rules[0]!
    const initial =
      route.template ??
      (route.edit === 'new'
        ? {
            name: '',
            ruleId: first.id,
            ruleVersion: first.version,
            params: first.params,
            enabled: false,
            scope: { kind: 'pool' as const },
            schedule: 'close' as const,
          }
        : route.edit === 'derive'
          ? derived(plan)
          : plan)
    return <PlanEditor key={route.edit + (plan?.id ?? '')} hub={hub} initial={initial} />
  }
  if (route.detail) {
    const current = catalog.plans.find((p) => p.id === route.detail)
    if (!current) return <p role="status">正在读取方案…</p>
    const rule = ruleFor(catalog, current)
    if (!rule) return <p role="status">正在读取引用的规则…</p>
    return (
      <article className="ih-card">
        <header className="ih-head">
          <div>
            <small>方案详情 · 只读</small>
            <h2>{current.name}</h2>
          </div>
          <div className="ih-actions">
            <HubReference
              label={current.name + ' · v' + current.version}
              object={{ kind: 'plan', id: current.id, version: current.version }}
            />
            <button onClick={() => hub.go({ section: 'board', planId: current.id })}>查看看板</button>
            <button onClick={() => hub.go({ section: 'plans', planId: current.id, edit: 'edit' })}>
              编辑方案
            </button>
            <button onClick={() => hub.go({ section: 'plans', planId: current.id, edit: 'derive' })}>
              派生方案
            </button>
          </div>
        </header>
        <p>
          {planSummary(catalog, current)} · {current.enabled ? '已启用' : '未启用'} · {current.start || '不限起日'}{' '}
          至 {current.end || '不限结束日'}
        </p>
        {current.scope.securityIds && (
          <details>
            <summary>选取时的成员</summary>
            {current.scope.securityIds.join('、')}
          </details>
        )}
        <h3>判定依据</h3>
        <div className="ih-actions">
          <button
            onClick={() =>
              hub.go({
                section: 'rules',
                detail: rule.id,
                version: rule.version,
                securityId: route.securityId,
                basis: { name: current.name, params: current.params, scope: current.scope },
              })
            }
          >
            {rule.name} · v{rule.version}
          </button>
          <span>{rule.formula}</span>
        </div>
        <Parameters rule={rule} params={current.params} />
        {!!current.stages?.length && (
          <>
            <h3>持续跟踪 · {triggerLabel(current, rule)}</h3>
            {current.stages.map((s, i) => (
              <div key={i}>
                <b>
                  {i + 1} · {s.name}
                </b>
                <p>{stageLabel(catalog, current, s)}</p>
              </div>
            ))}
            <button onClick={() => hub.go({ section: 'tracking', planId: current.id, detail: 'plan' })}>
              查看跟踪进度
            </button>
          </>
        )}
        <h3>今日关注订阅</h3>
        <PlanEvents hub={hub} plan={current} />
        <PlanControls hub={hub} plan={current} />
      </article>
    )
  }
  const visible = catalog.plans.filter((p) =>
    (p.name + planSummary(catalog, p)).toLowerCase().includes(search.trim().toLowerCase()),
  )
  return (
    <>
      <header className="ih-head">
        <div>
          <h2>研究方案库</h2>
          <p>同一条规则可用于多个范围。保存后可先试算，再决定是否启用。</p>
        </div>
        <div className="ih-actions">
          <input
            type="search"
            placeholder="搜索方案或规则"
            aria-label="搜索方案或规则"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <button className="ih-primary" onClick={() => hub.go({ section: 'plans', edit: 'new' })}>
            新建研究方案
          </button>
        </div>
      </header>
      <div className="ih-list">
        {visible.map((p) => (
          <article key={p.id} className="ih-line">
            <div>
              <h3>
                {p.name}{' '}
                <small className="ih-tag" data-active={p.enabled}>
                  {p.enabled ? '已启用' : '未启用'}
                </small>
              </h3>
              <p>{planSummary(catalog, p)}</p>
            </div>
            <div className="ih-actions">
              <button onClick={() => hub.go({ section: 'board', planId: p.id })}>看板</button>
              <button onClick={() => hub.go({ section: 'plans', planId: p.id, detail: p.id })}>方案详情</button>
              <PlanControls hub={hub} plan={p} />
            </div>
          </article>
        ))}
        {!visible.length && <p>没有找到匹配的方案。</p>}
      </div>
    </>
  )
}
