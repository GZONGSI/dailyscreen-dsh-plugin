/**
 * 宿主主题变化的统一入口。
 *
 * 工作台的 token 用 `light-dark()` 跟随宿主，CSS 会自己重算；但图表（lightweight-charts
 * 与 ECharts）在创建时把颜色写进了 canvas，必须自己知道主题变了。宿主有两种切法：
 * 系统配色（`prefers-color-scheme`）和根节点属性/类名（部分外壳用 class 切 `color-scheme`），
 * 两条都要接。
 * @module client/theme-watch
 */

import * as React from 'react'

/** 主题可能变化的根节点属性：宿主切换明暗时的常见写法。 */
const THEME_ATTRIBUTES = ['class', 'style', 'data-theme', 'data-color-scheme', 'data-dsh-theme']

/**
 * 订阅主题变化，返回取消订阅函数。
 *
 * 拿不到 `window`（测试里的假渲染、SSR）时返回空函数，调用方不必分辨环境。
 */
export function watchTheme(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  const media = typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null
  media?.addEventListener('change', onChange)

  // 只观察文档根节点：宿主切明暗通常改 <html> 的类名或内联 style，
  // body 上的属性变化与主题无关，听它只会让图表白白重绘。
  const observer = typeof MutationObserver === 'function' && typeof document !== 'undefined'
    ? new MutationObserver(onChange)
    : null
  if (observer !== null) {
    observer.observe(document.documentElement, { attributes: true, attributeFilter: THEME_ATTRIBUTES })
  }

  return () => {
    media?.removeEventListener('change', onChange)
    observer?.disconnect()
  }
}

/** 所有订阅者共用一条监听：一页可能有多个图表，不该各开一个 MutationObserver。 */
const subscribers = new Set<() => void>()
let stopShared: (() => void) | null = null

function subscribe(listener: () => void): () => void {
  subscribers.add(listener)
  if (stopShared === null) {
    stopShared = watchTheme(() => {
      for (const notify of [...subscribers]) notify()
    })
  }
  return () => {
    subscribers.delete(listener)
    if (subscribers.size === 0) {
      stopShared?.()
      stopShared = null
    }
  }
}

/**
 * 主题版本号：每次主题变化自增。
 *
 * 当依赖主题的选项放在 `useMemo` 里时，把它加进依赖数组即可让选项重建；
 * 不用把颜色表塞进 React 状态，也不会在渲染期间读 DOM。
 */
export function useThemeVersion(): number {
  const [version, setVersion] = React.useState(0)
  React.useEffect(() => subscribe(() => setVersion((current) => current + 1)), [])
  return version
}
