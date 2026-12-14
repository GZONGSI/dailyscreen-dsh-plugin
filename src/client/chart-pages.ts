import type { ChartAdjustment, MarketPeriod, MarketSeriesView } from '../contracts/api.ts'

export const PAGE = 400
type Read = (id: string, period: MarketPeriod, limit: number, before: undefined, adjust: ChartAdjustment) => Promise<MarketSeriesView>

/** 只在一个工作台的当前行情代次内复用首屏。历史分页仍按版本逐页核对。 */
export class ChartPages {
  private readonly read: Read
  private readonly recent = new Map<string, MarketSeriesView>()
  private readonly pending = new Map<string, Promise<MarketSeriesView>>()
  private plan = 0
  private background: Promise<unknown> | undefined

  constructor(read: Read) { this.read = read }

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
      if (this.pending.get(key) === task && view.available && view.bars.length &&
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
    const plan = ++this.plan
    if (this.background) await this.background
    for (const id of ids.slice(0, 2)) {
      if (plan !== this.plan || this.pending.size) return
      this.background = load(id).catch(() => undefined)
      await this.background
      this.background = undefined
    }
  }
}
