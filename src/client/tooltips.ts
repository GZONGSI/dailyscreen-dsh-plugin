import * as React from 'react'

/** 在插件区域内复用控件的无障碍说明，避开桌面端原生 title 浮窗。 */
export function useTooltips(ref: React.RefObject<HTMLElement | null>) {
  React.useEffect(() => {
    const root = ref.current
    if (!root) return
    const tip = document.createElement('div')
    tip.className = 'ds-tooltip'
    tip.popover = 'manual'
    tip.role = 'tooltip'
    tip.setAttribute('aria-hidden', 'true')
    let current: HTMLElement | null = null
    let timer: number | undefined
    const resize = new ResizeObserver(() => {
      if (current && !current.getClientRects().length) hide()
    })

    function hide() {
      if (!current) return
      window.clearTimeout(timer)
      resize.disconnect()
      tip.remove()
      current = null
    }

    function target(node: EventTarget | null) {
      const el = node instanceof Element ? node.closest<HTMLElement>('[aria-description]') : null
      return root?.contains(el) ? el : null
    }

    function enter(event: PointerEvent | FocusEvent) {
      if ('pointerType' in event && event.pointerType === 'touch') return
      if (event.type === 'focusin' && !(event.target instanceof Element && event.target.matches(':focus-visible'))) return
      const el = target(event.target)
      if (el === current) return
      hide()
      if (!el) return
      current = el
      timer = window.setTimeout(() => {
        const text = el.getAttribute('aria-description')?.trim()
        if (!text || !el.getClientRects().length) return hide()
        tip.textContent = text
        // 顶层浮窗不受滚动容器、弹窗或工作台边界裁切。
        const container = el.closest('dialog, [popover], .dailyscreen-workbench') ?? document.body
        container.append(tip)
        tip.showPopover()
        const box = el.getBoundingClientRect()
        const { width, height } = tip.getBoundingClientRect()
        const left = box.left + (box.width - width) / 2
        const top = box.bottom + height + 16 <= innerHeight ? box.bottom + 8 : box.top - height - 8
        tip.style.left = Math.max(8, Math.min(left, innerWidth - width - 8)) + 'px'
        tip.style.top = Math.max(8, top) + 'px'
        resize.observe(el)
      }, 400)
    }

    function leave(event: PointerEvent | FocusEvent) {
      if (current && target(event.relatedTarget) !== current) hide()
    }

    const events = new AbortController()
    const options = { capture: true, signal: events.signal }
    root.addEventListener('pointerover', enter, options)
    root.addEventListener('pointerout', leave, options)
    root.addEventListener('focusin', enter, options)
    root.addEventListener('focusout', leave, options)
    root.addEventListener('pointerdown', hide, options)
    window.addEventListener('keydown', hide, options)
    window.addEventListener('scroll', event => {
      // 行情图、会话等区域会独立滚动，只有控件所在的滚动区改变时才收起。
      if (current && event.target instanceof Node && event.target.contains(current)) hide()
    }, options)
    window.addEventListener('resize', hide, options)
    window.addEventListener('blur', hide, { signal: events.signal })
    return () => {
      events.abort()
      hide()
    }
  }, [ref])
}
