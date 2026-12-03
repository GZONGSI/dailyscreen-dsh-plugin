/**
 * 工作台样式使用限定在插件内的 Lite 语义色，深浅模式跟随宿主。
 * @module client/theme
 */

import * as React from 'react'

/** 工作台主题变量统一声明于 workbench.css。 */
export const color = {
  text: 'var(--ds-ink)',
  muted: 'var(--ds-muted)',
  border: 'var(--ds-border)',
  borderStrong: 'var(--ds-control-border)',
  surface: 'var(--ds-surface)',
  surface2: 'var(--ds-selected)',
  accent: 'var(--ds-accent)',
  success: 'var(--ds-success)',
  warn: 'var(--ds-warn)',
  error: 'var(--ds-error)',
  idle: 'var(--ds-muted)',
} as const

export const note: React.CSSProperties = { fontSize: '12px', color: color.muted }

export const errorText: React.CSSProperties = {
  fontSize: '12px',
  color: color.error,
  whiteSpace: 'pre-wrap',
  margin: 0,
}

export const card: React.CSSProperties = {
  border: `1px solid ${color.border}`,
  borderRadius: '16px',
  background: color.surface,
  padding: '16px',
  display: 'flex',
  flexDirection: 'column',
  gap: '10px',
  minWidth: 0,
}

export const cardHeader: React.CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  gap: '8px',
  flexWrap: 'wrap',
}

export const cardTitle: React.CSSProperties = { fontWeight: 700, fontSize: '16px' }

export const row: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
  flexWrap: 'wrap',
}

export const stack: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 }

export const button = (primary = false, danger = false): React.CSSProperties => ({
  padding: '7px 11px',
  borderRadius: '8px',
  border: `1px solid ${primary ? color.accent : danger ? color.error : color.border}`,
  background: primary ? color.accent : 'transparent',
  color: primary ? 'var(--ds-on-accent)' : danger ? color.error : color.text,
  fontSize: '14px',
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
  fontSize: '12px',
  textDecoration: 'underline',
  cursor: 'pointer',
}

/** 状态徽标：颜色跟状态走，文字由 labels 提供。 */
export const badge = (tone: 'ok' | 'warn' | 'error' | 'idle' = 'idle'): React.CSSProperties => ({
  padding: '1px 8px',
  borderRadius: '999px',
  background: tone === 'idle' ? 'var(--ds-hover)' : `color-mix(in srgb, ${tone === 'ok' ? color.success : tone === 'warn' ? color.warn : color.error} 10%, ${color.surface})`,
  color: tone === 'ok' ? color.success : tone === 'warn' ? color.warn : tone === 'error' ? color.error : color.idle,
  fontSize: '12px',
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
  padding: '6px 8px',
  borderRadius: '8px',
  border: `1px solid ${selected ? 'transparent' : color.border}`,
  background: selected ? color.surface2 : 'transparent',
  color: 'inherit',
  textAlign: 'left',
  fontSize: '14px',
  cursor: 'pointer',
})

export const mono: React.CSSProperties = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  wordBreak: 'break-all',
}

/** 数字读数：沿用界面字体，只固定数字宽度，避免等宽字体把中文标签拉开。 */
export const numeric: React.CSSProperties = { fontVariantNumeric: 'tabular-nums' }

export const table: React.CSSProperties = {
  width: '100%',
  borderCollapse: 'collapse',
  fontSize: '14px',
}

export const th: React.CSSProperties = {
  textAlign: 'left',
  padding: '9px 9px',
  borderBottom: `1px solid ${color.border}`,
  background: 'var(--ds-hover)',
  color: color.text,
  fontWeight: 500,
  whiteSpace: 'nowrap',
}

export const td: React.CSSProperties = {
  padding: '8px 9px',
  borderBottom: `1px solid ${color.border}`,
  verticalAlign: 'top',
}

export const dropZone = (active: boolean): React.CSSProperties => ({
  border: `1px dashed ${active ? color.accent : color.borderStrong}`,
  borderRadius: '10px',
  padding: '14px',
  textAlign: 'center',
  color: color.muted,
  fontSize: '12px',
  background: active ? color.surface2 : 'transparent',
})
