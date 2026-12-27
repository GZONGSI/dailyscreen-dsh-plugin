import * as React from 'react'
import { HubIcon } from './hub-icons.tsx'
import { LibraryLinks } from './hub-navigation.tsx'
import { ToolbarPopup } from './toolbar-popup.tsx'
import {
  LibrarySearch,
  LibraryFilter,
  NameSort,
  EmptyList,
  byName,
  openPlan,
  openStudy,
} from './studio-library.tsx'
import { matchesSearch } from './studio-catalog.ts'
import { HubReference } from './hub-reference.tsx'
import { Differences, ParameterFields, Parameters, ScopeFields } from './hub-fields.tsx'
import { forDerivation, forTemplate, PlanInspection, StudioEditor } from './studio-workspace.tsx'
import { blank, type Source } from './studio-model.ts'
import { PlanEvents } from './today-workspace.tsx'
import { PlanStages } from './tracking-stages.tsx'
import { sourceRule, stageLabel, triggerLabel } from './tracking-model.ts'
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
  type RuleInfo,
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
    <div className="ih-actions ih-plan-actions">
      <label aria-description={preference.favorite ? '从常用方案移除' : '加入常用方案'}>
        <input
          type="checkbox"
          disabled={busy}
          checked={preference.favorite}
          onChange={() => void save('preferences', { id: plan.id, favorite: !preference.favorite })}
        />
        <span>常用显示</span>
      </label>
      <label
        aria-description={
          preference.events.includes('changed') ? '取消在今日关注显示本方案信号' : '在今日关注显示本方案信号'
        }
      >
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
        <span>关注信号</span>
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
              {preview.targetDate} · 范围 {preview.subjects} · 符合 {preview.matched} · 信号 {preview.changed}{' '}
              · 未知 {preview.unknown}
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
  const receipt = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    if (preview || error) receipt.current?.scrollIntoView({ block: 'nearest' })
  }, [preview, error])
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
          <article className="ih-plan-form">
            <header className="ih-head ih-heading">
              <div>
                <h2>{draft.id ? '编辑方案' : hub.route.edit === 'derive' ? '派生方案' : '新建研究方案'}</h2>
                <p>先按 {hub.date || '最近收盘'} 试算，确认后保存。参数只用于本方案。</p>
              </div>
              <button disabled={busy} onClick={hub.back}>
                放弃编辑
              </button>
            </header>
            <fieldset disabled={busy}>
              <section className="ih-card">
                <h3>
                  <HubIcon name="rules" />
                  筛选规则
                </h3>
                <div className="ih-fields">
                  <label>
                    方案名称
                    <input
                      aria-label="方案名称"
                      placeholder="为这份方案命名"
                      autoFocus
                      value={draft.name}
                      maxLength={48}
                      onChange={(e) => patch({ name: e.target.value })}
                    />
                  </label>
                  <label>
                    引用规则与版本
                    <select
                      aria-label="引用规则与版本"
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
                  <button onClick={() => setChild({ definition: blank('rule'), version: 0 })}>
                    <HubIcon name="plus" size={14} />
                    新建规则
                  </button>
                  {rule.definition?.kind && (
                    <button onClick={() => setChild(forDerivation(rule, draft.params))}>派生当前规则</button>
                  )}
                  {catalog.templates.map((d) => (
                    <button key={d.id} onClick={() => setChild(forTemplate(d))}>
                      从{d.name}新建
                    </button>
                  ))}
                </div>
                <p className="ih-rule-description">{rule.formula}</p>
                <ParameterFields rule={rule} params={draft.params} change={(params) => patch({ params })} />
              </section>
              <section className="ih-card">
                <h3>
                  <HubIcon name="calendar" />
                  对象与运行安排
                </h3>
                <ScopeFields
                  scope={draft.scope}
                  catalog={catalog}
                  day={hub.date}
                  change={(scope) => patch({ scope })}
                />
                <div className="ih-fields ih-schedule">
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
                    <input
                      type="date"
                      value={draft.end ?? ''}
                      onChange={(e) => patch({ end: e.target.value })}
                    />
                  </label>
                </div>
                <small>日期留空表示不限。导入股票的跟踪期限由投研中枢设置统一管理。</small>
                <label className="ih-enable">
                  <input
                    type="checkbox"
                    checked={draft.enabled}
                    onChange={(e) => patch({ enabled: e.target.checked })}
                  />
                  启用此方案
                  <small>
                    {draft.enabled
                      ? draft.schedule === 'manual'
                        ? '保存后可手动运行'
                        : '保存后重评最近收盘'
                      : '仅保存，暂不运行'}
                  </small>
                </label>
              </section>
              <div className="ih-card ih-plan-stages">
                <PlanStages catalog={catalog} draft={draft} patch={patch} />
              </div>
            </fieldset>
            <div className="ih-stack" ref={receipt}>
              {preview && (
                <section className="ih-summary" aria-live="polite">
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
                  {preview.diff && (
                    <Differences
                      diff={preview.diff}
                      name={(id) => preview.names?.[id]}
                      open={hub.openStock}
                    />
                  )}
                </section>
              )}
              {error && <p role="alert">{error}</p>}
              <div className="ih-actions ih-plan-submit">
                <small>
                  {!draft.name.trim()
                    ? '填写方案名称后可试算。'
                    : preview
                      ? '请核对保存范围和试算结果。'
                      : scopeName(draft.scope, catalog.groups) + ' · ' + rule.name + ' v' + draft.ruleVersion}
                </small>
                <button
                  className="ih-primary"
                  disabled={!draft.name.trim() || busy}
                  onClick={() => void submit()}
                >
                  {busy ? '处理中…' : preview ? '确认保存方案' : '试算并核对'}
                </button>
                {preview && <button onClick={() => setPreview(undefined)}>继续编辑</button>}
              </div>
            </div>
          </article>
        )}
      </div>
    </div>
  )
}

