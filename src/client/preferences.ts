const workspace = 'dailyscreen.workbench'

export function readPreference<T extends string>(key: string, choices: readonly [T, ...T[]]): T {
  try {
    const saved = localStorage.getItem(`${workspace}.${key}`)
    return choices.find((choice) => choice === saved) ?? choices[0]
  } catch {
    return choices[0]
  }
}

export function savePreference(key: string, value: string): void {
  try {
    localStorage.setItem(`${workspace}.${key}`, value)
  } catch {
    // The current panel keeps working when browser storage is unavailable.
  }
}
