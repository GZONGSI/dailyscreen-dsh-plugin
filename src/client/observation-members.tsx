import * as React from 'react'
import { GroupMark, GroupColors } from './group-colors.tsx'

import type { ObservationGroup, ObservationSort, ObservationStock } from '../contracts/api.ts'
import { SortArrow } from './icons.tsx'
import { percent, price, tone } from './observation-quote.tsx'
import { formatTime } from './time.ts'
import { note } from './theme.ts'

/** 代码不再单独占一列（跟在名称下方），按代码排序仍在下拉里保留。 */
type SortColumn = 'name' | 'close' | 'changePct' | 'joined' | 'performance'

const SORTS: Record<SortColumn, readonly [ObservationSort, ObservationSort]> = {
  name: ['name', 'name_desc'],
  close: ['close', 'close_desc'],
  changePct: ['changePct', 'changePct_desc'],
  joined: ['joined_asc', 'joined'],
  performance: ['performance', 'performance_desc'],
}

interface Props {
  allGroups: boolean
  stocks: readonly ObservationStock[]
  groups: readonly ObservationGroup[]
  selectedId: string | null
  sort: ObservationSort
  quoteSortSupported: boolean
  disabled: boolean
  onSort: (sort: ObservationSort) => void
  onStock: (securityId: string) => void
  onHover?: (ids: string[]) => void
  onGroup: (group: ObservationGroup, securityId: string) => void
}

