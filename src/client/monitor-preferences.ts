import { keys } from './daily-model.ts'
import { preferenceKey, writePreference, type PreferenceSurface } from './preferences.ts'

export const monitorPages = {daily:'规则榜单', creation:'规则创造', business:'业务统计', research:'研究成果'}
export type PageId = keyof typeof monitorPages
export const periods = [5, 10, 20, 30, 60, 120]
export const customGroup = '@custom'
export const monitorDefaults = {
  page: 'daily', board: 'volumeMove', layout: -1, view: 0, chartDays: 0,
  period: 20, replay: false, horizons: [5, 10, 20],
  order: [] as string[], customOrder: [] as string[], hidden: [] as string[],
}
export type MonitorPreferences = typeof monitorDefaults

export function readMonitor(surface: PreferenceSurface): MonitorPreferences {
  try {
    const data = JSON.parse(localStorage.getItem(preferenceKey('monitor', surface)) ?? '{}')
    const list = (k:string):string[] => Array.isArray(data[k]) ? data[k].filter((id:unknown)=>typeof id==='string') : []
    const horizons = periods.filter(n=>Array.isArray(data.horizons) && data.horizons.includes(n))
    return {
      page: typeof data.page==='string' && (data.page==='' || Object.hasOwn(monitorPages,data.page)) ? data.page : 'daily',
      board: typeof data.board==='string' ? data.board : monitorDefaults.board,
      layout: [0,1,2].includes(data.layout) ? data.layout : -1,
      view: data.view===1 ? 1 : 0,
      chartDays: [20,60,120,250].includes(data.chartDays) ? data.chartDays : 0,
      period: periods.includes(data.period) ? data.period : 20,
      replay: data.replay===true,
      horizons: horizons.length ? horizons : monitorDefaults.horizons,
      order: list('order'), customOrder:list('customOrder'), hidden:list('hidden'),
    }
  } catch { return monitorDefaults }
}

export function monitorChoice(field:'board'|'page', fixed:string, surface:PreferenceSurface) {
  if (fixed) return fixed
  try { return localStorage.getItem(preferenceKey('monitor-'+field,surface)) ?? '' }
  catch { return '' }
}

export function saveMonitor(side:PreferenceSurface, value?:MonitorPreferences) {
  if (!value) {
    for (const key of ['monitor-board','monitor-page']) localStorage.removeItem(preferenceKey(key,side))
    const prefix = preferenceKey('daily-layout-')
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(prefix) && key.endsWith('.session') === (side==='session')) localStorage.removeItem(key)
      if (side==='main' && key.startsWith('daily-layout-')) localStorage.removeItem(key)
    }
  }
  writePreference(preferenceKey('monitor',side),value ? JSON.stringify(value) : null)
}

function ordered(ids:string[], order:string[]) {
  return [...new Set([...order.filter(id=>ids.includes(id)), ...ids])]
}

export function boardChoices(pref:MonitorPreferences, customIds:string[]) {
  const order=ordered([...keys,customGroup],pref.order)
  const customOrder=ordered(customIds,pref.customOrder)
  const visible=(id:string)=>!pref.hidden.includes(id)
  const customs=visible(customGroup) ? customOrder.filter(visible) : []
  const tabs=order.filter(id=>id===customGroup ? customs.length : visible(id))
  return {order,customOrder,tabs,customs, visible:tabs.flatMap(id=>id===customGroup ? customs : [id])}
}
