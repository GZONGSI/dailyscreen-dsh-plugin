import { keys } from './daily-model.ts'
import { intervals, performanceDays } from './hub-time.ts'
import { preferenceKey, remember, writePreference, type PreferenceSurface } from './preferences.ts'

export const monitorPages = {daily:'选股监控', creation:'策略工坊', business:'统计复盘', research:'研究成果'}
export type PageId = keyof typeof monitorPages
export const periods = [5, 10, 20, 30, 60, 120]
export const customGroup = '@custom'
export const monitorDefaults = {
  view: 0, chartDays: 0,
  period: performanceDays, replay: false, horizons: [5, 10, 20],
  limit: 3, order: [] as string[], customOrder: [] as string[], hidden: [] as string[],
}
export type MonitorPreferences = typeof monitorDefaults

export function readMonitor(surface: PreferenceSurface, includeDisplay = remember('display')): MonitorPreferences {
  try {
    const data = JSON.parse(localStorage.getItem(preferenceKey('monitor', surface)) ?? '{}')
    const list = (k:string):string[] => Array.isArray(data[k]) ? data[k].filter((id:unknown)=>typeof id==='string') : []
    const horizons = periods.filter(n=>Array.isArray(data.horizons) && data.horizons.includes(n))
    const boards = {
      limit: data.limit===4 ? 4 : monitorDefaults.limit,
      order:list('order'), customOrder:list('customOrder'), hidden:list('hidden'),
    }
    if (!includeDisplay) return {...monitorDefaults, ...boards}
    return {
      view: data.view===1 || data.view===2 ? data.view : 0,
      chartDays: [20,60,120,250].includes(data.chartDays) ? data.chartDays : 0,
      period: intervals.performance.includes(data.period) ? data.period : performanceDays,
      replay: data.replay===true,
      horizons: horizons.length ? horizons : monitorDefaults.horizons,
      ...boards,
    }
  } catch { return monitorDefaults }
}

export function monitorChoice(field:'board'|'page', surface:PreferenceSurface) {
  if (!remember('position')) return ''
  try { return localStorage.getItem(preferenceKey('monitor-'+field,surface)) ?? '' }
  catch { return '' }
}

export function saveMonitor(side:PreferenceSurface, value?:MonitorPreferences) {
  if (!value) {
    for (const key of ['monitor-board','monitor-page','hub-dates']) localStorage.removeItem(preferenceKey(key,side))
    const prefix = preferenceKey('daily-layout-')
    for (const key of Object.keys(localStorage)) {
      if ((key.startsWith(prefix) || key.startsWith(preferenceKey('daily-sort-')) || key.startsWith(preferenceKey('daily-widths-'))) && key.endsWith('.session') === (side==='session')) localStorage.removeItem(key)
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
  const shown=(id:string)=>!pref.hidden.includes(id)
  const visible=order.filter(shown).flatMap(id=>id===customGroup ? customOrder.filter(shown) : [id])
  return {order, customOrder, visible, tabs:visible.slice(0,pref.limit), more:visible.slice(pref.limit)}
}
