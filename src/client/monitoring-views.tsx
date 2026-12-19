/**
 * 监控工作台的四个内层视图：榜单、矩阵、简报与统计。
 *
 * 四个视图消费同一份「命中事件」与当天的逐项评估事实，只改变呈现方式：
 * 榜单比读数与超出量，矩阵比规则 × 主体，简报按规则展开依据，统计核对覆盖与命中率。
 * @module client/monitoring-views
 */

import * as React from 'react'

import {
  MONITOR_RULE_KEYS,
  MONITOR_RULE_LABELS,
  type MonitorGridSubject,
  type MonitorGridView,
  type MonitorReview,
  type MonitorRuleKey,
  type MonitorRuleTotals,
} from '../contracts/monitoring.ts'
import {
  CELL_LABELS,
  cellOf,
  directionView,
  hitRate,
  readoutOf,
  type CellStatus,
  type CoOccurrence,
  type HitEvent,
  type SubjectSummary,
} from './monitoring-model.ts'

const SHORT_RULES: Record<MonitorRuleKey, string> = {
  R1: '入选后走稳',
  R2: '近期新高低',
  R3: '放量涨跌',
  R5: '回撤修复',
  R6: '观察组广度',
  R9: '窄幅后突破',
}

/** 规则简称；顶部规则条与徽标共用。 */
export function shortRule(key: MonitorRuleKey): string {
  return SHORT_RULES[key]
}

/** 规则全名。 */
export function ruleName(key: MonitorRuleKey): string {
  return MONITOR_RULE_LABELS[key].name
}

function shortDate(date: string): string {
  return date.slice(5)
}

/** 主体在页面里的稳定身份：`security|600000.SH`。 */
export function subjectKeyOf(kind: 'security' | 'group', id: string): string {
  return `${kind}|${id}`
}

type OpenSecurity = (securityId: string) => void

/** 只让证券名称进入独立详情，观察组和没有证券身份的记录保留原文。 */
export function securityName(item: { name: string; securityId: string | null }, open?: OpenSecurity): React.ReactNode {
  const { name, securityId } = item
  if (!name || !securityId || !open) return name || '—'
  return <button type="button" className="ds-monitor-security-name" title={`查看${name}的证券详情`}
    onClick={() => open(securityId)}>{name}</button>
}

function subjectLabel(
  row: Pick<SubjectSummary, 'name' | 'securityId' | 'subjectKind' | 'code'>,
  open: OpenSecurity | undefined, select: () => void, expanded?: boolean,
): React.ReactElement {
  const link = row.subjectKind === 'security' && row.securityId && open
  return <span className="ds-monitor-subject-label">
    {link ? securityName(row, open) : null}
    <button type="button" className="ds-monitor-subject" aria-expanded={expanded}
      aria-label={`查看${row.name}的评估依据`} onClick={select}>
      {link ? null : <span>{row.name}</span>}
      <small>{codeOf(row)}</small>
    </button>
  </span>
}

function codeOf(row: { code: string | null; subjectKind: 'security' | 'group' }): string {
  return row.subjectKind === 'group' ? '观察组' : row.code ?? '—'
}

/** 规则徽标：R2 + 简称。 */
export function RuleChip({ ruleKey }: { ruleKey: MonitorRuleKey }): React.ReactElement {
  return <span className="ds-monitor-rule-chip"><b>{ruleKey}</b>{shortRule(ruleKey)}</span>
}

/** 方向徽标；红涨绿跌沿用行情惯例。 */
export function DirectionTag({ direction }: { direction: 'up' | 'down' | 'mixed' | null }): React.ReactElement {
  const view = directionView(direction)
  return <span className={`ds-monitor-dir is-${view.tone}`}>{view.label}</span>
}

// --- 榜单 -----------------------------------------------------------------

export interface BoardViewProps {
  onOpenSecurityDetail?: OpenSecurity
  rule: MonitorRuleKey | ''
  interval: boolean
  rows: readonly SubjectSummary[]
  /** 所选范围内的实际评估日，用于区间轨迹。 */
  dates: readonly string[]
  rangeLabel: string
  selected: string | null
  sort: string
  ascending: boolean
  onSort: (key: string) => void
  onSelect: (row: SubjectSummary, ruleKey?: MonitorRuleKey) => void
  /** 窄栏时在选中行下方就地展开的依据。 */
  inlineDetail: React.ReactNode
  inlineKey: string | null
  loading: boolean
  error: string | null
  emptyCopy: string
  total: number
  offset: number
  limit: number
  onPage: (offset: number) => void
  /** 区间模式下唯一的实心操作：留存本次复盘。 */
  onSave?: () => void
  saveBusy?: boolean
}

