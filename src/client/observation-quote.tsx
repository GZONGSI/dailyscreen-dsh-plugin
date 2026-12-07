import * as React from 'react'

import type { ObservationClosingQuote } from '../contracts/api.ts'

export function percent(value: number | null | undefined): string {
  if (value == null) return '—'
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`
}

export function tone(value: number | null | undefined): 'rise' | 'fall' | undefined {
  return value == null || value === 0 ? undefined : value > 0 ? 'rise' : 'fall'
}

export function price(value: number | null | undefined): string {
  return value == null ? '—' : value.toFixed(2)
}

export function ObservationClosingSummary({ quote }: {
  quote?: Partial<ObservationClosingQuote> | null
}): React.ReactElement {
  const tradeDate = quote?.quoteTradeDate
  const changeTone = tone(quote?.changePct)
  return (
    <dl className="ds-observation-closing" aria-label="最新收盘行情">
      <div>
        <dt>收盘价</dt>
        <dd className="ds-observation-closing-price" data-tone={changeTone}>{price(quote?.close)}</dd>
      </div>
      <div>
        <dt>涨跌幅</dt>
        <dd className="ds-observation-closing-change" data-tone={changeTone}>{percent(quote?.changePct)}</dd>
      </div>
      <div>
        <dt>交易日</dt>
        <dd>{tradeDate ? <time dateTime={tradeDate}>{tradeDate}</time> : '—'}</dd>
      </div>
    </dl>
  )
}
