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

// 在筛选后的整份名单上定位，换页后继续用方向键，不让焦点落到宿主。
export function moveInList(key: string, at: number, size: number, total: number) {
  switch (key) {
    case 'Home':
      return 0
    case 'End':
      return total - 1
    case 'ArrowDown':
      return Math.min(total - 1, at + 1)
    case 'ArrowUp':
      return Math.max(0, at - 1)
    case 'PageDown':
      return Math.min(total - 1, at + size)
    case 'PageUp':
      return Math.max(0, at - size)
  }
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
  const keyboard = React.useRef(false)
  React.useLayoutEffect(() => {
    const list = ref.current!
    const row = list.querySelector<HTMLElement>('button.ih-sample[aria-pressed=true]')
    if (keyboard.current) row?.focus({ preventScroll: true })
    keyboard.current = false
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
      <div
        className="ih-samples"
        ref={ref}
        role="group"
        aria-label={label}
        aria-description="上下键逐项查看，Page Up 和 Page Down 翻页，Home 和 End 到首末项。"
        onKeyDown={(e) => {
          if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return
          const i = Array.from(e.currentTarget.querySelectorAll('button.ih-sample')).indexOf(
            e.target as HTMLElement,
          )
          if (i < 0) return
          const at = index * pageSize + i
          const next = moveInList(e.key, at, pageSize, total)
          if (next == null) return
          e.preventDefault()
          if (next !== at) {
            keyboard.current = true
            pick(next)
          }
        }}
      >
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
