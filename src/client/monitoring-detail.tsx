/**
 * 监控命中依据面板：本次读数、超出量、前次同规则结果与可执行动作。
 *
 * 宽栏作为右侧依据栏常驻，窄栏作为榜单行下方就地展开的内容；两种位置用同一个
 * 组件，避免「窄栏看到的依据和宽栏看到的不一样」。
 * @module client/monitoring-detail
 */

import { useListPage } from './pagination.tsx'
import * as React from 'react'
import { securityName } from './monitoring-views.tsx'

import type { ObservationSecurity } from '../contracts/api.ts'
import type {
  MonitorEvidence,
  MonitorHitDetail,
  MonitorHit,
  MonitorReviewView,
  MonitorRuleKey,
} from '../contracts/monitoring.ts'
import { GroupStarSection } from './observation-stars.tsx'
import { AttachReferenceButton } from './reference.tsx'
import { MarketChart } from './market-chart.tsx'
import {
  claimOf,
  directionView,
  formatValue,
  labelOf,
  readoutOf,
  type HitEvent,
} from './monitoring-model.ts'

/** 后台读取前次结果的状态；打开详情时一并读取。 */
export interface PreviousState {
  loading: boolean
  error: string | null
}

function HitReference({ detail, hideUnavailable = false }: { detail: MonitorHit; hideUnavailable?: boolean }): React.ReactElement | null {
  const monitoring = {
    targetDate: detail.targetDate,
    ruleKeys: detail.ruleKeys,
    evaluationIds: detail.evidence.map((entry) => entry.evaluationId),
  }
  if (detail.securityId !== null) {
    return <AttachReferenceButton securityId={detail.securityId} code={detail.code ?? ''} name={detail.name}
      source="monitoring-hits" groupId={detail.groupId} hideUnavailable={hideUnavailable} monitoring={monitoring} />
  }
  if (detail.subjectKind !== 'group') return null
  return <AttachReferenceButton observationGroupId={detail.subjectId} name={detail.name}
    source="monitoring-hits" hideUnavailable={hideUnavailable} monitoring={monitoring} />
}

const DIRECTION_OF: Record<string, 'up' | 'down' | 'mixed' | null> = {
  up: 'up',
  down: 'down',
  mixed: 'mixed',
}

function Gauge({ evidence }: { evidence: MonitorEvidence }): React.ReactElement | null {
  const readout = readoutOf(evidence.ruleKey, evidence.measurements, evidence.thresholds, evidence.direction)
  if (readout.margin === null) return null
  const cap = Math.max(0.2, Math.abs(readout.margin) * 1.2)
  const position = Math.min(96, Math.max(4, 50 + (readout.margin / cap) * 46))
  return (
    <div className="ds-monitor-gauge" aria-label={`距条件 ${readout.marginText}`}>
      <div className="ds-monitor-gauge-head">
        <span>{readout.conditionLabel} {readout.condition}</span>
        <b>{readout.marginText}</b>
      </div>
      <div className="ds-monitor-gauge-line" aria-hidden="true">
        <i style={{ left: `${position}%` }} />
      </div>
      <small>中线为触发条件</small>
    </div>
  )
}

/** 只预览榜单已返回的依据，打开详情时才记录浏览。 */
export function EvidencePreview({ event, onOpen, onOpenSecurityDetail }: {
  event: HitEvent
  onOpen: () => void
  onOpenSecurityDetail?: (securityId: string) => void
}): React.ReactElement {
  const { evidence } = event
  const readout = readoutOf(event.ruleKey, evidence.measurements, evidence.thresholds, evidence.direction)
  const direction = directionView(event.direction)
  return (
    <section className="ds-monitor-detail ds-monitor-evidence-preview" aria-label="榜首依据预览">
      <header className="ds-monitor-detail-head">
        <div>
          <span className="ds-monitor-preview-label">榜首依据</span>
          <h2>{securityName(event, onOpenSecurityDetail)} {event.code === null ? null : <small>{event.code}</small>}</h2>
          <p>{event.date} · {event.ruleKey} · v{evidence.ruleVersion}</p>
        </div>
        <span className={`ds-monitor-dir is-${direction.tone}`}>{direction.label}</span>
      </header>
      <div className="ds-monitor-detail-claim">
        <p>{claimOf(evidence)}</p>
        <Gauge evidence={evidence} />
        <dl className="ds-monitor-preview-readings">
          <div><dt>{readout.metricLabel}</dt><dd>{readout.metric}</dd></div>
          <div><dt>{readout.contextLabel}</dt><dd>{readout.context}</dd></div>
        </dl>
      </div>
      <div className="ds-monitor-detail-actions">
        <button type="button" className="ds-monitor-quiet" onClick={onOpen}>查看完整依据</button>
      </div>
    </section>
  )
}

