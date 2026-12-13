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
    button('重置').click()
    await tick()
    if (dates.length > 1) button('区间').click()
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
    }
    button('应用').click()
    await tick()
    return [trigger.dataset.start, trigger.dataset.end]
  })()`)
}
