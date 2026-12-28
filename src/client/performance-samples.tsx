import * as React from 'react'
import { dailyRules } from './api.ts'
import { ReadingDetails } from './studio-inspector.tsx'
import { normalized } from './studio-model.ts'
import { fmt, type Board } from './daily-model.ts'
import { messageOf } from './error.ts'
import { PageControls } from './hub-list.tsx'
import { query, ruleFor, type Hub } from './hub-model.ts'
import { HubReference } from './hub-reference.tsx'
import { SecurityDetailOverlay } from './security-detail.tsx'
import type { Comparison, ComparisonMember } from './comparison-model.ts'
import { reviewReference, type Report } from './performance-model.ts'
import { targets } from './performance-periods.tsx'

export type Selection = { cursor: string; title: string; group: string; horizon: number }
export type Outcome = {
  excluded?: string
  gapDate?: string
  returnPct?: number
  drawdown?: number
  peak?: string
  valley?: string
  benchmark?: number
  relative?: number
  available?: number
  pool?: number
  endDate?: string
  startPrice?: number
  endPrice?: number
  touches?: Record<
    string,
    {
      status: string
      date?: string
      days?: number
      value?: number
      reference?: number
      peakDate?: string
      lowDate?: string
      remaining?: number
    }
  >
}
type PlanSample = {
  index: number
  securityId: string
  date: string
  name: string
  evaluationId?: string
  version: number
  ruleVersion: number
  reason: string
  kind: string
  event?: Outcome
  rank?: {
    capacity: number
    before: number
    after: number
    beforeValue: number | string | null
    afterValue: number | string | null
  }
}
type Sample = PlanSample | (ComparisonMember & { event?: Outcome })
type SamplePage = { total: number; valid: number; rows: Sample[] }
type EvidenceBoard = Pick<Board, 'items' | 'meta' | 'targetDate'>
type Pair = { before: EvidenceBoard; after?: EvidenceBoard }

export function Prices({ event: e }: { event?: Outcome }) {
  if (!e) return <small>未纳入本次后续表现</small>
  return e.excluded ? (
    <small>
      {e.excluded} {e.gapDate}
    </small>
  ) : (
    <small>
      至 {e.endDate} · {e.startPrice} → {e.endPrice} · {fmt(e.returnPct, '%', true)} · 回撤幅度{' '}
      {fmt(e.drawdown)}（{e.peak} → {e.valley}）
      {e.pool !== undefined && (
        <>
          {' '}
          · 同期基准 {fmt(e.benchmark)}（{e.available}/{e.pool}） · 相对 {fmt(e.relative, ' 点', true)}
        </>
      )}
      {Object.entries(e.touches ?? {}).map(([key, hit]) => (
        <span key={key}>
          <br />
          {targets[key as keyof typeof targets]} · {hit.status} {hit.date}
          {hit.days != null && ' · 第 ' + hit.days + ' 日'} {hit.value != null && fmt(hit.value)}
          {hit.reference != null &&
            ' · 前高 ' +
              hit.peakDate +
              '（同口径 ' +
              hit.reference.toFixed(2) +
              ' 元），低点 ' +
              hit.lowDate +
              '，剩余 ' +
              hit.remaining +
              ' 日'}
        </span>
      ))}
    </small>
  )
}

function ProofColumn({
  hub,
  board,
  title,
  reference,
}: {
  hub: Hub
  board: EvidenceBoard
  title: string
  reference?: React.ReactNode
}) {
  const stock = board.items[0]
  const plan = board.meta?.plan
  const membershipUnknown =
    plan && ['pool', 'group'].includes(plan.scope.kind) && board.meta?.coverage.scopeWarning
  if (!stock || !plan)
    return (
      <p>
        {title} ·{' '}
        {!plan ? '无当日依据' : membershipUnknown ? '范围未知 · ' + membershipUnknown : '当日不在该方案范围'}
      </p>
    )
  const rule = ruleFor(hub.catalog, plan)
  const study = rule?.definition?.kind ? normalized(rule.definition) : undefined
  for (const [k, v] of Object.entries(plan.params)) if (study?.params[k]) study.params[k]!.default = v
  return (
    <section className="ih ps-proof" aria-label={title}>
      <div className="db-line">
        <h3>
          {title} · {stock.matched == null ? '判断未知' : stock.matched ? '符合' : '不符合'}
        </h3>
        {reference}
      </div>
      <small>
        {stock.changed == null ? '信号未知' : stock.changed ? '当日信号' : '无当日信号'} · 方案 v
        {plan.version} · {rule?.name ?? plan.ruleId} v{plan.ruleVersion}
      </small>
      {board.meta?.evaluationId && <small>原发布 {board.meta.evaluationId}</small>}
      <p>
        {Object.entries(plan.params)
          .map(([k, value]) => (rule?.fields[k]?.label ?? k) + ' ' + value + (rule?.fields[k]?.unit ?? ''))
          .join(' · ')}
      </p>
      {!stock.evidence && <p>这份发布未留存逐项依据，保留原结论与读数。</p>}
      {study ? (
        <ReadingDetails hub={hub} study={study} row={stock} day={board.targetDate!} />
      ) : (
        <p>{stock.reason}</p>
      )}
    </section>
  )
}

