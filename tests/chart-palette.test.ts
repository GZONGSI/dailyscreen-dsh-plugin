/**
 * 图表配色缓存：初始化解析一次，普通重绘复用，主题切换重新解析，实例之间互不共享。
 *
 * 用假 DOM 提供主题计算样式；真实浏览器的亮暗切换、隐藏恢复、重建与像素核对
 * 由隔离宿主验收脚本补充。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { chartColors, createChartPaletteCache } from '../src/client/chart-palette.ts'

type Theme = 'light' | 'dark'

type ProbeStyle = {
  color?: string
  position?: string
  width?: string
  height?: string
  visibility?: string
  pointerEvents?: string
}

type FakeElement = HTMLElement

const scope = globalThis as unknown as Record<string, unknown>

function paletteFor(theme: Theme): Record<string, string> {
  return theme === 'dark'
    ? { '--ds-rise': 'rgb(248, 113, 113)', '--ds-fall': 'rgb(52, 211, 153)' }
    : { '--ds-rise': 'rgb(191, 32, 32)', '--ds-fall': 'rgb(4, 120, 87)' }
}

interface DomFixture {
  theme: Theme
  vars: Record<string, string> | null
  parent: FakeElement
  parentReads: number
  rootReads: number
  probeReads: number
  otherReads: number
  restore(): void
}

/** 最小 DOM：父元素承载背景/文字/边框，图表元素作为 resolveThemeColors 的探针挂载点。 */
function installDom(initialTheme: Theme): DomFixture {
  const fixture: DomFixture = {
    theme: initialTheme,
    vars: null,
    parent: null as unknown as FakeElement,
    parentReads: 0,
    rootReads: 0,
    probeReads: 0,
    otherReads: 0,
    restore() {},
  }
  const parent = {
    style: {},
    setAttribute() {},
    appendChild() {},
    remove() {},
  } as unknown as FakeElement
  const root = {
    parentElement: parent,
    style: {},
    setAttribute() {},
    appendChild() {},
    remove() {},
  } as unknown as FakeElement
  fixture.parent = root
  const styleSnapshot = (el: FakeElement) => ({
    backgroundColor: fixture.theme === 'dark' ? 'rgb(24, 36, 56)' : 'rgb(255, 255, 255)',
    color: fixture.theme === 'dark' ? 'rgb(226, 232, 240)' : 'rgb(15, 23, 42)',
    borderTopColor: fixture.theme === 'dark' ? 'rgb(51, 65, 85)' : 'rgb(226, 232, 240)',
    getPropertyValue(name: string): string {
      const vars = fixture.vars ?? paletteFor(fixture.theme)
      return vars[name] ?? ''
    },
  })
  const originalDocument = scope.document
  const originalGetComputedStyle = scope.getComputedStyle
  const isProbe = (el: FakeElement): boolean =>
    typeof el.style.color === 'string' && el.style.color.startsWith('var(--ds-')
  scope.document = {
    createElement: (): FakeElement => ({
      style: {},
      setAttribute() {},
      appendChild() {},
      remove() {},
    }) as unknown as FakeElement,
  }
  scope.getComputedStyle = (el: FakeElement) => {
    if (isProbe(el)) {
      fixture.probeReads += 1
      const name = /var\((--[\w-]+)\)/.exec(el.style.color ?? '')?.[1] ?? ''
      const vars = fixture.vars ?? paletteFor(fixture.theme)
      return { color: vars[name] ?? '' }
    }
    if (el === parent) {
      fixture.parentReads += 1
      return styleSnapshot(el)
    }
    if (el === root) {
      fixture.rootReads += 1
      return styleSnapshot(el)
    }
    fixture.otherReads += 1
    return styleSnapshot(el)
  }
  fixture.restore = () => {
    scope.document = originalDocument
    scope.getComputedStyle = originalGetComputedStyle
  }
  return fixture
}

function withDom(theme: Theme, body: (fixture: DomFixture) => void): void {
  const fixture = installDom(theme)
  try {
    body(fixture)
  } finally {
    fixture.restore()
  }
}

