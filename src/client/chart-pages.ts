import type { ChartAdjustment, MarketPeriod, MarketSeriesView } from '../contracts/api.ts'

export const PAGE = 400
type Read = (id: string, period: MarketPeriod, limit: number, before: undefined, adjust: ChartAdjustment) => Promise<MarketSeriesView>

/** 只在一个工作台的当前行情代次内复用首屏。历史分页仍按版本逐页核对。 */
export class ChartPages {
  private readonly read: Read
  private readonly recent = new Map<string, MarketSeriesView>()
  private readonly pending = new Map<string, Promise<MarketSeriesView>>()
  private plan = 0
  private readonly listeners = new Set<(ids?: ReadonlySet<string>) => void>()
  private readonly slot: { background?: Promise<unknown> }
  readonly prefetch: boolean

  constructor(read: Read, slot: { background?: Promise<unknown> } = {}, prefetch = true) {
    this.read = read
    this.slot = slot
    this.prefetch = prefetch
  }

  clear(): void {
    this.cancel()
    this.pending.clear()
    this.recent.clear()
  }

  onPublish(listener: (ids?: ReadonlySet<string>) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  publish(ids?: ReadonlySet<string>): void {
    if (ids) {
      for (const id of ids) this.invalidate(id)
    } else this.clear()
    for (const listener of this.listeners) listener(ids)
  }

  invalidate(id: string): void {
    this.cancel()
    for (const map of [this.recent, this.pending]) {
      for (const key of map.keys()) if (key.startsWith(id + ':')) map.delete(key)
    }
  }

  take(id: string, period: MarketPeriod, adjust: ChartAdjustment): MarketSeriesView | undefined {
    const key = [id, period, adjust].join(':')
    const cached = this.recent.get(key)
    if (cached) {
      this.recent.delete(key)
      this.recent.set(key, cached)
    }
    return cached
  }

  get(id: string, period: MarketPeriod, adjust: ChartAdjustment): Promise<MarketSeriesView> {
    const cached = this.take(id, period, adjust)
    if (cached) return Promise.resolve(cached)
    const key = [id, period, adjust].join(':')
    const reading = this.pending.get(key)
    if (reading) return reading
    const task = this.read(id, period, PAGE, undefined, adjust).then(view => {
      if (this.pending.get(key) === task && view.available && view.bars.length > 0 && view.bars.length <= PAGE &&
          view.securityId === id && view.period === period && view.adjust === adjust) {
        this.recent.set(key, view)
        if (this.recent.size > 8) this.recent.delete(this.recent.keys().next().value!)
      }
      return view
    }).finally(() => {
      if (this.pending.get(key) === task) this.pending.delete(key)
    })
    this.pending.set(key, task)
    return task
  }

  cancel(): void { this.plan++ }

  async warm(ids: readonly string[], load: (id: string) => Promise<MarketSeriesView>): Promise<void> {
    if (!this.prefetch) return
    const plan = ++this.plan
    if (this.slot.background) await this.slot.background
    for (const id of ids.slice(0, 2)) {
      if (plan !== this.plan || this.pending.size) return
      const task = load(id).catch(() => undefined)
      this.slot.background = task
      await task
      if (this.slot.background === task) delete this.slot.background
    }
  }
}
