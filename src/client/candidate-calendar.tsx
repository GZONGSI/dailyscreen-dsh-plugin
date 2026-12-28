import * as React from 'react'

type DateRange = { start: string; end: string }
type CalendarMode = 'single' | 'range'

const beijingDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
})
const weekdays = ['一', '二', '三', '四', '五', '六', '日']
const pad = (value: number) => String(value).padStart(2, '0')
const monthOf = (day: string) => day.slice(0, 7)
const dateAtNoon = (day: string) => new Date(day + 'T12:00:00Z')

function shiftDay(day: string, offset: number): string {
  const date = dateAtNoon(day)
  date.setUTCDate(date.getUTCDate() + offset)
  return date.toISOString().slice(0, 10)
}

/** 草稿只在当前日期弹层存活。提交时把单日与多日区间传回候选工作台。 */
export function CandidateCalendar(props: {
  start: string | null
  end: string | null
  latest: string | undefined
  rangeSupported: boolean
  singleOnly?: boolean
  tradingDays?: readonly string[]
  publishedDates?: readonly string[]
  startInRange?: boolean
  /** 自定义快捷操作以正在选择的日期为准，未选择时由调用方决定默认日期。 */
  quickActions?: (anchor: string) => React.ReactNode
  evaluated?: readonly string[]
  pending?: readonly string[]
  onApply: (start: string | null, end: string | null) => void
}): React.ReactElement {
  const today = beijingDate.format(new Date())
  const trading = props.tradingDays
  const firstDay = (trading ? props.end : props.start) ?? props.latest ?? today
  const [draft, setDraft] = React.useState<DateRange>(() => ({
    start: props.start ?? '', end: props.end ?? props.start ?? '',
  }))
  const [mode, setMode] = React.useState<CalendarMode>(props.startInRange || (props.end && props.end !== props.start) ? 'range' : 'single')
  const [month, setMonth] = React.useState(monthOf(firstDay))
  const [focusedDay, setFocusedDay] = React.useState(firstDay)
  const calendar = React.useRef<HTMLDivElement>(null)
  const year = Number(month.slice(0, 4))
  const monthNumber = Number(month.slice(5))
  const [yearInput, setYearInput] = React.useState(String(year))
  const last = dateAtNoon(month + '-01')
  last.setUTCMonth(monthNumber, 0)
  const lead = (dateAtNoon(month + '-01').getUTCDay() + 6) % 7
  const inProgress = Boolean(draft.start && !draft.end)

  const browse = (nextYear: number, nextMonth: number) => {
    if (nextYear < 1 || nextYear > 9999) return
    const next = String(nextYear).padStart(4, '0') + '-' + pad(nextMonth)
    setMonth(next)
    setYearInput(String(nextYear))
    setFocusedDay(trading?.find(d => monthOf(d) === next) ?? next + '-01')
  }

  const stepMonth = (step: number) => {
    const date = dateAtNoon(month + '-01')
    date.setUTCMonth(date.getUTCMonth() + step)
    browse(date.getUTCFullYear(), date.getUTCMonth() + 1)
  }

  const changeMode = (next: CalendarMode) => {
    if (next === mode) return
    setMode(next)
    if (trading) {
      const cutoff = draft.end || draft.start
      setDraft(next === 'range' ? { start: '', end: '' } : { start: cutoff, end: cutoff })
    } else {
      setDraft((value) => ({ start: value.start, end: next === 'single' ? value.start : '' }))
    }
  }

  const pick = (day: string) => {
    setFocusedDay(day)
    if (mode === 'single') setDraft({ start: day, end: day })
    else if (inProgress) {
      setDraft(day < draft.start ? { start: day, end: draft.start } : { start: draft.start, end: day })
    } else setDraft({ start: day, end: '' })
  }

  const pickPreset = (week: boolean) => {
    const start = week ? shiftDay(today, -((dateAtNoon(today).getUTCDay() + 6) % 7)) : today
    setDraft({ start, end: week ? shiftDay(start, 6) : today })
    setMode(week ? 'range' : 'single')
    setMonth(monthOf(today))
    setYearInput(String(Number(today.slice(0, 4))))
    setFocusedDay(today)
  }

  const moveFocus = (event: React.KeyboardEvent<HTMLButtonElement>, day: string) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key]
    if (step === undefined) return
    event.preventDefault()
    let next = shiftDay(day, step)
    if (trading) {
      const enabled = step > 0 ? trading.find(d => d >= next) : trading.findLast(d => d <= next)
      if (!enabled) return
      next = enabled
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(next) || next.startsWith('0000')) return
    setMonth(monthOf(next))
    setYearInput(String(Number(next.slice(0, 4))))
    setFocusedDay(next)
    requestAnimationFrame(() => calendar.current?.querySelector<HTMLButtonElement>(
      '[data-candidate-day="' + next + '"]',
    )?.focus({ preventScroll: true }))
  }

  const summary = !draft.start && mode === 'range' ? '选择开始日期'
    : !draft.start ? (trading ? '最新交易日' : props.evaluated ? '默认日期' : '全部日期')
    : inProgress ? draft.start + ' · 选择结束日期'
    : draft.start === draft.end ? draft.start : draft.start + ' 至 ' + draft.end

  return <>
    {!props.singleOnly && <div className="ds-filter-switch" role="group" aria-label="日期选择方式">
      <button type="button" aria-pressed={mode === 'single'} onClick={() => changeMode('single')}>单日</button>
      <button type="button" aria-pressed={mode === 'range'} disabled={!props.rangeSupported}
        onClick={() => changeMode('range')}>区间</button>
    </div>}
    <div className="ds-candidate-calendar-nav">
      <button type="button" aria-label="上个月" onClick={() => stepMonth(-1)}>‹</button>
      <input type="number" min={1} max={9999} aria-label="年份" value={yearInput}
        onChange={(event) => setYearInput(event.target.value)}
        onBlur={() => {
          if (yearInput === String(year)) return
          const value = Number(yearInput)
          if (yearInput && Number.isInteger(value) && value >= 1 && value <= 9999) browse(value, monthNumber)
          else setYearInput(String(year))
        }}
        onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }}
      />
      <select aria-label="月份" value={monthNumber} onChange={(event) => browse(year, Number(event.target.value))}>
        {Array.from({ length: 12 }, (_, index) => <option key={index} value={index + 1}>{index + 1} 月</option>)}
      </select>
      <button type="button" aria-label="下个月" onClick={() => stepMonth(1)}>›</button>
    </div>
    <div className="ds-candidate-calendar-grid" role="group" aria-label="选择日期" ref={calendar}>
      {weekdays.map((label) => <span key={label}>{label}</span>)}
      {Array.from({ length: lead }, (_, index) => <span key={index} aria-hidden="true" />)}
      {Array.from({ length: last.getUTCDate() }, (_, index) => {
        const day = month + '-' + pad(index + 1)
        const selected = Boolean(draft.start && day >= draft.start && day <= (draft.end || draft.start))
        const edge = selected && (day === draft.start || day === draft.end)
        const disabled = trading && !trading.includes(day)
        const status = disabled ? '非可选交易日' : props.publishedDates?.includes(day) ? '已发布' : props.pending?.includes(day) ? '待评估' : props.evaluated?.includes(day) ? '已评估' : undefined
        return <button key={day} disabled={disabled} data-evaluation={disabled ? undefined : status} aria-description={status} type="button" data-candidate-day={day} data-date-edge={(!disabled && edge) || undefined}
          aria-label={day} aria-pressed={selected && !disabled} aria-current={day === today ? 'date' : undefined}
          tabIndex={day === focusedDay ? 0 : -1} data-initial-focus={day === focusedDay || undefined}
          onClick={() => pick(day)} onKeyDown={(event) => moveFocus(event, day)}
        >{index + 1}</button>
      })}
    </div>
    {trading && props.publishedDates && <p className="ds-date-legend"><span data-evaluation="已发布">本榜已发布</span></p>}
    {props.evaluated && <p className="ds-date-legend"><span data-evaluation="已评估">已评估</span><span data-evaluation="待评估">待评估</span></p>}
    <p className="ds-candidate-calendar-summary" aria-live="polite">{summary}</p>
    {props.rangeSupported || props.singleOnly ? null : <p>切换到新版运行版本后可使用区间和本周。入口在「插件设置 → 运行与诊断」。</p>}
    <div className="ds-candidate-tool-footer">
      {props.quickActions ? props.quickActions(draft.end || draft.start) : <>
        {!trading && <div className="ds-candidate-date-presets">
          <button type="button" onClick={() => pickPreset(false)}>本日</button>
          <button type="button" disabled={!props.rangeSupported} onClick={() => pickPreset(true)}>本周</button>
        </div>}
        <button type="button" onClick={() => { setDraft({ start: '', end: '' }); setMode('single') }}>重置</button>
      </>}
      <button type="button" className="ds-candidate-apply" disabled={mode === 'range' && !draft.end}
        onClick={() => props.onApply(draft.start || null, draft.end && draft.end !== draft.start ? draft.end : null)}
      >应用</button>
    </div>
  </>
}
