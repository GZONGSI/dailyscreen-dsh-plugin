import * as React from 'react'

interface PagerOptions {
  label: string
  offset: number
  limit: number
  total?: number
  more?: boolean
  disabled?: boolean
  onPage: (offset: number) => void
}

/** 保持接口的零起始偏移量。来源记录只返回是否还有下一页，不猜总数。 */
export function renderPager({ label, offset, limit, total, more, disabled, onPage }: PagerOptions): React.ReactElement | null {
  if (offset === 0 && (total === undefined ? !more : total <= limit)) return null
  const page = Math.floor(offset / limit) + 1
  const pages = total === undefined ? null : Math.ceil(total / limit)
  const hasNext = more ?? (total !== undefined && offset + limit < total)
  const arrow = (previous: boolean) => {
    const name = label + (previous ? '上一页' : '下一页')
    const blocked = previous ? offset === 0 : !hasNext
    return <button type="button" aria-description={name} aria-label={name} disabled={disabled || blocked}
      onClick={() => onPage(Math.max(0, offset + (previous ? -limit : limit)))}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={previous ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'} />
      </svg>
    </button>
  }
  return <nav className="ds-pager" aria-label={label + '分页'}>
    {total === undefined ? null : <span aria-live="polite">{Math.min(offset + 1, total)}–{Math.min(offset + limit, total)} / {total}</span>}
    <span className="ds-pager-controls">
      {arrow(true)}
      {pages === null ? <span>第 {page} 页</span> :
        <label aria-description="跳转页码">
          <b>{page}</b> / {pages}
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" aria-hidden="true"><path d="M2 4l4 4 4-4" /></svg>
          <select aria-label={label + '页码'} value={page} disabled={disabled}
            onChange={event => onPage((Number(event.target.value) - 1) * limit)}>
            {Array.from({ length: pages }, (_, i) => <option key={i} value={i + 1}>第 {i + 1} 页</option>)}
          </select>
        </label>}
      {arrow(false)}
    </span>
  </nav>
}

export function pageOffset(offset: number, total: number, limit: number): number {
  return Math.min(offset, Math.max(0, Math.ceil(total / limit) - 1) * limit)
}

/** 已在本地筛选好的集合，切换范围回首页。 */
export function useListPage<T>(label: string, items: readonly T[], limit: number, scope = '') {
  const [cursor, setCursor] = React.useState({ scope, offset: 0 })
  const offset = scope === cursor.scope ? pageOffset(cursor.offset, items.length, limit) : 0
  React.useEffect(() => {
    if (scope !== cursor.scope || offset !== cursor.offset) setCursor({ scope, offset })
  }, [scope, offset, cursor])
  return {
    items: items.slice(offset, offset + limit),
    pager: renderPager({ label, offset, limit, total: items.length, onPage: next => setCursor({ scope, offset: next }) }),
  }
}