/** 行内读数；单规则与全规则用不同的列。 */
function boardCells(row: SubjectSummary, rule: MonitorRuleKey | '', interval: boolean): React.ReactNode[] {
  const lead = row.lead
  const readout = readoutOf(lead.ruleKey, lead.evidence.measurements, lead.evidence.thresholds, lead.evidence.direction)
  if (interval && rule !== '') {
    return [
      <td key="days" className="ds-monitor-num">{row.days.length} / {row.hits}</td>,
      <td key="recent" className="ds-monitor-num">{shortDate(row.latest)}</td>,
      <td key="metric" className="ds-monitor-num">{readout.metric}</td>,
      <td key="margin" className="ds-monitor-num"><b className="ds-monitor-accent">{readout.marginText}</b></td>,
      <td key="status">{row.pending ? <span className="ds-monitor-badge is-warn">待看</span> : <small className="ds-monitor-muted">已浏览</small>}</td>,
    ]
  }
  if (interval) {
    return [
      <td key="days" className="ds-monitor-num">{row.days.length}</td>,
      <td key="hits" className="ds-monitor-num">{row.hits}</td>,
      <td key="joint" className="ds-monitor-num"><b className={row.jointDays > 0 ? 'ds-monitor-accent' : undefined}>{row.jointDays}</b></td>,
      <td key="rules"><span className="ds-monitor-chips">{row.ruleKeys.map((key) => <b key={key} className="ds-monitor-key">{key}</b>)}</span></td>,
      <td key="recent" className="ds-monitor-num">{shortDate(row.latest)}</td>,
    ]
  }
  if (rule !== '') {
    return [
      <td key="direction"><DirectionTag direction={lead.direction} /></td>,
      <td key="metric" className="ds-monitor-num">{readout.metric}</td>,
      <td key="condition" className="ds-monitor-num">{readout.condition}</td>,
      <td key="margin" className="ds-monitor-num"><b className="ds-monitor-accent">{row.days.length > 0 ? readout.marginText : '—'}</b></td>,
      <td key="context" className="ds-monitor-num ds-monitor-hide-narrow">{readout.context}</td>,
      <td key="status">{row.pending ? <span className="ds-monitor-badge is-warn">待看</span> : <small className="ds-monitor-muted">已浏览</small>}</td>,
    ]
  }
  return [
    <td key="direction"><DirectionTag direction={row.direction} /></td>,
    <td key="rules"><span className="ds-monitor-chips">{row.ruleKeys.map((key) => <b key={key} className="ds-monitor-key">{key}</b>)}</span></td>,
    <td key="read" className="ds-monitor-read">{lead.ruleKey} {readout.metricLabel} {readout.metric} · 超出 {readout.marginText}</td>,
    <td key="status">{row.pending ? <span className="ds-monitor-badge is-warn">待看</span> : <small className="ds-monitor-muted">已浏览</small>}</td>,
  ]
}

function sortValue(row: SubjectSummary, key: string): number | string {
  switch (key) {
    case 'days': return row.days.length
    case 'hits': return row.hits
    case 'joint': return row.jointDays
    case 'keys': return row.ruleKeys.length
    case 'recent': return row.latest
    case 'margin': {
      const { ruleKey, evidence } = row.lead
      return readoutOf(ruleKey, evidence.measurements, evidence.thresholds, evidence.direction).margin ?? Number.NEGATIVE_INFINITY
    }
    default: return row.name
  }
}

export function sortBoardRows(
  rows: readonly SubjectSummary[],
  sort: string,
  ascending: boolean,
): SubjectSummary[] {
  const direction = ascending ? 1 : -1
  return [...rows].sort((left, right) => {
    const leftValue = sortValue(left, sort)
    const rightValue = sortValue(right, sort)
    const compared = typeof leftValue === 'string' && typeof rightValue === 'string'
      ? leftValue.localeCompare(rightValue, 'zh-CN')
      : Number(leftValue) - Number(rightValue)
    if (compared !== 0 && !Number.isNaN(compared)) return compared * direction
    return right.days.length - left.days.length
      || left.subjectId.localeCompare(right.subjectId)
  })
}

function defaultSort(rule: MonitorRuleKey | '', interval: boolean): string {
  if (interval) return rule === '' ? 'joint' : 'days'
  return rule === '' ? 'keys' : 'margin'
}

/** 当前视图的默认排序；父级只保存用户显式选择。 */
export function boardSortOf(rule: MonitorRuleKey | '', interval: boolean): string {
  return defaultSort(rule, interval)
}

function Track({ dates, events }: { dates: readonly string[]; events: readonly HitEvent[] }): React.ReactElement {
  const counts = new Map<string, number>()
  for (const event of events) counts.set(event.date, (counts.get(event.date) ?? 0) + 1)
  return (
    <span className="ds-monitor-track" role="img" aria-label={`区间轨迹，${dates.map((date) => `${shortDate(date)} ${counts.get(date) ?? 0} 次命中`).join('，')}`}>
      {dates.map((date) => {
        const hits = counts.get(date) ?? 0
        const tone = hits > 1 ? 'multi' : hits === 1 ? 'hit' : 'none'
        return <i key={date} className={`is-${tone}`} title={`${date} · ${hits === 0 ? '无命中记录' : `${hits} 次命中`}`} />
      })}
    </span>
  )
}

function SortHeader({ label, field, sort, ascending, onSort, numeric }: {
  label: string
  field: string
  sort: string
  ascending: boolean
  onSort: (key: string) => void
  numeric?: boolean
}): React.ReactElement {
  const active = sort === field
  return (
    <th scope="col" className={numeric === true ? 'ds-monitor-num' : undefined}
      aria-sort={active ? (ascending ? 'ascending' : 'descending') : undefined}>
      <button type="button" className="ds-monitor-sort" onClick={() => onSort(field)}>
        {label}{active ? (ascending ? ' ↑' : ' ↓') : ''}
      </button>
    </th>
  )
}

