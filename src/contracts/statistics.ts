/**
 * 业务统计的协议类型（工单 04）。
 *
 * Python Core 是统计真源；这里只描述同源 HTTP 路由与工作台之间的 JSON 形状。
 * 三类统计共用日期范围与日/周/月分桶；每条明细查询与汇总使用同一口径，
 * 图表、数字与点开的批次/证券/动作都能互相对回。
 * @module contracts/statistics
 */

/** 统计粒度：自然日、周一至周日、自然月。 */
export const STATS_GRANULARITIES = ['day', 'week', 'month'] as const
export type StatsGranularity = (typeof STATS_GRANULARITIES)[number]

/** 明细单页默认值与上限；与 Core 的 `DEFAULT_PAGE` / `MAX_PAGE` 一致。 */
export const STATS_ITEM_PAGE = 50
export const STATS_ITEM_PAGE_MAX = 200

/** 统计日期范围上限（起止日间隔）；与 Core 的 `MAX_RANGE_DAYS` 一致。 */
export const STATS_MAX_RANGE_DAYS = 400

/** 导入统计可点开明细的指标。 */
export const STATS_IMPORT_METRICS = [
  'batches',
  'selections',
  'securities',
  'first-selections',
  'repeat-selections',
  'multi-selections',
  'multi-source',
  'sources',
  'duplicates',
] as const
export type StatsImportMetric = (typeof STATS_IMPORT_METRICS)[number]

/** 归类动作名；`reopened` 表示跨日再次导入后重新入队，`cleared` 是主动清理出池。 */
export const STATS_CLASSIFICATION_ACTIONS = [
  'later',
  'dismissed',
  'reclassified',
  'observed',
  'skipped',
  'left_groups',
  'reopened',
  'cleared',
] as const
export type StatsClassificationAction = (typeof STATS_CLASSIFICATION_ACTIONS)[number]

/** `byAction` 里额外记录未识别的历史动作，避免总数与构成不一致。 */
export const STATS_CLASSIFICATION_ACTION_KEYS = [...STATS_CLASSIFICATION_ACTIONS, 'other'] as const
export type StatsClassificationActionKey = (typeof STATS_CLASSIFICATION_ACTION_KEYS)[number]

/** 期末状态分布采用的业务状态；`other` 兜住未知状态。 */
export const STATS_STATE_KEYS = [
  'pending',
  'later',
  'dismissed',
  'cleared',
  'observed',
  'skipped',
  'other',
] as const
export type StatsStateKey = (typeof STATS_STATE_KEYS)[number]

/** 状态中文名：汇总、饼图与明细共用；与 Spec Q13 的候选状态文案一致。 */
export const STATS_STATE_LABELS: Record<StatsStateKey, string> = {
  pending: '待决定',
  later: '稍后处理',
  dismissed: '暂不关注',
  cleared: '已清理',
  observed: '已观察',
  skipped: '跳过（旧）',
  other: '其他',
}

/** 归类动作中文名。 */
export const STATS_ACTION_LABELS: Record<StatsClassificationActionKey, string> = {
  later: '稍后处理',
  dismissed: '暂不关注',
  reclassified: '重新归类',
  observed: '加入观察',
  skipped: '跳过',
  left_groups: '移出观察组',
  reopened: '重新入队',
  cleared: '清理出池',
  other: '其他动作',
}

/** 观察组明细构成；`members` 是某一期末仍在观察范围的证券清单。 */
export const STATS_OBSERVATION_KINDS = ['joins', 'leaves', 'moved', 'members'] as const
export type StatsObservationKind = (typeof STATS_OBSERVATION_KINDS)[number]

/** 归类明细的读取方式；`backlog` 是「待归类 + 稍后处理」的期末清单。 */
export const STATS_CLASSIFICATION_KINDS = ['actions', 'states', 'backlog', 'securities', 'enqueued'] as const
export type StatsClassificationDetailKind = (typeof STATS_CLASSIFICATION_KINDS)[number]

/** 统计日期范围（含首尾）。 */
export interface StatsRange {
  start: string
  end: string
}

/** 一个统计桶；周/月被范围截断时 `partial` 为 true，起止日就是实际统计日。 */
export interface StatsPeriod {
  key: string
  label: string
  start: string
  end: string
  partial: boolean
  index: number
}

/** 数据覆盖说明：晚于覆盖起点的期末数字有依据，更早的缺口保留未知（null）。 */
export interface StatsCoverage {
  start: string | null
  end: string | null
  complete: boolean
  note: string
}

// --- 导入 ---

/** 单个分桶的导入活动量。 */
export interface StatsImportBucket {
  batches: number
  securities: number
  selections: number
  firstSelections: number
  repeatSelections: number
  sameDayMultiSource: number
  sources: number
  duplicateRows: number
}

