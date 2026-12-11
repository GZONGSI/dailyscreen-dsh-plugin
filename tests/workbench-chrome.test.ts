/**
 * 顶栏页签文案：六个页签的中英文显示名、顺序与语言快照解析。
 *
 * 这些文案只用于顶栏及其可访问名称；页面标题、页签标识与导航目标沿用现有定义。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  TABS,
  TOPBAR_BREAKPOINTS,
  languageOf,
  navIsTight,
  pageTitle,
  tabLabel,
  tabVisibleLabel,
  topbarLabels,
  topbarLayout,
  topbarOrder,
} from '../src/client/workbench-chrome.ts'

test('顶栏页签：六个中文标签按约定顺序显示', () => {
  assert.deepEqual([...TABS], ['wencai', 'import', 'queue', 'observation', 'monitoring', 'data'])
  const labels = topbarLabels('zh')
  assert.deepEqual(TABS.map((tab) => labels[tab]), [
    '问财选股',
    '导入股票',
    '候选归类',
    '自选观察',
    '统计监控',
    '数据后台',
  ])
})

test('顶栏页签：六个英文标签按同一顺序显示', () => {
  const labels = topbarLabels('en')
  assert.deepEqual(TABS.map((tab) => labels[tab]), [
    'Wencai Screener',
    'Stock Import',
    'Candidate Review',
    'Watchlist',
    'Stats & Monitoring',
    'Data Operations',
  ])
  assert.equal(tabLabel('monitoring', 'en'), 'Stats & Monitoring')
})

test('页面标题沿用现有文案，不随顶栏语言变化', () => {
  assert.deepEqual(TABS.map(pageTitle), ['问财', '导入', '候选归类', '观察组', '监控', '数据中心'])
})

test('语言快照：识别中文、英文与回退', () => {
  assert.equal(languageOf({ active: 'zh', locales: [], revision: 1 }), 'zh')
  assert.equal(languageOf({ active: 'zh-CN' }), 'zh')
  assert.equal(languageOf({ active: 'en' }), 'en')
  assert.equal(languageOf({ active: 'ja' }), 'en', '非中文的已登记语言按英文显示')
  assert.equal(languageOf({ active: 3 }), 'zh', '语言缺失时沿用现有中文界面')
  assert.equal(languageOf({}), 'zh')
  assert.equal(languageOf(null), 'zh')
  assert.equal(languageOf(undefined), 'zh')
})

test('顶栏 DOM 顺序：宽屏品牌→页签→工具，窄栏工具在页签之前', () => {
  assert.deepEqual(topbarOrder(false), ['brand', 'nav', 'tools'], '宽屏视觉与键盘顺序一致')
  assert.deepEqual(topbarOrder(true), ['brand', 'tools', 'nav'], '窄栏第一行是品牌与工具，第二行是页签')
})

test('极窄栏页签：只显示首字，完整名称保留给可访问名与提示', () => {
  assert.deepEqual(
    TABS.map((tab) => tabVisibleLabel(tab, 'zh', true)),
    ['问', '导', '候', '自', '统', '数'],
    '六个中文页签收成首字',
  )
  assert.equal(tabVisibleLabel('wencai', 'zh', false), '问财选股', '宽屏仍显示完整名称')
  assert.equal(tabVisibleLabel('wencai', 'en', true), 'W', '英文取首字母，完整名称在 aria-label/title')
})

test('顶栏形态：装得下才把查找框留在行里，否则收成图标把宽度让给完整页签', () => {
  assert.deepEqual(topbarLayout(1160), { compact: false, inlineSearch: true }, '主区宽屏：一行、查找内联')
  assert.deepEqual(topbarLayout(1100), { compact: false, inlineSearch: false }, '查找先收成图标，页签仍在一行')
  assert.deepEqual(topbarLayout(863), { compact: true, inlineSearch: false }, '会话右栏：两行 + 图标查找')
  assert.deepEqual(topbarLayout(612), { compact: true, inlineSearch: false }, '更窄的右栏仍是两行')
  assert.deepEqual(topbarLayout(0), { compact: false, inlineSearch: true }, '首帧没量到宽度时按宽屏渲染')
})

test('顶栏断点：一行放不下时先收查找框，再不够才排两行', () => {
  assert.equal(topbarLayout(TOPBAR_BREAKPOINTS.inlineSearch).inlineSearch, true, '刚好到达内联断点时保留查找框')
  assert.equal(topbarLayout(TOPBAR_BREAKPOINTS.inlineSearch - 1).inlineSearch, false, '差 1 像素就收成图标')
  assert.equal(topbarLayout(TOPBAR_BREAKPOINTS.compact).compact, false, '正好达到紧凑断点时仍排一行')
  assert.equal(topbarLayout(TOPBAR_BREAKPOINTS.compact - 1).compact, true, '再窄就排两行')
  assert.ok(TOPBAR_BREAKPOINTS.compact < TOPBAR_BREAKPOINTS.inlineSearch, '先收查找框、再排两行')
  assert.ok(TOPBAR_BREAKPOINTS.tightNav < TOPBAR_BREAKPOINTS.compact, '收首字必须比排两行更晚出现')
  // 两行布局一定是图标查找：否则内联查找框会在页签已独占一行时又把它们挤窄。
  for (let width = 1; width <= 2400; width += 7) {
    const layout = topbarLayout(width)
    assert.equal(layout.compact && layout.inlineSearch, false, `${width} 像素时两行布局不应带内联查找框`)
  }
})

test('页签带：只有完整名称确实放不下时才收成首字', () => {
  assert.equal(navIsTight(440), true, '更窄的右栏里六个完整名称放不下')
  assert.equal(navIsTight(484), false, '544px 容器的页签带是 484px，六个完整名称刚好放得下（实测需要 468）')
  assert.equal(navIsTight(TOPBAR_BREAKPOINTS.tightNav - 1), true, '低于断点 1 像素就收成首字')
  assert.equal(navIsTight(TOPBAR_BREAKPOINTS.tightNav), false, '刚好到达断点时仍用完整名称')
  assert.equal(TOPBAR_BREAKPOINTS.tightNav, 475, '断点值比实测的 468px 略宽，留 7px 余量')
  assert.equal(navIsTight(0), false, '首帧没量到宽度时不收字')
  assert.equal(navIsTight(Number.NaN), false, '宽度异常时保持完整名称')
})
