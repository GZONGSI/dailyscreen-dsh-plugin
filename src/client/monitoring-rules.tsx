/**
 * 监控规则的两块界面：当前榜单的规则设置（RuleCard）与规则分析页。
 *
 * 规则设置沿用 Core 的版本契约：只提交当前规则、保留已读版本、冲突后保留输入。
 * 规则分析按评估日读回覆盖、采用的版本与配置差异，并提供回到当天榜单的入口。
 * @module client/monitoring-rules
 */

import * as React from 'react'

import type { ObservationGroup } from '../contracts/api.ts'
import {
  MONITOR_RULE_FIELDS,
  MONITOR_RULE_KEYS,
  type MonitorHit,
  type MonitorHitsView,
  type MonitorRule,
  type MonitorRuleKey,
  type MonitorRuleUpdateInput,
  type MonitorRuleUpdateResult,
  type MonitorRuleVersion,
  type MonitorStatusView,
} from '../contracts/monitoring.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'
import { rejected } from './commands.ts'
import { messageOf } from './error.ts'
import { formatValue, labelOf } from './monitoring-model.ts'
import { RuleChip } from './monitoring-views.tsx'
import { button, errorText, note, row, stack, table, td, th } from './theme.ts'

type RuleWithVersions = MonitorRule & { versions: MonitorRuleVersion[] }

type RuleUpdateDraft = Omit<MonitorRuleUpdateInput, 'ruleKey'>

interface PendingCommand<T> {
  requestId: string
  input: T
}

/** 规则范围里的观察组列表；缺失或旧字段按“全部观察组”处理。 */
function scopeGroupIdsOf(scope: Record<string, unknown>): string[] {
  const raw = scope.groupIds
  return Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string' && item !== '')
    : []
}

function formatStamp(value: string | null): string {
  if (value === null || value === '') return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date).replace(/\//g, '-')
}

function pairsText(record: Record<string, unknown>, max = 4): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(record)) {
    if (value === null || value === undefined) continue
    parts.push(`${labelOf(key)} ${formatValue(value)}`)
    if (parts.length >= max) break
  }
  return parts.join(' · ')
}

function groupName(groupId: string, groups: readonly ObservationGroup[]): string {
  return groups.find((group) => group.groupId === groupId)?.name ?? groupId
}

