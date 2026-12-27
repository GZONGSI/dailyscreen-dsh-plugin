import * as React from 'react'
import { HubIcon } from './hub-icons.tsx'

export function HubSearch({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string
  placeholder: string
  value: string
  onChange: (s: string) => void
}) {
  return (
    <label className="ih-search">
      <HubIcon name="search" size={15} />
      <input
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  )
}

export function SampleList({
  children,
  selected,
  label,
  index,
  total,
  pageSize,
  unit,
  pick,
}: {
  children: React.ReactNode
  selected?: string
  label: string
  index: number
  total: number
  pageSize: number
  unit?: string
  pick: (i: number) => void
}) {
  const ref = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    const list = ref.current!
    const row = list.querySelector<HTMLElement>('button.ih-sample[aria-pressed=true]')
    // 仅移动列表自身，避免选到页尾时整个工作台跟着跳。
    const reveal = () => {
      if (!row || !list.clientHeight) return
      const box = list.getBoundingClientRect(),
        item = row.getBoundingClientRect()
      if (item.top < box.top) list.scrollTop += item.top - box.top
      else if (item.bottom > box.bottom) list.scrollTop += item.bottom - box.bottom
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    return () => observer.disconnect()
  }, [selected, index])
  return (
    <>
      <div className="ih-samples" ref={ref} role="group" aria-label={label}>
        {children}
      </div>
      <PageControls
        index={index}
        total={total}
        pageSize={pageSize}
        unit={unit}
        go={(n) => pick(n * pageSize)}
      />
    </>
  )
}

export function PageControls({
  index,
  total,
  pageSize,
  go,
  unit = '只',
}: {
  index: number
  total: number
  pageSize: number
  unit?: string
  go: (n: number) => void
}) {
  if (total <= pageSize) return null
  const n = Math.ceil(total / pageSize)
  return (
    <div className="ih-pager">
      <small>
        共 {total} {unit}
      </small>
      <button
        disabled={index === 0}
        aria-label="上一页"
        aria-description="上一页"
        onClick={() => go(index - 1)}
      >
        <HubIcon name="prev" />
      </button>
      <span aria-live="polite" aria-atomic="true">
        {index + 1} / {n}
      </span>
      <button
        disabled={index + 1 >= n}
        aria-label="下一页"
        aria-description="下一页"
        onClick={() => go(index + 1)}
      >
        <HubIcon name="next" />
      </button>
    </div>
  )
}
