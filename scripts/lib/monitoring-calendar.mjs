// 用与用户相同的日历入口选单日或跨月区间，验证实际应用的日期。
export function pickMonitoringDates(evaluate, start, end = start, surface = 'main') {
  return evaluate(`(async () => {
    const root = document.querySelector('.dailyscreen-workbench[data-dailyscreen-surface="${surface}"]')
    const trigger = root?.querySelector('.ds-monitor-date')
    if (!trigger?.getClientRects().length) return null
    const tick = () => new Promise(resolve => setTimeout(resolve, 20))
    trigger.click()
    await tick()
    const panel = root.querySelector('[aria-label="统计日期"]')
    if (!panel) return null
    const button = text => [...panel.querySelectorAll('button')].find(b => b.textContent === text)
    const dates = ${JSON.stringify(start === end ? [start] : [start, end])}
    // 会话窄栏用「最新」和快捷区间代替重置，两个入口都可以切回单日再选。
    const reset = button('重置') ?? button('单日')
    reset?.click()
    await tick()
    // 窄栏自然日没有重置，切到区间会沿用单日作为起点。先选第一日再切换。
    const keepFirst = dates.length > 1 && !button('重置') && trigger.dataset.owner !== 'performance'
    if (dates.length > 1 && !keepFirst) button('区间').click()
    await tick()
    for (const date of dates) {
      const [year, month] = date.split('-').map(Number)
      const field = panel.querySelector('input[aria-label="年份"]')
      if (Number(field.value) !== year) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, String(year))
        field.dispatchEvent(new Event('input', { bubbles: true }))
        await tick()
        field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
        await tick()
      }
      const select = panel.querySelector('select[aria-label="月份"]')
      select.value = String(month)
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await tick()
      panel.querySelector('[data-candidate-day="' + date + '"]').click()
      await tick()
      if (keepFirst && date === dates[0]) {
        button('区间').click()
        await tick()
      }
    }
    button('应用').click()
    await tick()
    return [trigger.dataset.start, trigger.dataset.end]
  })()`)
}
