import { useListPage } from './pagination.tsx'
import * as React from 'react'
import type { StatsObservationMemberItem } from '../contracts/statistics.ts'
import { fetchMarketSeries, fetchStatsObservationItems } from './api.ts'
import { messageOf } from './error.ts'
import { AttachReferenceButton } from './reference.tsx'
import { button, card, errorText, note } from './theme.ts'

interface MemberQuote {
  member: StatsObservationMemberItem
  date: string | null
  previousDate: string | null
  change: number | null
}

async function readOverview(at: string, groupId: string, active: () => boolean): Promise<MemberQuote[] | null> {
  const members: StatsObservationMemberItem[] = []
  let offset = 0
  while (active()) {
    const page = await fetchStatsObservationItems({ start: at, end: at, kind: 'members', stateAt: at, groupId, offset })
    if (page.total === null) return null
    members.push(...page.items.filter((item): item is StatsObservationMemberItem => item.kind === 'member'))
    offset += page.items.length
    if (offset >= page.total) break
    if (page.items.length === 0) throw new Error('期末成员分页提前结束。')
  }

  const nextDay = new Date(`${at}T00:00:00Z`)
  nextDay.setUTCDate(nextDay.getUTCDate() + 1)
  const quotes: MemberQuote[] = []
  for (let index = 0; index < members.length && active(); index += 6) {
    const batch = await Promise.all(members.slice(index, index + 6).map(async (member): Promise<MemberQuote> => {
      const series = await fetchMarketSeries(member.securityId, 'day', 2, nextDay.toISOString().slice(0, 10))
      const current = series.available ? series.bars.at(-1) : undefined
      const previous = series.available ? series.bars.at(-2) : undefined
      const change = previous && current && previous.close > 0 ? (current.close / previous.close - 1) * 100 : null
      return { member, date: current?.date ?? null, previousDate: previous?.date ?? null, change }
    }))
    quotes.push(...batch)
  }
  return quotes
}

export function ObservationMarketOverview({ at, groupId, factsToken }: { at: string; groupId: string; factsToken: number }): React.ReactElement {
  const [retry, setRetry] = React.useState(0)
  const [expanded, setExpanded] = React.useState(false)
  const [result, setResult] = React.useState<{ rows: MemberQuote[] | null; error?: string } | undefined>()
  React.useEffect(() => {
    let active = true
    setResult(undefined)
    void readOverview(at, groupId, () => active).then((rows) => {
      if (active) setResult({ rows })
    }).catch((cause) => {
      if (active) setResult({ rows: null, error: messageOf(cause) })
    })
    return () => { active = false }
  }, [at, groupId, factsToken, retry])

  const members = useListPage('成员行情', result?.rows ?? [], 15, JSON.stringify([at, groupId]))
  if (result === undefined) return <p role="status">正在读取组内行情…</p>
  if (result.error) return <div role="alert" style={errorText}>
    {result.error} <button type="button" style={button(false)} onClick={() => setRetry((count) => count + 1)}>重新读取</button>
  </div>
  if (result.rows === null) return <p style={note}>历史成员覆盖未知，无法统计 {at} 的观察组行情。</p>

  const days = [...new Set(result.rows.flatMap((entry) => [entry.date, entry.previousDate]).filter((date) => date !== null))].sort()
  const latest = days.at(-1)
  const previous = days.at(-2)
  const onLatest = (entry: MemberQuote): number | null => entry.date === latest && entry.previousDate === previous ? entry.change : null
  const values = result.rows.map(onLatest).filter((value): value is number => value !== null)
  return <section style={card} aria-label="组内行情概览">
    <div className="ds-monitor-kpis">
      <div><span>上涨</span><strong>{values.filter((value) => value > 0).length}</strong></div>
      <div><span>下跌</span><strong>{values.filter((value) => value < 0).length}</strong></div>
      <div><span>持平</span><strong>{values.filter((value) => value === 0).length}</strong></div>
      <div><span>缺少可比行情</span><strong>{result.rows.length - values.length}</strong></div>
    </div>
    <div style={note}>成员时点 {at} · 组内最近行情 {latest ?? '未知'} · 比较日 {previous ?? '未知'} · 可比较 {values.length} / {result.rows.length} 只</div>
    <details className="ds-monitor-disclosure" open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}><summary>成员及行情明细</summary>
      {members.pager}
      <ul className="ds-monitor-list">
      {members.items.map((entry) => <li key={entry.member.securityId}>
        {entry.member.name} {entry.member.code} · {entry.date ?? '暂无行情'} · {onLatest(entry)?.toFixed(2) ?? '—'}{onLatest(entry) === null ? '' : '%'}
        <AttachReferenceButton securityId={entry.member.securityId} code={entry.member.code} name={entry.member.name}
          source="observation-list" groupId={groupId || null} filters={{ statistics: { start: at, end: at, stateAt: at } }} hideUnavailable />
      </li>)}
    </ul></details>
  </section>
}
