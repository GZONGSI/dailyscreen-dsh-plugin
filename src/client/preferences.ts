/**
 * 工作台偏好的本地存储键。
 *
 * 独立主区与会话右栏共用同一套页面，但页签和视图选择互相独立：会话面的键带
 * `.session` 后缀，主区沿用改造前的旧键。读取/保存都显式传入挂载面（工作台壳把
 * `surface` 继续传给页面），不再按焦点或最近一次渲染推断——同一组件在两处挂载、
 * 或异步失败退回列表时，都不会把偏好写到另一面。
 *
 * @module client/preferences
 */

/** 工作台挂载面：独立主区或会话右栏。 */
export type PreferenceSurface = 'main' | 'session'

const workspace = 'dailyscreen.workbench'

/**
 * 计算一个偏好的存储键。
 * @param key - 偏好名（例如 `tab`）。
 * @param surface - 工作台面；缺省按改造前的独立主区键处理。
 * @returns localStorage 键。
 */
export function preferenceKey(key: string, surface: PreferenceSurface = 'main'): string {
  return surface === 'session' ? `${workspace}.${key}.session` : `${workspace}.${key}`
}

function readChoice<T extends string>(keys: readonly string[], choices: readonly T[], fallback: T): T {
  try {
    for (const name of keys) {
      const saved = localStorage.getItem(name)
      const found = choices.find((choice) => choice === saved)
      if (found !== undefined) return found
    }
    return fallback
  } catch {
    return fallback
  }
}

export const PREFETCH = 'dailyscreen.chart.prefetch'
export const PREF_CHANGED = 'dailyscreen-preferences-changed'

export function subscribePreferences(refresh: () => void) {
  window.addEventListener(PREF_CHANGED, refresh)
  window.addEventListener('storage', refresh)
  return () => {
    window.removeEventListener(PREF_CHANGED, refresh)
    window.removeEventListener('storage', refresh)
  }
}

export function writePreference(key: string, value: string | null) {
  if (value === null) localStorage.removeItem(key)
  else localStorage.setItem(key, value)
  if (localStorage.getItem(key) !== value) throw new Error('偏好保存失败，请重新读取')
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(PREF_CHANGED))
}

export function prefetchEnabled() {
  try { return localStorage.getItem(PREFETCH) !== 'off' } catch { return true }
}

export const memoryKeys = {position: preferenceKey('remember-position'), display: preferenceKey('remember-display')}

export function remember(kind: keyof typeof memoryKeys) {
  try { return localStorage.getItem(memoryKeys[kind]) !== 'off' } catch { return true }
}

export function memoryKind(key: string) {
  return ['tab','monitor-board','monitor-page','observation-group'].includes(key) ? 'position' : 'display'
}

export function initialChoice<T extends string>(
  key: string, choices: readonly [T, ...T[]], surface: PreferenceSurface, fallback: T = choices[0],
): T {
  return remember(memoryKind(key)) ? readChoice([preferenceKey(key, surface)], choices, fallback) : fallback
}

/**
 * 读取指定工作台面的偏好；主区读旧键，会话面先读自己的键，再退到主区旧键以继承改造前的位置。
 * @param key - 偏好名。
 * @param choices - 允许值。
 * @param surface - 工作台面：决定主键与继承关系。
 * @param fallback - 没有保存值时使用。
 * @returns 已保存或回退值。
 */
export function readSurfacePreference<T extends string>(
  key: string,
  choices: readonly [T, ...T[]],
  surface: PreferenceSurface,
  fallback: T = choices[0],
): T {
  const own = preferenceKey(key, surface)
  const legacy = preferenceKey(key, 'main')
  return readChoice(own === legacy ? [own] : [own, legacy], choices, fallback)
}

/** 保存某个工作台面的偏好。 */
export function saveSurfacePreference(key: string, value: string, surface: PreferenceSurface): void {
  if (!remember(memoryKind(key))) return
  try {
    localStorage.setItem(preferenceKey(key, surface), value)
  } catch {
    // 存储不可用时当前面板照常工作。
  }
}

// 颜色只跟组 ID 走，不改变观察关系或组版本。主区和右栏共享一份偏好。
const groupColorKey = preferenceKey('observation-colors')
export function readGroupColors(): Record<string, string> {
  try {
    const saved: Record<string, string> = JSON.parse(localStorage.getItem(groupColorKey) ?? '{}')
    return Object.fromEntries(Object.entries(saved).filter(([, value]) =>
      typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)))
  } catch {
    return {}
  }
}

// 创建、删除的业务回执不能因本地偏好写入失败而变成「结果未知」。
export function saveGroupColor(id: string, value: string): boolean {
  const colors = readGroupColors()
  if (value) colors[id] = value
  else if (colors[id]) delete colors[id]
  else return true
  try {
    writePreference(groupColorKey, Object.keys(colors).length ? JSON.stringify(colors) : null)
    return true
  } catch {
    return false
  }
}
