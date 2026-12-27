import * as React from 'react'
import { HubIcon } from './hub-icons.tsx'
import { LibraryLinks } from './hub-navigation.tsx'
import { MetricDirectory, RuleDirectory, startRule, PlanLinks, openStudy } from './studio-library.tsx'
import { metricLinks, sourceLabel } from './studio-catalog.ts'
import { UpgradePanel } from './studio-upgrade.tsx'
import { messageOf } from './error.ts'
import {
  commit,
  query,
  scopeName,
  type Hub,
  type Params,
  type Plan,
  type Scope,
  type RuleInfo,
} from './hub-model.ts'
import { Parameters, ScopeFields } from './hub-fields.tsx'
import { Conditions, Outputs, ParameterEditor, Readings } from './studio-fields.tsx'
import { InspectorJump, MetricDetail, TrialView } from './studio-inspector.tsx'
import {
  blank,
  deriveStudy,
  freshId,
  inlineMetric,
  normalized,
  type Saved,
  type Source,
  type Study,
  type Trial,
} from './studio-model.ts'

const panels = { criteria: '入选条件', readings: '读数', parameters: '参数联动', outputs: '信号与展示' }
type Panel = keyof typeof panels

function StudyFields({
  d,
  hub,
  trial,
  change,
  addMetric,
}: {
  d: Study
  hub: Hub
  trial?: Trial
  change?: (patch: (draft: Study) => void) => void
  addMetric?: () => void
}) {
  const [local, setLocal] = React.useState<Panel>(d.kind === 'rule' ? 'criteria' : 'readings')
  const panel = change ? local : (hub.route.panel ?? local)
  const props = { d, catalog: hub.catalog, change, trial, addMetric }
  return (
    <>
      <nav aria-label="定义组成" className="ih-sections">
        {(Object.keys(panels) as Panel[])
          .filter((k) => d.kind === 'rule' || k === 'readings' || k === 'parameters')
          .map((k) => (
            <button
              key={k}
              aria-pressed={panel === k}
              onClick={() => (change ? setLocal(k) : hub.replace({ ...hub.route, panel: k }))}
            >
              {panels[k]}
            </button>
          ))}
      </nav>
      {panel === 'readings' ? (
        <Readings {...props} />
      ) : panel === 'criteria' ? (
        <Conditions {...props} />
      ) : panel === 'parameters' ? (
        <ParameterEditor {...props} />
      ) : (
        <Outputs {...props} />
      )}
    </>
  )
}

export function forTemplate(d: Study): Source {
  return { definition: { ...normalized(d), id: freshId() }, version: 0 }
}
export function forDerivation(r: RuleInfo, params?: Params): Source {
  const definition = deriveStudy(r.definition!)
  for (const [k, v] of Object.entries(params ?? {}))
    if (definition.params[k]) definition.params[k]!.default = v
  return { definition, version: 0, base: { id: r.id, version: r.version } }
}

type EditorProps = {
  hub: Hub
  source: Source
  scope?: Scope
  inside?: boolean
  cancel: () => void
  saved: (d: Study, r: Saved, use: boolean) => void
  inline?: (d: Study) => void
}

