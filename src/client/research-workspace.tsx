/**
 * 工单 06 的浏览器研究入口：固定输入、成果阅读、版本比较与精确续谈。
 *
 * 界面只读服务端投影：快照预览明确标注截断，完整数据按页读取；成果版本按稳定标识
 * 阅读/比较；续谈确认区先解析选区，再复用 05 的交付对话框生成原生草稿。采用成果由
 * Agent 工具提交，工作台不提供「手写报告」入口。
 * @module client/research-workspace
 */

import * as React from 'react'

import type { DeliverySnapshotRef, CollaborationScope, ScopeSecurity } from '../contracts/collaboration.ts'
import { selectionKindLabel } from '../contracts/collaboration.ts'
import {
  SNAPSHOT_DATA_PAGE,
  type ArtifactChart,
  type ArtifactComparison,
  type ArtifactDocument,
  type ArtifactListResult,
  type ArtifactMethod,
  type ArtifactReadResult,
  type ArtifactVersion,
  type KnowledgeItem,
  type KnowledgeKind,
  type KnowledgeReadResult,
  type SelectionRef,
  type SelectionResolution,
  type SnapshotDataResult,
  type SnapshotReadResult,
  type SnapshotSummary,
} from '../contracts/research.ts'
import * as api from './api.ts'
import { DeliverToSessionDialog } from './collaboration.tsx'
import { messageOf } from './error.ts'
import { badge, button, card, cardHeader, cardTitle, color, errorText, list, listItem, mono, note, row, stack, table, td, th } from './theme.ts'

/** 打开「成果」页的请求；采集成功后由工作台切页。 */
type ResearchOpenListener = () => void
const researchOpenListeners = new Set<ResearchOpenListener>()

export function requestOpenResearch(): boolean {
  if (researchOpenListeners.size === 0) return false
  for (const listener of [...researchOpenListeners]) {
    try {
      listener()
    } catch {
      // 单个入口失败不影响其它监听者。
    }
  }
  return true
}

export function subscribeResearchOpen(listener: ResearchOpenListener): () => void {
  researchOpenListeners.add(listener)
  return () => {
    researchOpenListeners.delete(listener)
  }
}

interface ResearchWorkspaceProps {
  active: boolean
  /** 业务事实版本：Agent 采用新成果后回读列表；读取本身不推进任何浏览位置。 */
  factsToken: number
}

function shortStamp(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—'
  const moment = new Date(value)
  if (Number.isNaN(moment.getTime())) return value
  return moment.toLocaleString('zh-CN', { hour12: false })
}

function rangeText(range: { start: string | null; end: string | null }): string {
  return `${range.start ?? '—'} — ${range.end ?? '—'}`
}

function formatNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined) return '—'
  if (!Number.isFinite(value)) return '—'
  return String(Number(value.toFixed(digits)))
}

function coverageText(snapshot: SnapshotSummary): string {
  const coverage = snapshot.coverage
  const parts = [
    `覆盖 ${coverage.coveredDays}/${coverage.expectedDays}`,
    coverage.missingDays > 0 ? `缺 ${coverage.missingDays} 日` : '无缺失',
    `换手率 ${coverage.turnoverCoveredDays}/${coverage.turnoverExpectedDays}`,
  ]
  if (coverage.calendarCovered === false) {
    parts.push(`日历仅覆盖 ${coverage.calendarFrom ?? '—'} — ${coverage.calendarTo ?? '—'}`)
  }
  return parts.join(' · ')
}

function scopeOfSecurities(label: string, securities: ScopeSecurity[]): CollaborationScope {
  return {
    kind: securities.length === 1 ? 'security' : 'securities',
    label,
    securities,
    filters: null,
    groupId: null,
  }
}

function scopeOfSnapshot(snapshot: SnapshotSummary): { scope: CollaborationScope; snapshot: DeliverySnapshotRef } {
  const securities: ScopeSecurity[] = snapshot.securities.map((item) => ({
    securityId: item.securityId,
    code: item.code,
    name: item.name,
  }))
  return {
    scope: scopeOfSecurities(snapshot.label, securities),
    snapshot: { snapshotId: snapshot.snapshotId, capturedAt: snapshot.capturedAt },
  }
}

