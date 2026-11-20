const workspace = 'dailyscreen.workbench'

export function readPreference<T extends string>(
  key: string,
  choices: readonly [T, ...T[]],
  fallback: T = choices[0],
): T {
  try {
    const saved = localStorage.getItem(`${workspace}.${key}`)
    return choices.find((choice) => choice === saved) ?? fallback
  } catch {
    return fallback
  }
}

export function savePreference(key: string, value: string): void {
  try {
    localStorage.setItem(`${workspace}.${key}`, value)
  } catch {
    // The current panel keeps working when browser storage is unavailable.
  }
}
