/**
 * 监控、提示依据与周期复盘的协议类型（工单 03）。
 *
 * Python Core 是业务事实真源；这里只描述同源 HTTP 路由与面板之间的 JSON 形状。
 * 规则参数按规则各自解释，`params` 保留原始键值；界面只展示已知字段并允许编辑。
 * @module contracts/monitoring
 */


/** 六条已选规则的身份；顺序即界面默认顺序。 */
export const MONITOR_RULE_KEYS = ['R1', 'R2', 'R3', 'R5', 'R6', 'R9'] as const
export type MonitorRuleKey = (typeof MONITOR_RULE_KEYS)[number]

/** 规则名称与关注的变化；界面与规则表共用。 */
export const MONITOR_RULE_LABELS: Record<MonitorRuleKey, { name: string; detail: string }> = {
  R1: { name: '入选后走得稳', detail: '曾搁置或暂不关注的入选股票，累计涨幅与期间回撤同时满足条件。' },
  R2: { name: '创近期新高或新低', detail: '日收盘价突破此前区间的高点或低点。' },
  R3: { name: '放量上涨或下跌', detail: '当日成交量相对前期均量放大，并达到同方向涨跌条件。' },
  R5: { name: '回撤后修复', detail: '阶段回撤后出现明确修复。' },
  R6: { name: '观察组普遍走强或转弱', detail: '按同一窗口统计组内方向、涨跌幅中位数与覆盖。' },
  R9: { name: '波动收窄后突破', detail: '布林带宽处于低位后突破上轨或下轨。' },
}

/** 规则版本化配置；`params`/`scope` 由 Core 校验。 */
export interface MonitorRule {
  ruleKey: MonitorRuleKey
  version: number
  enabled: boolean
  params: Record<string, unknown>
  scope: Record<string, unknown>
  updatedAt: string
}

/** 规则历史版本（只读展示）。 */
export interface MonitorRuleVersion {
  ruleKey: MonitorRuleKey
  version: number
  enabled: boolean
  params: Record<string, unknown>
  scope: Record<string, unknown>
  createdAt: string
  actorId: string
}

/** `GET /monitoring/rules`。 */
export interface MonitorRulesView {
  rules: Array<MonitorRule & { versions: MonitorRuleVersion[] }>
  nextStep: string
}

/** 一次评估在某个主体上的依据。 */
export interface MonitorEvidence {
  /** 这条命中结果的固定身份；复查留存时按它读回原版。 */
  resultId: string
  ruleKey: MonitorRuleKey
  ruleVersion: number
  evaluationId: string
  direction: 'up' | 'down' | null
  measurements: Record<string, unknown>
  thresholds: Record<string, unknown>
  coverage: Record<string, unknown>
  reasons: string[]
  dataStatus: 'evaluated' | 'insufficient' | 'unknown'
}

/** 一条合并后的提示（同股同日多条规则合并）。 */
export interface MonitorHit {
  targetDate: string
  subjectKind: 'security' | 'group'
  subjectId: string
  securityId: string | null
  groupId: string | null
  code: string | null
  exchange: string | null
  name: string
  direction: 'up' | 'down' | 'mixed'
  ruleKeys: MonitorRuleKey[]
  /**
   * 本次评估相对前一次同规则结果新增的原因/方向（工单 03 第二轮评审）。
   *
   * 没有前次结果时算新命中；方向变化或对外的 `reasons` 集合变化时包含该规则。
   * `isNew` 表示这条提示在当前证据下“需要再看”：从未浏览，或浏览后证据摘要
   * 发生变化（补数新增原因/方向）；与 `newRuleKeys` 一起用于呈现“新增”。
   * 旧 Core / 旧留存结果没有该字段时按“没有新增原因”展示。
   */
  newRuleKeys?: MonitorRuleKey[]
  viewedAt: string | null
  isNew: boolean
  evidence: MonitorEvidence[]
}

/** 某条规则当日评估的覆盖汇总。 */
export interface MonitorRuleTotals {
  ruleKey: MonitorRuleKey
  ruleVersion: number
  evaluated: number
  matched: number
  insufficient: number
  unknown: number
}

