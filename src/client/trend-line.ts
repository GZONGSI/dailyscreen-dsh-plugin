type Point = { x: number; y: number; close: number }

// 按收盘价判断方向，避免小图坐标取整把小幅涨跌画成平盘。同色线段合并成一条 SVG 路径。
export function colorPolyline(points: (Point | null)[]) {
  const paths = new Map<string, string>()
  const flat = 'var(--ds-muted)'
  let endColor = flat
  for (let i = 0; i < points.length; i++) {
    const from = points[i - 1], to = points[i]
    endColor = flat
    if (!to) continue
    if (!from) {
      // 缺口两侧不连线。孤立的收盘用圆头短线保留一个点。
      if (!points[i + 1]) paths.set(flat, (paths.get(flat) ?? '') + `M${to.x},${to.y}h.01`)
      continue
    }
    endColor = to.close > from.close ? 'var(--ds-up)' : to.close < from.close ? 'var(--ds-down)' : flat
    paths.set(endColor, (paths.get(endColor) ?? '') + `M${from.x},${from.y}L${to.x},${to.y}`)
  }
  return { paths, endColor }
}
