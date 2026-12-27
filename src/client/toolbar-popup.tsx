import * as React from 'react'

/** 通过浏览器顶层弹出，避免列表滚动区裁切，并限制在当前工作台内。 */
export function ToolbarPopup(props: {
  label: string
  onClose: () => void
  children: React.ReactNode
  calendar?: boolean
  sideMenuWidth?: number
}): React.ReactElement {
  const panel = React.useRef<HTMLDivElement>(null)
  const close = React.useRef(props.onClose)
  close.current = props.onClose
  React.useLayoutEffect(() => {
    const node = panel.current!
    const trigger = node.previousElementSibling as HTMLButtonElement
    const position = () => {
      const box = trigger.getBoundingClientRect()
      const bounds = trigger.closest('.dailyscreen-workbench')!.getBoundingClientRect()
      node.style.maxWidth = Math.min(bounds.width, window.innerWidth) - 16 + 'px'
      const start = Math.max(8, bounds.left + 8)
      const end = Math.min(bounds.right, innerWidth) - node.offsetWidth - 8
      // 并排放得下时给二级菜单和两侧各 8px 的间距留位，否则由浏览器换边。
      const space = props.sideMenuWidth ? props.sideMenuWidth + 16 : 0
      const right = end - space >= start ? end - space : end
      const x = Math.max(start, Math.min(box.left, right))
      const below = box.bottom + 5
      const y = below + node.offsetHeight <= innerHeight - 8 ? below : Math.max(8, box.top - node.offsetHeight - 5)
      node.style.left = x + 'px'
      node.style.top = y + 'px'
    }
    const dismiss = () => { if (!node.matches(':popover-open')) close.current() }
    node.addEventListener('toggle', dismiss)
    node.showPopover()
    position()
    node.querySelector<HTMLButtonElement>(props.calendar ? '[data-initial-focus]' : 'button[aria-pressed="true"]:enabled')?.focus({ preventScroll: true })
    const observer = new ResizeObserver(position)
    observer.observe(node)
    observer.observe(trigger.closest('.dailyscreen-workbench')!)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      node.removeEventListener('toggle', dismiss)
      if (node.matches(':popover-open')) node.hidePopover()
      if (document.activeElement === document.body || node.contains(document.activeElement)) trigger.focus({ preventScroll: true })
    }
  }, [props.calendar, props.sideMenuWidth])
  return <div ref={panel} {...{ popover: 'auto' }} role="dialog" aria-label={props.label}
    style={props.sideMenuWidth ? { '--ds-side-menu-width': props.sideMenuWidth + 'px' } as React.CSSProperties : undefined}
    className={props.calendar ? 'ds-toolbar-popup ds-candidate-popover' : 'ds-toolbar-popup ds-sort-options'}>
    {props.children}
  </div>
}
