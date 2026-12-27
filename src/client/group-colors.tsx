import * as React from 'react'
import { readGroupColors, subscribePreferences } from './preferences.ts'

const presets = [
  ['蓝色', '#3078db'], ['靛蓝', '#5152c9'], ['紫色', '#9853ce'],
  ['玫红', '#d34b86'], ['橙色', '#e46c24'], ['金色', '#c99412'],
] as const

export const GroupColors = React.createContext<Record<string, string>>({})

export function GroupColorProvider({ children }: { children: React.ReactNode }) {
  const [colors, setColors] = React.useState(readGroupColors)
  React.useEffect(() => subscribePreferences(() => setColors(readGroupColors())), [])
  return <GroupColors.Provider value={colors}>{children}</GroupColors.Provider>
}

export function GroupMark({ id }: { id: string }) {
  const color = React.useContext(GroupColors)[id]
  return color ? <i className="ds-group-mark" aria-hidden="true" style={{ backgroundColor: color }} /> : null
}

export function GroupPalette({ value, onChange, disabled }: {
  value: string
  onChange: (value: string) => void
  disabled: boolean
}) {
  const preset = presets.find(([, color]) => color === value)
  return (
    <div className="ds-group-palette" role="group" aria-label="观察组配色">
      <div>
        <span>配色 · {preset?.[0] ?? (value || '默认')}</span>
        <button type="button" disabled={disabled || !value} onClick={() => onChange('')}>恢复默认</button>
      </div>
      <div>
        {presets.map(([name, color]) => (
          <button type="button" key={color} aria-label={name} aria-description={name}
            aria-pressed={value === color} disabled={disabled} onClick={() => onChange(color)}>
            <i style={{ backgroundColor: color }} />
          </button>
        ))}
        <label aria-description="自定义颜色" data-custom={value && !preset ? '' : undefined}>
          <i style={{ backgroundColor: preset || !value ? undefined : value }} />
          <input type="color" aria-label="自定义颜色" value={value || presets[0][1]}
            disabled={disabled} onChange={event => onChange(event.target.value)} />
        </label>
      </div>
    </div>
  )
}
