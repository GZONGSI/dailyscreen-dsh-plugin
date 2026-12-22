/**
 * 工作台使用 DSH 中性色和 Lite 业务色，深浅模式跟随宿主。
 * @module client/theme
 */

import * as React from 'react'

// 标题与核心报价 / 区块标题 / 正文与控件 / 次要信息与紧凑列表 / 标签与图注。
export const textSize = { headline: 22, section: 17, body: 14, secondary: 13, caption: 12 } as const

/** Canvas 不解析 CSS 变量，使用与 DSH 默认正文一致的字体栈。 */
export const fontFamily = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Helvetica, Arial, sans-serif"

/** 工作台和宿主中的独立协作菜单各自提供同一组排版变量。 */
export const typography = {
  fontFamily: `var(--dsw-font-family, ${fontFamily})`,
  '--ds-font-code': "Consolas, 'Cascadia Mono', 'SF Mono', 'Microsoft YaHei', 'PingFang SC', sans-serif",
  '--ds-size-headline': `${textSize.headline}px`,
  '--ds-size-section': `${textSize.section}px`,
  '--ds-size-body': `${textSize.body}px`,
  '--ds-size-secondary': `${textSize.secondary}px`,
  '--ds-size-caption': `${textSize.caption}px`,
}

/** 工作台主题变量统一声明于 workbench.css。 */
export const color = {
  text: 'var(--ds-ink)',
  muted: 'var(--ds-muted)',
  border: 'var(--ds-border)',
  borderStrong: 'var(--ds-control-border)',
  surface: 'var(--ds-surface)',
  surface2: 'var(--ds-selected)',
  accent: 'var(--ds-accent)',
  subject: 'var(--ds-subject)',
  rule: 'var(--ds-rule)',
  success: 'var(--ds-success)',
  warn: 'var(--ds-warn)',
  error: 'var(--ds-error)',
  rise: 'var(--ds-rise)',
  fall: 'var(--ds-fall)',
  idle: 'var(--ds-muted)',
} as const

/**
 * 把主题变量解析成具体颜色。
 *
 * `--ds-*` 是声明值（常用 `light-dark()`），直接读自定义属性拿到的不是最终颜色；
 * 所以挂一个临时探针到工作台根节点里，让浏览器把它算成 rgb 再读回来。
 * 图表库（lightweight-charts / ECharts）只接受具体颜色，需要这一步。
 */
export function resolveThemeColor(name: string, fallback: string, scope?: Element | null): string {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return fallback
  const root = scope ?? document.querySelector('.dailyscreen-workbench')
  if (root === null) return fallback
  // 变量没在这棵子树里定义时，`var()` 会落到继承色上，读出来是文字色——先查一遍。
  if (getComputedStyle(root).getPropertyValue(name).trim() === '') return fallback
  const probe = document.createElement('span')
  probe.setAttribute('aria-hidden', 'true')
  probe.style.position = 'absolute'
  probe.style.width = '0'
  probe.style.height = '0'
  probe.style.visibility = 'hidden'
  probe.style.pointerEvents = 'none'
  try {
    root.appendChild(probe)
    probe.style.color = `var(${name})`
    const resolved = getComputedStyle(probe).color.trim()
    return resolved === '' ? fallback : resolved
  } catch {
    return fallback
  } finally {
    probe.remove()
  }
}


export const note: React.CSSProperties = { fontSize: textSize.secondary, color: color.muted }

export const errorText: React.CSSProperties = {
  fontSize: textSize.secondary,
  color: color.error,
  whiteSpace: 'pre-wrap',
  margin: 0,
}

export const card: React.CSSProperties = {
  border: `1px solid ${color.border}`,
  borderRadius: '12px',
  background: color.surface,
  padding: '16px',
  display: 'flex',
  flexDirection: 'column',
  gap: '8px',
  minWidth: 0,
}

export const cardHeader: React.CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  gap: '8px',
  flexWrap: 'wrap',
}

