/** 当前图表周期的收盘价滚动均值，从第一个完整窗口开始。 */
export function movingAverage(
  bars: readonly { date: string; close: number }[],
  period: number,
): Array<{ time: string; value: number }> {
  const result: Array<{ time: string; value: number }> = []
  let sum = 0
  bars.forEach((bar, index) => {
    sum += bar.close
    if (index >= period) sum -= bars[index - period]!.close
    if (index >= period - 1) result.push({ time: bar.date, value: sum / period })
  })
  return result
}