/** 导入汇总；`multiSelections` 是区间内多日导入的证券数。 */
export interface StatsImportTotals extends StatsImportBucket {
  multiSelections: number
}

export interface StatsImportSeriesPoint extends StatsImportBucket {
  periodKey: string
}

export interface StatsImportView {
  totals: StatsImportTotals
  series: StatsImportSeriesPoint[]
  coverage: StatsCoverage
}

// --- 归类 ---

export type StatsActionCounts = Record<StatsClassificationActionKey, number>
export type StatsStateCounts = Record<StatsStateKey, number>

export interface StatsClassificationBucket {
  periodKey: string
  actions: number
  securities: number
  byAction: StatsActionCounts
  enqueued: number
  /** 该桶实际截止日的状态分布；早于覆盖起点时为 null（未知）。 */
  states: StatsStateCounts | null
  stateTotal: number | null
}

export interface StatsClassificationView {
  totals: {
    actions: number
    securities: number
    byAction: StatsActionCounts
    enqueued: number
    /** 范围结束日的状态分布；早于覆盖起点时为 null。 */
    states: StatsStateCounts | null
    stateTotal: number | null
  }
  series: StatsClassificationBucket[]
  coverage: StatsCoverage
}

// --- 观察组 ---

export interface StatsObservationGroupRow {
  groupId: string
  name: string
  /** 组已被删除；期末成员按删除前回放。 */
  deleted: boolean
  /** 范围跨过升级缺口时为 null（未知），不把不完整的加入/移出当成确定值。 */
  joins: number | null
  leaves: number | null
  net: number | null
  endMembers: number | null
}

export interface StatsObservationBucket {
  periodKey: string
  /** 早于覆盖起点或跨过升级缺口时可为 null（未知）。 */
  joins: number | null
  leaves: number | null
  net: number | null
  endMembers: number | null
  /** 全体观察组按证券去重的期末数量。 */
  endSecurities: number | null
  /** 该桶开始前一天的全体去重数量；用于对照净变化。 */
  startSecurities: number | null
  netSecurities: number | null
  /** 期末仍在观察范围、但所在组集合发生变化的证券数；未知时为 null。 */
  movedSecurities: number | null
  groups: StatsObservationGroupRow[]
}

export interface StatsObservationTotals {
  joins: number | null
  leaves: number | null
  net: number | null
  endMembers: number | null
  endSecurities: number | null
  startSecurities: number | null
  netSecurities: number | null
  movedSecurities: number | null
  groups: StatsObservationGroupRow[]
}

export interface StatsObservationView {
  totals: StatsObservationTotals
  series: StatsObservationBucket[]
  coverage: StatsCoverage
  /** 组数超过 Core 上限时按前 MAX_GROUPS 个列出。 */
  groupsTruncated: boolean
  /**
   * 日期范围较长、逐桶组行会超过协议帧预算时为 true：汇总仍带组行，
   * 但 `series[].groups` 为空，界面需提示缩小范围后再看逐期组占比。
   */
  groupsSeriesOmitted: boolean
}

/** `GET /stats/business` 的响应。 */
export interface BusinessStatsView {
  range: StatsRange
  granularity: StatsGranularity
  groupId: string | null
  periods: StatsPeriod[]
  generatedAt: string
  import: StatsImportView
  classification: StatsClassificationView
  observation: StatsObservationView
  nextStep: string
}

// --- 明细 ---

export type SecurityEvent = { day: string; at: string } & (
  | { kind: 'import'; id: string; name: string }
  | {
      kind: 'classification'
      id: number
      action: StatsClassificationActionKey
      before: StatsStateKey | null
      after: StatsStateKey | null
    }
  | { kind: 'observation'; id: number; event: 'join' | 'leave'; groupId: string; name: string; reason: string }
)

export type BusinessHistory = {
  securityId: string
  end: string
  total: number
  limit: number
  offset: number
  classificationFrom: string | null
  observationGap: string | null
  items: SecurityEvent[]
}

/** 批次明细：与导入汇总的「发布批次」数字对应。 */
export interface StatsImportBatchItem {
  kind: 'batch'
  batchId: string
  requestId: string
  importDate: string
  sourceName: string
  sourceKind: string
  declaredTotal: number | null
  parsedCount: number
  uniqueCount: number
  recognizedCount: number
  skippedCount: number
  newCount: number
  mergedCount: number
  reopenedCount: number
  duplicateRows: number
  completedAt: string | null
}

