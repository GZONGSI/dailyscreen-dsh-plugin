import type { ObservationGroup, ObservationGroupsResponse } from '../contracts/api.ts'

/** 每个工作台独立保存完整组列表。已打开的选组框保留用户看到的版本。 */
export class ObservationGroupCache {
  groups: ObservationGroup[] | null = null
  private pending: Promise<ObservationGroup[]> | null = null
  private readonly fetchGroups: () => Promise<ObservationGroupsResponse>

  constructor(fetchGroups: () => Promise<ObservationGroupsResponse>) {
    this.fetchGroups = fetchGroups
  }

  refresh(): Promise<ObservationGroup[]> {
    if (this.pending) return this.pending
    const task: Promise<ObservationGroup[]> = this.fetchGroups().then(({ groups }) => {
      if (this.pending !== task) return this.groups ?? this.refresh()
      this.groups = groups
      return groups
    }).finally(() => {
      if (this.pending === task) this.pending = null
    })
    this.pending = task
    return task
  }

  warm(): void {
    void this.refresh().catch(() => { /* 保留可用快照，首次读取失败时弹窗可重试。 */ })
  }

  invalidate(): void {
    this.pending = null
    this.groups = null
  }

  /** 加入/保留的回执已包含最新组版本和人数。不能把单股星标、理由带给其他股票。 */
  observe(updated: ObservationGroup[]): void {
    const groups = this.groups
    if (!groups || updated.some(group => !groups.some(item => item.groupId === group.groupId))) {
      this.invalidate()
      this.warm()
      return
    }
    this.pending = null
    this.groups = groups.map(group => {
      const next = updated.find(item => item.groupId === group.groupId)
      if (!next || next.revision <= group.revision) return group
      return { ...group, name: next.name, revision: next.revision, memberCount: next.memberCount }
    })
  }
}