/** `GET /monitoring/hits`。 */
export interface MonitorHitsView {
  date: string | null
  dates: string[]
  hits: MonitorHit[]
  total: number
  offset: number
  limit: number
  totals: { subjects: number; rules: MonitorRuleTotals[] }
  /** 空列表原因：还没有任何评估、当日没有命中、或覆盖不足。 */
  emptyReason: 'no-evaluation' | 'no-hits' | 'insufficient-coverage' | null
  nextStep: string
}

/** 矩阵里的一个主体身份（证券或观察组）。 */
export interface MonitorGridSubject {
  subjectKind: 'security' | 'group'
  subjectId: string
  securityId: string | null
  groupId: string | null
  code: string | null
  exchange: string | null
  /** Core 已知的证券名或组名；读不到时为空串，界面回退到代码。 */
  name: string
}

/** 某条规则在评估日的逐项计数；不存在的规则表示当天没有发布。 */
export interface MonitorGridRuleTotals {
  ruleKey: MonitorRuleKey
  ruleVersion: number
  evaluated: number
  matched: number
  insufficient: number
  unknown: number
}

/**
 * 一个主体 × 一条规则的实际评估结果。
 *
 * 与提示行的 `evidence` 不同，这里包含未命中的已评估项、数据不足项与未知项，
 * 供矩阵区分「已评估未命中」和「没有这项评估」。R6 的成员明细分不随矩阵返回。
 */
export interface MonitorGridCell {
  subjectKind: 'security' | 'group'
  subjectId: string
  ruleKey: MonitorRuleKey
  ruleVersion: number
  matched: boolean
  direction: 'up' | 'down' | null
  dataStatus: MonitorEvidence['dataStatus']
  measurements: Record<string, unknown>
  thresholds: Record<string, unknown>
  coverage: Record<string, unknown>
  reasons: string[]
}

/** `GET /monitoring/grid`：按评估日读取逐主体逐规则的评估事实。 */
export interface MonitorGridView {
  date: string | null
  rules: MonitorGridRuleTotals[]
  subjects: MonitorGridSubject[]
  cells: MonitorGridCell[]
  nextStep: string
}

/** 个股/组在当日之外的最近一次同规则结果，用于说明方向变化。 */
export interface MonitorPreviousResult {
  ruleKey: MonitorRuleKey
  targetDate: string
  matched: boolean
  direction: 'up' | 'down' | null
  measurements: Record<string, unknown>
}

/** `GET /monitoring/hit`：一条提示的完整依据。 */
export interface MonitorHitDetail extends MonitorHit {
  market: {
    firstDate: string | null
    latestDate: string | null
    seriesVersion: number | null
    adjust: string
    adjustLabel: string
  }
  previous: MonitorPreviousResult[]
  reviewedBy: Array<{ reviewId: string; label: string; createdAt: string }>
  /**
   * 按固定 `evaluationIds` 读回时为 true（页面引用只读命中）；普通读取缺省。
   * 固定读回不改写当前评估结果，只把当时采用的原版依据取出来。
   */
  fixed?: boolean
  nextStep: string
}

/**
 * `monitoring.status` 里的进行中轮次投影。
 *
 * Core 只给跟踪运行所需的身份与日期（不含 `status`；`status` 仍留在 `lastRun`）。
 */
export interface MonitorRunProgress {
  runId: string
  trigger: string
  /** 旧 Core 投影可能带；新 Core 的 `running` 不带该字段。 */
  status?: string
  phase?: string | null
  targetDates: string[]
  startedAt: string
}

/** `GET /monitoring/status`。 */
export interface MonitorStatusView {
  latestTargetDate: string | null
  latestEvaluatedDate: string | null
  evaluatedDates: string[]
  rules: MonitorRule[]
  lastRun: {
    runId: string
    trigger: string
    status: string
    phase?: string
    targetDates: string[]
    ruleKeys?: string[]
    marketSignature?: string | null
    message: string | null
    startedAt: string
    finishedAt: string | null
    elapsedMs?: number | null
  } | null
  /**
   * 正在进行的评估轮次；`null`/缺省表示没有在跑。
   * 运行按钮按它和 `lastRun.runId` 轮询 `monitoring.run` 受理后的结果。
   */
  running?: MonitorRunProgress | null
  /** 已受理但还没开始的轮次数；旧 Core 没有该字段时按 0 处理。 */
  queued?: number
  /**
   * 最近几轮（含关闭时按失败收尾的受理）。`runId` 不只在内存队列里：
   * worker 关闭或进程中断后也能在这里找回自己的轮次。
   */
  recentRuns?: Array<
    MonitorRunProgress & { status: string; message: string | null; finishedAt: string | null }
  >
  pendingDates: string[]
  marketSignature: string | null
  checkedAt?: string
  nextStep: string
}