export function PlanLibrary({ hub }: { hub: Hub }) {
  const { catalog, route, plan } = hub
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
      <div className="ih-library">
        <LibraryLinks hub={hub} />
        <div className="ih-plan-layout">
          <article className="ih-card ih-plan-detail">
            <header className="ih-head ih-heading">
              <div>
                <small>方案详情 · 只读</small>
                <h2>{current.name}</h2>
              </div>
              <div className="ih-actions">
                <HubReference
                  label={current.name + ' · v' + current.version}
                  object={{ kind: 'plan', id: current.id, version: current.version }}
                />
                <button onClick={() => hub.go({ section: 'board', planId: current.id })}>
                  <HubIcon name="board" />
                  查看看板
                </button>
                <button onClick={() => hub.go({ section: 'plans', planId: current.id, edit: 'edit' })}>
                  编辑方案
                </button>
                <button onClick={() => hub.go({ section: 'plans', planId: current.id, edit: 'derive' })}>
                  派生方案
                </button>
              </div>
            </header>
            <p>
              {planSummary(catalog, current)} · {current.enabled ? '已启用' : '未启用'} ·{' '}
              {current.start || '不限起日'} 至 {current.end || '不限结束日'}
            </p>
            {current.scope.securityIds && (
              <details>
                <summary>选取时的成员</summary>
                {current.scope.securityIds.join('、')}
              </details>
            )}
            <h3>判定依据</h3>
            <div className="ih-actions ih-plan-basis">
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
                    {s.ruleId && sourceRule(catalog, s) && (
                      <button
                        className="ih-inline-link"
                        onClick={() =>
                          hub.go({
                            section: 'rules',
                            detail: s.ruleId,
                            version: s.ruleVersion,
                            securityId: route.securityId,
                            basis: {
                              name: current.name + ' · ' + s.name,
                              params: s.params ?? current.params,
                              scope: current.scope,
                            },
                          })
                        }
                      >
                        查看阶段规则
                        <HubIcon name="next" size={14} />
                      </button>
                    )}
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
          <PlanInspection key={current.id + ':' + current.version} hub={hub} rule={rule} plan={current} />
        </div>
      </div>
    )
  }
  return <PlanDirectory hub={hub} />
}

function PlanMenu({ hub, p }: { hub: Hub; p: Plan }) {
  const [open, setOpen] = React.useState(false)
  return (
    <div className="ih-plan-menu">
      <button
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={p.name + '的更多操作'}
        onClick={() => setOpen(!open)}
      >
        <HubIcon name="more" />
      </button>
      {open && (
        <ToolbarPopup label={p.name + '的更多操作'} onClose={() => setOpen(false)}>
          <h3>{p.name}</h3>
          <div className="ih-actions">
            <button onClick={() => hub.go({ section: 'board', planId: p.id })}>查看看板</button>
            <button onClick={() => hub.go({ section: 'plans', planId: p.id, edit: 'edit' })}>编辑方案</button>
            <button onClick={() => hub.go({ section: 'plans', planId: p.id, edit: 'derive' })}>
              派生方案
            </button>
          </div>
          <PlanControls hub={hub} plan={p} />
        </ToolbarPopup>
      )}
    </div>
  )
}

