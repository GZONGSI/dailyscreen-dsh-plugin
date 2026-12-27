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
  navLayout,
  pageTitle,
  tabLabel,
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
    '投研中枢',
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
    'Investment Hub',
    'Data Operations',
  ])
  assert.equal(tabLabel('monitoring', 'en'), 'Investment Hub')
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

test('顶栏形态：先收紧字号与查找框，再不够才排两行', () => {
  assert.deepEqual(topbarLayout(1160), { narrow: false, stacked: false }, '主区宽屏：一行、查找内联、页签 14px')
  assert.deepEqual(topbarLayout(1100), { narrow: true, stacked: false }, '查找收成图标，页签仍是一行')
  assert.deepEqual(topbarLayout(800), { narrow: true, stacked: false }, '会话右栏 800px：一行，不再排两行')
  assert.deepEqual(topbarLayout(612), { narrow: true, stacked: true }, '更窄的右栏才排两行')
  assert.deepEqual(topbarLayout(0), { narrow: false, stacked: false }, '首帧没量到宽度时按宽屏渲染')
})

test('顶栏断点：一行先收紧，只有确实放不下才排两行', () => {
  assert.equal(topbarLayout(TOPBAR_BREAKPOINTS.inlineSearch).narrow, false, '刚好到达内联断点时是宽栏形态')
  assert.equal(topbarLayout(TOPBAR_BREAKPOINTS.inlineSearch - 1).narrow, true, '差 1 像素就收成窄栏形态')
  assert.equal(topbarLayout(TOPBAR_BREAKPOINTS.stacked).stacked, false, '正好达到两行断点时仍排一行')
  assert.equal(topbarLayout(TOPBAR_BREAKPOINTS.stacked - 1).stacked, true, '再窄就排两行')
  assert.ok(TOPBAR_BREAKPOINTS.stacked < TOPBAR_BREAKPOINTS.inlineSearch, '先收紧窄栏形态、再排两行')
  // 两行布局一定同时是窄栏形态：否则 14px 页签 + 内联查找框会重新挤压页签。
  for (let width = 1; width <= 2400; width += 7) {
    const layout = topbarLayout(width)
    assert.equal(layout.stacked && !layout.narrow, false, `${width} 像素时两行布局必须同时是窄栏形态`)
  }
})

test('六个模块共用图文断点，完整名称放不下时只显示图标', () => {
  const chinese = 6 * 4 * 13
  const minimum = chinese + 6 * (18 + 4 + 8) + 5 * 4
  assert.equal(navLayout(380, chinese, true).mode, 'icons')
  assert.equal(navLayout(minimum - 1, chinese, true).mode, 'icons')
  assert.equal(navLayout(minimum, chinese, true).mode, 'compact')
  assert.equal(navLayout(620, chinese, false).mode, 'full')
  assert.equal(navLayout(620, 540, false).mode, 'icons', '实际文案较长时自动切换')
  assert.equal(navLayout(940, 540, false).mode, 'full')
  for (let width = 240; width <= 1100; width++) {
    const { mode, gap } = navLayout(width, chinese, false)
    const tabs = mode === 'icons' ? 6 * 36 : chinese + 6 * (22 + (mode === 'compact' ? 8 : 16))
    const progress = mode === 'full' ? 40 : 0
    assert.ok(tabs + 5 * gap + progress <= width, '图标、文字和进度在 ' + width + 'px 内放得下')
  }
})