export function StudioEditor({ hub, source, scope: origin, inside, saved, cancel, inline }: EditorProps) {
  const [draft, setDraft] = React.useState(() => normalized(source.definition))
  const [scope, setScope] = React.useState<Scope>(origin ?? { kind: 'pool' })
  const [child, setChild] = React.useState<Source>()
  const [sid, setSid] = React.useState(hub.route.securityId)
  const [trial, setTrial] = React.useState<Trial>()
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [discard, setDiscard] = React.useState(false)
  const [temporary, setTemporary] = React.useState(false)
  const dirty = React.useRef(false)
  const rule = draft.kind === 'rule'
  const title = rule ? '规则' : '指标'
  const preview = trial && trial.targetDate === hub.date ? trial : undefined
  function change(update: (s: Study) => void) {
    const s = structuredClone(draft)
    update(s)
    setDraft(s)
    setTrial(undefined)
    setError('')
    dirty.current = true
    hub.guard(true)
  }
  async function submit(action: 'trial' | 'inline' | 'save' | 'use') {
    const local = action === 'inline'
    const input = {
      definition: local && !draft.name ? { ...draft, name: '临时读数' } : draft,
      version: source.version,
      targetDate: hub.date,
      scope,
      baseId: source.base?.id,
      baseVersion: source.base?.version,
    }
    setBusy(true)
    setError('')
    try {
      if (action === 'trial' || local) {
        const t = await query<Trial>('previewDefinition', {
          ...input,
          paged: true,
          ...(local ? { inline: true } : {}),
        })
        setTrial(t)
        setTemporary(local)
      } else {
        const r = await commit<Saved>('saveDefinition', { ...input, snapshot: preview!.snapshot })
        if (!inside) hub.guard(false)
        hub.reload()
        saved(draft, r, action === 'use')
      }
    } catch (e) {
      setError(messageOf(e))
      setTrial(undefined)
    } finally {
      setBusy(false)
    }
  }
  function closeChild() {
    setChild(undefined)
    hub.guard(!!inside || dirty.current)
  }
  return (
    <div className="ih-stack">
      {child && (
        <StudioEditor
          hub={hub}
          source={child}
          scope={scope}
          inside
          cancel={closeChild}
          inline={(m) => {
            closeChild()
            change((s) => Object.assign(s, inlineMetric(s, m)))
          }}
          saved={(m, r) => {
            closeChild()
            change((s) => {
              for (const item of m.readings)
                s.readings.push({
                  id: freshId(),
                  name: item.name,
                  expr: [
                    'ref',
                    r.id,
                    r.version,
                    item.id,
                    Object.fromEntries(Object.entries(m.params).map(([k, f]) => [k, f.default])),
                  ],
                })
            })
          }}
        />
      )}
      <div hidden={!!child} className="ih-editor">
        <header className="ih-head ih-heading">
          <div>
            <h2>
              {source.version ? '编辑' : source.base ? '派生' : '新建'}
              {title}
            </h2>
            <p>
              {inside
                ? '返回后保留上层修改，独立入库的成果继续保留。'
                : '试算只使用截止日及以前的资料，不发布日常结果。'}
            </p>
          </div>
          <div className="ih-actions">
            <button disabled={busy} onClick={() => (inside && dirty.current ? setDiscard(true) : cancel())}>
              放弃{title}编辑
            </button>
            {inline && (
              <button disabled={busy} onClick={() => void submit('inline')}>
                仅在本规则试算
              </button>
            )}
            <button
              disabled={busy || !draft.name.trim()}
              className="ih-primary"
              onClick={() => void submit('trial')}
            >
              {busy ? '处理中…' : inline ? '验证独立指标' : '试算并核对'}
            </button>
          </div>
        </header>
        {discard && (
          <div className="ih-summary" role="alertdialog" aria-label="放弃子级修改">
            <p>放弃未保存的{title}修改，返回上层编辑。</p>
            <div className="ih-actions">
              <button onClick={() => setDiscard(false)}>继续编辑</button>
              <button onClick={cancel}>确认放弃</button>
            </div>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        {preview && (
          <div className="ih-summary">
            <div className="ih-head">
              <strong>
                {temporary
                  ? '临时使用，不进入指标库'
                  : '保存前核对 · ' + draft.name + ' v' + (source.version + 1)}
              </strong>
              <div className="ih-actions">
                <button onClick={() => setTrial(undefined)}>继续编辑</button>
                {temporary ? (
                  <button className="ih-primary" onClick={() => inline?.(draft)}>
                    带回规则
                  </button>
                ) : (
                  <>
                    <button className="ih-primary" disabled={busy} onClick={() => void submit('save')}>
                      {inside ? '保存并带回' : rule ? '保存规则' : '保存到指标库'}
                    </button>
                    {rule && !inside && (
                      <button disabled={busy} onClick={() => void submit('use')}>
                        保存并使用
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
            <p>
              变更 · {preview.changes.join('、') || '无结构变化'}。
              {preview.impacted.length ? '已有引用 · ' + preview.impacted.join('、') + '。' : '暂无引用。'}
              现有方案保留原版本。
            </p>
            {preview.admission && (
              <small>
                准入样本中有 {preview.admission.samples} 项有效输出。{preview.admission.evidence}
              </small>
            )}
          </div>
        )}
        <div className="ih-split ih-rule-desk">
          <fieldset className="ih-card ih-definition" disabled={busy}>
            <div className="ih-fields">
              <label>
                {title}名称
                <input
                  aria-label={title + '名称'}
                  value={draft.name}
                  maxLength={80}
                  placeholder={inline ? '临时使用可留空' : ''}
                  onChange={(e) =>
                    change((s) => {
                      s.name = e.target.value
                    })
                  }
                />
              </label>
              {!rule && (
                <>
                  <label>
                    检索词
                    <input
                      value={draft.keywords?.join('、') ?? ''}
                      placeholder="用顿号分隔"
                      onChange={(e) =>
                        change((s) => {
                          s.keywords = e.target.value.split(/[、,，]/)
                        })
                      }
                    />
                  </label>
                  <label className="ih-wide">
                    要回答的问题和算法
                    <input
                      value={draft.meaning ?? ''}
                      onChange={(e) =>
                        change((s) => {
                          s.meaning = e.target.value
                        })
                      }
                    />
                  </label>
                  <label className="ih-wide">
                    适用限制
                    <input
                      value={draft.limits ?? ''}
                      onChange={(e) =>
                        change((s) => {
                          s.limits = e.target.value
                        })
                      }
                    />
                  </label>
                </>
              )}
            </div>
            <details className="ih-block">
              <summary>试算范围 · {scopeName(scope, hub.catalog.groups)}</summary>
              <ScopeFields
                scope={scope}
                catalog={hub.catalog}
                day={hub.date}
                change={(s) => {
                  setScope(s)
                  setTrial(undefined)
                }}
              />
            </details>
            <StudyFields
              d={draft}
              hub={hub}
              change={change}
              trial={preview}
              addMetric={rule ? () => setChild({ definition: blank('metric'), version: 0 }) : undefined}
            />
          </fieldset>
          <div className="ih-card">
            {preview ? (
              <TrialView hub={hub} d={draft} trial={preview} sid={sid} select={setSid} />
            ) : (
              <div>
                <h3>{hub.date || '暂无已收盘行情'} · 试算依据</h3>
                <p>
                  {scopeName(scope, hub.catalog.groups)} · {draft.readings.length} 项读数
                </p>
                <p>
                  {rule
                    ? '设置入选条件后试算，核对符合、信号及每只股票的依据。'
                    : '组合所需读数。独立保存前需填写研究问题、适用限制并通过准入。'}
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

function useInspection(hub: Hub, r: RuleInfo, plan?: Plan) {
  const [trial, setTrial] = React.useState<Trial>()
  const { evaluationId, securityId: sid } = hub.route
  const basis = plan ?? hub.route.basis
  const setSid = (id: string, filter = hub.route.filter) =>
    hub.replace({ ...hub.route, securityId: id, filter })
  const [error, setError] = React.useState('')
  const source = trial?.plan ?? basis
  const d = React.useMemo(() => {
    if (r.definition?.kind !== 'rule') return
    const study = normalized(r.definition)
    if (source)
      for (const [k, v] of Object.entries(source.params)) if (study.params[k]) study.params[k]!.default = v
    return study
  }, [r, source])
  React.useEffect(() => {
    if (!d) return
    let ignore = false
    setTrial(undefined)
    setError('')
    query<Trial>('inspectRule', {
      paged: true,
      id: r.id,
      version: r.version,
      targetDate: hub.date,
      ...(evaluationId ? { evaluationId } : { params: basis?.params, scope: basis?.scope }),
    })
      .then((t) => {
        if (!ignore) setTrial(t)
      })
      .catch((e) => {
        if (!ignore) setError(messageOf(e))
      })
    return () => {
      ignore = true
    }
  }, [r.id, r.version, hub.date, hub.refresh, evaluationId, basis])
  const result =
    trial && d ? (
      <TrialView hub={hub} d={d} trial={trial} sid={sid} select={setSid} />
    ) : (
      <p role={error ? 'alert' : 'status'}>
        {error || (d ? '正在读取候选与日线…' : '引用原规则的方案可在看板查看原始依据。')}
      </p>
    )
  return { result, source, d, sid, trial }
}

export function PlanInspection({ hub, rule, plan }: { hub: Hub; rule: RuleInfo; plan: Plan }) {
  const { result } = useInspection(hub, rule, plan)
  return (
    <section className="ih-card" aria-label="方案试算">
      {result}
    </section>
  )
}

function RuleDetail({ hub, rule: r }: { hub: Hub; rule: RuleInfo }) {
  const { trial, d, sid, source, result } = useInspection(hub, r)
  const focusStock = React.useRef(!!sid)
  const { direct, similar } = React.useMemo(
    () => metricLinks(r.definition, hub.catalog.metrics),
    [r, hub.catalog],
  )
  const plans = hub.catalog.plans.filter((p) => p.ruleId === r.id)
  const latest = Math.max(...hub.catalog.rules.filter((x) => x.id === r.id).map((x) => x.version))
  return (
    <div className="ih-split ih-rule-desk" data-focused={focusStock.current}>
      <section className="ih-card ih-definition" tabIndex={-1} aria-label="规则组成">
        <div className="ih-head">
          <p className="ih-formula">
            <HubIcon name="rules" /> {r.formula}
          </p>
          {d && <InspectorJump>查看结果</InspectorJump>}
        </div>
        {source && (
          <p className="ih-summary">
            {trial?.plan ? '原发布' : '按所选参数试算'} · {source.name}
            {trial?.plan ? ' v' + trial.plan.version : ''} ·{' '}
            {source.scope && scopeName(source.scope, hub.catalog.groups)}
          </p>
        )}
        {d ? <StudyFields d={d} hub={hub} trial={trial} /> : <Parameters rule={r} params={r.params} />}
        {!!direct.length && (
          <>
            <h3>引用指标</h3>
            <div className="ih-actions ih-rule-metrics">
              {direct.map((m) => (
                <button key={m.id + m.version} onClick={() => openStudy(hub, 'metrics', m)}>
                  {m.name} v{m.version}
                </button>
              ))}
            </div>
          </>
        )}
        {!!similar.length && (
          <>
            <h3>同类读数</h3>
            <div className="ih-actions ih-rule-metrics">
              {hub.catalog.metrics
                .filter((m) => similar.includes(m.id) && m.kind === 'builtin')
                .map((m) => (
                  <button key={m.id} onClick={() => openStudy(hub, 'metrics', m)}>
                    {m.name}
                  </button>
                ))}
            </div>
          </>
        )}
        <h3 className="ih-subhead">
          <HubIcon name="plans" />
          引用方案 · 全部版本
        </h3>
        {plans.length ? (
          <PlanLinks hub={hub} plans={plans} latest={latest} />
        ) : (
          <small>尚未被方案引用。</small>
        )}
      </section>
      <div className="ih-card" tabIndex={-1} aria-label="规则结果">
        {d && <InspectorJump>规则组成</InspectorJump>}
        {result}
      </div>
    </div>
  )
}

export function StudioLibrary({ hub }: { hub: Hub }) {
  const { route, catalog } = hub
  const isRule = route.section === 'rules'
  const section = isRule ? 'rules' : 'metrics'
  const title = isRule ? '规则' : '指标'
  const entries: RuleInfo[] = isRule ? catalog.rules : catalog.metrics
  const versions = entries.filter((r) => r.id === route.detail).sort((a, b) => b.version - a.version)
  const current = route.version ? versions.find((r) => r.version === route.version) : versions[0]
  function edit(source: Source) {
    hub.go({
      section,
      source,
      securityId: route.securityId,
      edit: source.version ? 'edit' : source.base ? 'derive' : 'new',
    })
  }
  function use(r: Saved | RuleInfo, params: Params) {
    const enter = route.source ? hub.replace : hub.go
    enter({
      section: 'plans',
      edit: 'new',
      securityId: route.securityId,
      template: {
        name: r.name,
        ruleId: r.id,
        ruleVersion: r.version,
        params,
        enabled: false,
        scope: { kind: 'pool' },
        schedule: 'close',
      },
    })
  }
  if (route.source)
    return (
      <StudioEditor
        hub={hub}
        key={route.source.definition.id}
        source={route.source}
        cancel={hub.back}
        saved={(d, r, apply) => {
          if (apply) use(r, Object.fromEntries(Object.entries(d.params).map(([k, f]) => [k, f.default])))
          else hub.replace({ section, detail: r.id, version: r.version, securityId: route.securityId })
        }}
      />
    )
  if (route.detail) {
    if (!current) return <p role="status">正在读取{title}…</p>
    return (
      <div className="ih-library">
        <LibraryLinks hub={hub} />
        <header className="ih-head ih-heading">
          <div>
            <h2>
              {current.name} <small className="ih-tag">{sourceLabel[current.kind]} · 只读</small>
            </h2>
            <p>{isRule ? '查看规则与试算依据。派生后可重组条件。' : '调整本页窗口只用于试算。'}</p>
            {current.definition?.origin && (
              <p>
                派生自 {current.definition.origin.name} v{current.definition.origin.version}
              </p>
            )}
          </div>
          <div className="ih-actions">
            <select
              aria-label="查看版本"
              value={current.version}
              onChange={(e) =>
                hub.replace({
                  ...route,
                  version: +e.target.value,
                  evaluationId: undefined,
                  basis: undefined,
                  metricParams: undefined,
                  filter: undefined,
                  panel: undefined,
                })
              }
            >
              {versions.map((r) => (
                <option key={r.version} value={r.version}>
                  v{r.version}
                </option>
              ))}
            </select>
            {!isRule && (
              <button
                className="ih-primary"
                onClick={() =>
                  startRule(
                    hub,
                    catalog.metrics.find((m) => m.id === current.id && m.version === current.version)!,
                  )
                }
              >
                <HubIcon name="plus" />
                用此指标建规则
              </button>
            )}
            {isRule && (
              <button className="ih-primary" onClick={() => use(current, current.params)}>
                <HubIcon name="plus" />
                使用规则
              </button>
            )}
            {current.kind === 'studio' && current.version === versions[0]?.version && (
              <button onClick={() => edit({ definition: current.definition!, version: current.version })}>
                <HubIcon name="edit" />
                编辑{title}
              </button>
            )}
            {current.definition?.kind && (
              <button onClick={() => edit(forDerivation(current))}>
                <HubIcon name="copy" />
                派生{title}
              </button>
            )}
          </div>
        </header>
        {current.kind === 'studio' && current.version > 1 && current === versions[0] && (
          <UpgradePanel key={current.id + current.version} entry={current} versions={versions} hub={hub} />
        )}
        {isRule ? (
          <RuleDetail key={current.id + current.version} hub={hub} rule={current} />
        ) : (
          <MetricDetail
            key={current.id + current.version}
            hub={hub}
            metric={catalog.metrics.find((m) => m.id === current.id && m.version === current.version)!}
            derive={(values) => edit(forDerivation(current, values))}
          />
        )}
      </div>
    )
  }
  const Directory = isRule ? RuleDirectory : MetricDirectory
  return (
    <Directory
      hub={hub}
      edit={edit}
      template={(d) => edit(forTemplate(d))}
      use={(r) => use(r, r.params)}
      derive={(r) => edit(forDerivation(r))}
    />
  )
}