export interface DetailPanelProps {
  detail: MonitorHitDetail | null
  loading: boolean
  error: string | null
  /** 详情里当前展示的规则；同日多规则可切换。 */
  ruleKey: MonitorRuleKey | null
  onChooseRule: (ruleKey: MonitorRuleKey) => void
  dates: readonly string[]
  onChooseDate: (date: string) => void
  previous: PreviousState
  viewError: string | null
  viewRetryable: boolean
  onRetryView: () => void
  busy: boolean
  starSecurity: ObservationSecurity | null
  starLoading: boolean
  starError: string | null
  onOpenSecurityDetail?: (securityId: string) => void
  onPrepareReview: () => void
  onStarsChanged: () => void | Promise<void>
  /** 窄栏就地展开时的「收起依据」。 */
  onClose?: () => void
  /** 窄栏标注，用于隐藏部分重复信息。 */
  inline?: boolean
}

/** 命中依据：先一句结论，再读数、超出量与历史对照。 */
export function DetailPanel(props: DetailPanelProps): React.ReactElement {
  const { detail } = props
  if (props.loading && detail === null) {
    return <section className="ds-monitor-detail is-bare" aria-label="正在读取依据"><p className="ds-monitor-feedback" role="status">正在读取依据…</p></section>
  }
  if (props.error !== null && detail === null) {
    return (
      <section className="ds-monitor-detail is-bare" aria-label="依据读取失败">
        <p className="ds-monitor-feedback is-error" role="alert">{props.error}</p>
        {props.onClose === undefined ? null : <button type="button" className="ds-monitor-quiet" onClick={props.onClose}>收起依据</button>}
      </section>
    )
  }
  if (detail === null) {
    return (
      <section className="ds-monitor-detail is-bare" aria-label="命中依据">
        <p className="ds-monitor-feedback">选择榜单行、矩阵格子或简报条目，查看该次评估的读数与前次结果。</p>
      </section>
    )
  }
  const evidence = detail.evidence.find((item) => item.ruleKey === props.ruleKey) ?? detail.evidence[0]
  if (evidence === undefined) {
    return <section className="ds-monitor-detail is-bare" aria-label="命中依据"><p className="ds-monitor-feedback">这条提示没有可展示的依据。</p></section>
  }
  const readout = readoutOf(evidence.ruleKey, evidence.measurements, evidence.thresholds, evidence.direction)
  const direction = directionView(DIRECTION_OF[evidence.direction ?? ''] ?? null)
  const previous = detail.previous.filter((item) => item.ruleKey === evidence.ruleKey)
  const readings = Object.entries(evidence.measurements)
    .filter(([, value]) => value !== null && value !== undefined && typeof value !== 'object')
  const thresholds = Object.entries(evidence.thresholds)
    .filter(([, value]) => value !== null && value !== undefined && typeof value !== 'object')
  return (
    <section className="ds-monitor-detail" aria-label={`${detail.name}的评估依据`}>
      <header className="ds-monitor-detail-head">
        <div className="ds-monitor-detail-title">
          <h2>{securityName(detail, props.onOpenSecurityDetail)}</h2>
          <small>{detail.subjectKind === 'group' ? '观察组' : detail.code ?? detail.securityId}</small>
          <span className={`ds-monitor-dir is-${direction.tone}`}>{direction.label}</span>
        </div>
        <p className="ds-monitor-detail-meta">
          {detail.targetDate} · {evidence.ruleKey} {readout.metricLabel} · v{evidence.ruleVersion}
          {detail.subjectKind === 'group' ? ' · 观察组' : ''}
        </p>
        {props.dates.length < 2 ? null : (
          <label className="ds-monitor-detail-date">
            <span>命中日</span>
            <select value={detail.targetDate} onChange={(event) => props.onChooseDate(event.target.value)}>
              {props.dates.map((date) => <option key={date} value={date}>{date}</option>)}
            </select>
          </label>
        )}
        {detail.evidence.length <= 1 ? null : (
          <div className="ds-monitor-detail-rules" role="group" aria-label="同日命中规则">
            {detail.evidence.map((item) => (
              <button key={item.ruleKey} type="button" aria-pressed={item.ruleKey === evidence.ruleKey}
                onClick={() => props.onChooseRule(item.ruleKey)}>{item.ruleKey}</button>
            ))}
          </div>
        )}
      </header>

      <div className="ds-monitor-detail-claim">
        <p>{claimOf(evidence)}</p>
        <Gauge evidence={evidence} />
      </div>

      <dl className="ds-monitor-readings">
        <div><dt>{readout.metricLabel}</dt><dd>{readout.metric}</dd></div>
        <div><dt>{readout.conditionLabel}</dt><dd>{readout.condition}</dd></div>
        <div><dt>{readout.contextLabel}</dt><dd>{readout.context}</dd></div>
        <div><dt>超出</dt><dd className="is-accent">{readout.marginText}</dd></div>
      </dl>

      {props.viewError === null ? null : (
        <p className="ds-monitor-caption is-error" role="alert">
          {props.viewError}
          {props.viewRetryable
            ? <button type="button" className="ds-monitor-quiet is-inline" onClick={props.onRetryView}>用原请求核对</button>
            : null}
        </p>
      )}
      {props.previous.loading ? <p className="ds-monitor-caption" role="status">正在读取前次同规则结果…</p> : null}
      {props.previous.error === null ? null : <p className="ds-monitor-caption is-error">{props.previous.error}</p>}

      <section className="ds-monitor-detail-block" aria-label="前次同规则">
        <h3>前次同规则</h3>
        {previous.length === 0 ? <p className="ds-monitor-caption">当前发布记录里没有更早的同规则结果。</p> : previous.slice(0, 3).map((item, index) => (
          <div key={`${item.targetDate}:${index}`} className="ds-monitor-previous">
            <span>{item.targetDate}</span>
            <b>{item.matched ? '命中' : '未命中'}</b>
            <small>{readoutFor(evidence.ruleKey, item.measurements)}</small>
          </div>
        ))}
      </section>

      {detail.reviewedBy.length === 0 ? null : (
        <p className="ds-monitor-caption">已被 {detail.reviewedBy.length} 次复盘引用：{detail.reviewedBy.map((item) => item.label).join('、')}</p>
      )}
      {detail.newRuleKeys === undefined || detail.newRuleKeys.length === 0 ? null : (
        <p className="ds-monitor-caption">相对前次评估新增原因/方向：{detail.newRuleKeys.join('、')}。</p>
      )}

      <details className="ds-monitor-tech">
        <summary>读数与阈值明细</summary>
        <dl className="ds-monitor-tech-grid">
          {readings.map(([key, value]) => <div key={key}><dt>{labelOf(key)}</dt><dd>{formatValue(value)}</dd></div>)}
          {thresholds.map(([key, value]) => <div key={`t-${key}`}><dt>条件 · {labelOf(key)}</dt><dd>{formatValue(value)}</dd></div>)}
        </dl>
        <dl className="ds-monitor-tech-grid">
          <div><dt>数据状态</dt><dd>{evidence.dataStatus === 'evaluated' ? '已评估' : evidence.dataStatus === 'insufficient' ? '数据不足' : '状态待确认'}</dd></div>
          <div><dt>依据说明</dt><dd>{evidence.reasons.join('；') || '—'}</dd></div>
        </dl>
        <details><summary>原始依据</summary><pre>{JSON.stringify(evidence, null, 2)}</pre></details>
      </details>

      {detail.securityId === null ? null : (
        <details className="ds-monitor-tech">
          <summary>所在观察组与星标</summary>
          {props.starLoading && props.starSecurity === null ? <p className="ds-monitor-caption">正在读取所在观察组…</p>
            : props.starSecurity === null
              ? <p className="ds-monitor-caption">{props.starError ?? '所在观察组读取失败，请点击股票名称进入证券详情设置星标。'}</p>
              : <GroupStarSection key={props.starSecurity.securityId} security={props.starSecurity} allowJoin onChanged={props.onStarsChanged} />}
        </details>
      )}

      {detail.securityId === null ? null : (
        <details className="ds-monitor-tech">
          <summary>价格走势</summary>
          <p className="ds-monitor-caption">
            {detail.market.adjustLabel}{detail.market.firstDate === null ? '' : ` · 已保存 ${detail.market.firstDate} 起`}
          </p>
          <MarketChart key={detail.securityId} securityId={detail.securityId} name={detail.name} code={detail.code ?? ''} />
        </details>
      )}

      <footer className="ds-monitor-detail-actions">
        <HitReference detail={detail} />
        <button type="button" className="ds-monitor-quiet" disabled={props.busy} onClick={props.onPrepareReview}>准备复盘</button>
        {props.onClose === undefined ? null : <button type="button" className="ds-monitor-quiet" onClick={props.onClose}>收起依据</button>}
      </footer>
    </section>
  )
}

