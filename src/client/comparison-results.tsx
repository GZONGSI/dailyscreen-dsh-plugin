import * as React from 'react'
import type { Comparison, Coverage } from './comparison-model.ts'
import { ruleFor, scopeName, type Hub } from './hub-model.ts'
import { ratio } from './performance-table.tsx'
import { PerformanceSamples, type Selection } from './performance-samples.tsx'

type Link = (id: string, label: string, prefix?: string) => React.ReactNode

function PairMatrix({ report, link }: { report: Coverage; link: Link }) {
  const plans = report.plans
  return (
    <div className="db-scroll ps-table">
      <table aria-label="同额入选重叠">
        <thead>
          <tr>
            <th>同额入选重叠</th>
            {plans.map((p) => (
              <th key={p.id}>{p.name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {plans.map((p, i) => (
            <tr key={p.id}>
              <th>{p.name}</th>
              {plans.map((q, j) => (
                <td key={q.id}>
                  {link(
                    'pair:' + Math.min(i, j) + ':' + Math.max(i, j),
                    i === j ? p.name + ' · 已选' : p.name + ' × ' + q.name + ' · 重叠',
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Misses({ report, link }: { report: Coverage; link: Link }) {
  return (
    <>
      <div className="db-line">
        <b>合并达标覆盖率 {ratio(report.groups.hits ?? 0, report.targetHits)}</b>
        {link('hits', '合并达标命中', '合并达标命中 ')}
        {link('missAll', '共同漏选', '共同漏选 ')}
      </div>
      <div className="db-scroll ps-table">
        <table aria-label="漏选原因">
          <thead>
            <tr>
              <th>方案</th>
              <th>达标已选</th>
              <th>超出阅读名额</th>
              <th>未进入所选名单</th>
              <th>覆盖率</th>
              <th>独有覆盖</th>
            </tr>
          </thead>
          <tbody>
            {report.plans.map((p, i) => (
              <tr key={p.id}>
                <th>{p.name}</th>
                <td>{link('hit:' + i, p.name + ' · 达标已选')}</td>
                <td>{link('over:' + i, p.name + ' · 超出阅读名额')}</td>
                <td>{link('absent:' + i, p.name + ' · 未进入所选名单')}</td>
                <td>{ratio(p.covered, report.targetHits)}</td>
                <td>{link('only:' + i, p.name + ' · 独有覆盖')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <small>每行前三项合计为共同达标。独有覆盖只计其他方案均未选中的达标证券日。</small>
      {!report.targetHits && <p>没有共同达标样本，覆盖率暂无分母。</p>}
    </>
  )
}

function Definitions({ hub, report }: { hub: Hub; report: Comparison }) {
  return (
    <div className="ps-versions">
      {report.plans.map((p, i) => (
        <article key={i}>
          <h3>
            {report.comparison === 'versions' ? (i === 0 ? '基准 · ' : '对照 · ') : ''}
            {p.name}
          </h3>
          {!p.definitions.length && <small>无可比发布</small>}
          {p.definitions.map(({ plan, dates, count }) => {
            const rule = ruleFor(hub.catalog, plan)
            return (
              <div key={plan.version}>
                <b>
                  方案 v{plan.version} · {rule?.name ?? plan.ruleId} · 规则 v{plan.ruleVersion}
                </b>
                <p>{scopeName(plan.scope, hub.catalog.groups)}</p>
                <p>
                  {Object.entries(plan.params)
                    .map(([k, v]) => (rule?.fields[k]?.label ?? k) + ' ' + v + (rule?.fields[k]?.unit ?? ''))
                    .join(' · ')}
                </p>
                <details>
                  <summary>
                    可比 {dates.length} 日 · 原名单 {count} 个证券日
                  </summary>
                  <small>{dates.join('、')}</small>
                  {plan.scope.kind === 'fixed' && <p>{plan.scope.securityIds?.join('、')}</p>}
                </details>
              </div>
            )
          })}
        </article>
      ))}
    </div>
  )
}

export function ComparisonResults({
  hub,
  report,
  misses,
  narrow,
  onChanged,
}: {
  hub: Hub
  report: Comparison
  misses: boolean
  narrow?: boolean
  onChanged?: () => void
}) {
  const [selected, select] = React.useState<Selection>()
  const link: Link = (group, title, prefix = '') => {
    const n = report.groups[group] ?? 0
    return (
      <button
        key={group}
        className="db-link"
        disabled={!n}
        aria-label={title + ' ' + n}
        onClick={() => select({ cursor: report.cursor, horizon: report.horizon, group, title })}
      >
        {prefix}
        {n}
      </button>
    )
  }
  const info = (group: string, label: string) => link(group, label, label + ' ')
  return (
    <div className="ps">
      <section className="ps-section">
        <div className="db-line">
          <b>
            {report.mode === 'actual' ? '历史实际' : '统一回算'} ·{' '}
            {report.list === 'changed' ? '当日信号' : '全部符合'}
          </b>
          <span>
            判定 {report.start} 至 {report.end} · 观察至 {report.targetDate} · 后 {report.horizon} 日
          </span>
        </div>
        {!!report.scopeWarnings.length && (
          <details>
            <summary>范围记录有缺口，无法确认的成员单列为「无法判断」</summary>
            {report.scopeWarnings.map((w, i) => (
              <p key={i}>
                {w.date} · {w.name} v{w.version} · {w.reason}
              </p>
            ))}
          </details>
        )}
        {!!report.missing.length && (
          <details>
            <summary>{report.missing.length} 日未全部发布，整日不可比较</summary>
            {report.missing.map((m) => (
              <p key={m.date}>
                {m.date} · 缺少{' '}
                {m.plans.map((k) => report.plans.find((p) => p.id === k)?.name ?? k).join('、')}
              </p>
            ))}
          </details>
        )}
        <div className="db-line">
          {info('common', '共同可判定')}
          {info('unknown', '无法判断')}
          {report.comparison === 'coverage' && info('outside', '范围外')}
          {info('available', '完整后续')}
          {info('incomplete', '后续不完整')}
        </div>
        {report.comparison === 'versions' ? (
          <>
            <Definitions hub={hub} report={report} />
            <div className="db-line" aria-label="完整名单对照">
              <b>共同可判定范围</b>
              {info('kept', '保留')}
              {info('added', '新增')}
              {info('removed', '退出')}
              {info('neither', '均未进入')}
            </div>
            <div className="db-line">
              <b>范围变化</b>
              {info('enteredScope', '进入范围')}
              {info('leftScope', '离开范围')}
              <small>单边范围单列，完整名单不受名额限制。</small>
            </div>
          </>
        ) : (
          <>
            <div className="db-line">
              <b>
                每天各取前 {report.capacity} · 期末涨幅 ≥ {report.gain}%
              </b>
              {info('targets', '共同达标')}
              {info('combined', '合并阅读')}
              <span>重复占用 {report.repeated} 个名额</span>
            </div>
            {misses ? (
              <Misses report={report} link={link} />
            ) : (
              <>
                <PairMatrix report={report} link={link} />
                <small>对角线为本方案入选数。每格按同一判定日、同一证券计数，跨日重新计算。</small>
              </>
            )}
            <details>
              <summary>各方案采用的版本、参数和范围</summary>
              <Definitions hub={hub} report={report} />
            </details>
          </>
        )}
      </section>
      {selected && (
        <PerformanceSamples
          hub={hub}
          report={report}
          selection={selected}
          close={() => select(undefined)}
          retry={() => {
            select(undefined)
            hub.reload()
          }}
          narrow={narrow}
          onChanged={onChanged}
        />
      )}
    </div>
  )
}
