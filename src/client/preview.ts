/**
 * 临时查看（临时详情）与显式业务游标的界面规则。
 *
 * 列表里打开详情只读取对象本身，不推进 Core 保存的浏览游标；只有明确点击
 * 「从这里继续归类」/「定位观察对象」才提交显式导航命令。集中放可纯函数化的
 * 文案与判定，组件只负责发请求和渲染，避免两处工作台各写一套规则。
 * @module client/preview
 */

export type PreviewKind = 'candidate' | 'observation'

export interface PreviewCopy {
  /** 详情卡上的说明：这次查看没有改变持久位置。 */
  note: string
  /** 显式保存业务游标的按钮文案。 */
  continueLabel: string
  /** 返回原列表的按钮文案（沿用各工作台既有文案）。 */
  backLabel: string
}

const COPY: Record<PreviewKind, PreviewCopy> = {
  candidate: {
    note: '临时查看 · 未改变队列位置',
    continueLabel: '从这里继续归类',
    backLabel: '返回列表',
  },
  observation: {
    note: '临时查看 · 未改变观察位置',
    continueLabel: '定位观察对象',
    backLabel: '返回观察列表',
  },
}

export function previewCopy(kind: PreviewKind): PreviewCopy {
  return COPY[kind]
}

/**
 * 候选列表里打开一只候选时的意图：目标就是队列当前位置时直接展示当前卡，
 * 其他候选只读加载为临时详情（不发 `candidate.view`）。
 */
export function openCandidateIntent(
  currentCandidateId: string | null,
  targetCandidateId: string,
): 'current' | 'preview' {
  return currentCandidateId !== null && currentCandidateId === targetCandidateId ? 'current' : 'preview'
}

/**
 * 观察列表行点击的意图：已定位的证券直接展示当前详情；同一条临时详情再次点击
 * 不重复加载；其他证券只读加载（不发 `observation.update`）。
 */
export function selectObservationIntent(
  currentSecurityId: string | null,
  previewSecurityId: string | null,
  targetSecurityId: string,
): 'current' | 'preview' | 'none' {
  if (currentSecurityId !== null && currentSecurityId === targetSecurityId) return 'current'
  if (previewSecurityId !== null && previewSecurityId === targetSecurityId) return 'none'
  return 'preview'
}

/**
 * 临时观察详情是否属于当前观察组：分组筛选按实际成员关系判断；
 * 「全部观察股票」下从列表打开的证券本来就在观察范围内。
 */
export function observationPreviewInFilter(
  groupId: string | null,
  groupIds: readonly string[],
): boolean {
  return groupId === null || groupIds.includes(groupId)
}

/** 临时候选是否仍在当前页的筛选结果里，只用于「不在当前筛选内」提示。 */
export function previewInQueue(
  rows: readonly { candidateId: string }[],
  candidateId: string,
): boolean {
  return rows.some((row) => row.candidateId === candidateId)
}