function RankDetails({ report, sample }: { report: Report; sample: PlanSample }) {
  const r = report.ranking
  const rank = sample.rank
  if (!r || 'reason' in r || !rank) return null
  return (
    <small>
      {(['before', 'after'] as const).map((k) => {
        const col = k === 'before' ? r.default : r.alternative
        const value = k === 'before' ? rank.beforeValue : rank.afterValue
        const reason = rank[k] > rank.capacity ? '超出名额' : '入选'
        return (
          <span key={k}>
            {k === 'before' ? '默认' : '对照'}第 {rank[k]} 名（{reason}）· {col.name}{' '}
            {value == null ? '缺值，排后' : value + col.unit}　
          </span>
        )
      })}
    </small>
  )
}

function ComparisonProof({
  hub,
  report,
  row,
  boards,
}: {
  hub: Hub
  report: Comparison
  row: ComparisonMember
  boards: EvidenceBoard[]
}) {
  return (
    <div className="ps-proofs">
      {report.plans.map((p, i) => {
        const rank = row.ranks?.[i]
        const board = boards[i]!
        const item = board.items[0]
        const status =
          report.comparison === 'coverage' && item
            ? rank
              ? (rank.rank <= report.capacity ? '入选' : '超出阅读名额') +
                ' · 第 ' +
                rank.rank +
                ' 名 · 排序值 ' +
                (rank.sortValue ?? '缺值')
              : item[report.list] == null
                ? '当日判断未知'
                : item[report.list]
                  ? '不在共同可判定范围'
                  : '未进入所选名单'
            : ''
        return (
          <div key={i}>
            {status && <b>{status}</b>}
            <ProofColumn hub={hub} board={board} title={p.name} />
          </div>
        )
      })}
    </div>
  )
}

