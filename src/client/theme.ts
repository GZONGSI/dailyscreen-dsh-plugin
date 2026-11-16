/**
 * 工作台的样式：只用宿主主题变量（`Theme/listTokens` 实测存在的那些 token），
 * 不再自己管深浅色；窄宽度由调用方的 auto-fit 网格折行。
 * @module client/theme
 */

import * as React from 'react'

/** 主题色；每个都用宿主变量并带可读的兜底。 */
export const color = {
  text: 'var(--dsw-alias-label-primary, inherit)',
  muted: 'var(--dsw-alias-label-secondary, rgba(128,128,140,0.95))',
  border: 'var(--dsw-alias-border-l1, rgba(128,128,140,0.28))',
  borderStrong: 'var(--dsw-alias-border-l2, rgba(128,128,140,0.5))',
  surface: 'var(--dsw-alias-bg-layer-1, rgba(128,128,140,0.06))',
  surface2: 'var(--dsw-alias-bg-layer-2, rgba(128,128,140,0.11))',
  accent: 'var(--dsw-alias-brand-primary, #4c7dff)',
  success: 'var(--dsw-alias-state-success-primary, #2f7d32)',
  warn: 'var(--dsw-alias-state-warn-primary, #b26a00)',
  error: 'var(--dsw-alias-state-error-primary, #c62828)',
  idle: 'var(--dsw-alias-state-idle-primary, rgba(128,128,140,0.85))',
} as const

/** 面板根布局：铺满宿主给的区域，纵向可滚动。 */
export const root: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '12px',
  padding: '16px 20px 24px',
  color: color.text,
  fontSize: '13px',
  lineHeight: '1.6',
  height: '100%',
  overflow: 'auto',
  boxSizing: 'border-box',
}

export const header: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '10px',
  flexWrap: 'wrap',
}

export const title: React.CSSProperties = { fontWeight: 600, fontSize: '14px' }

export const note: React.CSSProperties = { fontSize: '12px', color: color.muted }

export const errorText: React.CSSProperties = {
  fontSize: '12px',
  color: color.error,
  whiteSpace: 'pre-wrap',
  margin: 0,
}

export const card: React.CSSProperties = {
  border: `1px solid ${color.border}`,
  borderRadius: '10px',
  background: color.surface,
  padding: '12px 14px',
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

export const cardTitle: React.CSSProperties = { fontWeight: 600, fontSize: '13px' }

export const row: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
  flexWrap: 'wrap',
}

export const stack: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 }

export const button = (primary = false, danger = false): React.CSSProperties => ({
  padding: '4px 10px',
  borderRadius: '6px',
  border: `1px solid ${danger ? color.error : color.borderStrong}`,
  background: primary ? color.accent : 'transparent',
  color: primary ? '#fff' : danger ? color.error : color.text,
  fontSize: '13px',
  cursor: 'pointer',
  lineHeight: '1.4',
})

export const tab = (active: boolean): React.CSSProperties => ({
  padding: '3px 10px',
  borderRadius: '999px',
  border: `1px solid ${active ? color.accent : color.border}`,
  background: active ? color.surface2 : 'transparent',
  color: active ? color.text : color.muted,
  fontSize: '12px',
  cursor: 'pointer',
})

/** 状态徽标：颜色跟状态走，文字由 labels 提供。 */
export const badge = (tone: 'ok' | 'warn' | 'error' | 'idle' = 'idle'): React.CSSProperties => ({
  padding: '0 8px',
  borderRadius: '999px',
  border: `1px solid currentColor`,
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
  border: `1px solid ${selected ? color.accent : 'transparent'}`,
  background: selected ? color.surface2 : 'transparent',
  color: 'inherit',
  textAlign: 'left',
  fontSize: '12px',
  cursor: 'pointer',
})

export const mono: React.CSSProperties = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  wordBreak: 'break-all',
}

export const table: React.CSSProperties = {
  width: '100%',
  borderCollapse: 'collapse',
  fontSize: '12px',
}

export const th: React.CSSProperties = {
  textAlign: 'left',
  padding: '4px 6px',
  borderBottom: `1px solid ${color.borderStrong}`,
  color: color.muted,
  fontWeight: 500,
  whiteSpace: 'nowrap',
}

export const td: React.CSSProperties = {
  padding: '3px 6px',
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
