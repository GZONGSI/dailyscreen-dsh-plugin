import * as React from 'react'
import { dailyRules } from './api.ts'
import { messageOf } from './error.ts'

export function usePlanVersions(id: string, refresh: number, version?: number) {
  const [state, set] = React.useState<{ id: string; numbers: number[]; error?: string }>()
  React.useEffect(() => {
    if (!id) return
    let live = true
    dailyRules<{ version: number; history: { version: number }[] }>('parameters', { ruleKey: id })
      .then((result) => {
        const numbers = Array.from(new Set([result.version, ...result.history.map((v) => v.version)])).sort(
          (a, b) => b - a,
        )
        if (live) set({ id, numbers })
      })
      .catch((e) => {
        if (live) set({ id, numbers: [], error: messageOf(e) })
      })
    return () => {
      live = false
    }
  }, [id, refresh, version])
  return id && state?.id === id ? state : undefined
}
