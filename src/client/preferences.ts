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
  try {
    localStorage.setItem(preferenceKey(key, surface), value)
  } catch {
    // 存储不可用时当前面板照常工作。
  }
}