/** 榜单主表；单规则换成可比较的实测、条件与超出量，区间按主体汇总。 */
export function BoardView(props: BoardViewProps): React.ReactElement {
  const { rule, interval } = props
  const rows = props.rows
  const firstEvidence = rows[0]?.lead.evidence
  const metricLabel = rule === '' || firstEvidence === undefined
    ? '实测'
    : readoutOf(rule, firstEvidence.measurements, firstEvidence.thresholds, firstEvidence.direction).metricLabel
  const columns = interval && rule !== ''
    ? ['主体', '命中日 / 次数', '最近命中', '最后实测', '最后超出', '状态']
    : interval
      ? ['主体', '命中日', '规则命中', '同日多规则', '触发规则', '最近命中']
      : rule !== ''
        ? ['主体', '方向', '实测', '条件', '超出', '回看口径', '状态']
        : ['主体', '方向', '命中规则', '主要读数', '状态']
  const first = props.offset + 1
  const last = props.offset + rows.length
  return (
    <section className="ds-monitor-board" aria-label={interval ? '区间榜单' : '当日榜单'}>
      <div className="ds-monitor-board-head">
        <div>
          <h2 className="ds-work-area-title">{interval ? '区间榜单' : '当日榜单'}</h2>
          <span className="ds-monitor-board-context">{rule === '' ? '全部规则' : ruleName(rule)}</span>
        </div>
        <span className="ds-monitor-board-date">{props.rangeLabel}</span>
      </div>
      {props.error !== null ? <p className="ds-monitor-feedback is-error" role="alert">{props.error}</p> : null}
      {props.loading && rows.length === 0 ? <p className="ds-monitor-feedback" role="status">正在读取评估结果…</p> : null}
      {!props.loading && props.error === null && rows.length === 0 ? <p className="ds-monitor-feedback">{props.emptyCopy}</p> : null}
      {rows.length === 0 ? null : (
        <div className="ds-monitor-table-wrap">
          <table className="ds-monitor-table ds-monitor-ranked" data-period={interval ? 'range' : 'day'} data-rules={rule === '' ? 'all' : 'single'}>
            <thead>
              <tr>
                <SortHeader label="主体" field="name" sort={props.sort} ascending={props.ascending} onSort={props.onSort} />
                {columns.slice(1).map((label) => {
                  const field = {
                    '命中日 / 次数': 'days',
                    '命中日': 'days',
                    '最近命中': 'recent',
                    '超出': 'margin',
                    '最后超出': 'margin',
                    '规则命中': 'hits',
                    '同日多规则': 'joint',
                    '命中规则': 'keys',
                  }[label]
                  return field === undefined
                    ? <th key={label} scope="col" className={['实测', '条件', '回看口径', '最后实测'].includes(label) ? 'ds-monitor-num' : undefined}>{label === '实测' ? metricLabel : label}</th>
                    : <SortHeader key={label} label={label} field={field} sort={props.sort} ascending={props.ascending} onSort={props.onSort} numeric={label !== '命中规则'} />
                })}
                {interval ? <th scope="col" className="ds-monitor-track-head">区间轨迹</th> : null}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const key = subjectKeyOf(row.subjectKind, row.subjectId)
                const selected = props.selected === key
                return (
                  <React.Fragment key={key}>
                    <tr data-current={selected || undefined}
                      onClick={(event) => {
                        if ((event.target as HTMLElement).closest('button') !== null) return
                        props.onSelect(row)
                      }}>
                      <th scope="row">
                        {subjectLabel(row, props.onOpenSecurityDetail, () => props.onSelect(row),
                          selected && props.inlineKey === key)}
                      </th>
                      {boardCells(row, rule, interval)}
                      {interval ? <td className="ds-monitor-track-cell"><Track dates={props.dates} events={row.events} /></td> : null}
                    </tr>
                    {selected && props.inlineKey === key && props.inlineDetail !== null
                      ? <tr className="ds-monitor-inline"><td colSpan={columns.length + (interval ? 1 : 0)}>{props.inlineDetail}</td></tr>
                      : null}
                  </React.Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {props.total <= props.limit ? null : (
        <div className="ds-monitor-board-foot">
          <span>{props.total > rows.length ? `${first}–${last} / ${props.total}` : `${rows.length} 个主体`}</span>
          {props.total > props.limit ? (
            <span className="ds-monitor-pager">
              <button type="button" disabled={props.offset === 0} onClick={() => props.onPage(Math.max(0, props.offset - props.limit))}>上一页</button>
              <button type="button" disabled={last >= props.total} onClick={() => props.onPage(props.offset + props.limit)}>下一页</button>
            </span>
          ) : null}
        </div>
      )}
    </section>
  )
}

// --- 矩阵 -----------------------------------------------------------------

export interface MatrixViewProps {
  onOpenSecurityDetail?: OpenSecurity
  rule: MonitorRuleKey | ''
  interval: boolean
  /** 单日：当天的逐项评估事实；区间不需要。 */
  grid: MonitorGridView | null
  gridLoading: boolean
  gridError: string | null
  rows: readonly SubjectSummary[]
  subjects: readonly MonitorGridSubject[]
  dates: readonly string[]
  transpose: boolean
  onTranspose: () => void
  selected: string | null
  selectedRule: MonitorRuleKey | null
  onCell: (subject: { subjectKind: 'security' | 'group'; subjectId: string; securityId: string | null; name: string }, ruleKey: MonitorRuleKey, date?: string) => void
  /** 窄栏时矩阵下方就地展开的依据。 */
  inlineDetail: React.ReactNode
  inlineKey: string | null
  loading: boolean
  error: string | null
  emptyCopy: string
}

interface MatrixSubject {
  securityId: string | null
  subjectKind: 'security' | 'group'
  subjectId: string
  name: string
  code: string | null
  summary: SubjectSummary | null
}

function matrixSubjects(props: MatrixViewProps): MatrixSubject[] {
  if (props.interval || props.grid === null) {
    return props.rows.map((row) => ({
      subjectKind: row.subjectKind,
      subjectId: row.subjectId,
      securityId: row.securityId,
      name: row.name,
      code: row.code,
      summary: row,
    }))
  }
  return props.subjects.map((subject) => ({
    subjectKind: subject.subjectKind,
    subjectId: subject.subjectId,
    securityId: subject.securityId,
    name: subject.name,
    code: subject.code,
    summary: props.rows.find((row) => row.subjectKind === subject.subjectKind && row.subjectId === subject.subjectId) ?? null,
  }))
}

function MatrixCell({ subject, ruleKey, props }: {
  subject: MatrixSubject
  ruleKey: MonitorRuleKey
  props: MatrixViewProps
}): React.ReactElement {
  const key = subjectKeyOf(subject.subjectKind, subject.subjectId)
  const selected = props.selected === key && props.selectedRule === ruleKey
  if (props.interval || props.grid === null) {
    const events = subject.summary?.events.filter((event) => event.ruleKey === ruleKey) ?? []
    const days = [...new Set(events.map((event) => event.date))]
    const hit = days.length > 0
    return (
      <td>
        <button type="button"
          className={`ds-monitor-cell ${hit ? 'is-hit' : 'is-none'}`}
          disabled={!hit}
          aria-current={selected ? 'true' : undefined}
          aria-label={`${subject.name} ${ruleKey} ${hit ? `${days.length} 日命中` : '区间内无命中'}`}
          onClick={() => props.onCell(subject, ruleKey, days[days.length - 1])}>
          <b>{hit ? `${days.length} 日命中` : '—'}</b>
          {hit ? <span>{shortDate(days[days.length - 1]!)}</span> : null}
        </button>
      </td>
    )
  }
  const { status, cell } = cellOf(props.grid, subject.subjectKind, subject.subjectId, ruleKey)
  const readout = cell === null ? null
    : readoutOf(ruleKey, cell.measurements, cell.thresholds, cell.direction)
  return (
    <td>
      <button type="button"
        className={`ds-monitor-cell is-${status}`}
        aria-current={selected ? 'true' : undefined}
        aria-label={`${subject.name} ${ruleKey} ${CELL_LABELS[status]}${readout === null ? '' : ` ${readout.metricLabel} ${readout.metric}`}`}
        title={cell === null ? CELL_LABELS[status] : (cell.reasons[0] ?? CELL_LABELS[status])}
        onClick={() => props.onCell(subject, ruleKey)}>
        <b>{CELL_LABELS[status]}</b>
        {cell === null || status !== 'hit' ? null : <span>{directionView(cell.direction).label} · {readout!.metric}</span>}
        {status === 'miss' && readout !== null ? <span>{readout.metric}</span> : null}
      </button>
    </td>
  )
}

/** 规则 × 主体矩阵；单日看每格状态，区间看命中天数。 */
export function MatrixView(props: MatrixViewProps): React.ReactElement {
  const subjects = matrixSubjects(props)
  const columns: MonitorRuleKey[] = props.rule === '' ? [...MONITOR_RULE_KEYS] : [props.rule]
  const cellCount = subjects.length * columns.length
  return (
    <section className="ds-monitor-board" aria-label="评估矩阵">
      <div className="ds-monitor-board-head">
        <div>
          <h2>规则 × 主体</h2>
          <p>{props.interval ? '格内汇总命中天数，点格回查逐日结果。' : '一个格子对应一项评估事实，点格核对依据。'}</p>
        </div>
      </div>
      {props.gridError !== null ? <p className="ds-monitor-feedback is-error" role="alert">{props.gridError}</p> : null}
      {props.gridLoading ? <p className="ds-monitor-feedback" role="status">正在读取逐项评估…</p> : null}
      {props.error !== null ? <p className="ds-monitor-feedback is-error" role="alert">{props.error}</p> : null}
      {props.loading && cellCount === 0 ? <p className="ds-monitor-feedback" role="status">正在读取评估结果…</p> : null}
      {!props.gridLoading && !props.loading && cellCount === 0 ? <p className="ds-monitor-feedback">{props.emptyCopy}</p> : null}
      {cellCount === 0 ? null : (
        <div className="ds-monitor-table-wrap" tabIndex={0} aria-label="矩阵内容可横向滚动">
          <table className="ds-monitor-matrix">
            <thead>
              <tr>
                <th scope="col">{props.transpose ? '规则' : '主体'}</th>
                {props.transpose
                  ? subjects.map((subject) => <th key={subjectKeyOf(subject.subjectKind, subject.subjectId)} scope="col">{securityName(subject, props.onOpenSecurityDetail)}</th>)
                  : columns.map((ruleKey) => <th key={ruleKey} scope="col"><RuleChip ruleKey={ruleKey} /></th>)}
              </tr>
            </thead>
            <tbody>
              {props.transpose
                ? columns.map((ruleKey) => (
                  <tr key={ruleKey}>
                    <th scope="row"><RuleChip ruleKey={ruleKey} /></th>
                    {subjects.map((subject) => (
                      <MatrixCell key={`${ruleKey}:${subjectKeyOf(subject.subjectKind, subject.subjectId)}`}
                        subject={subject} ruleKey={ruleKey} props={props} />
                    ))}
                  </tr>
                ))
                : subjects.map((subject) => {
                  const key = subjectKeyOf(subject.subjectKind, subject.subjectId)
                  return (
                    <React.Fragment key={key}>
                      <tr data-current={props.selected === key || undefined}>
                        <th scope="row">
                          {subjectLabel(subject, props.onOpenSecurityDetail,
                            () => props.onCell(subject, columns[0]!, subject.summary?.latest))}
                        </th>
                        {columns.map((ruleKey) => <MatrixCell key={ruleKey} subject={subject} ruleKey={ruleKey} props={props} />)}
                      </tr>
                      {props.selected === key && props.inlineKey === key && props.inlineDetail !== null
                        ? <tr className="ds-monitor-inline"><td colSpan={columns.length + 1}>{props.inlineDetail}</td></tr>
                        : null}
                    </React.Fragment>
                  )
                })}
            </tbody>
          </table>
        </div>
      )}
      {props.transpose && props.inlineKey !== null && props.inlineDetail !== null ? props.inlineDetail : null}
      <div className="ds-monitor-board-foot">
        <span className="ds-monitor-legend">
          {(['hit', 'miss', 'insufficient', 'unrun', 'na', 'unknown'] as CellStatus[]).map((status) => (
            <span key={status}><i className={`is-${status}`} />{CELL_LABELS[status]}</span>
          ))}
        </span>
        <small>矩阵可横向滚动</small>
      </div>
    </section>
  )
}

// --- 简报 -----------------------------------------------------------------

export interface BriefViewProps {
  onOpenSecurityDetail?: OpenSecurity
  events: readonly HitEvent[]
  rows: readonly SubjectSummary[]
  rule: MonitorRuleKey | ''
  interval: boolean
  rangeLabel: string
  selected: string | null
  onSelect: (row: SubjectSummary, ruleKey: MonitorRuleKey) => void
  inlineDetail: React.ReactNode
  inlineKey: string | null
  loading: boolean
  error: string | null
  emptyCopy: string
  coOccurrences: readonly CoOccurrence[]
}

/** 当日/区间简报：先结论，再按规则展开依据。 */
export function BriefView(props: BriefViewProps): React.ReactElement {
  const groups = new Map<MonitorRuleKey, HitEvent[]>()
  for (const event of props.events) {
    const list = groups.get(event.ruleKey) ?? []
    list.push(event)
    groups.set(event.ruleKey, list)
  }
  const ordered = [...groups.entries()].sort((left, right) => right[1].length - left[1].length)
  const lead = ordered[0]
  return (
    <section className="ds-monitor-board ds-monitor-brief" aria-label="监控简报">
      <div className="ds-monitor-board-head">
        <div>
          <h2>{props.interval ? '区间简报' : '当日简报'}</h2>
          <p>{props.rule === '' ? '按规则归并当前范围的命中，展开看依据与同期业务。' : `只看 ${shortRule(props.rule)}。`}</p>
        </div>
      </div>
      {props.error !== null ? <p className="ds-monitor-feedback is-error" role="alert">{props.error}</p> : null}
      {props.loading && props.events.length === 0 ? <p className="ds-monitor-feedback" role="status">正在读取评估结果…</p> : null}
      {!props.loading && props.error === null && props.events.length === 0 ? <p className="ds-monitor-feedback">{props.emptyCopy}</p> : null}
      {lead === undefined ? null : (
        <>
          <div className="ds-monitor-lead">
            <h3>{lead[0]} {ruleName(lead[0])}涉及 {new Set(lead[1].map((event) => subjectKeyOf(event.subjectKind, event.subjectId))).size} 个主体</h3>
            <p>
              {props.rangeLabel} · {props.events.length} 次规则命中
              {props.coOccurrences.length === 0 ? '' : ` · 同日组合以 ${props.coOccurrences[0]!.key} 最多（${props.coOccurrences[0]!.days} 个主体日）`}。
            </p>
          </div>
          {ordered.map(([ruleKey, events]) => {
            const people = new Map<string, HitEvent[]>()
            for (const event of events) {
              const key = subjectKeyOf(event.subjectKind, event.subjectId)
              const list = people.get(key) ?? []
              list.push(event)
              people.set(key, list)
            }
            return (
              <section key={ruleKey} className="ds-monitor-brief-group">
                <div className="ds-monitor-brief-head">
                  <RuleChip ruleKey={ruleKey} />
                  <span>{events.length} 次 · {people.size} 个主体</span>
                </div>
                {[...people.entries()].map(([key, matches]) => {
                  const latest = [...matches].sort((left, right) => left.date.localeCompare(right.date)).at(-1)!
                  const readout = readoutOf(latest.ruleKey, latest.evidence.measurements, latest.evidence.thresholds, latest.evidence.direction)
                  const row = props.rows.find((item) => subjectKeyOf(item.subjectKind, item.subjectId) === key)
                  const selected = props.selected === key
                  return (
                    <React.Fragment key={key}>
                      <div className="ds-monitor-brief-item" data-current={selected || undefined}>
                        <div className="ds-monitor-brief-who">
                          {subjectLabel(latest, props.onOpenSecurityDetail, () => {
                            if (row !== undefined) props.onSelect(row, ruleKey)
                          })}
                        </div>
                        <p className="ds-monitor-brief-read">
                          {props.interval ? `${new Set(matches.map((event) => event.date)).size} 个命中日 · 最近 ${shortDate(latest.date)} · ` : ''}
                          {readout.metricLabel} {readout.metric}，超出条件 {readout.marginText}
                        </p>
                        <button type="button" className="ds-monitor-quiet" onClick={() => {
                          if (row !== undefined) props.onSelect(row, ruleKey)
                        }}>依据</button>
                      </div>
                      {selected && props.inlineKey === key && props.inlineDetail !== null
                        ? <div className="ds-monitor-inline">{props.inlineDetail}</div>
                        : null}
                    </React.Fragment>
                  )
                })}
              </section>
            )
          })}
        </>
      )}
    </section>
  )
}

// --- 统计 -----------------------------------------------------------------

export interface StatsDay {
  date: string
  totals: readonly MonitorRuleTotals[]
}

export interface StatsViewProps {
  rule: MonitorRuleKey | ''
  interval: boolean
  anchor: string | null
  rangeLabel: string
  days: readonly StatsDay[]
  events: readonly HitEvent[]
  onOpenDay: (date: string) => void
  loading: boolean
  error: string | null
}

interface DayFacts {
  hits: number
  evaluated: number
  insufficient: number
  unknown: number
}

function factsOf(totals: readonly MonitorRuleTotals[]): DayFacts {
  return totals.reduce<DayFacts>((sum, total) => ({
    hits: sum.hits + total.matched,
    evaluated: sum.evaluated + total.evaluated,
    insufficient: sum.insufficient + total.insufficient,
    unknown: sum.unknown + total.unknown,
  }), { hits: 0, evaluated: 0, insufficient: 0, unknown: 0 })
}

/** 内层统计：命中主体、逐日分布、规则覆盖与命中率。 */
export function StatsView(props: StatsViewProps): React.ReactElement {
  const ordered = [...props.days].sort((left, right) => left.date.localeCompare(right.date))
  const facts = new Map(ordered.map((day) => [day.date, factsOf(day.totals)]))
  const selectedDays = ordered.filter((day) => props.interval || day.date === props.anchor)
  const selectedEvents = props.events.filter((event) => props.interval || event.date === props.anchor)
  const total = factsOf(selectedDays.flatMap((day) => day.totals))
  const actors = new Set(selectedEvents.map((event) => subjectKeyOf(event.subjectKind, event.subjectId)))
  const pending = new Set(selectedEvents.filter((event) => event.isNew)
    .map((event) => `${subjectKeyOf(event.subjectKind, event.subjectId)}|${event.date}`))
  const bars = ordered.map((day) => {
    const subjects = new Set<string>()
    for (const event of props.events) {
      if (event.date === day.date) subjects.add(subjectKeyOf(event.subjectKind, event.subjectId))
    }
    const value = facts.get(day.date)
    return {
      date: day.date,
      subjects: subjects.size,
      hits: value?.hits ?? 0,
      pending: value?.evaluated === 0,
    }
  })
  const peak = Math.max(1, ...bars.map((bar) => Math.max(bar.subjects, bar.hits)))
  const points = bars.map((bar, index) => ({
    x: (100 * (index + 0.5)) / bars.length,
    y: 100 - (100 * bar.hits) / peak,
  }))
  const linePath = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ')
  const dateStep = Math.max(1, Math.ceil(bars.length / 10))
  const distribution = ordered.map((day) => ({ date: day.date, facts: facts.get(day.date)! }))
  const maxFacts = Math.max(1, ...distribution.map((entry) => entry.facts.evaluated + entry.facts.insufficient + entry.facts.unknown))
  const ruleRows: Array<{ ruleKey: MonitorRuleKey; facts: DayFacts }> = props.rule === ''
    ? MONITOR_RULE_KEYS.map((ruleKey) => ({
      ruleKey,
      facts: selectedDays.reduce<DayFacts>((sum, day) => {
        const found = day.totals.find((value) => value.ruleKey === ruleKey)
        return found === undefined ? sum : {
          hits: sum.hits + found.matched,
          evaluated: sum.evaluated + found.evaluated,
          insufficient: sum.insufficient + found.insufficient,
          unknown: sum.unknown + found.unknown,
        }
      }, { hits: 0, evaluated: 0, insufficient: 0, unknown: 0 }),
    }))
    : selectedDays.length === 0 ? [] : [{
      ruleKey: props.rule,
      facts: total,
    }]
  const kpi = (label: string, value: React.ReactNode, note: string, tone?: string): React.ReactElement => (
    <div className="ds-monitor-kpi">
      <span>{label}</span>
      <strong className={tone}>{value}</strong>
      <small>{note}</small>
    </div>
  )
  return (
    <section className="ds-monitor-board ds-monitor-stats" aria-label="监控统计">
      <div className="ds-monitor-board-head">
        <div><h2>命中统计</h2><span className="ds-monitor-board-context">{props.rule === '' ? '全部规则' : ruleName(props.rule)}</span></div>
        <span className="ds-monitor-board-date">{props.rangeLabel}</span>
      </div>
      {props.error !== null ? <p className="ds-monitor-feedback is-error" role="alert">{props.error}</p> : null}
      {props.loading && ordered.length === 0 ? <p className="ds-monitor-feedback" role="status">正在读取评估结果…</p> : null}
      {!props.loading && ordered.length === 0 ? <p className="ds-monitor-feedback">所选范围还没有可用于统计的评估日。</p> : null}
      {ordered.length === 0 ? null : (
        <>
          <div className="ds-monitor-kpi-strip">
            {kpi('命中主体', total.evaluated === 0 && actors.size === 0 ? '—' : actors.size, '证券与观察组去重')}
            {kpi('规则命中', total.evaluated === 0 && selectedEvents.length === 0 ? '—' : selectedEvents.length, '按主体 × 规则 × 日')}
            {kpi('待看提示', total.evaluated === 0 && selectedEvents.length === 0 ? '—' : pending.size, '同主体同日合并', 'is-warn')}
            {kpi('已评估项', total.evaluated, `${total.insufficient} 不足${total.unknown === 0 ? '' : ` · ${total.unknown} 状态待确认`}`)}
          </div>
          <div className="ds-monitor-stats-grid">
            <section className="ds-monitor-stats-block is-trend" aria-label="逐日命中主体">
              <div className="ds-monitor-block-head">
                <h3>{props.interval ? '区间逐日命中主体' : '近期命中主体'}</h3>
                <span>{props.interval ? '所选区间' : '截至所选日 · 最多 10 个评估日'}</span>
              </div>
              <div className="ds-monitor-legend is-trend">
                <span><i className="is-bar" />命中主体</span>
                <span><i className="is-line" />规则命中次数</span>
                <b>峰值 {peak}</b>
              </div>
              <div className="ds-monitor-trend">
                <div className="ds-monitor-trend-body">
                  <div className="ds-monitor-trend-axis" aria-hidden="true"><span>{peak}</span><span>0</span></div>
                  <div className="ds-monitor-trend-plot">
                    <div className="ds-monitor-trend-grid" aria-hidden="true"><i /><i /><i /></div>
                    <div className="ds-monitor-bars"
                      data-dense={bars.length > 12 ? 'true' : undefined}
                      style={{ ['--ds-monitor-count' as string]: bars.length }}>
                      {bars.map((bar) => (
                        <button key={bar.date} type="button"
                          className={bar.date === props.anchor ? 'is-current' : undefined}
                          aria-current={bar.date === props.anchor ? 'date' : undefined}
                          aria-label={`${bar.date}，${bar.pending ? '未评估' : `${bar.subjects} 个命中主体`}`}
                          title={`${bar.date} · ${bar.pending ? '未评估' : `${bar.subjects} 个命中主体 · ${bar.hits} 次规则命中`}`}
                          style={{ ['--ds-monitor-bar' as string]: `${(100 * bar.subjects) / peak}%` }}
                          onClick={() => props.onOpenDay(bar.date)}>
                          {bar.date === props.anchor || bar.subjects === peak
                            ? <span className="ds-monitor-bar-count">{bar.pending ? '—' : bar.subjects}</span>
                            : null}
                          <i />
                        </button>
                      ))}
                    </div>
                    <svg className="ds-monitor-trend-line" viewBox="0 0 100 100" preserveAspectRatio="none"
                      aria-hidden="true" focusable="false">
                      <path d={linePath} vectorEffect="non-scaling-stroke" />
                    </svg>
                    <div className="ds-monitor-trend-dots" aria-hidden="true">
                      {bars.map((bar, index) => (
                        <i key={bar.date}
                          className={bar.date === props.anchor ? 'is-current' : undefined}
                          title={`${bar.date} · ${bar.hits} 次规则命中`}
                          style={{ left: `${points[index]!.x}%`, top: `${points[index]!.y}%` }} />
                      ))}
                    </div>
                  </div>
                </div>
                <div className="ds-monitor-trend-dates" aria-hidden="true"
                  style={{ ['--ds-monitor-count' as string]: bars.length }}>
                  {bars.map((bar, index) => (
                    index % dateStep === 0 || bar.date === props.anchor
                      ? <span key={bar.date} className={bar.date === props.anchor ? 'is-current' : undefined}>{shortDate(bar.date)}</span>
                      : <span key={bar.date} />
                  ))}
                </div>
              </div>
              <p className="ds-monitor-caption">柱为当日命中主体数，折线为同一日的规则命中次数；点某日回到该日榜单。</p>
            </section>
            <section className="ds-monitor-stats-block" aria-label="逐日评估分布">
              <div className="ds-monitor-block-head">
                <h3>逐日评估分布</h3>
                <span>命中率按已评估项计</span>
              </div>
              <div className="ds-monitor-legend is-block">
                <span><i className="is-hit" />命中</span>
                <span><i className="is-miss" />已评估未命中</span>
                <span><i className="is-insufficient" />数据不足</span>
                <span><i className="is-unrun" />状态待确认</span>
              </div>
              <div className="ds-monitor-dist">
                {distribution.map(({ date, facts: value }) => {
                  const evaluated = value.evaluated
                  const segments = [
                    ['is-hit', value.hits],
                    ['is-miss', Math.max(0, evaluated - value.hits)],
                    ['is-insufficient', value.insufficient],
                    ['is-unrun', value.unknown],
                  ] as const
                  return (
                    <button key={date} type="button" className="ds-monitor-dist-row"
                      aria-current={date === props.anchor ? 'date' : undefined}
                      onClick={() => props.onOpenDay(date)}
                      aria-label={`${date}，命中 ${value.hits} 项，已评估 ${evaluated} 项，数据不足 ${value.insufficient} 项，命中率 ${hitRate(value)}`}
                      title={`${date} · 命中率 ${hitRate(value)}`}>
                      <span>{shortDate(date)}</span>
                      <span className="ds-monitor-meter" aria-hidden="true">
                        {segments.filter(([, count]) => count > 0).map(([tone, count]) => (
                          <i key={tone} className={tone} style={{ width: `${(100 * count / maxFacts).toFixed(3)}%` }} />
                        ))}
                      </span>
                      <b>{hitRate(value)}</b>
                    </button>
                  )
                })}
              </div>
            </section>
          </div>
          <section className="ds-monitor-stats-block" aria-label="规则覆盖与命中率">
            <div className="ds-monitor-block-head">
              <h3>规则覆盖与命中率</h3>
              <span>{props.rangeLabel}</span>
            </div>
            <div className="ds-monitor-table-wrap">
              <table className="ds-monitor-table is-compact">
                <thead>
                  <tr>
                    <th scope="col">规则</th>
                    <th scope="col" className="ds-monitor-num">命中</th>
                    <th scope="col" className="ds-monitor-num">已评</th>
                    <th scope="col" className="ds-monitor-num">不足</th>
                    <th scope="col" className="ds-monitor-num">状态待确认</th>
                    <th scope="col" className="ds-monitor-num">命中率</th>
                  </tr>
                </thead>
                <tbody>
                  {ruleRows.map(({ ruleKey, facts: value }) => (
                    <tr key={ruleKey}>
                      <th scope="row"><RuleChip ruleKey={ruleKey} /></th>
                      <td className="ds-monitor-num">{value.hits}</td>
                      <td className="ds-monitor-num">{value.evaluated}</td>
                      <td className="ds-monitor-num">{value.insufficient}</td>
                      <td className="ds-monitor-num">{value.unknown}</td>
                      <td className="ds-monitor-num ds-monitor-accent">{hitRate(value)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="ds-monitor-caption">命中率 = 规则命中次数 / 已评估项数；未评估的主体不计入分母。</p>
          </section>
        </>
      )}
    </section>
  )
}

// --- 侧栏伴读 -------------------------------------------------------------

/** 同日共现：可点一个组合把榜单收窄到相关主体。 */
export function CoOccurrencePanel(props: {
  pairs: readonly CoOccurrence[]
  active: string
  onToggle: (key: string) => void
}): React.ReactElement | null {
  if (props.pairs.length === 0) return null
  return (
    <section className="ds-monitor-side-card" aria-label="同日共现">
      <div className="ds-monitor-side-head"><h3>同日共现</h3><span>按主体日计</span></div>
      <div className="ds-monitor-pairs">
        {props.pairs.slice(0, 6).map((pair) => (
          <button key={pair.key} type="button" className="ds-monitor-quiet"
            aria-pressed={pair.key === props.active}
            onClick={() => props.onToggle(pair.key)}>
            {pair.key.replace('+', ' × ')} <b>{pair.days}</b>
          </button>
        ))}
      </div>
    </section>
  )
}

/** 同期业务摘要：导入、入选、归类与观察组变化。 */
export function BusinessSummaryCard(props: {
  summary: { batches: number; selections: number; actions: number; joins: number | null; leaves: number | null } | null
  rangeLabel: string
  error: string | null
  onOpen: () => void
}): React.ReactElement {
  return (
    <section className="ds-monitor-side-card" aria-label="同期业务">
      <div className="ds-monitor-side-head"><h3>同期业务</h3><span>{props.rangeLabel}</span></div>
      {props.error !== null ? <p className="ds-monitor-caption is-error">{props.error}</p> : null}
      {props.summary === null ? <p className="ds-monitor-caption">{props.error === null ? '正在读取业务统计…' : '业务统计暂不可用。'}</p> : (
        <dl className="ds-monitor-side-facts">
          <div><dt>导入批次 / 按日入选</dt><dd>{props.summary.batches} 批 / {props.summary.selections} 次</dd></div>
          <div><dt>归类操作</dt><dd>{props.summary.actions} 次</dd></div>
          <div><dt>观察组加入 / 移出</dt><dd>{props.summary.joins ?? '—'} / {props.summary.leaves ?? '—'}</dd></div>
        </dl>
      )}
      <button type="button" className="ds-monitor-quiet" onClick={props.onOpen}>查看业务统计</button>
    </section>
  )
}

/** 已留存复盘：打开读回或转到同期业务统计。 */
export function SavedReviewsCard(props: {
  reviews: readonly MonitorReview[]
  loading: boolean
  error: string | null
  readingId: string | null
  onOpen: (review: MonitorReview) => void
  onStats: (review: MonitorReview) => void
}): React.ReactElement {
  return (
    <section className="ds-monitor-side-card" aria-label="已留存复盘">
      <div className="ds-monitor-side-head"><h3>已留存复盘</h3><span>{props.reviews.length} 份</span></div>
      {props.error !== null ? <p className="ds-monitor-caption is-error" role="alert">{props.error}</p> : null}
      {props.loading ? <p className="ds-monitor-caption" role="status">正在读取已留存复盘…</p> : null}
      {!props.loading && props.reviews.length === 0 ? <p className="ds-monitor-caption">还没有留存过周期复盘；切到周/月区间后点「留存区间复盘」。</p> : null}
      <div className="ds-monitor-saved">
        {props.reviews.map((review) => (
          <div key={review.reviewId} className="ds-monitor-saved-row">
            <button type="button" className="ds-monitor-saved-open" onClick={() => props.onOpen(review)}>
              <span>{review.label}</span>
              <small>{shortDate(review.startDate)} — {shortDate(review.endDate)} · {review.resultCount} 条</small>
            </button>
            <button type="button" className="ds-monitor-saved-stats" onClick={() => props.onStats(review)}>同期业务</button>
          </div>
        ))}
      </div>
      {props.readingId === null ? null : <p className="ds-monitor-caption" role="status">正在按留存时的结果读回…</p>}
    </section>
  )
}

/** 简短读数：用于候选行、依据栏等需要一行结论的地方。 */
export function eventReadout(event: HitEvent): string {
  const readout = readoutOf(event.ruleKey, event.evidence.measurements, event.evidence.thresholds, event.evidence.direction)
  return `${readout.metricLabel} ${readout.metric} · ${readout.conditionLabel} ${readout.condition}`
}
