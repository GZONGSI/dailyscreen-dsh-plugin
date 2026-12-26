import type { ChartPages } from './chart-pages.ts'
import type { MarketRun } from '../contracts/api.ts'

export type MarketWatchVerdict = 'initial' | 'unchanged' | 'changed'

/**
 * 行情轮询的已核对签名，跨页面 effect 重建保存在工作台组件上。
 *
 * 只有同一 ChartPages 实例的后续签名才可比较：切页签会重建轮询 effect，但缓存
 * 仍然保留，必须继续识别离页期间完成的发布；手动刷新/Core 更换会重建 ChartPages，
 * 新实例的首份签名只作基线。不要在 effect 内重新创建本对象，否则首份读数会被
 * 当成“已看过”，离页期间的外部修订可能永远漏掉缓存失效。
 */
export class MarketWatch {
  private priorityRun?: string

  publishPriority(pages: ChartPages, run: Pick<MarketRun, 'runId' | 'priorityPublished'> | null): void {
    if (!run?.priorityPublished || this.priorityRun === run.runId) return
    this.priorityRun = run.runId
    pages.publish(run.priorityPublished === true ? undefined : new Set(run.priorityPublished))
  }

  private owner: ChartPages | null = null
  private signature: string | null = null

  observe(owner: ChartPages, signature: string): MarketWatchVerdict {
    if (this.owner !== owner) {
      this.owner = owner
      this.signature = signature
      return 'initial'
    }
    if (this.signature === signature) return 'unchanged'
    this.signature = signature
    return 'changed'
  }
}
