/**
 * 工作台偏好的本地存储键。
 *
 * 独立主区与会话右栏共用同一套页面，但页签和视图选择互相独立：会话面的键带
 * `.session` 后缀，主区沿用改造前的旧键。未显式声明 surface 的调用（例如候选/观察
 * 工作区内部保存视图模式）跟随工作台壳在渲染时登记的当前面，因此同一组件在两处
 * 使用时不会互相覆盖。
 *
 * @module client/preferences
 */

/** 工作台挂载面：独立主区或会话右栏。 */
export type PreferenceSurface = 'main' | 'session'

const workspace = 'dailyscreen.workbench'

/** 最近一次渲染的工作台面；没有工作台时的默认值仍是旧的主区键。 */
let currentSurface: PreferenceSurface = 'main'

/**
 * 登记当前渲染的工作台面。工作台壳在自身渲染体里调用，早于子页面渲染，
 * 让没有 surface 参数的读取/保存落到正确的键上。
 * @param surface - 正在渲染的工作台面。
 */
export function setPreferenceSurface(surface: PreferenceSurface): void {
  currentSurface = surface
}

/**
 * 计算一个偏好的存储键。
 * @param key - 偏好名（例如 `tab`）。
 * @param surface - 工作台面；缺省用最近一次登记的渲染面。
 * @returns localStorage 键。
 */
export function preferenceKey(key: string, surface: PreferenceSurface = currentSurface): string {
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

/**
 * 读取偏好；主区读旧键，会话面先读自己的键，再退到主区旧键以继承改造前的位置。
 * @param key - 偏好名。
 * @param choices - 允许值。
 * @param fallback - 没有保存值时使用。
 * @returns 已保存或回退值。
 */
export function readPreference<T extends string>(
  key: string,
  choices: readonly [T, ...T[]],
  fallback: T = choices[0],
): T {
  const own = preferenceKey(key)
  const legacy = preferenceKey(key, 'main')
  return readChoice(own === legacy ? [own] : [own, legacy], choices, fallback)
}

/**
 * 从当前焦点推断正在交互的工作台面。多个工作台可能同时挂载（右栏 keepMounted 会
 * 保留后台会话的 body），但用户输入只发生在可见的实例里；按钮获得焦点后其祖先根
 * 节点带有 `data-dailyscreen-surface`，据此把没有显式 surface 的保存写到正确的键。
 * @returns 推断出的面；焦点不在工作台内时返回 null。
 */
function focusedSurface(): PreferenceSurface | null {
  try {
    if (typeof document === 'undefined') return null
    const root = document.activeElement?.closest?.('.dailyscreen-workbench[data-dailyscreen-surface]')
    const value = root?.getAttribute('data-dailyscreen-surface')
    return value === 'main' || value === 'session' ? value : null
  } catch {
    return null
  }
}

/** 保存偏好到当前渲染面对应的键。 */
export function savePreference(key: string, value: string): void {
  savePreferenceFor(key, value, focusedSurface() ?? currentSurface)
}

/** 读取指定工作台面的偏好；供工作台壳显式区分两面的状态。 */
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
  savePreferenceFor(key, value, surface)
}

function savePreferenceFor(key: string, value: string, surface: PreferenceSurface): void {
  try {
    localStorage.setItem(preferenceKey(key, surface), value)
  } catch {
    // The current panel keeps working when browser storage is unavailable.
  }
}
