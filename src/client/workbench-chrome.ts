/**
 * 工作台顶栏的页签顺序、页签标识与中英文显示名，顶栏按容器宽度的形态断点，
 * 以及宿主语言快照的解析。
 *
 * 页签标识（`TABS`）与页面标题保持现有定义，导航目标不变；只有顶栏页签文案随
 * 宿主语言切换，主区与会话右栏共用同一组文案和顺序（见 Spec 的顶栏页签显示名）。
 * 顶栏排成一行还是两行、查找框是否内联，由 `topbarLayout()` 按工作台自身宽度决定。
 *
 * @module client/workbench-chrome
 */

/** 工作台页签标识，顺序即顶栏与页面挂载顺序。 */
export const TABS = ['wencai', 'import', 'queue', 'observation', 'monitoring', 'data'] as const

/** 工作台页签。 */
export type Tab = typeof TABS[number]

/** 顶栏文案使用的语言：只区分中文与英文，其它语言回退英文。 */
export type WorkbenchLanguage = 'zh' | 'en'

const PAGE_TITLES: Record<Tab, string> = {
  wencai: '问财',
  import: '导入',
  queue: '候选归类',
  observation: '观察组',
  monitoring: '监控',
  data: '数据中心',
}

const TOPBAR_LABELS: Record<WorkbenchLanguage, Record<Tab, string>> = {
  zh: {
    wencai: '问财选股',
    import: '导入股票',
    queue: '候选归类',
    observation: '自选观察',
    monitoring: '投研中枢',
    data: '数据后台',
  },
  en: {
    wencai: 'Wencai Screener',
    import: 'Stock Import',
    queue: 'Candidate Review',
    observation: 'Watchlist',
    monitoring: 'Investment Hub',
    data: 'Data Operations',
  },
}

/** 页面标题（无障碍标题与路由名称）沿用现有文案，不随顶栏语言切换。 */
export function pageTitle(tab: Tab): string {
  return PAGE_TITLES[tab]
}

/** 顶栏页签显示名：按当前语言返回六个页签的文案。 */
export function topbarLabels(language: WorkbenchLanguage): Record<Tab, string> {
  return TOPBAR_LABELS[language]
}

/** 单个顶栏页签显示名。 */
export function tabLabel(tab: Tab, language: WorkbenchLanguage): string {
  return TOPBAR_LABELS[language][tab]
}

/**
 * 顶栏断点按工作台自身宽度计算，页签带的图文切换另按实际剩余宽度判断。
 * - ≥ 1140：一行，查找框内联，页签 14px。
 * - 700–1140：一行但收成窄栏形态——页签 13px、品牌只留图标、查找收成图标 + 浮层。
 * - < 700：排两行，整整一行让给六个页签。
 */
export const TOPBAR_BREAKPOINTS = {
  /** 低于此宽度顶栏排成两行：品牌与工具一行，六个页签独占一行。 */
  stacked: 700,
  /** 低于此宽度顶部收成窄栏形态：页签 13px、品牌只留图标、查找收成图标 + 浮层。 */
  inlineSearch: 1140,
} as const

/** 顶栏形态：是否窄栏形态、是否两行、查找框是否留在顶栏里。 */
export interface TopbarLayout {
  /** 窄栏形态：页签 13px、品牌只留图标、查找收成图标。 */
  narrow: boolean
  /** 两行布局：品牌与工具一行在上，页签独占一行在下；为 false 时三段排一行。 */
  stacked: boolean
}

/**
 * 按容器宽度决定顶栏形态。
 *
 * 优先保住六个完整页签：宽度不够时先收紧字号与查找框，再不够才排成两行；
 * 图标和文字放不下时再单独收起文字。
 * 宽度未知（首帧尚未量到）时按宽屏渲染，量到后再收紧。
 * @param width - 工作台内容宽度。
 */
export function topbarLayout(width: number): TopbarLayout {
  if (!Number.isFinite(width) || width <= 0) return { narrow: false, stacked: false }
  return {
    narrow: width < TOPBAR_BREAKPOINTS.inlineSearch,
    stacked: width < TOPBAR_BREAKPOINTS.stacked,
  }
}

/** 用完整标签的实际宽度判断，隐藏文字后依然能测量，不随当前选中项或进度改变。 */
export function navLayout(width: number, labels: number, narrow: boolean) {
  const iconsAndText = labels + TABS.length * (18 + 4)
  const minimum = iconsAndText + TABS.length * 8 + (TABS.length - 1) * 4
  if (width < minimum) return { mode: 'icons', gap: Math.max(4, Math.min(16, Math.floor((width - 6 * 36) / 5))) }
  // 常规按钮每侧留 8px，宽栏再给数据后台的百分比预留 40px。
  const available = width - iconsAndText - TABS.length * 16 - (narrow ? 0 : 40)
  if (available < 0) return { mode: 'compact', gap: 4 }
  return { mode: 'full', gap: Math.min(narrow ? 16 : 24, Math.floor(available / (TABS.length - 1))) }
}

/** 顶栏三段：身份、页签、工具。 */
export type TopbarSegment = 'brand' | 'nav' | 'tools'

/**
 * 顶栏三段的 DOM 顺序：宽屏从左到右，窄栏先工具行再页签行。
 *
 * 键盘顺序跟随 DOM，因此窄栏必须让工具排在页签之前，才能与看到的第一行
 * （品牌 + 工具）和第二行（页签）一致。
 * @param compact - 容器宽度是否低于紧凑断点。
 */
export function topbarOrder(compact: boolean): TopbarSegment[] {
  return compact ? ['brand', 'tools', 'nav'] : ['brand', 'nav', 'tools']
}

/**
 * 从宿主 `locale` 服务的语言快照解析两种界面语言。
 *
 * 没有语言服务、读取失败或宿主语言缺失时沿用现有中文界面；已登记的非中文语言
 * （例如 `en` 或语言包 id）一律按英文显示，保证六个页签始终只有一种语言。
 * @param snapshot - `locale.getLocale()` 的返回值或任意快照。
 * @returns 顶栏文案语言。
 */
export function languageOf(snapshot: unknown): WorkbenchLanguage {
  if (typeof snapshot !== 'object' || snapshot === null) return 'zh'
  const active = (snapshot as { active?: unknown }).active
  if (typeof active !== 'string' || active.trim() === '') return 'zh'
  return active.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en'
}
