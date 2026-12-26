import * as React from 'react'
import { DeliverToSessionButton } from './collaboration.tsx'
import type { InvestmentFilter } from '../contracts/collaboration.ts'

export function HubReference({ label, object }: { label: string; object: InvestmentFilter }) {
  return (
    <DeliverToSessionButton
      source="investment"
      label="引用到会话"
      scope={{ kind: 'investment', label, securities: [], filters: { investment: object } }}
    />
  )
}
