/**
 * 工作台共用的小图标：齿轮（次级入口/分组操作）与细排序箭头。
 *
 * 原来的「⋯」「···」换成齿轮后，同一含义在全站只有一种画法；排序箭头统一为细线
 * 双 chevron，灰度高、不抢列名，当前方向只把另一侧压淡，不改变列宽。
 * @module client/icons
 */

import * as React from 'react'
import type { Tab } from './workbench-chrome.ts'

// 顶栏的六枚图标使用同一套圆角线条，选中和明暗模式跟随按钮文字颜色。
const modulePaths: Record<Tab, string> = {
  wencai: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5M6.5 12.5l3-3 2.25 2.25 3-3',
  import: 'M12 3v12m-5-5 5 5 5-5M3 14v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4',
  queue: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 17.5l2.5 2.5 5-6',
  observation: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  monitoring: 'M5 7v3m-2 0h4v7H3zM5 17v3M12 2v3m-2 0h4v8h-4zM12 13v3M19 8v4m-2 0h4v6h-4zM19 18v4',
  data: 'M20 6a8 3.5 0 1 1-16 0 8 3.5 0 1 1 16 0ZM4 6v12a8 3.5 0 0 0 16 0V6M4 12a8 3.5 0 0 0 16 0',
}

export function ModuleIcon({ tab, size }: { tab: Tab; size: number }): React.ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={modulePaths[tab]} />
    </svg>
  )
}

const GEAR_PATH = 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z'

/** 齿轮：替代原来的「⋯」/「···」次级入口，尺寸随按钮字号走。 */
export function GearIcon({ size = 16 }: { size?: number }): React.ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={GEAR_PATH} /><circle cx="12" cy="12" r="3" />
    </svg>
  )
}

/** 排序箭头：两侧 chevron 常驻，当前方向实、另一侧淡，未排序时两侧都淡。 */
export function SortArrow({ order }: { order: 'ascending' | 'descending' | undefined }): React.ReactElement {
  return (
    <svg className="ds-sort-arrow" width="8" height="12" viewBox="0 0 8 12" fill="none" stroke="currentColor"
      strokeWidth={1.1} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.4 4.1 4 1.5l2.6 2.6" opacity={order === 'descending' ? 0.28 : 1} />
      <path d="M1.4 7.9 4 10.5l2.6-2.6" opacity={order === 'ascending' ? 0.28 : 1} />
    </svg>
  )
}

const detailPaths = {
  table: 'M3 4h18v16H3zM3 9h18M3 14.5h18M10 9v11',
  sortDown: 'M3 5h10M3 11h7M3 17h4M17 4v16m-4-4 4 4 4-4',
  sortUp: 'M3 5h4M3 11h7M3 17h10M17 20V4m-4 4 4-4 4 4',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  plus: 'M12 4v16M4 12h16',
  moreBelow: 'M6 6l6 6 6-6M6 13l6 6 6-6',
  rename: 'M4 16 17 3l4 4L8 20l-5 1 1-5ZM14 6l4 4',
  review: 'M3 5h18v16H3zM7 3v4m10-4v4M3 10h18M7 17l3-3 3 2 4-4',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  back: 'M20 12H4m7-7-7 7 7 7',
  close: 'M5 5l14 14M19 5 5 19',
  expand: 'M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5',
  columns: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM12 4v16',
  sliders: 'M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z',
  groups: 'M3 6h12M3 12h8M3 18h5m3 2 1-4 7-7 3 3-7 7-4 1ZM17 11l3 3',
  update: 'M20 10a8 8 0 1 0-.8 6M20 4v6h-6',
}

export function DetailIcon({ name }: { name: keyof typeof detailPaths }): React.ReactElement {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={detailPaths[name]} />
    </svg>
  )
}