export const cardTitle: React.CSSProperties = { fontWeight: 700, fontSize: textSize.section }

export const row: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
  flexWrap: 'wrap',
}

export const stack: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 }

export const button = (primary = false, danger = false): React.CSSProperties => ({
  padding: '8px 12px',
  borderRadius: '8px',
  border: `1px solid ${primary ? color.accent : danger ? color.error : color.border}`,
  background: primary ? color.accent : 'transparent',
  color: primary ? 'var(--ds-on-accent)' : danger ? color.error : color.text,
  fontSize: textSize.body,
  cursor: 'pointer',
  lineHeight: '1.4',
})

/**
 * 区块内读取失败时的低权重「重新读取」文本按钮。
 *
 * 与顶栏唯一的「刷新」区分：只在读取失败时出现，不带边框，不与主操作争焦点。
 */
export const textButton: React.CSSProperties = {
  padding: 0,
  border: 0,
  background: 'transparent',
  color: color.accent,
  font: 'inherit',
  fontSize: textSize.caption,
  textDecoration: 'underline',
  cursor: 'pointer',
}

export const metricColor = {
  subject: 'var(--ds-subject-value)',
  rule: 'var(--ds-rule-value)',
  warn: 'var(--ds-warn-value)',
} as const

/** 状态徽标：颜色跟状态走，文字由 labels 提供。 */
const badgeColor = { ok: color.success, warn: color.warn, error: color.error, idle: color.idle, subject: color.subject, rule: color.rule }
export const badge = (tone: keyof typeof badgeColor = 'idle'): React.CSSProperties => ({
  padding: '2px 8px',
  borderRadius: '999px',
  background: tone === 'idle' ? 'var(--ds-hover)'
    : tone === 'subject' || tone === 'rule' ? `var(--ds-${tone}-bg)`
      : `color-mix(in srgb, ${badgeColor[tone]} 12%, ${color.surface})`,
  color: badgeColor[tone],
  fontSize: textSize.caption,
  whiteSpace: 'nowrap',
})

export const list: React.CSSProperties = {
  margin: 0,
  padding: 0,
  listStyle: 'none',
  display: 'flex',
  flexDirection: 'column',
  gap: '4px',
}

export const listItem = (selected: boolean): React.CSSProperties => ({
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
  width: '100%',
  padding: '4px 8px',
  borderRadius: '8px',
  border: `1px solid ${selected ? 'transparent' : color.border}`,
  background: selected ? color.surface2 : 'transparent',
  color: 'inherit',
  textAlign: 'left',
  fontSize: textSize.body,
  cursor: 'pointer',
})

export const mono: React.CSSProperties = {
  fontFamily: 'var(--ds-font-code)',
  fontSize: textSize.caption,
  wordBreak: 'break-all',
}

/** 数字读数：沿用界面字体，只固定数字宽度，避免等宽字体把中文标签拉开。 */
export const numeric: React.CSSProperties = { fontVariantNumeric: 'tabular-nums' }

export const table: React.CSSProperties = {
  width: '100%',
  borderCollapse: 'collapse',
  fontSize: textSize.body,
}

export const th: React.CSSProperties = {
  textAlign: 'left',
  padding: '8px',
  borderBottom: `1px solid ${color.border}`,
  background: 'var(--ds-hover)',
  color: color.text,
  fontWeight: 500,
  whiteSpace: 'nowrap',
}

export const td: React.CSSProperties = {
  padding: '8px',
  borderBottom: `1px solid ${color.border}`,
  verticalAlign: 'top',
}

export const dropZone = (active: boolean): React.CSSProperties => ({
  border: `1px dashed ${active ? color.accent : color.borderStrong}`,
  borderRadius: '8px',
  padding: '12px',
  textAlign: 'center',
  color: color.muted,
  fontSize: textSize.caption,
  background: active ? color.surface2 : 'transparent',
})
