import * as React from 'react'
import type { TrackSource } from './tracking-model.ts'

export const TrackingLink = React.createContext<((source: TrackSource) => void) | null>(null)
