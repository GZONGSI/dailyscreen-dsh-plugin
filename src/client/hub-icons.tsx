import * as React from 'react'

// 和工作台工具栏共用 24 像素网格，选中、禁用和明暗色均继承控件。
const lines = {
  refresh: 'M20 4v6h-6M20 10a8.5 8.5 0 1 0-.5 5.5',
  more: 'M4 12h1m6.5 0h1m6.5 0h1',
  daily: 'M2 12h5l3-9 4 18 3-9h5',
  creation: 'M3 7l9-5 9 5-9 5zM3 12l9 5 9-5M3 17l9 5 9-5',
  business: 'M4 20V9m6 11V4m6 16v-7m5 7H2',
  research: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  today: 'M18 9a6 6 0 0 0-12 0c0 5-2 6-3 8h18c-1-2-3-3-3-8M10 20q2 3 4 0',
  board: 'M3 4h18v16H3zM3 9h18M3 14h18M9 9v11',
  tracking: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  plans: 'M4 3h16v18H4zM8 8h8M8 12h8M8 16h4',
  rules: 'M12 7V3m0 18v-4M6 7h12v10H6zM3 12h3m12 0h3m-12 0 2 2 4-4',
  metrics: 'M3 19h18M5 15V9m5 6V4m5 11v-4m5 4V7',
  performance: 'M3 3v17h18M6 15l5-6 3 3 6-7m-5 0h5v5',
  review: 'M4 6v5h5M4 11a8 8 0 1 1 2 7m6-11v5l3 2',
  pause: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M10 9v6m4-6v6',
  candles: 'M7 3v4m0 10v4M4 7h6v10H4zM17 2v3m0 8v6m-3-14h6v8h-6z',
  recovery: 'M3 5l5 11q3 6 7-2l5-9m-7 2 7-2 1 7',
  trend: 'M2 16l6-7 5 5 8-9m-6 0h6v6',
  chart: 'M3 18l5-9 5 5 5-8 3 4M3 21h18',
  panel: 'M3 4h18v16H3zM9 4v16',
  next: 'M9 5l7 7-7 7',
  prev: 'M15 5l-7 7 7 7',
  plus: 'M5 12h14M12 5v14',
  filter: 'M3 5h18l-7 8v6l-4 2v-8z',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
  adjust: 'M3 7h10m4 0h4M3 17h4m4 0h10M13 5h4v4h-4zM7 15h4v4H7z',
  open: 'M10 5H4v15h15v-6M9 15 20 4m-7 0h7v7',
  close: 'M6 6l12 12M6 18 18 6',
  pin: 'M7 3h10l-1 7 4 5H4l4-5zM12 15v6',
  check: 'M4 12l5 5L20 6',
  edit: 'M4 16 16 4l4 4L8 20H4zM13 7l4 4',
  copy: 'M8 8h12v13H8zM4 16V3h11',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 11v5m0-9v.2',
  clear: 'M4 12h16',
  wait: 'M7 3h10v4l-5 5 5 5v4H7v-4l5-5-5-5z',
  calendar: 'M3 5h18v16H3zM3 10h18M8 3v4m8-4v4',
}
export type HubIconName = keyof typeof lines
export function HubIcon({ name, size = 16 }: { name: HubIconName; size?: number }) {
  return (
    <svg
      className="ih-icon"
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={lines[name]} />
    </svg>
  )
}
