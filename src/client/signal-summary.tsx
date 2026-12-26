import * as React from 'react'
import { preferenceKey, writePreference } from './preferences.ts'

export type AlertItem = {
  id:string; name:string; date:string; star:boolean
  hits:{publication:string; rule:string}[]
}

const seenKey = preferenceKey('signal-read')
function readSeen():string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(seenKey) ?? '[]')
    return Array.isArray(ids) ? ids : []
  } catch { return [] }
}

export function unreadSignals(items:AlertItem[]) {
  const seen = new Set(readSeen())
  return items.filter(item => item.hits.some(hit=>!seen.has(hit.publication)))
}

export function SignalSummary({items,onRead,onOpen}:{
  items:AlertItem[]; onRead:()=>void; onOpen?:(id:string)=>void
}) {
  const [error,setError] = React.useState(false)
  if (!items.length) return null
  function markRead() {
    try {
      const ids = [...readSeen(), ...items.flatMap(item=>item.hits.map(hit=>hit.publication))]
      writePreference(seenKey,JSON.stringify([...new Set(ids)].slice(-512)))
      onRead()
    } catch { setError(true) }
  }
  return <details className="ds-signal-summary">
    <summary>{items[0]!.date} · {items.length} 条新信号</summary>
    <button type="button" onClick={markRead}>全部标为已读</button>
    {error && <p role="alert">无法保存已读状态，请重试。</p>}
    <div>{items.map(item=><button type="button" key={item.id+item.hits[0]!.publication}
      onClick={()=>onOpen?.(item.id)}>
      <strong>{item.star?'★ ':''}{item.name} {item.id}</strong>
      <span>{item.hits.map(hit=>hit.rule).join('、')}</span>
    </button>)}</div>
  </details>
}