test('配色从主题计算样式解析，亮暗切换后读到新值', () => {
  withDom('light', (fixture) => {
    const light = chartColors(fixture.parent)
    assert.deepEqual(light, {
      background: 'rgb(255, 255, 255)',
      text: 'rgb(15, 23, 42)',
      grid: 'rgb(226, 232, 240)',
      border: 'rgb(226, 232, 240)',
      rise: 'rgb(191, 32, 32)',
      fall: 'rgb(4, 120, 87)',
      blue: '#2864db', gold: '#af700b', 'rule-line': '#8054d3', 'subject-bar': '#187db6',
    })
    fixture.theme = 'dark'
    const dark = chartColors(fixture.parent)
    assert.equal(dark.background, 'rgb(24, 36, 56)')
    assert.equal(dark.text, 'rgb(226, 232, 240)')
    assert.equal(dark.grid, 'rgb(51, 65, 85)')
    assert.equal(dark.rise, 'rgb(248, 113, 113)')
    assert.equal(dark.fall, 'rgb(52, 211, 153)')
  })
})

test('主题变量缺失时退回亮色 token 兜底', () => {
  withDom('light', (fixture) => {
    fixture.vars = {}
    const fallback = chartColors(fixture.parent)
    assert.equal(fallback.rise, '#bf2020')
    assert.equal(fallback.fall, '#047857')
    assert.equal(fallback.background, 'rgb(255, 255, 255)')
  })
})

test('缓存：首次读取解析一次，重复读取复用同一份，refresh 重解析，clear 后重新解析', () => {
  withDom('light', (fixture) => {
    const cache = createChartPaletteCache()
    const first = cache.get(fixture.parent)
    assert.equal(fixture.parentReads, 1)
    assert.equal(fixture.rootReads, 1, '同批变量只读取一次根样式')
    assert.equal(cache.get(fixture.parent), first, '重复读取复用同一对象，不重新解析')
    assert.equal(fixture.parentReads, 1)

    fixture.theme = 'dark'
    assert.equal(cache.get(fixture.parent).background, 'rgb(255, 255, 255)', '主题变化要显式 refresh')
    const refreshed = cache.refresh(fixture.parent)
    assert.equal(fixture.parentReads, 2)
    assert.equal(refreshed.background, 'rgb(24, 36, 56)')
    assert.equal(refreshed.rise, 'rgb(248, 113, 113)')
    assert.equal(cache.get(fixture.parent), refreshed)
    assert.equal(fixture.parentReads, 2)

    cache.clear()
    assert.equal(cache.get(fixture.parent).background, 'rgb(24, 36, 56)')
    assert.equal(fixture.parentReads, 3)
  })
})

test('缓存按实例隔离：两个图表各读自己的父元素，互不覆盖', () => {
  withDom('light', (fixture) => {
    const otherParent = {
      parentElement: { style: {}, setAttribute() {}, appendChild() {}, remove() {} },
      style: {},
      setAttribute() {},
      appendChild() {},
      remove() {},
    } as unknown as FakeElement
    const main = createChartPaletteCache()
    const side = createChartPaletteCache()
    const mainPalette = main.get(fixture.parent)
    // 另一个工作区（窄栏）使用自己的元素，不拿主区缓存。
    const sidePalette = side.get(otherParent)
    assert.equal(fixture.parentReads, 1, '主区解析一次')
    assert.equal(fixture.otherReads, 2, '窄栏自己解析一次（父级样式和根样式各 1 次）')
    assert.notEqual(mainPalette, sidePalette)
    assert.equal(main.get(fixture.parent), mainPalette, '实例自己的缓存保持稳定')
    assert.equal(side.get(otherParent), sidePalette)
    fixture.theme = 'dark'
    const sideDark = side.refresh(otherParent)
    assert.equal(sideDark.background, 'rgb(24, 36, 56)')
    assert.equal(main.get(fixture.parent), mainPalette, '刷新窄栏不覆盖主区缓存')
    assert.equal(mainPalette.background, 'rgb(255, 255, 255)')
    assert.equal(fixture.parentReads, 1, '主区重新读取仍复用缓存')
    assert.equal(main.refresh(fixture.parent).background, 'rgb(24, 36, 56)')
    assert.equal(fixture.parentReads, 2)
  })
})