export function PerformanceSamples({
  hub,
  report,
  selection,
  close,
  retry,
  narrow,
  onChanged,
}: {
  hub: Hub
  report: Report | Comparison
  selection: Selection
  close: () => void
  retry: () => void
  narrow?: boolean
  onChanged?: () => void
}) {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const list = React.useRef<HTMLDivElement>(null)
  const [filter, setFilter] = React.useState({ search: '', date: '', validity: '', offset: 0 })
  const [page, setPage] = React.useState<SamplePage>()
  const [focus, inspect] = React.useState<Sample>()
  const [proof, setProof] = React.useState<Pair | EvidenceBoard[]>()
  const [detail, setDetail] = React.useState(false)
  const [error, setError] = React.useState('')
  const { group, horizon, title } = selection
  const { cursor } = report
  const comparing = 'comparison' in report
  const ruleKey = hub.plan.id
  const dates = comparing ? report.dates : report.days.filter((d) => !d.missing).map((d) => d.date)
  React.useLayoutEffect(() => {
    dialog.current?.showModal()
  }, [])
  React.useEffect(() => {
    let live = true
    setPage(undefined)
    setError('')
    const timer = setTimeout(
      () => {
        const args = { cursor, group, horizon, ...filter }
        const result = comparing
          ? query<SamplePage>('compare', args)
          : dailyRules<SamplePage>('statistics', { ruleKey, ...args })
        result
          .then((value) => {
            if (live) setPage(value)
          })
          .catch((e) => {
            if (live) setError(messageOf(e))
          })
      },
      filter.search ? 150 : 0,
    )
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [ruleKey, cursor, group, horizon, filter, comparing])
  React.useEffect(() => {
    if (!focus) return
    let live = true
    const result = comparing
      ? Promise.all(
          report.plans.map((_, side) =>
            query<EvidenceBoard>('compare', { cursor, proof: focus.index, side }),
          ),
        )
      : dailyRules<Pair>('statistics', { cursor, ruleKey, proof: focus.index })
    result
      .then((data) => {
        if (live) setProof(data)
      })
      .catch((e) => {
        if (live) setError(messageOf(e))
      })
    return () => {
      live = false
    }
  }, [cursor, ruleKey, focus, report])
  function reference(side: string, trial = false) {
    if (comparing || !focus || !('version' in focus)) return null
    return (
      <HubReference
        label={[focus.name, focus.date, title, side].join(' · ')}
        object={reviewReference(
          ruleKey,
          focus,
          report,
          selection,
          hub.route.performance,
          trial ? report.trial?.adjust : undefined,
        )}
      />
    )
  }
  const change = (patch: Partial<typeof filter>) => setFilter({ ...filter, offset: 0, ...patch })
  return (
    <dialog
      className="db-dialog ps-dialog"
      aria-label="统计样本"
      ref={dialog}
      onClose={(e) => {
        if (e.target === e.currentTarget) close()
      }}
      onCancel={(e) => {
        if (e.target !== e.currentTarget || !focus) return
        e.preventDefault()
        if (detail) setDetail(false)
        else inspect(undefined)
      }}
    >
      <header className="db-line">
        <strong>
          {title} · 后 {horizon} 日
        </strong>
        {focus && <button onClick={() => inspect(undefined)}>返回样本</button>}
        <button onClick={close}>返回统计</button>
      </header>
      {error && (
        <p role="alert">
          {error} <button onClick={retry}>重新查询</button>
        </p>
      )}
      <div hidden={!!focus} ref={list} className="ps-list">
        <div className="db-tools">
          <input
            type="search"
            placeholder="名称或代码"
            aria-label="筛选统计样本"
            value={filter.search}
            onChange={(e) => change({ search: e.target.value })}
          />
          <select
            aria-label="样本判定日"
            value={filter.date}
            onChange={(e) => change({ date: e.target.value })}
          >
            <option value="">全部判定日</option>
            {dates.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </select>
          <select
            aria-label="样本有效性"
            value={filter.validity}
            onChange={(e) => change({ validity: e.target.value })}
          >
            <option value="">全部样本</option>
            <option value="valid">有效</option>
            <option value="pending">未到期</option>
            <option value="missing">行情或依据缺口</option>
            <option value="unknown">未纳入后续</option>
          </select>
        </div>
        {page ? (
          <>
            <div className="db-line">
              <small>
                有效 {page.valid} / {page.total} 个证券日 · 观察至 {report.targetDate}
              </small>
              <PageControls
                index={filter.offset / 50}
                total={page.total}
                pageSize={50}
                unit="个证券日"
                go={(n) => {
                  change({ offset: n * 50 })
                  list.current?.scrollTo(0, 0)
                }}
              />
            </div>
            {!page.total && <p>没有符合筛选的样本。</p>}
            {page.rows.map((s) => (
              <button
                key={s.index}
                className="db-sample"
                onClick={() => {
                  setProof(undefined)
                  inspect(s)
                }}
              >
                <strong>
                  {s.name} · {s.securityId}
                </strong>
                　{s.date}
                {!comparing && 'version' in s ? (
                  <>
                    {' '}
                    · 方案 v{s.version} · 规则 v{s.ruleVersion}
                    <small>
                      {s.kind} · {s.reason}
                    </small>
                    <RankDetails report={report} sample={s} />
                  </>
                ) : (
                  <small>{s.reason}</small>
                )}
                <Prices event={s.event} />
              </button>
            ))}
          </>
        ) : (
          !error && <p role="status">正在读取样本…</p>
        )}
      </div>
      {focus && (
        <div className="ps-list">
          <div className="db-line">
            <button className="db-link" onClick={() => setDetail(true)}>
              {focus.name} · {focus.securityId}
            </button>
            <b>{focus.date}</b>
          </div>
          {!comparing && 'version' in focus && <RankDetails report={report} sample={focus} />}
          <Prices event={focus.event} />
          {proof && Array.isArray(proof) && comparing ? (
            <ComparisonProof hub={hub} report={report} row={focus} boards={proof} />
          ) : proof && !Array.isArray(proof) && !comparing && 'version' in focus ? (
            <div className="ps-proofs">
              <ProofColumn
                hub={hub}
                board={proof.before}
                title={focus.evaluationId ? '历史实际' : '回算基准'}
                reference={reference(focus.evaluationId ? '历史实际' : '回算基准')}
              />
              {proof.after && (
                <ProofColumn
                  hub={hub}
                  board={proof.after}
                  title="临时试算"
                  reference={reference('临时试算', true)}
                />
              )}
            </div>
          ) : (
            !error && <p role="status">正在回读判定依据…</p>
          )}
          {detail && (
            <SecurityDetailOverlay
              securityId={focus.securityId}
              signalDate={focus.date}
              factsToken={hub.refresh}
              narrow={!!narrow}
              onClose={() => setDetail(false)}
              onChanged={onChanged}
            />
          )}
        </div>
      )}
    </dialog>
  )
}
