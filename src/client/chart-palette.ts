/**
 * 个股图表配色：从工作台主题解析，并由每个图表实例自己缓存。
 *
 * 涨跌色走 `--ds-rise` / `--ds-fall`，自定义属性是声明值，解析要挂临时探针；
 * 只在创建图表与主题变化时读一次，普通切股重绘直接复用。
 * @module client/chart-palette
 */

import { resolveThemeColors } from './theme.ts'

export interface ChartPalette {
  background: string
  text: string
  grid: string
  border: string
  rise: string
  fall: string
  blue: string
  gold: string
  'rule-line': string
  'subject-bar': string
}

/**
 * 图表配色取自工作台当前主题：容器背景、文字、网格走父元素的计算样式，
 * 涨跌色走 `--ds-rise` / `--ds-fall`。
 */
export function chartColors(element: HTMLElement): ChartPalette {
  const style = getComputedStyle(element.parentElement ?? element)
  return {
    background: style.backgroundColor,
    text: style.color,
    grid: style.borderTopColor,
    border: style.borderTopColor,
    ...resolveThemeColors({
      rise: '#bf2020', fall: '#047857', blue: '#2864db', gold: '#af700b',
      'rule-line': '#8054d3', 'subject-bar': '#187db6',
    }, element),
  }
}

export interface ChartPaletteCache {
  /** 已有缓存就复用，没有才解析。 */
  get(element: HTMLElement): ChartPalette
  /** 主题变化时重新解析并替换缓存。 */
  refresh(element: HTMLElement): ChartPalette
  /** 图表实例销毁时丢弃。 */
  clear(): void
}

/** 每个图表实例独占一份缓存，主区与会话右栏不共享同一份值。 */
export function createChartPaletteCache(): ChartPaletteCache {
  let cached: ChartPalette | null = null
  return {
    get(element) {
      if (cached === null) cached = chartColors(element)
      return cached
    },
    refresh(element) {
      cached = chartColors(element)
      return cached
    },
    clear() {
      cached = null
    },
  }
}