export function ObservationMembers(props: Props): React.ReactElement {
  const hover = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  // 预读回调随每次渲染变化身份；用 ref 取值，避免清理函数在每次重渲染时
  // 把仍有效的相邻预读计划清掉（只有隐藏页面或卸载时才该撤销）。
  const hoverCallback = React.useRef(props.onHover)
  hoverCallback.current = props.onHover
  const cancelHover = React.useCallback(() => {
    if (hover.current === undefined) return
    clearTimeout(hover.current)
    hover.current = undefined
    hoverCallback.current?.([])
  }, [])
  React.useEffect(() => {
    document.addEventListener('visibilitychange', cancelHover)
    return () => {
      document.removeEventListener('visibilitychange', cancelHover)
      cancelHover()
    }
  }, [cancelHover])
  const [basis, setBasis] = React.useState<ObservationStock | null>(null)
  const dialog = React.useRef<HTMLDialogElement>(null)
  const title = React.useId()
  const groupColors = React.useContext(GroupColors)
  const groups = new Map(props.groups.map((group) => [group.groupId, group]))

  React.useEffect(() => {
    if (basis !== null && dialog.current?.open === false) dialog.current.showModal()
  }, [basis])

  const direction = (column: SortColumn): 'ascending' | 'descending' | undefined => {
    if (props.sort === SORTS[column][0]) return 'ascending'
    return props.sort === SORTS[column][1] ? 'descending' : undefined
  }

  const heading = (column: SortColumn, label: React.ReactNode): React.ReactElement => {
    const order = direction(column)
    return <button type="button" className="ds-observation-sort-column" data-active={order === undefined ? undefined : ''}
      disabled={props.disabled || (!props.quoteSortSupported && ['close', 'changePct', 'performance'].includes(column))}
      onClick={() => props.onSort(SORTS[column][order === 'ascending' ? 1 : 0])}>
      {label}<SortArrow order={order} />
    </button>
  }

  const groupTags = (stock: ObservationStock): React.ReactElement => (
    <span className="ds-observation-tags"
      aria-description={stock.groupIds.map((id) => groups.get(id)?.name ?? '未知组').join('、')}>
      {stock.groupIds.map((id) => {
        const group = groups.get(id)
        const star = stock.groupStars?.find((entry) => entry.groupId === id && entry.starred)
        return group === undefined
          ? <span key={id}>未知组</span>
          : <button key={id} type="button"
            style={{ '--ds-group-color': groupColors[id] } as React.CSSProperties}
            aria-description={group.name}
            aria-label={`转到观察组 ${group.name}${star ? '（已加星）' : ''}`}
            disabled={props.disabled} onClick={(event) => {
              event.stopPropagation()
              props.onGroup(group, stock.securityId)
            }}>
            <GroupMark id={id} />{star && <span aria-hidden="true">★ </span>}{group.name}
          </button>
      })}
    </span>
  )

  const cycles = basis?.performance
    ? [{ ...basis.performance, leftOn: null }, ...(basis.previousCycles ?? [])]
    : []
  return (
    <>
      <table className="ds-observation-members" aria-label="观察证券列表">
        <thead>
          <tr>
            <th scope="col" className="ds-member-identity" aria-sort={direction('name')}>
              {heading('name', '名称')}
            </th>
            <th scope="col" className="ds-member-price" aria-sort={direction('close')}>{heading('close', '收盘价')}</th>
            <th scope="col" className="ds-member-change" aria-sort={direction('changePct')}>{heading('changePct', '涨跌幅')}</th>
            <th scope="col" className="ds-member-wide">所属组</th>
            <th scope="col" className="ds-member-wide ds-member-date" aria-sort={direction('joined')}>{heading('joined', props.allGroups ? '本轮观察日期' : '加入本组日期')}</th>
            <th scope="col" className="ds-member-return" aria-sort={direction('performance')}>
              {heading('performance', <>
                <span className="ds-member-wide">观察至今表现</span><span className="ds-member-compact">观察至今</span>
              </>)}
            </th>
          </tr>
        </thead>
        <tbody>
          {props.stocks.map((stock) => {
            const selected = stock.securityId === props.selectedId
            const joined = stock.joinedAt ? formatTime(stock.joinedAt).slice(0, 10) : '—'
            return (
              <tr key={stock.securityId} data-selected={selected ? '' : undefined}
                onMouseEnter={() => {
                  if (!props.disabled && props.onHover) hover.current = setTimeout(() => props.onHover?.([stock.securityId]), 150)
                }}
                onMouseLeave={cancelHover}
                onClick={() => { if (!props.disabled) props.onStock(stock.securityId) }}>
                <td>
                  <button type="button" className="ds-observation-stock" aria-current={selected}
                    data-security-id={stock.securityId} disabled={props.disabled}
                    onClick={(event) => {
                      event.stopPropagation()
                      props.onStock(stock.securityId)
                    }}>
                    <strong>{stock.name || stock.code}</strong>
                    {stock.name ? <span>{stock.code}</span> : null}
                  </button>
                </td>
                <td className="ds-member-price" aria-description={stock.quoteTradeDate ?? undefined}><span>{price(stock.close)}</span></td>
                <td className="ds-member-change" data-tone={tone(stock.changePct)}>{percent(stock.changePct)}</td>
                <td className="ds-member-wide">{groupTags(stock)}</td>
                <td className="ds-member-wide ds-member-date">{joined}</td>
                <td>
                  <button type="button" className="ds-member-performance" aria-haspopup="dialog" data-tone={tone(stock.performance?.changePct)}
                    aria-label={`${stock.name || stock.code}观察至今表现 ${percent(stock.performance?.changePct)}，查看依据`}
                    onClick={(event) => {
                      event.stopPropagation()
                      setBasis(stock)
                    }}>
                    {percent(stock.performance?.changePct)}
                  </button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <dialog ref={dialog} className="ds-observation-dialog" aria-labelledby={title} onClose={() => setBasis(null)}
        onClick={event => {
          if (event.target !== event.currentTarget) return
          // 遮罩和浮窗内边距的点击目标都是 dialog，只关闭边界外的点击。
          const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
          if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) {
            event.currentTarget.close()
          }
        }}>
        <h3 id={title}>观察至今表现</h3>
        {basis === null ? null : (
          <>
            <span style={note}>{basis.name} · {basis.code}</span>
            {cycles.map((cycle, index) => (
              <section className="ds-observation-cycle" key={index}>
                <header>
                  <strong>{cycle.joinedOn ?? '缺少加入记录'}{cycle.leftOn ? ' 至 ' + cycle.leftOn : ' 至今'}</strong>
                  <strong data-tone={tone(cycle.changePct)}>{percent(cycle.changePct)}</strong>
                </header>
                <dl>
                  <dt>调入日收盘价</dt><dd>
                    <span className="ds-basis-date">{cycle.startDate ?? '交易日未确认'}</span>
                    <span className="ds-basis-price">{cycle.startClose == null ? '缺少行情' : price(cycle.startClose)}</span>
                  </dd>
                  <dt>{cycle.leftOn ? '调出日收盘价' : '最新收盘价'}</dt><dd>
                    <span className="ds-basis-date">{cycle.endDate ?? '交易日未确认'}</span>
                    <span className="ds-basis-price">{cycle.endClose == null ? '缺少行情' : price(cycle.endClose)}</span>
                  </dd>
                </dl>
              </section>
            ))}
            {!cycles.length ? <span style={note}>暂无观察表现</span> : null}
            {cycles.some(c => (c.startDate && c.startDate !== c.joinedOn) || (c.leftOn && c.endDate && c.leftOn !== c.endDate))
              ? <span style={note}>非交易日按上一交易日收盘价计算。</span> : null}
          </>
        )}
      </dialog>
    </>
  )
}