/** 一只证券在某个导入日的导入；同日的每个来源都可追溯。 */
export interface StatsImportSelectionItem {
  kind: 'selection'
  importDate: string
  securityId: string
  code: string
  name: string
  firstSelectedOn: string | null
  /** 该证券在查询范围内共有多少个导入日。 */
  selectionCount: number
  sourceCount: number
  sources: Array<{ batchId: string; sourceName: string }>
}

/** 一条来源证据行。 */
export interface StatsImportSourceItem {
  kind: 'source'
  importDate: string
  securityId: string
  code: string
  name: string
  batchId: string
  sourceName: string
}

/** 批次内重复行。 */
export interface StatsImportDuplicateItem {
  kind: 'duplicate'
  importDate: string
  batchId: string
  sourceName: string
  rowNo: number
  label: string
  rawCode: string
  code: string
  securityId: string | null
  name: string
  reason: string | null
}

/** 区间内有导入的证券（每只一行）；`multi-selections` 与「去重证券」共用。 */
export interface StatsImportSecurityItem {
  kind: 'security'
  securityId: string
  code: string
  name: string
  dates: string[]
  selectionCount: number
  firstSelectedOn: string | null
  sourceCount: number
}

export type StatsImportItem =
  | StatsImportBatchItem
  | StatsImportSelectionItem
  | StatsImportSourceItem
  | StatsImportDuplicateItem
  | StatsImportSecurityItem

/** `GET /stats/import/items`。 */
export interface StatsImportItemsView {
  metric: StatsImportMetric
  range: StatsRange
  items: StatsImportItem[]
  total: number
  offset: number
  limit: number
  nextStep: string
}

/** 一条归类动作明细。 */
export interface StatsClassificationActionItem {
  kind: 'action'
  candidateId: string
  securityId: string
  code: string
  name: string
  action: StatsClassificationActionKey
  fromState: string | null
  toState: string
  actedAt: string
  actorId: string
}

/** 期末状态清单的一行。 */
export interface StatsClassificationStateItem {
  kind: 'state'
  candidateId: string
  securityId: string
  code: string
  name: string
  state: StatsStateKey
  rawState: string
  since: string
  queueOrder: number
}

/** 期间有成功动作的证券（每只一行）；与「涉及证券」数字同口径。 */
export interface StatsClassificationSecurityItem {
  kind: 'security'
  candidateId: string
  securityId: string
  code: string
  name: string
  actions: number
  lastAction: StatsClassificationActionKey
  lastActedAt: string
  state: string
}

/** 期间首次入队的候选（每只一行）。 */
export interface StatsClassificationEnqueuedItem {
  kind: 'enqueued'
  candidateId: string
  securityId: string
  code: string
  name: string
  firstSeen: string
  state: StatsStateKey | null
  queueOrder: number
}

export type StatsClassificationItem =
  | StatsClassificationActionItem
  | StatsClassificationStateItem
  | StatsClassificationSecurityItem
  | StatsClassificationEnqueuedItem

/** `GET /stats/classification/items`。 */
export interface StatsClassificationItemsView {
  kind: StatsClassificationDetailKind
  range: StatsRange
  action: string | null
  state: string | null
  stateAt: string
  items: StatsClassificationItem[]
  total: number
  offset: number
  limit: number
  nextStep: string
}

/** 一条观察关系加入/移出明细。 */
export interface StatsObservationEventItem {
  kind: 'event'
  event: 'join' | 'leave'
  groupId: string
  groupName: string
  groupDeleted: boolean
  securityId: string
  code: string
  name: string
  reason: string
  actedAt: string
  actorId: string
}

/** 一只在组间移动的证券。 */
export interface StatsObservationMovedItem {
  kind: 'moved'
  securityId: string
  code: string
  name: string
  fromGroups: Array<{ groupId: string; name: string }>
  toGroups: Array<{ groupId: string; name: string }>
  changedAt: string
}

/** 某一期末仍在观察范围的证券；与汇总的 `endSecurities` 同口径。 */
export interface StatsObservationMemberItem {
  kind: 'member'
  securityId: string
  code: string
  name: string
  groups: Array<{ groupId: string; name: string; deleted: boolean }>
  /** 当前仍在的组里最早的加入时刻；旧关系起点未知时为 null。 */
  joinedAt: string | null
}

export type StatsObservationItem =
  | StatsObservationEventItem
  | StatsObservationMovedItem
  | StatsObservationMemberItem

/** `GET /stats/observation/items`。 */
export interface StatsObservationItemsView {
  kind: StatsObservationKind
  range: StatsRange
  groupId: string | null
  /** 期末成员清单的回放时点；其它明细等于范围结束日。 */
  stateAt: string
  items: StatsObservationItem[]
  /** 历史覆盖不足时为 null；没有事件或成员时为 0。 */
  total: number | null
  offset: number
  limit: number
  nextStep: string
}