/**
 * `GET /monitoring/signal`：监控发布状态的轻量签名（工单 03 第二轮评审）。
 *
 * 工作台监控页签可见时按 `publishedSignature` 轮询：只有它变化才回读提示/规则，
 * 不再依赖 Market 行情签名推断“监控可能发布了”。Core 的签名覆盖已发布评估身份、
 * 产生发布轮次的结束时刻与规则版本：补数后重跑（只读回旧结果）不变化，发布新结果
 * 或调整规则才变化。
 */
export interface MonitorSignalView {
  /** 已发布结果的签名；补数、重跑或新规则版本发布后变化。 */
  publishedSignature: string
  latestEvaluatedDate: string | null
  latestRunFinishedAt: string | null
  /** 六条规则当前版本的组合数字标识（按 R1/R2/R3/R5/R6/R9 拼接；如全为 v1 → 111111）。 */
  rulesVersion: number
  checkedAt: string
}

/**
 * `GET /monitoring/dates?start=&end=`：指定起止范围内实际已评估的交易日。
 *
 * 复盘浏览按它逐日读取，不再用 `status.evaluatedDates`（最近 60 天）近似过滤；
 * 日期过多或服务器截断时 `truncated` 为 true，界面要求缩小范围。
 */
export interface MonitorDatesView {
  dates: string[]
  start: string
  end: string
  truncated: boolean
}

/** `monitoring.run` 里一条规则的结果。 */
export interface MonitorEvaluationSummary {
  ruleKey: MonitorRuleKey
  ruleVersion: number
  targetDate: string
  status: 'published' | 'reused' | 'insufficient'
  evaluationId: string
  subjects: number
  evaluable: number
  matched: number
  insufficient: number
  reason: string | null
}

/**
 * `monitoring.run` 的回执结果。
 *
 * 运行改为受理后执行：`status="accepted"` 只表示轮次已登记；之后按原 requestId
 * 读回执（结算时写入最终结果），或经 `monitoring.status` 跟踪到 `lastRun.runId`
 * 相同且 `running == null`，才算完成。没有到期交易日时仍可能直接返回
 * `up-to-date`（此时没有 `runId`）。
 */
export interface MonitorRunResult {
  requestId: string
  status: 'accepted' | 'evaluated' | 'up-to-date' | 'no-data' | 'partial'
  /** 已受理的后台运行；与 `status.lastRun.runId` 对照即可知道是否完成。 */
  runId?: string
  targetDates: string[]
  /** 同步完成的旧回执才带逐规则结果；受理回执没有。 */
  runs?: Array<{
    runId: string
    trigger: string
    status: string
    targetDates: string[]
    evaluations: MonitorEvaluationSummary[]
  }>
  nextStep?: string
  /** 无到期交易日等直接结论的说明。 */
  message?: string
}

/** `monitoring.rule.update` 的回执结果。 */
export interface MonitorRuleUpdateResult {
  requestId: string
  rule: MonitorRule
  before: Pick<MonitorRule, 'version' | 'enabled' | 'params' | 'scope'>
  nextStep: string
}

/** `monitoring.rule.update` 的输入：启停、参数、作用范围与读到的当前版本。 */
export interface MonitorRuleUpdateInput {
  ruleKey: MonitorRuleKey
  enabled?: boolean
  params?: Record<string, unknown>
  /** 规则作用范围；R6 用 `{ groupIds }`，空数组表示全部观察组。 */
  scope?: Record<string, unknown>
  expectedVersion: number
  note?: string
}

