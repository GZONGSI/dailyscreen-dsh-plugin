/**
 * 顶栏页签文案：六个页签的中英文显示名、顺序与语言快照解析。
 *
 * 这些文案只用于顶栏及其可访问名称；页面标题、页签标识与导航目标沿用现有定义。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  TABS,
  languageOf,
  pageTitle,
  tabLabel,
  topbarLabels,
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