function PlanDirectory({ hub }: { hub: Hub }) {
  const { catalog, route } = hub
  const { search = '', tab = 'all' } = route
  const { scope, schedule } = route.filter ?? {}
  const latest = React.useMemo(() => {
    const heads = new Map<string, RuleInfo>()
    for (const rule of catalog.rules)
      if ((heads.get(rule.id)?.version ?? -1) < rule.version) heads.set(rule.id, rule)
    return heads
  }, [catalog])
  const matched = catalog.plans.filter(
    (p) =>
      (!scope || p.scope.kind === scope) &&
      (!schedule || p.schedule === schedule) &&
      matchesSearch(search, [p.name, planSummary(catalog, p), p.goal]),
  )
  const filters = [
    ['all', '全部', matched],
    ['enabled', '已启用', matched.filter((p) => p.enabled)],
    ['off', '未启用', matched.filter((p) => !p.enabled)],
    ['track', '含跟踪', matched.filter((p) => p.stages?.length)],
  ] as const
  const visible = byName(filters.find(([id]) => id === tab)?.[2] ?? matched, route.order)
  return (
    <div className="ih-library">
      <LibrarySearch hub={hub}>
        <LibraryFilter
          hub={hub}
          name="scope"
          label="范围"
          items={[
            ['pool', '有效候选与观察组'],
            ['group', '观察组'],
            ['state', '归类状态'],
            ['fixed', '固定名单'],
          ]}
        />
        <LibraryFilter
          hub={hub}
          name="schedule"
          label="方式"
          items={[
            ['close', '每日收盘'],
            ['manual', '手动运行'],
          ]}
        />
        <button className="ih-primary" onClick={() => hub.go({ section: 'plans', edit: 'new' })}>
          <HubIcon name="plus" />
          新建研究方案
        </button>
      </LibrarySearch>
      <div className="ih-list ih-catalog">
        <div className="ih-catalog-tabs">
          {filters.map(([key, label, ps]) => (
            <button key={key} aria-pressed={tab === key} onClick={() => hub.replace({ ...route, tab: key })}>
              {label} <span>{ps.length}</span>
            </button>
          ))}
        </div>
        <div className="ih-catalog-row ih-plans-row ih-catalog-labels">
          <NameSort hub={hub} title="方案" />
          <span>引用规则</span>
          <span>研究范围</span>
          <span>运行方式</span>
          <span>状态</span>
          <span>操作</span>
        </div>
        {visible.map((p) => {
          const rule = ruleFor(catalog, p),
            head = latest.get(p.ruleId)
          const freq = p.schedule === 'manual' ? '手动运行' : '每日收盘'
          return (
            <article key={p.id} className="ih-catalog-row ih-plans-row">
              <div className="ih-catalog-name">
                <HubIcon
                  name={
                    p.stages?.length
                      ? 'tracking'
                      : p.ruleId === 'volumeMove'
                        ? 'daily'
                        : p.ruleId === 'steadyRise'
                          ? 'trend'
                          : 'chart'
                  }
                  size={18}
                />
                <div>
                  <button onClick={() => openPlan(hub, p)}>{p.name}</button>
                  <p>
                    v{p.version}
                    {!!p.stages?.length && ' · ' + p.stages.length + ' 段跟踪'}
                  </p>
                </div>
              </div>
              <div>
                {rule ? (
                  <button
                    className="ih-inline-link"
                    onClick={() =>
                      hub.go({
                        section: 'rules',
                        detail: rule.id,
                        version: p.ruleVersion,
                        planId: p.id,
                        basis: { name: p.name, params: p.params, scope: p.scope },
                      })
                    }
                  >
                    {rule.name} v{p.ruleVersion}
                    <HubIcon name="next" size={13} />
                  </button>
                ) : (
                  <small>规则版本不可用</small>
                )}
                {head && head.version > p.ruleVersion && (
                  <button className="ih-inline-link ih-older" onClick={() => openStudy(hub, 'rules', head)}>
                    查看新版 v{head.version}
                  </button>
                )}
              </div>
              <span>
                {scopeName(p.scope, catalog.groups)}
                <span className="ih-inline-freq"> · {freq}</span>
              </span>
              <span className="ih-freq">{freq}</span>
              <small className="ih-run" data-on={p.enabled}>
                {p.enabled ? '已启用' : '未启用'}
              </small>
              <div className="ih-row-actions">
                <button className="ih-inline-link" onClick={() => openPlan(hub, p)}>
                  试算
                </button>
                <PlanMenu hub={hub} p={p} />
              </div>
            </article>
          )
        })}
        {!visible.length && <EmptyList hub={hub} />}
      </div>
    </div>
  )
}
