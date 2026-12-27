import * as React from 'react'
import { HubIcon } from './hub-icons.tsx'
import { OriginLink } from './hub-navigation.tsx'
import { HubSearch } from './hub-list.tsx'
import { UpgradePanel } from './studio-upgrade.tsx'
import { messageOf } from './error.ts'
import { commit, query, scopeName, type Hub, type Params, type Scope, type RuleInfo } from './hub-model.ts'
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
  const [panel, setPanel] = React.useState<Panel>(d.kind === 'rule' ? 'criteria' : 'readings')
  const props = { d, catalog: hub.catalog, change, trial, addMetric }
  return (
    <>
      <nav aria-label="定义组成" className="ih-sections">
        {(Object.keys(panels) as Panel[])
          .filter((k) => d.kind === 'rule' || k === 'readings' || k === 'parameters')
          .map((k) => (
            <button key={k} aria-pressed={panel === k} onClick={() => setPanel(k)}>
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

function RuleDetail({ hub, rule: r }: { hub: Hub; rule: RuleInfo }) {
  const [trial, setTrial] = React.useState<Trial>()
  const { evaluationId, basis, securityId: sid } = hub.route
  const focusStock = React.useRef(!!sid)
  const setSid = (id: string, filter = hub.route.filter) =>
    hub.replace({ ...hub.route, securityId: id, filter })
  const [error, setError] = React.useState('')
  const source = trial?.plan ?? basis
  const d = r.definition?.kind === 'rule' ? normalized(r.definition) : undefined
  if (d && source)
    for (const [k, v] of Object.entries(source.params)) if (d.params[k]) d.params[k]!.default = v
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
        <h3 className="ih-subhead">
          <HubIcon name="plans" />
          引用方案
        </h3>
        <div className="ih-actions">
          {!hub.catalog.plans.some((p) => p.ruleId === r.id && p.ruleVersion === r.version) && (
            <small>这一版本尚未被方案引用。</small>
          )}
          {hub.catalog.plans
            .filter((p) => p.ruleId === r.id && p.ruleVersion === r.version)
            .map((p) => (
              <button key={p.id} onClick={() => hub.go({ section: 'plans', detail: p.id, planId: p.id })}>
                {p.name}
              </button>
            ))}
        </div>
      </section>
      <div className="ih-card" tabIndex={-1} aria-label="规则结果">
        {d && <InspectorJump>规则组成</InspectorJump>}
        {trial && d ? (
          <TrialView hub={hub} d={d} trial={trial} sid={sid} select={setSid} />
        ) : (
          <p role={error ? 'alert' : 'status'}>
            {error || (d ? '正在读取候选与日线…' : '引用原规则的方案可在看板查看原始依据。')}
          </p>
        )}
      </div>
    </div>
  )
}

export function StudioLibrary({ hub }: { hub: Hub }) {
  const { route, catalog } = hub
  const isRule = route.section === 'rules'
  const section = isRule ? 'rules' : 'metrics'
  const title = isRule ? '规则' : '指标'
  const search = route.search ?? ''
  const setSearch = (value: string) => hub.replace({ ...route, search: value })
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
        <header className="ih-head ih-heading">
          <div>
            <h2>
              {current.name}{' '}
              <small className="ih-tag">{current.kind === 'builtin' ? '内置' : '自定义'} · 只读</small>
            </h2>
            <p>{isRule ? '查看规则与试算依据。派生后可重组条件。' : '调整本页窗口只用于试算。'}</p>
            {current.definition?.origin && (
              <p>
                派生自 {current.definition.origin.name} v{current.definition.origin.version}
              </p>
            )}
          </div>
          <div className="ih-actions">
            <OriginLink hub={hub} />
            <select
              aria-label="查看版本"
              value={current.version}
              onChange={(e) =>
                hub.replace({
                  ...route, version: +e.target.value, evaluationId: undefined, basis: undefined,
                  metricParams: undefined, filter: undefined,
                })
              }
            >
              {versions.map((r) => (
                <option key={r.version} value={r.version}>
                  v{r.version}
                </option>
              ))}
            </select>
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
  const latest = new Map<string, RuleInfo>()
  for (const entry of entries)
    if (entry.version > (latest.get(entry.id)?.version ?? 0)) latest.set(entry.id, entry)
  const heads = [...latest.values()]
  const visible = heads.filter((r) =>
    [r.name, r.formula, r.definition?.meaning, ...(r.definition?.keywords ?? [])]
      .join(' ')
      .toLowerCase()
      .includes(search.trim().toLowerCase()),
  )
  return (
    <div className="ih-library ih-definitions">
      <header className="ih-head ih-heading">
        <div>
          <p>
            <small className="ih-tag">{heads.length} 项</small>{' '}
            {isRule
              ? '查看筛选条件和试算结果，或从现有规则派生。'
              : '按研究问题查找读数，核对计算窗口和候选分布。'}
          </p>
        </div>
        <button
          className="ih-primary"
          onClick={() => edit({ definition: blank(isRule ? 'rule' : 'metric'), version: 0 })}
        >
          <HubIcon name="plus" />
          {isRule ? '新建规则' : '创造指标'}
        </button>
      </header>
      <div className="ih-list">
        <div className="ih-library-tools">
          {isRule ? (
            <div className="ih-actions">
              <small>从示例开始</small>
              {catalog.templates.map((d) => (
                <button key={d.id} onClick={() => edit(forTemplate(d))}>
                  {d.name}
                </button>
              ))}
            </div>
          ) : (
            <div className="ih-actions ih-questions">
              {[
                '',
                '为何进入研究范围',
                '选中后走得怎样',
                '趋势稳不稳',
                '调整有多深',
                '量能如何变化',
                '今天首次发生了什么',
              ].map((q) => (
                <button key={q} aria-pressed={search === q} onClick={() => setSearch(search === q ? '' : q)}>
                  {q || '全部'}
                </button>
              ))}
            </div>
          )}
          <HubSearch
            label={'查找' + title}
            placeholder={'查找' + title + '或问题'}
            value={search}
            onChange={setSearch}
          />
        </div>
        {visible.map((r) => {
          const detail = () =>
            hub.go({ section, detail: r.id, version: r.version, securityId: route.securityId })
          const refs = isRule
            ? catalog.plans.filter((p) => p.ruleId === r.id && p.ruleVersion === r.version)
            : []
          return (
            <article className="ih-line ih-entry" key={r.id}>
              <span className="ih-entry-icon">
                <HubIcon size={21} name={isRule ? 'rules' : 'metrics'} />
              </span>
              <div className="ih-entry-body">
                <h3>
                  <button onClick={detail}>{r.name}</button>
                  <small className="ih-tag" data-active={r.kind === 'studio'}>
                    {r.kind === 'builtin' ? '内置' : r.kind === 'legacy' ? '原有' : '自定义'} · v{r.version}
                  </small>
                  {!!refs.length && (
                    <small aria-description={refs.map((p) => p.name).join('、')}>
                      {refs.length} 个方案引用
                    </small>
                  )}
                </h3>
                <p>{r.definition?.meaning || r.formula}</p>
                {!isRule && (
                  <small>
                    至少 {r.minBars} 根 · {r.definition?.readings.map((i) => i.name).join('、')}
                  </small>
                )}
              </div>
              <div className="ih-actions ih-entry-actions">
                <button className="ih-text-button" onClick={detail}>
                  {isRule ? '规则详情' : '指标档案'}
                  <HubIcon name="next" size={14} />
                </button>
                {isRule && <button onClick={() => use(r, r.params)}>使用规则</button>}
                {r.definition?.kind && (
                  <button onClick={() => edit(forDerivation(r))}>
                    <HubIcon name="copy" size={14} />
                    派生
                  </button>
                )}
              </div>
            </article>
          )
        })}
        {!visible.length && (
          <div className="ih-no-results">
            <p>没有找到匹配的{title}。</p>
            <button onClick={() => setSearch('')}>清除筛选</button>
          </div>
        )}
      </div>
    </div>
  )
}