/** `monitoring.review.save` 的输入：按浏览时实际采用的结果 ID 固定本次复盘。 */
export interface MonitorReviewSaveInput {
  startDate: string
  endDate: string
  ruleKey?: MonitorRuleKey | null
  groupId?: string | null
  securityId?: string | null
  label?: string
  /** 浏览到的命中结果 ID（去重）；有值时 Core 只固定这些结果。 */
  resultIds?: string[]
}

/** 一次留存的周期复盘。 */
export interface MonitorReview {
  reviewId: string
  label: string
  startDate: string
  endDate: string
  filters: {
    ruleKey: MonitorRuleKey | null
    groupId: string | null
    securityId: string | null
  }
  createdAt: string
  actorId: string
  resultCount: number
  summary: {
    dates: string[]
    rules: Array<{
      ruleKey: MonitorRuleKey
      ruleVersion: number
      evaluable: number
      matched: number
      insufficient: number
    }>
  }
}

/** `GET /monitoring/reviews`。 */
export interface MonitorReviewsView {
  items: MonitorReview[]
  total: number
  offset: number
  limit: number
  nextStep: string
}

/** `GET /monitoring/review`：按留存的结果 ID 读回原版。 */
export interface MonitorReviewView {
  review: MonitorReview
  results: MonitorHit[]
  nextStep: string
}

/** `monitoring.review.save` 的回执结果。 */
export interface MonitorReviewSaveResult {
  requestId: string
  review: MonitorReview
  nextStep: string
}

/** `monitoring.hit.view` 的回执结果。 */
export interface MonitorHitViewResult {
  requestId: string
  targetDate: string
  subjectKind: 'security' | 'group'
  subjectId: string
  viewedAt: string
  /** 浏览当时保存的证据摘要；之后补数新增原因/方向时与当前摘要不同会再次标新。 */
  evidenceDigest?: string | null
  nextStep: string
}

/**
 * 规则默认参数与说明（界面编辑用）。
 *
 * `kind` 只描述编辑方式：数值、数值列表或文本列表；界面按它拆分输入，
 * 具体类型与合法性仍由 Core 校验。
 */
export interface MonitorRuleField {
  key: string
  label: string
  kind: 'number' | 'number-list' | 'text-list'
}

export const MONITOR_RULE_FIELDS: Record<MonitorRuleKey, MonitorRuleField[]> = {
  R1: [
    { key: 'window', label: '观察交易日数', kind: 'number' },
    { key: 'minReturnPct', label: '累计涨幅下限（%）', kind: 'number' },
    { key: 'maxDrawdownPct', label: '期间最大回撤上限（%）', kind: 'number' },
    // Core 的 states 是候选归类状态字符串数组，不是数值。
    { key: 'states', label: '纳入的归类状态', kind: 'text-list' },
  ],
  R2: [{ key: 'window', label: '此前区间交易日数', kind: 'number' }],
  R3: [
    { key: 'window', label: '前期均量交易日数', kind: 'number' },
    { key: 'volumeRatio', label: '放量倍数', kind: 'number' },
    { key: 'changePct', label: '同向涨跌（%）', kind: 'number' },
  ],
  R5: [
    { key: 'window', label: '观察交易日数', kind: 'number' },
    { key: 'drawdownPct', label: '阶段回撤（%）', kind: 'number' },
    { key: 'repairPct', label: '低点后修复（%）', kind: 'number' },
  ],
  R6: [
    { key: 'window', label: '组内比较交易日数', kind: 'number' },
    { key: 'upBreadthPct', label: '走强广度下限（%）', kind: 'number' },
    { key: 'downBreadthPct', label: '转弱广度上限（%）', kind: 'number' },
    { key: 'upMedianPct', label: '走强中位数下限（%）', kind: 'number' },
    { key: 'downMedianPct', label: '转弱中位数上限（%）', kind: 'number' },
    { key: 'minCoverage', label: '最少可评估成员', kind: 'number' },
  ],
  R9: [
    { key: 'window', label: '布林窗口交易日数', kind: 'number' },
    { key: 'lookback', label: '带宽低位回看交易日数', kind: 'number' },
    { key: 'bandwidthPct', label: '带宽低位阈值（%）', kind: 'number' },
  ],
}

/** 观察组在个股详情里的星标信息（组与关系合并展示）。 */
