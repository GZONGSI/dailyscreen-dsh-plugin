import * as React from 'react'
import { ParameterFields } from './hub-fields.tsx'
import { ruleFor, type Hub, type Params } from './hub-model.ts'
import { Measures } from './performance-table.tsx'
import type { ChangePerformance, Condition, OpenGroup, Report } from './performance-model.ts'

const labels: Record<string, string> = {
  kept: '保留',
  added: '新增',
  removed: '退出',
  neither: '都不符合',
  unknown: '未知',
  enteredScope: '进入范围',
  leftScope: '离开范围',
}
type Props = { hub: Hub; report: Report; change: ChangePerformance; open: OpenGroup }

function TrialForm({ hub, report, change, condition }: Omit<Props, 'open'> & { condition?: Condition }) {
  const { version } = hub.route.performance ?? {}
  const entry = report.versions.find((v) => v.plan.version === version)
  const plan = entry?.plan
  const rule = plan && ruleFor(hub.catalog, plan)
  const [values, setValues] = React.useState<Params>(() => ({ ...plan?.params, ...report.trial?.adjust }))
  if (!plan || !rule)
    return (
      <div className="db-tools">
        <strong>选择试调基准</strong>
        {report.versions.map((v) => (
          <button key={v.plan.version} onClick={() => change({ version: v.plan.version, adjust: undefined })}>
            方案 v{v.plan.version} · 规则 v{v.plan.ruleVersion}
          </button>
        ))}
        <small>固定一个方案版本重新计算基准，历史实际保留原发布的判断。</small>
      </div>
    )
  const keys = condition ? condition.params : Object.keys(rule.fields)
  const fields = Object.fromEntries(Object.entries(rule.fields).filter(([key]) => keys.includes(key)))
  const editable = Object.keys(fields).filter((k) => fields[k]?.open !== false)
  const at = (k: string) => rule.fields[k]?.label ?? k
  const draft = Object.fromEntries(
    Object.entries(values).filter(([k, v]) => v !== plan.params[k] && rule.fields[k]?.open !== false),
  )
  const changed = Object.keys(draft)
  const affected = report.conditions
    ?.filter((c) => c.params.some((k) => changed.includes(k)))
    .map((c) => c.name)
  return (
    <div className="ih ps-trial" data-block="trial">
      <div className="ih-head">
        <strong>
          试调{condition ? ' · ' + condition.name : '开放参数'}　方案 v{plan.version}
        </strong>
        {condition && <button onClick={() => change({ condition: undefined })}>全部参数</button>}
      </div>
      {!!keys.length && (
        <p>
          基准　{keys.map((k) => at(k) + ' ' + plan.params[k] + (rule.fields[k]?.unit ?? '')).join(' · ')}
        </p>
      )}
      {keys
        .filter((k) => fields[k]?.open === false)
        .map((k) => (
          <small key={k}>{at(k)} 未开放，请在工坊核对规则。</small>
        ))}
      {editable.length ? (
        <ParameterFields
          openOnly
          rule={{ ...rule, fields }}
          params={values}
          baseline={plan.params}
          change={setValues}
        />
      ) : (
        <small>该条件没有可直接试调的参数。</small>
      )}
      {!!affected?.length && <small>影响条件　{affected.join('、')}</small>}
      <div className="ih-actions">
        <button
          className="ih-primary"
          disabled={!changed.length || !Object.values(draft).every(Number.isFinite)}
          onClick={() => change({ adjust: draft })}
        >
          试算区间
        </button>
        <button
          onClick={() => {
            setValues(plan.params)
            change({ adjust: undefined })
          }}
        >
          恢复原值
        </button>
        <small>只看本次差异，不保存或发布。</small>
      </div>
    </div>
  )
}

