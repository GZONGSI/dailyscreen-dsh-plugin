import * as React from 'react'
import { query } from './hub-model.ts'
import { messageOf } from './error.ts'

export const pageSize = 24

// 客户端先在整份索引上排序、筛选。只有当前页需要走势和逐条判定详情。
export function useResultPage<T extends { securityId: string }>(cursor: string | undefined, rows: T[]) {
  const [data, setData] = React.useState<{
    cursor: string
    items: Map<string, T>
    error?: string
    failedIds?: string
  }>()
  const ids = rows.map((r) => r.securityId).join(',')
  const match = !!cursor && data?.cursor === cursor
  const missing = !!cursor && rows.some((s) => !match || !data.items.has(s.securityId))
  const error = match && data.failedIds === ids ? data.error : undefined
  React.useEffect(() => {
    if (!missing || !cursor || error) return
    let current = true
    query<{ items: T[] }>('page', { cursor, securityIds: ids.split(',') })
      .then(({ items }) => {
        if (current) setData({ cursor, items: new Map(items.map((s) => [s.securityId, s])) })
      })
      .catch((e) => {
        if (current) setData({ cursor, items: new Map(), error: messageOf(e), failedIds: ids })
      })
    return () => {
      current = false
    }
  }, [cursor, ids, missing, error])
  return {
    items: match ? rows.map((s) => data.items.get(s.securityId) ?? s) : rows,
    loading: missing && !error,
    error,
  }
}