function readoutFor(ruleKey: MonitorRuleKey, measurements: Record<string, unknown>): string {
  const metric = labelOf({
    R1: 'returnPct',
    R2: 'close',
    R3: 'volumeRatio',
    R5: 'repairPct',
    R6: 'breadthUpPct',
    R9: 'minBandwidthPct',
  }[ruleKey])
  const key = {
    R1: 'returnPct',
    R2: 'close',
    R3: 'volumeRatio',
    R5: 'repairPct',
    R6: 'breadthUpPct',
    R9: 'minBandwidthPct',
  }[ruleKey]
  return `${metric} ${formatValue(measurements[key])}`
}

/** 已留存复盘的读回：按留存时的结果 ID 展示原版依据，不重新评估。 */
export function SavedReviewPanel(props: {
  onOpenSecurityDetail?: (securityId: string) => void
  review: MonitorReviewView | null
  loading: boolean
  error: string | null
  onClose: () => void
}): React.ReactElement | null {
  const page = useListPage('复盘结果', props.review?.results ?? [], 15, props.review?.review.reviewId)
  if (props.loading) return <section className="ds-monitor-readback" role="status">正在按留存结果读回…</section>
  if (props.error !== null) {
    return <section className="ds-monitor-readback" role="alert">{props.error}<button type="button" className="ds-monitor-quiet is-inline" onClick={props.onClose}>关闭</button></section>
  }
  if (props.review === null) return null
  const { review, results } = props.review
  return (
    <section className="ds-monitor-readback" aria-label="已留存复盘读回">
      <div className="ds-monitor-readback-head">
        <h3>{review.label}</h3>
        <span>{review.startDate} — {review.endDate} · 固定 {review.resultCount} 条结果</span>
        <button type="button" className="ds-monitor-quiet" onClick={props.onClose}>关闭读回</button>
      </div>
      <p className="ds-monitor-caption">
        按留存时的结果读回，之后补数、新规则版本或重新评估不会改写这里的内容。
      </p>
      {page.pager}
      {results.length === 0 ? <p className="ds-monitor-caption">这次复盘留存时没有匹配的提示。</p> : (
        <ul className="ds-monitor-readback-list">
          {page.items.map((hit) => (
            <li key={`${hit.targetDate}|${hit.subjectKind}|${hit.subjectId}`}>
              <details>
                <summary>
                  <strong>{securityName(hit, props.onOpenSecurityDetail)}</strong>
                  <span>{hit.targetDate}</span>
                  <span>{hit.evidence.map((item) => `${item.ruleKey} ${readoutFor(item.ruleKey, item.measurements)}`).join('、')}</span>
                  <small>{directionView(hit.direction).label}</small>
                </summary>
                {hit.evidence.map((item) => {
                  const facts = readoutOf(item.ruleKey, item.measurements, item.thresholds, item.direction)
                  return <p key={item.evaluationId}>{item.ruleKey} · v{item.ruleVersion} · 实测 {facts.metricLabel} {facts.metric} · 条件 {facts.conditionLabel} {facts.condition}</p>
                })}
              </details>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