/** 成果阅读里的图表：表格展示固定数值，每一行都可作为数据行选区引用。 */
function ArtifactChartView(props: {
  chart: ArtifactChart
  onQuoteChart: () => void
  onQuoteRow: (rowIndex: number) => void
}): React.ReactElement {
  const { chart, onQuoteChart, onQuoteRow } = props
  return (
    <section style={{ ...card, padding: 12, gap: 6 }} aria-label={`成果图表 ${chart.chartId}`}>
      <div style={cardHeader}>
        <span style={cardTitle}>{chart.title}</span>
        <span style={badge('idle')}>{chart.kind === 'table' ? '表格' : chart.kind === 'bar' ? '柱状' : '折线'}</span>
        <span style={badge('idle')}>{chart.chartId}</span>
        <span style={{ flex: 1 }} />
        <button type="button" style={button(false)} onClick={onQuoteChart}>
          引用这张图
        </button>
      </div>
      <span style={note}>
        {chart.x.label}
        {chart.x.unit === null ? '' : `（${chart.x.unit}）`}
        {' · '}
        {chart.series.map((item) => `${item.label}（${item.unit}）`).join('、')}
        {' · '}
        依据 {chart.evidenceRef}
        {chart.note === null ? '' : ` · ${chart.note}`}
      </span>
      <div className="ds-research-chart" tabIndex={0} role="region" aria-label={`${chart.title}数据行`}>
        <table style={table}>
          <thead>
            <tr>
              <th scope="col" style={th}>行号</th>
              <th scope="col" style={th}>{chart.x.label}</th>
              {chart.series.map((item) => (
                <th key={item.label} scope="col" style={th}>{item.label}（{item.unit}）</th>
              ))}
              <th scope="col" style={th}>续谈</th>
            </tr>
          </thead>
          <tbody>
            {chart.categories.map((category, rowIndex) => (
              <tr key={`${chart.chartId}-${rowIndex}`}>
                <td style={td}>{rowIndex + 1}</td>
                <td style={td}>{category}</td>
                {chart.series.map((item) => (
                  <td key={item.label} style={{ ...td, ...mono }}>{formatNumber(item.values[rowIndex])}</td>
                ))}
                <td style={td}>
                  <button type="button" style={button(false)} onClick={() => onQuoteRow(rowIndex)}>
                    引用第 {rowIndex + 1} 行
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function BasisView(props: { basis: ArtifactDocument['basis'] }): React.ReactElement {
  const basis = props.basis
  return (
    <section style={{ ...card, padding: 12, gap: 6 }} aria-label="成果依据">
      <div style={cardHeader}>
        <span style={cardTitle}>本版依据</span>
        <span style={badge('idle')}>{basis.adjustLabel}</span>
        <span style={{ flex: 1 }} />
        <span style={note}>固定输入 {basis.snapshotId}</span>
      </div>
      <span style={note}>
        请求 {rangeText(basis.requested)} · 实际 {rangeText(basis.actual)} · 采集于 {shortStamp(basis.capturedAt)}
      </span>
      <span style={note}>
        单位：{Object.entries(basis.units).map(([key, value]) => `${key} ${value}`).join('、')} · {basis.securityCount} 只 · {basis.barCount} 根
      </span>
      <table style={table}>
        <thead>
          <tr>
            <th scope="col" style={th}>证券</th>
            <th scope="col" style={th}>实际范围</th>
            <th scope="col" style={th}>根数</th>
            <th scope="col" style={th}>来源</th>
          </tr>
        </thead>
        <tbody>
          {basis.securities.map((item) => (
            <tr key={item.securityId}>
              <td style={td}>{item.code} {item.name}</td>
              <td style={{ ...td, ...mono }}>{item.actualStart ?? '—'} — {item.actualEnd ?? '—'}</td>
              <td style={td}>{item.barCount}</td>
              <td style={{ ...td, ...note }}>{item.source ?? '—'} · v{item.seriesVersion ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {basis.coverage === null ? null : (
        <span style={note}>
          覆盖 {basis.coverage.coveredDays}/{basis.coverage.expectedDays}
          {basis.coverage.missingDays > 0 ? ` · 缺 ${basis.coverage.missingDays} 日（${basis.coverage.missingDates.join('、')}${basis.coverage.missingTruncated ? ' 等' : ''}）` : ''}
        </span>
      )}
      {basis.limitations.map((item) => <span key={item} style={{ ...note, color: color.warn }}>{item}</span>)}
    </section>
  )
}

export function ResearchWorkspace({ active, factsToken }: ResearchWorkspaceProps): React.ReactElement {
  const [snapshots, setSnapshots] = React.useState<SnapshotSummary[] | null>(null)
  const [artifacts, setArtifacts] = React.useState<ArtifactListResult['items'] | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [snapshotDetail, setSnapshotDetail] = React.useState<SnapshotReadResult | null>(null)
  const [snapshotData, setSnapshotData] = React.useState<Array<{ securityId: string; page: SnapshotDataResult; bars: SnapshotDataResult['bars'] }>>([])
  const [dataBusy, setDataBusy] = React.useState(false)
  const [artifactDetail, setArtifactDetail] = React.useState<ArtifactReadResult | null>(null)
  const [artifactError, setArtifactError] = React.useState<string | null>(null)
  const [compareVersion, setCompareVersion] = React.useState('')
  const [comparison, setComparison] = React.useState<ArtifactComparison | null>(null)
  const [compareError, setCompareError] = React.useState<string | null>(null)
  const [quote, setQuote] = React.useState<{ ref: SelectionRef; resolved: SelectionResolution } | null>(null)
  const [quoteError, setQuoteError] = React.useState<string | null>(null)
  const [deliverSnapshot, setDeliverSnapshot] = React.useState<SnapshotSummary | null>(null)
  const [knowledgeItems, setKnowledgeItems] = React.useState<KnowledgeItem[] | null>(null)
  const [knowledgeTotal, setKnowledgeTotal] = React.useState(0)
  const [knowledgeFilter, setKnowledgeFilter] = React.useState<'all' | KnowledgeKind>('all')
  const [knowledgeIncludeDisabled, setKnowledgeIncludeDisabled] = React.useState(false)
  const [knowledgeDetail, setKnowledgeDetail] = React.useState<KnowledgeReadResult | null>(null)
  const [knowledgeError, setKnowledgeError] = React.useState<string | null>(null)
  const alive = React.useRef(true)
  React.useEffect(() => () => {
    alive.current = false
  }, [])

  const reload = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [snapshotPage, artifactPage] = await Promise.all([
        api.listSnapshots(20, 0),
        api.listArtifacts(20, 0),
      ])
      if (!alive.current) return
      setSnapshots(snapshotPage.items)
      setArtifacts(artifactPage.items)
    } catch (cause) {
      if (alive.current) setError(messageOf(cause))
    } finally {
      if (alive.current) setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    if (!active) return
    void reload()
  }, [active, factsToken, reload])

  const reloadKnowledge = React.useCallback(async () => {
    setKnowledgeError(null)
    try {
      const page = await api.listKnowledge({
        ...(knowledgeFilter === 'all' ? {} : { kind: knowledgeFilter }),
        includeDisabled: knowledgeIncludeDisabled,
        limit: 50,
      })
      if (!alive.current) return
      setKnowledgeItems(page.items)
      setKnowledgeTotal(page.total)
    } catch (cause) {
      if (alive.current) {
        setKnowledgeItems([])
        setKnowledgeError(messageOf(cause))
      }
    }
  }, [knowledgeFilter, knowledgeIncludeDisabled])

  React.useEffect(() => {
    if (!active) return
    void reloadKnowledge()
  }, [active, factsToken, reloadKnowledge])

  const openKnowledge = async (
    kind: KnowledgeKind,
    name: string,
    version?: number,
  ): Promise<void> => {
    setKnowledgeError(null)
    try {
      setKnowledgeDetail(await api.fetchKnowledge(kind, name, version))
    } catch (cause) {
      setKnowledgeDetail(null)
      setKnowledgeError(messageOf(cause))
    }
  }

  const openArtifactMethod = (method: ArtifactMethod): void => {
    if (method.kind !== 'method' && method.kind !== 'knowledge') return
    const version = Number(method.version)
    if (!Number.isInteger(version) || version < 1) return
    void openKnowledge(method.kind, method.methodId, version)
  }

  const openSnapshot = async (snapshotId: string): Promise<void> => {
    setSnapshotData([])
    try {
      setSnapshotDetail(await api.fetchSnapshot(snapshotId))
    } catch (cause) {
      setError(messageOf(cause))
    }
  }

  const loadSnapshotData = async (securityId: string): Promise<void> => {
    if (snapshotDetail === null) return
    const existing = snapshotData.find((item) => item.securityId === securityId)
    const offset = existing?.bars.length ?? 0
    setDataBusy(true)
    try {
      const page = await api.fetchSnapshotData(
        snapshotDetail.snapshot.snapshotId,
        securityId,
        offset,
        SNAPSHOT_DATA_PAGE,
      )
      if (!alive.current) return
      setSnapshotData((current) => {
        const rest = current.filter((item) => item.securityId !== securityId)
        const bars = [...(existing?.bars ?? []), ...page.bars]
        return [...rest, { securityId, page, bars }]
      })
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      if (alive.current) setDataBusy(false)
    }
  }

  const openArtifact = async (artifactId: string, version?: number): Promise<void> => {
    setArtifactError(null)
    setComparison(null)
    setCompareError(null)
    setCompareVersion('')
    try {
      setArtifactDetail(await api.fetchArtifact(artifactId, version))
    } catch (cause) {
      setArtifactDetail(null)
      setArtifactError(messageOf(cause))
    }
  }

  const refreshArtifact = async (): Promise<void> => {
    if (artifactDetail === null) return
    await openArtifact(artifactDetail.artifact.artifactId, artifactDetail.artifact.version)
  }

  const runCompare = async (other: string): Promise<void> => {
    if (artifactDetail === null || other === '') return
    setCompareError(null)
    try {
      setComparison(
        await api.fetchComparison(
          artifactDetail.artifact.artifactId,
          artifactDetail.artifact.version,
          Number(other),
        ),
      )
    } catch (cause) {
      setComparison(null)
      setCompareError(messageOf(cause))
    }
  }

  const openQuote = async (ref: SelectionRef): Promise<void> => {
    setQuoteError(null)
    try {
      const result = await api.fetchSelection(ref)
      setQuote({ ref, resolved: result.selection })
    } catch (cause) {
      setQuoteError(messageOf(cause))
    }
  }

  const quoteChart = (chart: ArtifactChart): void => {
    if (artifactDetail === null) return
    void openQuote({
      artifactId: artifactDetail.artifact.artifactId,
      version: artifactDetail.artifact.version,
      objectKind: 'chart',
      objectId: chart.chartId,
    })
  }

  const quoteRow = (chart: ArtifactChart, rowIndex: number): void => {
    if (artifactDetail === null) return
    void openQuote({
      artifactId: artifactDetail.artifact.artifactId,
      version: artifactDetail.artifact.version,
      objectKind: 'row',
      objectId: `${chart.chartId}:row:${rowIndex + 1}`,
    })
  }

  const quoteClaim = (claimId: string): void => {
    if (artifactDetail === null) return
    void openQuote({
      artifactId: artifactDetail.artifact.artifactId,
      version: artifactDetail.artifact.version,
      objectKind: 'claim',
      objectId: claimId,
    })
  }

  const snapshotScope = deliverSnapshot === null ? null : scopeOfSnapshot(deliverSnapshot)
  const quoteScope = quote === null
    ? null
    : scopeOfSecurities(
        `${quote.resolved.title} v${quote.resolved.version}`,
        quote.resolved.basis.securities.map((item) => ({
          securityId: item.securityId,
          code: item.code,
          name: item.name,
        })),
      )
  const document = artifactDetail?.artifact ?? null

  return (
    <div style={stack}>
      <section style={{ ...card, gap: 8 }} aria-label="研究与成果入口">
        <div style={cardHeader}>
          <span style={cardTitle}>固定输入与成果</span>
          <span style={badge('idle')}>{snapshots?.length ?? 0} 份固定输入</span>
          <span style={badge('idle')}>{artifacts?.length ?? 0} 份成果</span>
          <span style={{ flex: 1 }} />
          <button type="button" style={button(false)} disabled={loading} onClick={() => void reload()}>
            {loading ? '正在刷新…' : '刷新'}
          </button>
        </div>
        <span style={note}>
          固定输入保存采集时点已保存的行情与统计口径；成果版本保存正文、论断、图表数据与引用。
          之后更新行情、切换筛选或发布新版都不会改变已固定的内容。
        </span>
        {error === null ? null : <p style={errorText} role="alert">{error}</p>}
      </section>

      <div className="ds-research-grid">
        <div className="ds-research-col">
          <section style={{ ...card, gap: 8 }} aria-label="固定输入列表">
            <div style={cardHeader}>
              <span style={cardTitle}>固定输入</span>
              <span style={{ flex: 1 }} />
              <span style={note}>在个股详情的「区间统计」里固定</span>
            </div>
            {snapshots === null ? (
              <span style={note}>正在读取固定输入…</span>
            ) : snapshots.length === 0 ? (
              <span style={note}>还没有固定输入。先在个股详情选择日期范围，点「固定本次输入」。</span>
            ) : (
              <ul style={list}>
                {snapshots.map((item) => (
                  <li key={item.snapshotId} style={listItem(snapshotDetail?.snapshot.snapshotId === item.snapshotId)}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 }}>
                      <span>{item.label} <span style={mono}>{item.snapshotId}</span></span>
                      <span style={note}>
                        请求 {rangeText(item.requested)} · 实际 {rangeText(item.actual)} · {item.barCount} 根
                      </span>
                      <span style={note}>{coverageText(item)}</span>
                      <span className="ds-research-chips">
                        <button type="button" style={button(false)} onClick={() => void openSnapshot(item.snapshotId)}>
                          查看
                        </button>
                        <button type="button" style={button(false)} onClick={() => setDeliverSnapshot(item)}>
                          交给会话
                        </button>
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section style={{ ...card, gap: 8 }} aria-label="成果列表">
            <div style={cardHeader}>
              <span style={cardTitle}>成果版本</span>
              <span style={{ flex: 1 }} />
              <span style={note}>由关联会话基于固定输入采用</span>
            </div>
            {artifacts === null ? (
              <span style={note}>正在读取成果…</span>
            ) : artifacts.length === 0 ? (
              <span style={note}>还没有成果。把固定输入交给会话后，由会话采用结构化报告。</span>
            ) : (
              <ul style={list}>
                {artifacts.map((entry) => (
                  <li key={entry.artifact.artifactId} style={listItem(artifactDetail?.artifact.artifactId === entry.artifact.artifactId)}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: 1 }}>
                      <span>{entry.artifact.title} <span style={mono}>{entry.artifact.artifactId}</span></span>
                      <span style={note}>{entry.versions.length} 个版本 · 更新于 {shortStamp(entry.artifact.updatedAt)}</span>
                      <span className="ds-research-chips">
                        {entry.versions.map((version) => (
                          <button key={version.version} type="button"
                            aria-pressed={artifactDetail?.artifact.artifactId === entry.artifact.artifactId && artifactDetail?.artifact.version === version.version}
                            style={button(false)} onClick={() => void openArtifact(entry.artifact.artifactId, version.version)}>
                            第 {version.version} 版
                          </button>
                        ))}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {artifactError === null ? null : <p style={errorText} role="alert">{artifactError}</p>}
          </section>

          <section style={{ ...card, gap: 8 }} aria-label="共享知识与方法列表">
            <div style={cardHeader}>
              <span style={cardTitle}>共享知识与方法</span>
              <span style={{ flex: 1 }} />
              <label style={note}>
                筛选{' '}
                <select value={knowledgeFilter} onChange={(event) => setKnowledgeFilter(event.target.value as 'all' | KnowledgeKind)}>
                  <option value="all">全部</option>
                  <option value="method">方法</option>
                  <option value="knowledge">知识</option>
                </select>
              </label>
              <label style={note}>
                <input
                  type="checkbox"
                  checked={knowledgeIncludeDisabled}
                  onChange={(event) => setKnowledgeIncludeDisabled(event.target.checked)}
                />{' '}
                含已停用
              </label>
            </div>
            {knowledgeItems === null ? (
              <span style={note}>正在读取共享知识/方法…</span>
            ) : knowledgeItems.length === 0 ? (
              <span style={note}>
                还没有{knowledgeIncludeDisabled ? '' : '有效的'}共享知识或方法。关联会话可基于实际成果版本沉淀首版。
              </span>
            ) : (
              <ul style={list}>
                {knowledgeItems.map((item) => (
                  <li key={`${item.kind}:${item.name}`} style={listItem(
                    knowledgeDetail?.knowledge.kind === item.kind && knowledgeDetail?.knowledge.name === item.name,
                  )}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 }}>
                      <span>
                        {item.title} <span style={mono}>{item.name}</span>{' '}
                        <span style={badge(item.status === 'active' ? 'ok' : 'idle')}>
                          {item.kind === 'method' ? '方法' : '知识'} v{item.currentVersion}
                          {item.status === 'disabled' ? ' · 已停用' : ''}
                        </span>
                      </span>
                      <span style={note}>{item.description}</span>
                      <span style={note}>适用：{item.scope.conditions}</span>
                      <span className="ds-research-chips">
                        <button type="button" style={button(false)} onClick={() => void openKnowledge(item.kind, item.name)}>
                          查看正文
                        </button>
                        <span style={note}>{item.adoptionCount} 次采用</span>
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {knowledgeItems !== null && knowledgeTotal > knowledgeItems.length ? (
              <span style={note}>
                只显示前 {knowledgeItems.length} 条（共 {knowledgeTotal} 条）；用类型筛选或查询缩小范围后再读取。
              </span>
            ) : null}
            {knowledgeError === null ? null : <p style={errorText} role="alert">{knowledgeError}</p>}
          </section>
        </div>

        <div className="ds-research-col">
          {snapshotDetail === null ? null : (
            <section style={{ ...card, gap: 8 }} aria-label="固定输入详情">
              <div style={cardHeader}>
                <span style={cardTitle}>{snapshotDetail.snapshot.label}</span>
                <span style={badge('idle')}>{snapshotDetail.snapshot.snapshotId}</span>
                <span style={{ flex: 1 }} />
                <button type="button" style={button(false)} onClick={() => setSnapshotDetail(null)}>收起</button>
              </div>
              <span style={note}>
                请求 {rangeText(snapshotDetail.snapshot.requested)} · 实际 {rangeText(snapshotDetail.snapshot.actual)} · {snapshotDetail.snapshot.adjustLabel} · 单位{' '}
                {Object.entries(snapshotDetail.snapshot.units).map(([key, value]) => `${key} ${value}`).join('、')}
              </span>
              <span style={note}>采集于 {shortStamp(snapshotDetail.snapshot.capturedAt)} · {coverageText(snapshotDetail.snapshot)}</span>
              {snapshotDetail.snapshot.securities.map((security) => (
                <span key={security.securityId} style={note}>
                  {security.code} {security.name}：实际 {security.actualStart ?? '—'} — {security.actualEnd ?? '—'}，{security.barCount} 根，
                  来源 {security.source ?? '—'} v{security.seriesVersion ?? '—'}
                  {security.reason === null ? '' : `（${security.reason}）`}
                </span>
              ))}
              {snapshotDetail.snapshot.limitations.map((item) => (
                <span key={item} style={{ ...note, color: color.warn }}>{item}</span>
              ))}
              {snapshotDetail.securities.map((security) => {
                const loaded = snapshotData.find((item) => item.securityId === security.securityId)
                return (
                  <section key={security.securityId} style={{ borderTop: `1px solid ${color.border}`, paddingTop: 8 }} aria-label={`${security.code} 预览与完整数据`}>
                    <div style={cardHeader}>
                      <strong>{security.code} {security.name}</strong>
                      <span style={badge(security.preview.truncated ? 'warn' : 'idle')}>
                        预览 {security.preview.bars.length}/{security.preview.totalBars} 根
                      </span>
                      <span style={{ flex: 1 }} />
                      <button type="button" style={button(false)} disabled={dataBusy}
                        onClick={() => void loadSnapshotData(security.securityId)}>
                        {loaded === undefined ? '读取完整数据' : '继续读取'}
                      </button>
                    </div>
                    {security.preview.truncated && security.preview.note !== null ? (
                      <span style={{ ...note, color: color.warn }}>{security.preview.note}</span>
                    ) : null}
                    <table style={table}>
                      <thead>
                        <tr>
                          <th scope="col" style={th}>日期</th>
                          <th scope="col" style={th}>开</th>
                          <th scope="col" style={th}>高</th>
                          <th scope="col" style={th}>低</th>
                          <th scope="col" style={th}>收</th>
                          <th scope="col" style={th}>量（手）</th>
                          <th scope="col" style={th}>换手率（%）</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(loaded?.bars ?? security.preview.bars).map((bar) => (
                          <tr key={bar.date}>
                            <td style={{ ...td, ...mono }}>{bar.date}</td>
                            <td style={td}>{formatNumber(bar.open)}</td>
                            <td style={td}>{formatNumber(bar.high)}</td>
                            <td style={td}>{formatNumber(bar.low)}</td>
                            <td style={td}>{formatNumber(bar.close)}</td>
                            <td style={td}>{formatNumber(bar.volumeLots, 0)}</td>
                            <td style={td}>{formatNumber(bar.turnoverPct)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {loaded === undefined ? null : (
                      <span style={note}>
                        已读取 {loaded.bars.length}/{loaded.page.total} 根{loaded.page.more ? '，可继续按页读取' : '，已到末页'}。
                      </span>
                    )}
                  </section>
                )
              })}
            </section>
          )}

          {document === null ? null : (
            <article style={{ ...card, gap: 10 }} aria-label={`成果 ${document.title} 第 ${document.version} 版`}>
              <div style={cardHeader}>
                <h2 style={{ ...cardTitle, margin: 0 }}>{document.title}</h2>
                <span style={badge('ok')}>第 {document.version} 版</span>
                <span style={{ flex: 1 }} />
                <label style={note}>
                  切换版本{' '}
                  <select value={String(document.version)} onChange={(event) => void openArtifact(document.artifactId, Number(event.target.value))}>
                    {(artifactDetail?.versions ?? []).map((version) => (
                      <option key={version.version} value={version.version}>第 {version.version} 版</option>
                    ))}
                  </select>
                </label>
                <button type="button" style={button(false)} onClick={() => void refreshArtifact()}>重新读取</button>
              </div>
              <span style={note}>
                生成于 {shortStamp(document.createdAt)}
                {document.changeNote === null ? '' : ` · 本版变化：${document.changeNote}`}
              </span>
              <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{document.body}</p>

              <BasisView basis={document.basis} />

              <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }} aria-label="成果论断">
                <strong>论断与依据</strong>
                {document.claims.map((claim) => (
                  <div key={claim.claimId} style={{ ...card, padding: 10, gap: 4 }}>
                    <span>{claim.text}</span>
                    <div style={row}>
                      <span style={note}>论断 {claim.claimId}</span>
                      <span style={{ flex: 1 }} />
                      <button type="button" style={button(false)} onClick={() => quoteClaim(claim.claimId)}>
                        引用这条论断
                      </button>
                    </div>
                    {claim.evidenceRefs.length === 0 ? (
                      <span style={{ ...note, color: color.warn }}>该论断未附可核对引用。</span>
                    ) : (
                      <span style={note}>依据：{claim.evidenceRefs.join('、')}</span>
                    )}
                  </div>
                ))}
              </section>

              {document.charts.map((chart) => (
                <ArtifactChartView
                  key={chart.chartId}
                  chart={chart}
                  onQuoteChart={() => quoteChart(chart)}
                  onQuoteRow={(rowIndex) => quoteRow(chart, rowIndex)}
                />
              ))}

              <details style={{ ...card, padding: 10, gap: 4 }}>
                <summary style={note}>完整依据、来源与方法版本</summary>
                <ul style={list}>
                  {document.evidence.map((item) => (
                    <li key={item.evidenceId} style={note}>
                      {item.evidenceId} · {item.kind}
                      {item.securityId === null ? '' : ` · ${item.securityId}`}
                      {item.date === null ? '' : ` · ${item.date}`}
                      {item.summary === null ? '' : ` · ${item.summary}`}
                    </li>
                  ))}
                  {document.sources.map((item) => (
                    <li key={`${item.kind}-${item.name}-${item.version}`} style={note}>
                      来源 {item.kind} · {item.name} · {item.version || '未标版本'}
                    </li>
                  ))}
                  {document.methods.map((item) => (
                    <li key={item.methodId} style={note}>
                      方法 {item.methodId} · {item.name} · v{item.version}（{item.kind}）
                      {item.adoptionId === undefined ? '' : ` · 采用 ${item.adoptionId}`}
                      {item.adoptionId !== undefined && (item.kind === 'method' || item.kind === 'knowledge') ? (
                        <>
                          {' '}
                          <button type="button" style={button(false)} onClick={() => openArtifactMethod(item)}>
                            读回当时采用的正文
                          </button>
                        </>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </details>

              <section style={{ ...card, padding: 10, gap: 6 }} aria-label="成果版本比较">
                <div style={cardHeader}>
                  <strong>比较版本</strong>
                  <span style={{ flex: 1 }} />
                  <select value={compareVersion} onChange={(event) => setCompareVersion(event.target.value)}>
                    <option value="">选择另一版本</option>
                    {(artifactDetail?.versions ?? [])
                      .filter((version) => version.version !== document.version)
                      .map((version) => (
                        <option key={version.version} value={version.version}>第 {version.version} 版 · {version.title}</option>
                      ))}
                  </select>
                  <button type="button" style={button(true)} disabled={compareVersion === ''}
                    onClick={() => void runCompare(compareVersion)}>
                    比较
                  </button>
                </div>
                {compareError === null ? null : <p style={errorText} role="alert">{compareError}</p>}
                {comparison === null ? null : <ComparisonView comparison={comparison} />}
              </section>

              {quoteError === null ? null : <p style={errorText} role="alert">{quoteError}</p>}
            </article>
          )}

          {knowledgeDetail === null ? null : (
            <article style={{ ...card, gap: 10 }} aria-label={`共享${knowledgeDetail.knowledge.kind === 'method' ? '方法' : '知识'} ${knowledgeDetail.knowledge.title} 第 ${knowledgeDetail.version.version} 版`}>
              <div style={cardHeader}>
                <h2 style={{ ...cardTitle, margin: 0 }}>{knowledgeDetail.knowledge.title}</h2>
                <span style={badge(knowledgeDetail.knowledge.status === 'active' ? 'ok' : 'idle')}>
                  {knowledgeDetail.knowledge.kind === 'method' ? '方法' : '知识'} v{knowledgeDetail.version.version}
                  {knowledgeDetail.knowledge.status === 'disabled' ? ' · 已停用' : ''}
                </span>
                <span style={{ flex: 1 }} />
                <label style={note}>
                  版本{' '}
                  <select
                    value={String(knowledgeDetail.version.version)}
                    onChange={(event) => void openKnowledge(
                      knowledgeDetail.knowledge.kind,
                      knowledgeDetail.knowledge.name,
                      Number(event.target.value),
                    )}
                  >
                    {knowledgeDetail.history.map((item) => (
                      <option key={item.version} value={item.version}>
                        第 {item.version} 版{item.status === 'disabled' ? '（已停用）' : ''}
                      </option>
                    ))}
                    {knowledgeDetail.history.some((item) => item.version === knowledgeDetail.version.version) ? null : (
                      <option value={knowledgeDetail.version.version}>
                        第 {knowledgeDetail.version.version} 版（当前读取）
                      </option>
                    )}
                  </select>
                  {knowledgeDetail.historyTruncated ? (
                    <span style={note}>（历史列表只显示最近 {knowledgeDetail.history.length} 版，共 {knowledgeDetail.historyTotal} 版；旧成果仍按固定版本读取）</span>
                  ) : null}
                </label>
                <button type="button" style={button(false)} onClick={() => setKnowledgeDetail(null)}>收起</button>
              </div>
              <span style={note}>
                稳定名称 <span style={mono}>{knowledgeDetail.knowledge.name}</span> · 当前第 {knowledgeDetail.knowledge.currentVersion} 版 ·
                作者 {knowledgeDetail.knowledge.author.sessionId ?? '—'}（AI 判断）
              </span>
              <span style={note}>{knowledgeDetail.knowledge.description}</span>
              <span style={note}>适用条件：{knowledgeDetail.version.scope.conditions}</span>
              {knowledgeDetail.version.scope.securityIds.length === 0 ? null : (
                <span style={note}>证券范围：{knowledgeDetail.version.scope.securityIds.join('、')}</span>
              )}
              {knowledgeDetail.version.scope.start === null && knowledgeDetail.version.scope.end === null ? null : (
                <span style={note}>
                  日期范围：{knowledgeDetail.version.scope.start ?? '—'} 至 {knowledgeDetail.version.scope.end ?? '—'}
                </span>
              )}
              <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{knowledgeDetail.version.body}</p>
              <details style={{ ...card, padding: 10, gap: 4 }}>
                <summary style={note}>来源、案例与采用记录</summary>
                <ul style={list}>
                  {knowledgeDetail.version.sources.map((item) => (
                    <li key={`source-${item.kind}-${item.label}`} style={note}>来源 {item.kind} · {item.label}</li>
                  ))}
                  {knowledgeDetail.version.cases.map((item) => (
                    <li key={`case-${item.kind}-${item.label}`} style={note}>案例 {item.kind} · {item.label}</li>
                  ))}
                  {knowledgeDetail.adoptions.map((item) => (
                    <li key={item.adoptionId} style={note}>
                      采用 {item.adoptionId} · 第 {item.version} 版 · 会话 {item.sessionId} · 输入 {item.inputId} ·
                      摘要 {item.contentDigest.slice(0, 12)}…
                    </li>
                  ))}
                </ul>
              </details>
              <span style={note}>
                仅查看本页不构成采用；关联会话需在本次输入调用 dailyscreen_knowledge adopt，成果 methods[] 才能引用该版本。
              </span>
              {knowledgeError === null ? null : <p style={errorText} role="alert">{knowledgeError}</p>}
            </article>
          )}
        </div>
      </div>

      {deliverSnapshot === null || snapshotScope === null ? null : (
        <DeliverToSessionDialog
          scope={snapshotScope.scope}
          source="research-snapshot"
          snapshot={snapshotScope.snapshot}
          onClose={() => setDeliverSnapshot(null)}
          onDelivered={() => void reload()}
        />
      )}

      {quote === null || quoteScope === null ? null : (
        <DeliverToSessionDialog
          scope={quoteScope}
          source="artifact"
          followup={quote.ref}
          selectionSummary={`第 ${quote.resolved.version} 版 · ${selectionKindLabel(quote.ref.objectKind)}「${quote.resolved.objectLabel}」`}
          onClose={() => setQuote(null)}
          onDelivered={() => void reload()}
        />
      )}
    </div>
  )
}

/** 两版并排：正文、论断、图表与依据；差异用徽标标出，图表只展示前 40 行。 */
function ComparisonView({ comparison }: { comparison: ArtifactComparison }): React.ReactElement {
  const differences = comparison.differences
  // fetchComparison 以当前阅读版本为 left、用户选择的另一版本为 right。
  const sides = [
    { label: '当前版本', document: comparison.left },
    { label: '对照版本', document: comparison.right },
  ] as const
  return (
    <div style={{ display: 'grid', gap: 12 }} aria-label="版本对照结果">
      <span style={note}>
        标题{differences.titleChanged ? '已变化' : '未变'} · 正文{differences.bodyChanged ? '已变化' : '未变'} · 依据
        {differences.snapshotChanged ? '已换快照' : '仍用同一快照'}
      </span>
      <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}>
        {sides.map(({ label, document }) => (
          <div key={document.version} style={{ ...card, padding: 10, gap: 4 }}>
            <span style={cardTitle}>{label} · 第 {document.version} 版 · {document.title}</span>
            <span style={note}>{shortStamp(document.createdAt)} · {document.changeNote ?? '未单列变化说明'}</span>
            <p style={{ whiteSpace: 'pre-wrap', margin: 0, maxHeight: 180, overflow: 'auto' }}>{document.body}</p>
            <span style={note}>
              固定输入 {document.basis.snapshotId} · 请求 {rangeText(document.basis.requested)} · 实际 {rangeText(document.basis.actual)}
            </span>
            {document.claims.map((claim) => {
              const entry = differences.claims.find((item) => item.id === claim.claimId)
              return (
                <span key={claim.claimId} style={note}>
                  {entry?.status === 'changed' ? <span style={badge('warn')}>已变化</span> : null}
                  {entry?.status === 'added' ? <span style={badge('ok')}>新增</span> : null}
                  {claim.text}
                  {claim.evidenceRefs.length === 0 ? '（未附引用）' : `（依据 ${claim.evidenceRefs.join('、')}）`}
                </span>
              )
            })}
            {document.charts.map((chart) => {
              const entry = differences.charts.find((item) => item.id === chart.chartId)
              const rowCount = chart.rowCount
              return (
                <span key={chart.chartId} style={note}>
                  <span style={badge(entry?.status === 'changed' ? 'warn' : 'idle')}>
                    图 {chart.chartId} · {chart.title} · {rowCount} 行
                  </span>
                  {entry?.valuesChanged === true ? ' 数据已变化' : ''}
                  {entry?.rowsChanged === true ? ' 行/日期已变化' : ''}
                  {entry?.titleChanged === true ? ' 标题已变化' : ''}
                  {chart.truncated ? '（对照显示前 40 行）' : ''}
                  <br />
                  {chart.series.map((series) => (
                    <span key={series.label}>
                      {series.label}（{series.unit}）：{series.values.slice(0, 6).map((value) => formatNumber(value)).join(' / ')}
                      {series.values.length > 6 ? ' …' : ''}
                    </span>
                  ))}
                  <br />
                  {`依据 ${chart.evidenceRef}`}
                </span>
              )
            })}
            {document.evidence.map((evidence) => (
              <span key={evidence.evidenceId} style={note}>
                依据 {evidence.evidenceId} · {evidence.kind}
                {evidence.securityId === null ? '' : ` · ${evidence.securityId}`}
                {evidence.date === null ? '' : ` · ${evidence.date}`}
              </span>
            ))}
            <span style={note}>
              来源 {document.sources.map((item) => `${item.name}${item.version === '' ? '' : `@${item.version}`}`).join('、') || '未单列'}
              {' · '}
              方法 {document.methods.map((item) => `${item.methodId}@${item.version}`).join('、') || '未单列'}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

/** 采集成功后展示的固定输入摘要；供统计入口复用。 */
export function SnapshotCapturedCard(props: { result: SnapshotSummary & { requestId?: string }; onClose: () => void }): React.ReactElement {
  const result = props.result
  return (
    <div style={{ ...card, padding: 12, gap: 6 }} role="status" aria-label="固定输入已登记">
      <div style={cardHeader}>
        <strong>已固定本次输入</strong>
        <span style={badge('ok')}>{result.snapshotId}</span>
        <span style={{ flex: 1 }} />
        <button type="button" style={button(false)} onClick={props.onClose}>关闭</button>
      </div>
      <span style={note}>
        {result.securityCount} 只 · 请求 {rangeText(result.requested)} · 实际 {rangeText(result.actual)} · {result.adjustLabel} · {result.barCount} 根
      </span>
      <span style={note}>{coverageText(result)}</span>
      {result.limitations.map((item) => <span key={item} style={{ ...note, color: color.warn }}>{item}</span>)}
      <span style={note}>
        数据与元数据已按同一引用固定；后续行情更新不改变它。可去「成果」页把它交给会话。
      </span>
      <div style={row}>
        <button type="button" style={button(true)} onClick={() => requestOpenResearch()}>在成果页查看</button>
      </div>
    </div>
  )
}
