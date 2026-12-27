import * as React from 'react'
import type { IChartApi } from 'lightweight-charts'

import { GroupMark } from './group-colors.tsx'
import type { chartJoins } from './chart-joins.ts'

type Joins = ReturnType<typeof chartJoins>
const HIT_WIDTH = 22

export function ChartJoinLane({ chart, joins }: { chart: IChartApi; joins: Joins }) {
  const [points, setPoints] = React.useState<Array<{ date: string; x: number }>>([])
  const [axisHeight, setAxisHeight] = React.useState(0)
  const [activeDate, setActiveDate] = React.useState<string | null>(null)
  const [pinnedDate, setPinnedDate] = React.useState<string | null>(null)
  const tooltip = React.useId()

  React.useLayoutEffect(() => {
    const timeScale = chart.timeScale()
    const update = (): void => {
      const width = timeScale.width()
      const visible: typeof points = []
      for (const date of joins.keys()) {
        const x = timeScale.timeToCoordinate(date)
        if (x !== null && x >= 0 && x < width) visible.push({ date, x })
      }
      setPoints(visible)
      setAxisHeight(timeScale.height())
    }
    let frame = 0
    const schedule = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(update)
    }
    update()
    timeScale.subscribeVisibleLogicalRangeChange(schedule)
    timeScale.subscribeSizeChange(schedule)
    return () => {
      cancelAnimationFrame(frame)
      timeScale.unsubscribeVisibleLogicalRangeChange(schedule)
      timeScale.unsubscribeSizeChange(schedule)
    }
  }, [chart, joins])

  const active = points.find(point => point.date === activeDate)
  const pinned = points.find(point => point.date === pinnedDate)
  const entries = active === undefined ? undefined : joins.get(active.date)
  return (
    <div className="ds-chart-observation-events" role="group" aria-label="观察组加入日">
      {pinned === undefined ? null : <span className="ds-chart-event-line" aria-hidden="true"
        style={{ left: pinned.x, bottom: axisHeight }} />}
      {points.map(({ date, x }, index) => {
        const left = points[index - 1]?.x ?? x - HIT_WIDTH
        const right = points[index + 1]?.x ?? x + HIT_WIDTH
        const width = Math.min(HIT_WIDTH, x - left, right - x)
        return <button key={date} type="button" className="ds-chart-event-access"
          style={{ left: x, width }} aria-label={`固定 ${date} K 线的观察组加入日标记`}
          aria-pressed={pinnedDate === date}
          aria-describedby={active?.date === date ? tooltip : undefined}
          onMouseEnter={() => setActiveDate(date)} onMouseLeave={() => setActiveDate(null)}
          onFocus={() => setActiveDate(date)} onBlur={() => setActiveDate(null)}
          onClick={() => { setActiveDate(date); setPinnedDate(previous => previous === date ? null : date) }}
          onKeyDown={event => {
            if (event.key !== 'Escape') return
            event.stopPropagation()
            setActiveDate(null)
            setPinnedDate(null)
          }} />
      })}
      {active === undefined || entries === undefined ? null : (
        <div className="ds-chart-event-tooltip" id={tooltip} role="tooltip"
          style={{ left: `clamp(min(115px, 50%), ${active.x}px, max(calc(100% - 115px), 50%))` }}>
          {entries.map(({ date, groupId, group, startDate }) => (
            <div key={`${date}:${group}`}>
              <strong><GroupMark id={groupId} />{group}</strong>
              <div>加入本组日期：{date}</div>
              <div>对应交易日：{startDate}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
