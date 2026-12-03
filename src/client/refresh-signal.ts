/**
 * 顶栏一次性回读信号：工作台只持有一个「刷新」，各页在信号变化且自己可见时
 * 重读已加载的事实；隐藏期间变化的信号不补读（切回时页面自己的可见性效果会读取），
 * 因此不会因为别的页签点刷新而在后台重复请求。
 *
 * @module client/refresh-signal
 */

import * as React from 'react'

/**
 * 订阅一次父级回读信号。
 * @param signal - 递增信号；`undefined` 视为 0（没有接入回读）。
 * @param active - 当前页是否可见；不可见时只记录已消费的信号。
 * @param onRefresh - 信号变化且可见时执行的回读；内部总取最新一次渲染的回调。
 */
export function useRefreshSignal(
  signal: number | undefined,
  active: boolean,
  onRefresh: () => void,
): void {
  const seen = React.useRef(signal ?? 0)
  const handler = React.useRef(onRefresh)
  handler.current = onRefresh
  React.useEffect(() => {
    const next = signal ?? 0
    if (next === seen.current) return
    seen.current = next
    if (active) handler.current()
  }, [signal, active])
}