/** 当前榜单的规则设置：启停、已知参数、作用范围与版本历史。 */
export function RuleCard(props: {
  rule: RuleWithVersions
  disabled: boolean
  groups: readonly ObservationGroup[]
  groupsError?: string | null
  onReloadGroups?: () => void | Promise<void>
  onChanged: (result: MonitorRuleUpdateResult) => void | Promise<void>
  onReload: () => void | Promise<void>
  onNotice?: (message: string) => void
}): React.ReactElement {
  const { rule } = props
  const fields = MONITOR_RULE_FIELDS[rule.ruleKey]
  const [enabled, setEnabled] = React.useState(rule.enabled)
  const readDrafts = (params: Record<string, unknown>): Record<string, string> => {
    const initial: Record<string, string> = {}
    for (const field of fields) {
      const value = params[field.key]
      if (value === undefined || value === null) initial[field.key] = ''
      else if (Array.isArray(value)) initial[field.key] = value.map((item) => String(item)).join('、')
      else initial[field.key] = String(value)
    }
    return initial
  }
  const [drafts, setDrafts] = React.useState(() => readDrafts(rule.params))
  const [scopeGroupIds, setScopeGroupIds] = React.useState<string[]>(() => scopeGroupIdsOf(rule.scope))
  const baseline = React.useRef({ drafts, enabled, scopeGroupIds })
  const [pending, setPending] = React.useState<PendingCommand<RuleUpdateDraft> | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [showVersions, setShowVersions] = React.useState(false)
  const [draftVersion, setDraftVersion] = React.useState(rule.version)
  const [versionConflict, setVersionConflict] = React.useState(false)
  const locked = props.disabled || busy

  const buildParams = (): Record<string, unknown> => {
    const params: Record<string, unknown> = { ...rule.params }
    for (const field of fields) {
      const raw = (drafts[field.key] ?? '').trim()
      if (raw === '') continue
      if (field.kind === 'number') {
        const value = Number(raw)
        if (Number.isFinite(value)) params[field.key] = value
      } else if (field.kind === 'number-list') {
        params[field.key] = raw
          .split(/[,，、\s]+/)
          .filter((token) => token !== '')
          .map((token) => (Number.isFinite(Number(token)) ? Number(token) : token))
      } else {
        params[field.key] = raw.split(/[,，、\s]+/).filter((token) => token !== '')
      }
    }
    return params
  }

  /** R6 的作用观察组；其它规则沿用 Core 已有的范围，不主动改写。 */
  const buildScope = (): Record<string, unknown> | undefined => {
    if (rule.ruleKey !== 'R6') return undefined
    return { groupIds: [...scopeGroupIds] }
  }

  const toggleScopeGroup = (groupId: string, checked: boolean): void => {
    setScopeGroupIds((current) => checked
      ? [...current.filter((id) => id !== groupId), groupId]
      : current.filter((id) => id !== groupId))
  }

  const submit = async (retry = false): Promise<void> => {
    if (busy || (pending !== null && !retry)) return
    const operation: PendingCommand<RuleUpdateDraft> = retry && pending !== null
      ? pending
      : {
          requestId: crypto.randomUUID(),
          input: {
            enabled,
            params: buildParams(),
            scope: buildScope(),
            expectedVersion: draftVersion,
          },
        }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await api.updateMonitorRule(operation.requestId, {
        ruleKey: rule.ruleKey,
        enabled: operation.input.enabled,
        params: operation.input.params,
        ...(operation.input.scope === undefined ? {} : { scope: operation.input.scope }),
        expectedVersion: operation.input.expectedVersion,
      })
      setPending(null)
      const committed = {
        drafts: readDrafts(result.rule.params),
        enabled: result.rule.enabled,
        scopeGroupIds: scopeGroupIdsOf(result.rule.scope),
      }
      baseline.current = committed
      setDrafts(committed.drafts)
      setEnabled(committed.enabled)
      setScopeGroupIds(committed.scopeGroupIds)
      setDraftVersion(result.rule.version)
      setVersionConflict(false)
      setNotice(result.nextStep)
      await props.onChanged(result)
    } catch (cause) {
      if (rejected(cause)) {
        setPending(null)
        if (cause instanceof ApiFailure && cause.code === 'state-conflict') {
          const message = '规则已有新版本。请核对当前配置后，继续提交保留的输入。'
          setVersionConflict(true)
          setError(message)
          props.onNotice?.(message)
          await props.onReload()
        } else {
          setError(messageOf(cause))
        }
      } else {
        setPending(operation)
        setError('没有拿到规则更新的确定结果；可用原请求核对，不会重复生成版本。')
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="ds-monitor-rule-card" aria-label={`${rule.ruleKey} 规则设置`}>
      <div className="ds-monitor-rule-head">
        <RuleChip ruleKey={rule.ruleKey} />
        <span className={`ds-monitor-badge ${enabled ? 'is-ok' : 'is-idle'}`}>{enabled ? '已启用' : '已停用'}</span>
        <small>当前 v{rule.version} · 更新于 {formatStamp(rule.updatedAt)}</small>
        <span style={{ flex: 1 }} />
        <button type="button" style={button(false)} onClick={() => setShowVersions((value) => !value)}>
          {showVersions ? '收起版本历史' : `版本历史（${rule.versions.length}）`}
        </button>
      </div>
      <p className="ds-monitor-caption">{MONITOR_RULE_FIELDS[rule.ruleKey] === undefined ? '' : ruleDetailText(rule.ruleKey)}</p>
      <label style={{ ...row, fontSize: 14 }}>
        <input type="checkbox" checked={enabled} disabled={locked || pending !== null}
          onChange={(event) => setEnabled(event.target.checked)} />
        <span>启用这条规则</span>
      </label>
      <div className="ds-monitor-rule-fields">
        {fields.map((field) => (
          <label key={field.key} className="ds-monitor-field">
            <span>{field.label}</span>
            <input type="text" inputMode={field.kind === 'text-list' ? 'text' : 'decimal'}
              value={drafts[field.key] ?? ''} disabled={locked || pending !== null}
              onChange={(event) => setDrafts((values) => ({ ...values, [field.key]: event.target.value }))} />
          </label>
        ))}
      </div>
      {rule.ruleKey === 'R6' ? (
        <section className="ds-monitor-rule-scope" aria-label="作用观察组">
          <div style={row}>
            <span className="ds-monitor-caption">作用观察组（不选 = 全部观察组）</span>
            {props.onReloadGroups === undefined ? null : (
              <button type="button" style={button(false)} disabled={locked || pending !== null}
                onClick={() => void props.onReloadGroups?.()}>重新读取观察组</button>
            )}
          </div>
          {props.groupsError === null || props.groupsError === undefined ? null : (
            <span className="ds-monitor-caption is-error">观察组列表读取失败：{props.groupsError}</span>
          )}
          {props.groups.length === 0 ? <span className="ds-monitor-caption">还没有读到观察组；不选表示统计全部观察组。</span> : (
            <div className="ds-monitor-scope-groups">
              {props.groups.map((group) => (
                <label key={group.groupId} style={{ ...row, fontSize: 13 }}>
                  <input type="checkbox" checked={scopeGroupIds.includes(group.groupId)} disabled={locked || pending !== null}
                    onChange={(event) => toggleScopeGroup(group.groupId, event.target.checked)} />
                  <span>{group.name}</span>
                </label>
              ))}
            </div>
          )}
          <span className="ds-monitor-caption">
            当前范围：{scopeGroupIds.length === 0 ? '全部观察组' : scopeGroupIds.map((groupId) => groupName(groupId, props.groups)).join('、')}（提交后生成新版本；留空表示全部组。）
          </span>
        </section>
      ) : null}
      {notice === null ? null : <p className="ds-monitor-caption" role="status">{notice}</p>}
      {error === null ? null : <p style={errorText} role="alert">{error}</p>}
      {versionConflict ? (
        <div style={stack}>
          <span className="ds-monitor-caption">当前 v{rule.version} · {pairsText(rule.params, Object.keys(rule.params).length)}</span>
          <button type="button" style={button(false)} disabled={locked || rule.version === draftVersion} onClick={() => {
            const latest = { drafts: readDrafts(rule.params), enabled: rule.enabled, scopeGroupIds: scopeGroupIdsOf(rule.scope) }
            const original = baseline.current
            setDrafts(Object.fromEntries(fields.map(({ key }) => [key,
              drafts[key] === original.drafts[key] ? latest.drafts[key]! : drafts[key]!,
            ])))
            if (enabled === original.enabled) setEnabled(latest.enabled)
            const added = scopeGroupIds.filter((id) => !original.scopeGroupIds.includes(id))
            const removed = original.scopeGroupIds.filter((id) => !scopeGroupIds.includes(id))
            setScopeGroupIds([...new Set([...latest.scopeGroupIds.filter((id) => !removed.includes(id)), ...added])])
            baseline.current = latest
            setDraftVersion(rule.version)
            setVersionConflict(false)
            setError(null)
          }}>采用当前版本继续编辑</button>
        </div>
      ) : null}
      <div style={row}>
        <button type="button" style={button(true)} disabled={locked || pending !== null || versionConflict} onClick={() => void submit()}>
          {busy ? '正在提交…' : '提交规则修改'}
        </button>
        {pending === null ? null : (
          <button type="button" style={button(false)} disabled={busy} onClick={() => void submit(true)}>用原请求核对规则更新</button>
        )}
      </div>
      {showVersions ? (
        <div style={{ overflowX: 'auto' }}>
          <table style={table}>
            <thead>
              <tr><th style={th}>版本</th><th style={th}>启停</th><th style={th}>参数</th><th style={th}>更新于</th><th style={th}>操作者</th></tr>
            </thead>
            <tbody>
              {rule.versions.map((version) => (
                <tr key={version.version}>
                  <td style={td}>v{version.version}</td>
                  <td style={td}>{version.enabled ? '启用' : '停用'}</td>
                  <td style={{ ...td, maxWidth: 420 }}>{pairsText(version.params, Object.keys(version.params).length)}</td>
                  <td style={td}>{formatStamp(version.createdAt)}</td>
                  <td style={td}>{version.actorId}</td>
                </tr>
              ))}
              {rule.versions.length === 0 ? <tr><td style={td} colSpan={5}><span style={note}>还没有历史版本记录。</span></td></tr> : null}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  )
}

function ruleDetailText(ruleKey: MonitorRuleKey): string {
  return {
    R1: '曾搁置或暂不关注的入选股票，累计涨幅与期间回撤同时满足条件。',
    R2: '日收盘价突破此前区间的高点或低点。',
    R3: '当日成交量相对前期均量放大，并达到同方向涨跌条件。',
    R5: '阶段回撤后出现明确修复。',
    R6: '按同一窗口统计组内方向、涨跌幅中位数与覆盖。',
    R9: '布林带宽处于低位后突破上轨或下轨。',
  }[ruleKey]
}

export interface RuleAnalysisProps {
  day: string | null
  ruleKey: '' | MonitorRuleKey
  rules: RuleWithVersions[]
  status: MonitorStatusView | null
  groupOptions: ObservationGroup[]
  factsToken: number
  onOpenDay: (date: string) => void
  onOpenRule: (ruleKey: MonitorRuleKey) => void
}

/** 规则分析：所选评估日的覆盖、采用的版本与配置差异。 */
export function RuleAnalysis(props: RuleAnalysisProps): React.ReactElement {
  const [result, setResult] = React.useState<MonitorHitsView | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [selectedRule, setSelectedRule] = React.useState<MonitorRuleKey | ''>(props.ruleKey)
  const day = props.day
  const runningDates = props.status?.running?.targetDates ?? []

  // 顶部规则条变化时同步诊断的规则；只在用户没有手动改选时以顶部为准。
  React.useEffect(() => {
    setSelectedRule(props.ruleKey)
  }, [props.ruleKey])

  React.useEffect(() => {
    if (day === null) return
    let active = true
    setLoading(true)
    setResult(null)
    setError(null)
    void api.fetchMonitoringHits({ date: day, limit: 1 }).then((view) => {
      if (active) setResult(view)
    }).catch((cause) => {
      if (active) setError(messageOf(cause))
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [day, props.factsToken])

  const totals = result?.totals.rules ?? []
  const coverage = totals.reduce((sum, entry) => ({
    evaluated: sum.evaluated + entry.evaluated,
    insufficient: sum.insufficient + entry.insufficient,
    unknown: sum.unknown + entry.unknown,
  }), { evaluated: 0, insufficient: 0, unknown: 0 })
  const rules = props.rules
  const active = selectedRule === '' ? null : rules.find((rule) => rule.ruleKey === selectedRule) ?? null
  const versions = active?.versions ?? []
  const dayTotal = active === null ? undefined : totals.find((total) => total.ruleKey === active.ruleKey)
  const dayVersion = dayTotal?.ruleVersion ?? null
  const current = dayVersion === null ? null : versions.find((version) => version.version === dayVersion) ?? null
  const earlier = current === null ? null : versions.filter((version) => version.version < current.version)
    .sort((left, right) => right.version - left.version)[0] ?? null
  const changed = current !== null && earlier !== null
    ? [...new Set([...Object.keys(earlier.params), ...Object.keys(current.params)])]
      .filter((key) => JSON.stringify(current.params[key]) !== JSON.stringify(earlier.params[key]))
    : []
  const pending = day !== null && (props.status?.pendingDates.includes(day) || runningDates.includes(day))

  return (
    <section className="ds-monitor-analysis" aria-label="规则分析">
      <div className="ds-monitor-analysis-head">
        <div>
          <h2>评估覆盖与诊断</h2>
          <p>{day === null ? '还没有可诊断的评估日。' : `${day} · ${selectedRule === '' ? '全部规则' : selectedRule}`}</p>
        </div>
        {day === null ? null : <button type="button" className="ds-monitor-quiet" onClick={() => props.onOpenDay(day)}>看当天榜单</button>}
      </div>
      {props.status === null ? null : (
        <div className="ds-monitor-analysis-status">
          <span>最近已评估 <b>{props.status.latestEvaluatedDate ?? '—'}</b></span>
          <span>目标交易日 <b>{props.status.latestTargetDate ?? '—'}</b>{pending ? ' · 待评估' : ''}</span>
          {props.status?.running == null ? null : <span className="is-warn">正在评估 {props.status.running.targetDates.join('、')}</span>}
        </div>
      )}
      {loading ? <p className="ds-monitor-feedback" role="status">正在读取评估覆盖…</p> : null}
      {error !== null ? <p className="ds-monitor-feedback is-error" role="alert">{error}</p> : null}
      {loading || result === null ? null : (
        <>
          <div className="ds-monitor-analysis-callout">
            {coverage.evaluated} 项已评估 · {coverage.insufficient} 项数据不足
            {coverage.unknown === 0 ? '' : ` · ${coverage.unknown} 项状态待确认`}
            {result.emptyReason === 'insufficient-coverage' ? ' · 当天行情覆盖不足' : ''}
          </div>
          <div className="ds-monitor-analysis-grid">
            <section className="ds-monitor-stats-block" aria-label="按规则核对覆盖">
              <div className="ds-monitor-block-head"><h3>按规则核对覆盖</h3><span>{day}</span></div>
              <table className="ds-monitor-table is-compact">
                <thead>
                  <tr><th scope="col">规则</th><th scope="col" className="ds-monitor-num">已评</th>
                    <th scope="col" className="ds-monitor-num">命中</th><th scope="col" className="ds-monitor-num">不足</th>
                    <th scope="col">采用</th></tr>
                </thead>
                <tbody>
                  {MONITOR_RULE_KEYS.map((ruleKey) => {
                    const total = totals.find((entry) => entry.ruleKey === ruleKey)
                    return (
                      <tr key={ruleKey} data-current={selectedRule === ruleKey || undefined}>
                        <th scope="row">
                          <button type="button" className="ds-monitor-subject" onClick={() => setSelectedRule(ruleKey)}>
                            <span>{ruleKey}</span>
                          </button>
                        </th>
                        <td className="ds-monitor-num">{total?.evaluated ?? 0}</td>
                        <td className="ds-monitor-num">{total?.matched ?? 0}</td>
                        <td className="ds-monitor-num">{total?.insufficient ?? 0}</td>
                        <td>{total === undefined ? '未发布' : `v${total.ruleVersion}`}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </section>
            <section className="ds-monitor-stats-block" aria-label="规则版本与差异">
              <div className="ds-monitor-block-head"><h3>规则版本与差异</h3><span>{dayVersion === null ? '当天未发布' : `当天采用 v${dayVersion}`}</span></div>
              {active === null ? <p className="ds-monitor-caption">在上表选一条规则，核对采用的版本与配置差异。</p> : (
                <>
                  <dl className="ds-monitor-analysis-facts">
                    <div><dt>当前版本</dt><dd>v{active.version} · {active.enabled ? '启用' : '停用'}</dd></div>
                    <div><dt>当天采用</dt><dd>{current === null ? '未发布' : `v${current.version}`}</dd></div>
                    <div><dt>参数</dt><dd>{pairsText(active.params, Object.keys(active.params).length) || '—'}</dd></div>
                    <div><dt>作用范围</dt><dd>{active.ruleKey === 'R6'
                      ? scopeGroupIdsOf(active.scope).map((id) => groupName(id, props.groupOptions)).join('、') || '全部观察组'
                      : '评估范围内的证券'}</dd></div>
                    <div><dt>更新时间</dt><dd>{formatStamp(active.updatedAt)}</dd></div>
                  </dl>
                  {earlier === null ? <p className="ds-monitor-caption">还没有更早的版本可对照。</p> : (
                    <div className="ds-monitor-analysis-diff">
                      <span className="ds-monitor-caption">与 v{earlier.version} 对照</span>
                      {changed.length === 0 ? <span className="ds-monitor-caption">参数相同</span> : changed.map((key) => (
                        <span key={key} className="ds-monitor-caption">
                          {labelOf(key)}：{formatValue(earlier.params[key])} → <b>{formatValue(current?.params[key])}</b>
                        </span>
                      ))}
                      {earlier.enabled !== active.enabled ? <span className="ds-monitor-caption">启停：{earlier.enabled ? '启用' : '停用'} → {active.enabled ? '启用' : '停用'}</span> : null}
                    </div>
                  )}
                  <div className="ds-monitor-analysis-actions">
                    <button type="button" className="ds-monitor-quiet" onClick={() => props.onOpenRule(active.ruleKey)}>查看该规则命中</button>
                  </div>
                </>
              )}
            </section>
          </div>
        </>
      )}
    </section>
  )
}

/** 规则分析页需要从命中视图里读到的类型别名（供测试或后续扩展）。 */
export type { MonitorHit }
