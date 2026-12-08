type Close = { date: string; close: number }
type Point = { time: string; value: number }

export function bollinger(bars: readonly Close[]) {
  const middle: Point[] = [], upper: Point[] = [], lower: Point[] = []
  for (let index = 19; index < bars.length; index++) {
    const sample = bars.slice(index - 19, index + 1)
    const mean = sample.reduce((sum, bar) => sum + bar.close, 0) / 20
    const deviation = Math.sqrt(sample.reduce((sum, bar) => sum + (bar.close - mean) ** 2, 0) / 20)
    const time = bars[index]!.date
    middle.push({ time, value: mean })
    upper.push({ time, value: mean + 2 * deviation })
    lower.push({ time, value: mean - 2 * deviation })
  }
  return { middle, upper, lower }
}

export function macd(bars: readonly Close[]) {
  const dif: Point[] = [], dea: Point[] = [], histogram: Point[] = []
  let fast = bars[0]?.close ?? 0
  let slow = fast
  let signal = 0
  for (const bar of bars) {
    fast += (bar.close - fast) * (2 / 13)
    slow += (bar.close - slow) * (2 / 27)
    const value = fast - slow
    signal += (value - signal) * (2 / 10)
    dif.push({ time: bar.date, value })
    dea.push({ time: bar.date, value: signal })
    histogram.push({ time: bar.date, value: value - signal })
  }
  return { dif, dea, histogram }
}