export function ConditionPanel(props: Props) {
  const { hub, report, change, open } = props
  const { condition, version, slice } = hub.route.performance ?? {}
  const { conditions = [], trial, evidenceGaps = [], versions } = report
  const candidates = conditions.filter((c) => c.id === condition)
  const current = candidates.length === 1 ? candidates[0] : undefined
  const step = !!hub.route.performance?.steps
  const suffix = (v: number[]) => (versions.length > 1 ? ' · v' + v.join('/v') : '')
  const published = report.public ?? []
  return (
    <>
      <div className="db-tools">
        <button aria-pressed={!step} onClick={() => change({ steps: false })}>
          仅差某项
        </button>
        <button aria-pressed={step} onClick={() => change({ steps: true })}>
          逐步筛选
        </button>
        <small>按可判定范围核对 · 后 {report.primary} 日</small>
      </div>
      {evidenceGaps.length > 0 && (
        <details open>
          <summary>有 {evidenceGaps.length} 日缺少条件结构或逐项依据，保留原判断，可另选版本回算。</summary>
          {evidenceGaps.map((d) => (
            <small key={d.date}>
              {d.date} · v{d.version} · {d.count} 只缺证
            </small>
          ))}
        </details>
      )}
      {condition && !current && (
        <p role="status">
          {candidates.length
            ? '该条件跨版定义或参数不同，已分开列示。请选择一个基准版本。'
            : '当前版本没有对应条件，请核对方案版本。'}
        </p>
      )}
      {conditions.length > 0 && (
        <>
          <small>
            {step
              ? '依定义顺序组合条件，任一或排除组可能使下一步数量增加。'
              : '仅差指原来未符合，单独移除该项后符合。同一证券日可能在多行出现。'}
          </small>
          <Measures
            title={step ? '条件顺序' : '仅差条件'}
            open={open}
            rows={conditions.flatMap((c) => {
              const name = c.name + suffix(c.versions)
              return step
                ? [
                    { name: name + ' · 单项通过', measure: c.passed },
                    { name: name + ' · 剩余', measure: c.remaining },
                  ]
                : [
                    {
                      name: '仅差' + name,
                      measure: c.near,
                      selected: current === c,
                      action: (
                        <button
                          aria-label={'试调' + name}
                          onClick={() =>
                            change({
                              condition: c.id,
                              version: version ?? (versions.length === 1 ? c.versions[0] : undefined),
                            })
                          }
                        >
                          试调
                        </button>
                      ),
                    },
                  ]
            })}
          />
        </>
      )}
      {(!!versions.length || current) && <TrialForm key={hub.plan.version} {...props} condition={current} />}
      {version && (
        <section>
          <h3>全部符合 · 同一版本与范围</h3>
          {trial ? (
            <>
              <p>
                {Object.entries(trial.adjust)
                  .map(([k, value]) => {
                    const v = versions[0]!
                    return (
                      (v.fields[k]?.label ?? k) +
                      ' ' +
                      v.plan.params[k] +
                      ' → ' +
                      value +
                      (v.fields[k]?.unit ?? '')
                    )
                  })
                  .join(' · ')}
              </p>
              <Measures
                title="两侧名单"
                open={open}
                rows={[
                  { name: '回算基准', measure: trial.before },
                  { name: '临时试算', measure: trial.after },
                ]}
              />
              <Measures
                title="名单差异"
                open={open}
                rows={Object.entries(trial.groups)
                  .filter(([k, m]) => !k.endsWith('Scope') || !!m.total)
                  .map(([k, m]) => ({ name: labels[k] ?? k, measure: m }))}
              />
              <h3>前后分段核对</h3>
              {trial.segments.length ? (
                <>
                  <small>按有完整观察时间的判定日等分。两段沿用本次参数、边界与观察期。</small>
                  {trial.segments.map((s, i) => (
                    <section key={s.start} className="ps-section">
                      <b>
                        {i ? '后段' : '前段'} · {s.start} 至 {s.end} · {s.days} 日
                      </b>
                      <Measures
                        title="分段名单"
                        context={i ? '后段' : '前段'}
                        open={open}
                        rows={[
                          { name: '回算基准', measure: s.before },
                          { name: '临时试算', measure: s.after },
                          ...Object.entries(s.groups)
                            .filter(([k, m]) => !k.endsWith('Scope') || !!m.total)
                            .map(([k, m]) => ({ name: labels[k] ?? k, measure: m })),
                        ]}
                      />
                    </section>
                  ))}
                </>
              ) : (
                <small>不足两个可到期判定日，请延长观察截止或扩大区间。</small>
              )}
            </>
          ) : (
            <p>基准未改动 · 新增 0 · 退出 0</p>
          )}
        </section>
      )}
      {slice?.startsWith('public:') && !published.some((p) => 'public:' + p.id === slice) && (
        <p>此区间没有对应的公开项，请选择来源版本。</p>
      )}
      {published.length > 0 && (
        <section>
          <h3>公开状态与事件</h3>
          {published.filter((p) => 'public:' + p.id === slice).length > 1 && (
            <p>该公开项跨版定义或参数不同，按版本分列，选择基准版本后可单独回算。</p>
          )}
          <Measures
            title="判定日公开项"
            open={open}
            rows={published.flatMap((p) =>
              (['hit', 'miss', 'unknown'] as const).map((k, i) => ({
                name: p.name + suffix(p.versions) + ' · ' + ['成立', '不成立', '未知'][i],
                measure: p[k],
                selected: 'public:' + p.id === slice,
              })),
            )}
          />
        </section>
      )}
    </>
  )
}
