/**
 * 界面时间统一按北京时间显示。
 *
 * Core 与协议把时间戳写成 UTC（见 `python/src/dailyscreen_plugin/timekit.py`）；
 * 页面直接截断 ISO 串会显示 UTC 时刻，比北京时间少 8 小时。这里只做显示换算，
 * 不改存储与传输。中国大陆不实行夏令时，固定偏移即可。
 * @module client/time
 */

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** 把带时区的时间串按北京时间写成 `YYYY-MM-DD HH:mm:ss`；无法解析时原样返回。 */
export function beijingStamp(value: string): string {
  const instant = new Date(value)
  if (Number.isNaN(instant.getTime())) return value
  const local = new Date(instant.getTime() + BEIJING_OFFSET_MS)
  return (
    `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}` +
    ` ${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}`
  )
}

/** 北京时间的当天日期 `YYYY-MM-DD`，用于按北京时间自然日计算的默认区间。 */
export function beijingDate(now: Date = new Date()): string {
  return beijingStamp(now.toISOString()).slice(0, 10)
}

/** 现有笔记与记录的时间显示。 */
export function formatTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { hour12: false })
}
