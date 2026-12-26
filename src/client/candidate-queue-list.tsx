/** 候选侧栏队列：只挂载滚动可视区和上下缓冲行，保留完整队列顺序与数据。 */
import * as React from 'react'

import type { CandidateRow } from '../contracts/api.ts'
import { queueFollowTop, queueWindowLayout } from './candidate-queue-window.ts'
import { candidateStateLabel, candidateStateTone } from './labels.ts'
import { quoteChange, quotePrice, quoteTitle, quoteTone } from './quote.ts'
import { badge, list, listItem, note } from './theme.ts'

interface CandidateQueueListProps {
  items: readonly CandidateRow[]
  currentId: string | null
  pendingId: string | null
  active: boolean
  disabled: boolean
  onOpen: (candidateId: string) => void
}

interface CandidateQueueRowProps {
  candidate: CandidateRow
  top: number
  current: boolean
  pending: boolean
  disabled: boolean
  onOpen: (candidateId: string) => void
  onMeasure: (candidateId: string, height: number) => void
}

function CandidateQueueRow(props: CandidateQueueRowProps): React.ReactElement {
  const { candidate, top, current, disabled, onOpen, onMeasure } = props
  const rowRef = React.useRef<HTMLLIElement | null>(null)
  React.useLayoutEffect(() => {
    const element = rowRef.current
    if (element === null) return
    const measure = (): void => { onMeasure(candidate.candidateId, element.getBoundingClientRect().height) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [candidate.candidateId, onMeasure])
  return (
    <li ref={rowRef} style={{ position: 'absolute', top, left: 0, right: 0, margin: 0, padding: 0, listStyle: 'none', contentVisibility: 'visible' }}>
      <button type="button" data-candidate-id={candidate.candidateId}
        data-current={current ? 'true' : undefined}
        aria-current={current}
        aria-busy={props.pending || undefined}
        style={{ ...listItem(current), flexWrap: 'wrap', gap: '4px 8px' }}
        disabled={disabled} onClick={() => onOpen(candidate.candidateId)}>
        <strong style={{ flex: 1 }}>{candidate.name}</strong>
        <span style={note}>{candidate.code}</span>
        <span className="ds-candidate-queue-meta" style={{ color: badge(candidateStateTone(candidate.state)).color }}>
          <span>{candidateStateLabel(candidate.state)}</span>
          <span className="ds-candidate-viewed" data-viewed={candidate.viewed === true}>
            {candidate.viewed === true ? '已查看' : '未查看'}
          </span>
          <span className="ds-candidate-queue-quote" aria-description={quoteTitle(candidate.quoteTradeDate)}>
            {candidate.close === null || candidate.close === undefined ? (
              <span>—</span>
            ) : (
              <>
                <span>{quotePrice(candidate.close)}</span>
                <span data-tone={quoteTone(candidate.changePct) ?? undefined}>{quoteChange(candidate.changePct)}</span>
              </>
            )}
          </span>
        </span>
      </button>
    </li>
  )
}

export function CandidateQueueList(props: CandidateQueueListProps): React.ReactElement {
  const { items, currentId, disabled, onOpen } = props
  const listRef = React.useRef<HTMLUListElement | null>(null)
  const measured = React.useRef(new Map<string, number>())
  const widthRef = React.useRef(0)
  const scrollFrame = React.useRef(0)
  const pendingScroll = React.useRef(0)
  const pendingFocus = React.useRef<string | null>(null)
  const followTop = React.useRef<number | null>(null)
  const [scrollTop, setScrollTop] = React.useState(0)
  const [viewport, setViewport] = React.useState(576)
  const [version, setVersion] = React.useState(0)
  const [focusedId, setFocusedId] = React.useState<string | null>(null)

  React.useEffect(() => () => { if (scrollFrame.current !== 0) cancelAnimationFrame(scrollFrame.current) }, [])

  React.useEffect(() => {
    const listElement = listRef.current
    if (listElement === null) return
    const observer = new ResizeObserver(() => {
      const width = listElement.clientWidth
      const height = listElement.clientHeight
      if (width > 0 && Math.abs(width - widthRef.current) > 0.5) {
        if (widthRef.current > 0) measured.current.clear()
        widthRef.current = width
        setVersion((value) => value + 1)
      }
      if (height > 0) setViewport((previous) => previous === height ? previous : height)
      if (width > 0 && height > 0) setScrollTop(listElement.scrollTop)
    })
    observer.observe(listElement)
    return () => observer.disconnect()
  }, [])

  const onMeasure = React.useCallback((candidateId: string, height: number) => {
    const previous = measured.current.get(candidateId)
    if (height <= 0 || (previous !== undefined && Math.abs(previous - height) <= 0.2)) return
    measured.current.set(candidateId, height)
    setVersion((value) => value + 1)
  }, [])

  const ids = React.useMemo(() => items.map((item) => item.candidateId), [items])
  const layout = React.useMemo(
    () => queueWindowLayout(ids, measured.current, scrollTop, viewport, focusedId),
    [ids, scrollTop, viewport, focusedId, version],
  )

  const target = props.active ? props.pendingId ?? currentId : null
  const index = target === null ? -1 : ids.indexOf(target)
  React.useLayoutEffect(() => {
    followTop.current = listRef.current?.scrollTop ?? null
  }, [index, target])

  React.useLayoutEffect(() => {
    const element = listRef.current
    if (!element || index < 0 || followTop.current === null || !element.clientHeight) return
    const next = queueFollowTop(layout, index, element.scrollTop, element.clientHeight)
    if (Math.abs(next - element.scrollTop) < 1) return
    element.scrollTop = next
    followTop.current = pendingScroll.current = element.scrollTop
    setScrollTop(element.scrollTop)
  }, [index, target, layout])

  React.useEffect(() => {
    const wanted = pendingFocus.current
    if (wanted === null) return
    const button = listRef.current?.querySelector<HTMLButtonElement>(`[data-candidate-id="${CSS.escape(wanted)}"]`)
    if (button === null || button === undefined) return
    pendingFocus.current = null
    button.focus({ preventScroll: true })
  }, [layout, version])

  const focusIndex = (index: number): void => {
    const item = items[index]
    const listElement = listRef.current
    if (item === undefined || listElement === null) return
    const target = listElement.querySelector<HTMLButtonElement>(`[data-candidate-id="${CSS.escape(item.candidateId)}"]`)
    if (target !== null) { target.focus(); return }
    pendingFocus.current = item.candidateId
    followTop.current = null
    listElement.scrollTop = layout.starts[index] ?? 0
    setScrollTop(listElement.scrollTop)
  }

  const onScroll = (event: React.UIEvent<HTMLUListElement>): void => {
    pendingScroll.current = event.currentTarget.scrollTop
    // 用户主动翻看其他位置后，测量行高或刷新数据不应再拉回当前行。
    if (followTop.current !== pendingScroll.current) followTop.current = null
    if (scrollFrame.current !== 0) return
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0
      setScrollTop(pendingScroll.current)
    })
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLUListElement>): void => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-candidate-id]') : null
    const currentIndex = target === null ? -1 : ids.indexOf(target.dataset.candidateId ?? '')
    if (currentIndex < 0) return
    let next = currentIndex
    if (event.key === 'ArrowDown') next = Math.min(items.length - 1, currentIndex + 1)
    else if (event.key === 'ArrowUp') next = Math.max(0, currentIndex - 1)
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = items.length - 1
    else if (event.key === 'Tab') {
      next = currentIndex + (event.shiftKey ? -1 : 1)
      // 列表首尾由浏览器把焦点交还给前后控件；行间（含独立保留的远端焦点行）按完整队列逐行移动。
      if (next < 0 || next >= items.length) return
    } else return
    event.preventDefault()
    focusIndex(next)
  }

  const indices: number[] = []
  if (layout.pinned !== null && layout.pinned < layout.first) indices.push(layout.pinned)
  for (let index = layout.first; index <= layout.last; index += 1) indices.push(index)
  if (layout.pinned !== null && layout.pinned > layout.last) indices.push(layout.pinned)
  return (
    <ul ref={listRef} className="ds-candidate-queue-list" style={{ ...list, display: 'block', position: 'relative', overflowAnchor: 'none' }} onScroll={onScroll} onKeyDown={onKeyDown}
      onFocus={(event) => {
        const id = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-candidate-id]')?.dataset.candidateId : undefined
        if (id !== undefined && id !== focusedId) setFocusedId(id)
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusedId(null)
      }}>
      <li aria-hidden="true" data-queue-sizer="" style={{ position: 'absolute', top: 0, left: 0, width: 1, height: layout.total, margin: 0, padding: 0, visibility: 'hidden', pointerEvents: 'none', contentVisibility: 'visible' }} />
      {indices.map((index) => {
        const candidate = items[index]
        if (candidate === undefined) return null
        return <CandidateQueueRow key={candidate.candidateId} candidate={candidate} top={layout.starts[index] ?? 0}
          current={candidate.candidateId === target} pending={candidate.candidateId === props.pendingId && props.pendingId !== currentId}
          disabled={disabled} onOpen={onOpen} onMeasure={onMeasure} />
      })}
    </ul>
  )
}
