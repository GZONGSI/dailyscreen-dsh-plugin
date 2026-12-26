import * as React from 'react'
import { scopeName, type Preview, type Plan, type RuleInfo } from './hub-model.ts'
import { showValue, type Study } from './studio-model.ts'
import { sourceRule, stageLabel, triggerLabel, type TrackPreview } from './tracking-model.ts'

type Effect = Partial<Preview> & {
  operation: string
  ruleKey?: string
  definition?: Study
  changes?: string[]
  impacted?: string[]
  paramsDiff?: { label: string; before: number; after: number; unit: string }[]
  rules?: RuleInfo[]
  groups?: Record<string, string>
  plan?: Plan
  batch?: TrackPreview['batch']
  overlap?: string
  overlaps?: TrackPreview['overlaps']
  names?: TrackPreview['names']
  members?: TrackPreview['members']
  included?: string[]
  items?: (Preview & {
    links: { title: string; next: number }[]
    rebindings: { title: string; detail: string; choices: Record<string, string>; value: string }[]
  })[]
}

const titles: Record<string, string> = {
  savePlan: '保存研究方案',
  saveDefinition: '保存新版定义',
  upgrade: '选择性升级',
  startTrack: '手动发起跟踪',
  evaluate: '发布正式结果',
}

function Delta({ effect: e }: { effect: Partial<Preview> }) {
  return (
    <>
      {e.subjects != null && (
        <div>
          范围 {e.subjects} · 符合 {e.matched} · 信号 {e.changed}
          {e.unknown != null ? ' · 未知 ' + e.unknown : ''}
        </div>
      )}
      {e.diff && (
        <div>
          新增 {e.diff.added.length} · 移出 {e.diff.removed.length} · 保留 {e.diff.kept.length} · 未知{' '}
          {e.diff.unknown.length}
          {' · 范围增加 ' + e.diff.scopeAdded.length + '，移出 ' + e.diff.scopeRemoved.length}
        </div>
      )}
    </>
  )
}
function PlanTitle({ plan: p }: { plan: Plan }) {
  return (
    <b>
      {p.name} v{p.version} · {p.enabled ? (p.schedule === 'close' ? '每日收盘' : '手动运行') : '暂停'}
    </b>
  )
}
export function InvestmentEffect({ effect }: { effect: Record<string, unknown> }) {
  const e = effect as Effect
  const catalog = { rules: e.rules ?? [] }
  const plan = e.after ?? e.plan
  const rule = plan && sourceRule(catalog, plan)
  const ids = e.included ?? e.batch?.securityIds ?? []
  return (
    <div>
      <strong>
        {titles[e.operation]}　{e.targetDate ?? ''}
      </strong>
      {plan && (
        <div>
          <PlanTitle plan={plan} />
          <div>
            {scopeName(plan.scope, e.groups ?? {})} · {rule?.name ?? plan.ruleId} v{plan.ruleVersion}
          </div>
          {(plan.start || plan.end) && (
            <div>
              运行期 {plan.start ?? '不限'} 至 {plan.end ?? '不限'}
            </div>
          )}
          {plan.trigger && rule && <div>跟踪发起 · {triggerLabel(plan, rule)}</div>}
          {plan.stages?.map((s, i) => (
            <div key={i}>
              第 {i + 1} 段 · {s.name} · {stageLabel(catalog, plan, s)}
            </div>
          ))}
          {rule && !e.paramsDiff?.length && (
            <details>
              <summary>采用参数</summary>
              {Object.entries(plan.params).map(([k, v]) => (
                <div key={k}>
                  {rule.fields[k]?.label ?? k}　{v}
                  {rule.fields[k]?.unit}
                </div>
              ))}
            </details>
          )}
        </div>
      )}
      {e.paramsDiff?.map((d) => (
        <div key={d.label}>
          {d.label}　{d.before} → {d.after}
          {d.unit}
        </div>
      ))}
      {e.activeRounds != null && e.activeRounds > 0 && <div>{e.activeRounds} 个活动轮继续使用原依据</div>}
      {e.definition && (
        <div>
          {e.definition.name} · {e.changes?.join('、')}。不会切换已有方案。
          {e.impacted?.length ? '原有引用包含 ' + e.impacted.join('、') : ''}
        </div>
      )}
      {e.ruleKey && <div>发布完整方案，可能发起或推进跟踪。</div>}
      <Delta effect={e} />
      {e.batch && (
        <div>
          {e.batch.goal} · {e.batch.source} · {e.batch.start} · {ids.length} 只
          {e.batch.planName && (
            <div>
              {e.batch.planName} v{e.batch.planVersion}
            </div>
          )}
          {e.batch.stages.map((s, i) => (
            <div key={i}>
              第 {i + 1} 段 · {s.name} · {stageLabel(catalog, e.batch!.binding, s)}
            </div>
          ))}
          <details open={ids.length <= 5}>
            <summary>实际成员及起点</summary>
            {ids.map((sid) => {
              const value = e.members?.[sid]?.lock
              return (
                <div key={sid}>
                  {e.names?.[sid]} {sid} · {value ? value.date + ' ' + showValue(value) : '逐日滚动'}
                </div>
              )
            })}
          </details>
          {!!e.overlaps?.length && (
            <div>
              重叠成员{e.overlap === 'skip' ? '跳过' : '另开一轮'}
              {e.overlaps.map((o, i) => (
                <div key={i}>
                  {e.names?.[o.securityId]} {o.securityId} · {o.goal} · {o.start} · 已过 {o.age} 日，剩{' '}
                  {o.remaining} 日
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {e.operation === 'upgrade' && (
        <div>
          一起更新 {e.items?.length} 份方案及所需依赖，重评有效方案。现有跟踪不切换。
          {e.items?.map((r) => (
            <div key={r.after.id}>
              <PlanTitle plan={r.after} />
              {r.links.map((l, i) => (
                <div key={i}>
                  {l.title} → v{l.next}
                </div>
              ))}
              {r.rebindings.map((b, i) => (
                <div key={i}>
                  {b.title} · {b.detail} → {b.choices[b.value]}
                </div>
              ))}
              <Delta effect={r} />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
