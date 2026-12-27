/**
 * 视觉契约（工单 08）：字号、圆角、间距只允许既定档位，正文不限宽，
 * 涨跌色只来自主题 token。
 *
 * 这些规则原来只写在工单里，靠验收时重新 grep；把断言放在测试里，
 * 「只出现 N 档」就从一次性的核对变成每次 `pnpm test` 都跑的约束。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { repoRoot } from './harness.ts'
import { textSize, typography } from '../src/client/theme.ts'

const CLIENT = path.join(repoRoot, 'src', 'client')
const CSS_FILES = readdirSync(CLIENT).filter((name) => name.endsWith('.css')).sort()
const SOURCE_FILES = readdirSync(CLIENT)
  .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
  .sort()

/** 五级字号：页面结论与主对象 / 区块标题 / 正文与控件 / 辅助信息 / 标签与图注。 */
const FONT_SIZES = new Set([12, 13, 14, 17, 22])
/** 三档圆角 + 装饰片例外。 */
const RADII = new Set([2, 8, 12, 999])
/** 五档间距 + 发丝间距例外。 */
const SPACES = new Set([2, 4, 8, 12, 16, 24])

interface Declaration {
  file: string
  line: number
  property: string
  value: string
  /** 原样值：空的 clamp()/calc() 剥掉后可能变空，判空要看原值。 */
  raw: string
}

function read(file: string): string {
  return readFileSync(path.join(CLIENT, file), 'utf8')
}

function lineAt(text: string, index: number): number {
  let line = 1
  for (let cursor = 0; cursor < index; cursor += 1) if (text.charCodeAt(cursor) === 10) line += 1
  return line
}

/** `--ds-*` 自定义属性：内联的间距常量（如候选表单元格内边距）也要一起检查。 */
function customProperties(css: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const match of css.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+)/g)) {
    const name = match[1]
    const value = match[2]
    if (name !== undefined && value !== undefined) values.set(name, value.trim())
  }
  return values
}

/** 变量替换后去掉 clamp/calc/min/max 片段——工单明确允许这几类动态值。 */
function plainValue(value: string, variables: Map<string, string>): string {
  let text = value
  for (let round = 0; round < 4; round += 1) {
    const next = text.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*[^()]*)?\)/g, (whole, name: string) => {
      const resolved = variables.get(name)
      if (resolved !== undefined) return resolved
      return whole
    })
    if (next === text) break
    text = next
  }
  return text.replace(/\b(?:clamp|calc|min|max)\([^()]*\)/g, ' ')
}

function pxNumbers(value: string): number[] {
  const numbers: number[] = []
  for (const match of value.matchAll(/(-?\d+(?:\.\d+)?)px/g)) {
    const parsed = Number(match[1])
    if (Number.isFinite(parsed)) numbers.push(Math.abs(parsed))
  }
  return numbers
}

/** CSS 里与视觉档位相关的声明，变量已就地展开。 */
function cssDeclarations(file: string, css: string): Declaration[] {
  const variables = customProperties(css)
  for (const [key, value] of Object.entries(typography)) variables.set(key, value)
  const declarations: Declaration[] = []
  const pattern = /(font-size|border-radius|border-(?:top|bottom|left|right)(?:-(?:left|right))?-radius|gap|row-gap|column-gap|padding(?:-(?:block|inline)(?:-(?:start|end))?|-(?:top|bottom|left|right))?)\s*:\s*([^;{}]+)/g
  for (const match of css.matchAll(pattern)) {
    const property = match[1]
    const value = match[2]
    const index = match.index ?? 0
    if (property === undefined || value === undefined) continue
    declarations.push({ file, line: lineAt(css, index), property, value: plainValue(value, variables), raw: value.trim() })
  }
  return declarations
}

/** 组件内联样式里的同类声明（字符串或数字像素）。 */
function inlineDeclarations(file: string, source: string): Declaration[] {
  const declarations: Declaration[] = []
  const pattern = /(fontSize|borderRadius|gap|rowGap|columnGap|padding(?:Inline|Block|Top|Bottom|Left|Right|InlineStart|InlineEnd|BlockStart|BlockEnd)?)\s*:\s*(?:'([^']*)'|"([^"]*)"|(-?\d+(?:\.\d+)?))/g
  for (const match of source.matchAll(pattern)) {
    const property = match[1]
    const raw = match[2] ?? match[3] ?? match[4]
    if (property === undefined || raw === undefined) continue
    const value = /^-?\d+(?:\.\d+)?$/.test(raw) ? `${raw}px` : raw
    if (/\b(?:var|clamp|calc|min|max)\(/.test(value)) continue
    declarations.push({ file, line: lineAt(source, match.index ?? 0), property, value, raw: value })
  }
  return declarations
}

function describe(entry: Declaration): string {
  return `${entry.file}:${entry.line} ${entry.property}: ${entry.value}`
}

function offScale(declarations: Declaration[], allowed: Set<number>, filter: (entry: Declaration) => boolean): string[] {
  return declarations
    .filter(filter)
    .flatMap((entry) => pxNumbers(entry.value)
      .filter((value) => value !== 0 && !allowed.has(value))
      .map((value) => `${describe(entry)}（${value}px 不在 ${[...allowed].join('/')} 之内）`))
}

function cssEntries(): Declaration[] {
  return CSS_FILES.flatMap((file) => cssDeclarations(file, read(file)))
}

function inlineEntries(): Declaration[] {
  return SOURCE_FILES.flatMap((file) => inlineDeclarations(file, read(file)))
}

test('工作台与独立菜单共用五级字号，中文不回退到默认等宽字体', () => {
  assert.deepEqual(textSize, { headline: 22, section: 17, body: 14, secondary: 13, caption: 12 })
  for (const entry of cssEntries().filter(item => item.property === 'font-size')) {
    assert.match(entry.raw, /^(?:inherit$|var\(--ds-size-|clamp\()/, describe(entry))
    assert.doesNotMatch(entry.value, /--ds-size-/, describe(entry))
  }
  assert.match(typography.fontFamily, /--dsw-font-family/)
  assert.match(typography['--ds-font-code'], /Consolas.*Microsoft YaHei/)
  for (const file of [...CSS_FILES, ...SOURCE_FILES]) {
    assert.doesNotMatch(read(file), /\bmonospace\b|fontSize:\s*['"]?\d/, file)
  }
})

test('clamp() 只用于结论标题，且上下界在 17–22px 之间', () => {
  const offenders: string[] = []
  for (const file of CSS_FILES) {
    const css = read(file)
    for (const match of css.matchAll(/font-size:\s*clamp\(([^;{}]*)\)/g)) {
      const line = lineAt(css, match.index ?? 0)
      if (!/^var\(--ds-size-section\), [^,]+, var\(--ds-size-headline\)$/.test(match[1] ?? '')) {
        offenders.push(`${file}:${line} ${match[0]}`)
      }
    }
  }
  assert.deepEqual(offenders, [], '结论标题的 clamp 只允许 17–22px')
})

/** 空值不报错但会悄悄去掉内边距——一次性替换脚本踩过这个坑，留一条断言盯着。 */
test('字号、圆角、间距都不允许空值', () => {
  const empty = [...cssEntries(), ...inlineEntries()]
    .filter((entry) => entry.raw.trim() === '')
    .map(describe)
  assert.deepEqual(empty, [], '内联样式或 CSS 声明不该出现空值')
})

test('字号只落在 12/13/14/17/22 五档', () => {
  const violations = offScale([...cssEntries(), ...inlineEntries()],
    FONT_SIZES, (entry) => entry.property === 'font-size' || entry.property === 'fontSize')
  assert.deepEqual(violations, [], '字号必须收成五级')
})

test('圆角只出现 2/8/12/999px', () => {
  const violations = offScale([...cssEntries(), ...inlineEntries()],
    RADII, (entry) => entry.property.includes('radius') || entry.property === 'borderRadius')
  assert.deepEqual(violations, [], '圆角必须是控件 8、卡片 12、药丸 999，装饰片才用 2')
})

test('间距只出现 2/4/8/12/16/24px', () => {
  const violations = offScale([...cssEntries(), ...inlineEntries()],
    SPACES, (entry) => entry.property.startsWith('padding') || entry.property.endsWith('ap') || entry.property === 'gap')
  assert.deepEqual(violations, [], '间距必须收成五档（发丝间距用 2px）')
})

test('工作台根字号是 14px，页面内容不设宽度上限', () => {
  const css = read('workbench.css')
  assert.match(css, /\.dailyscreen-workbench\s*\{[^}]*?\bfont-size:\s*var\(--ds-size-body\)/)
  assert.equal(typography['--ds-size-body'], '14px', '根字号应为 14px，正文与控件统一')

  const content = /\.ds-page-content\s*\{([^}]*)\}/.exec(css)
  assert.ok(content !== null, '应当有 .ds-page-content 规则')
  // 2026-12-11 实测：限宽会在真实窗口右侧留一条空带，用户要求页面占满。
  assert.doesNotMatch(content[1] ?? '', /max-width/, '页面内容不再限宽，超宽屏也不留空带')
})

test('涨跌色只由 --ds-rise / --ds-fall 定义', () => {
  const offenders: string[] = []
  for (const file of [...CSS_FILES, ...SOURCE_FILES]) {
    const text = read(file)
    const pattern = /#(?:dc2626|059669|b60027|bc263f|ff8594|00705a|58d9b0)/gi
    for (const match of text.matchAll(pattern)) {
      const line = lineAt(text, match.index ?? 0)
      const content = text.split('\n')[line - 1] ?? ''
      const isToken = file === 'palette.css' && /--ds-(?:rise|fall)\s*:/.test(content)
      if (!isToken) offenders.push(`${file}:${line} ${match[0]}`)
    }
  }
  assert.deepEqual(offenders, [], '红绿只能来自 palette.css 的 --ds-rise / --ds-fall')

  const css = read('palette.css')
  assert.match(css, /--ds-rise:\s*light-dark\(#bc263f,\s*#ff8594\)/, '--ds-rise 应声明涨色')
  assert.match(css, /--ds-fall:\s*light-dark\(#00705a,\s*#58d9b0\)/, '--ds-fall 应声明跌色')

  const monitoring = read('monitoring.css')
  assert.match(monitoring, /--ds-up:\s*var\(--ds-rise\)/, '监控页涨色应引用同一 token')
  assert.match(monitoring, /--ds-down:\s*var\(--ds-fall\)/, '监控页跌色应引用同一 token')
})

test('主区和会话复用的两套颜色覆盖正文、选中行、按钮渐变两端和图表', () => {
  const palette = read('palette.css')
  for (const [mode, group] of [['浅色', 2], ['深色', 3]] as const) {
    const values = new Map<string, number>()
    for (const match of palette.matchAll(/--ds-([a-z-]+): light-dark\(#([\da-f]{6}), #([\da-f]{6})\)/g)) {
      const rgb = parseInt(match[group]!, 16)
      const linear = (shift: number) => {
        const c = ((rgb >> shift) & 255) / 255
        return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4
      }
      values.set(match[1]!, .2126 * linear(16) + .7152 * linear(8) + .0722 * linear(0))
    }
    const check = (foregrounds: string[], backgrounds: string[], min = 4.5) => {
      for (const fg of foregrounds) for (const bg of backgrounds) {
        const a = values.get(fg), b = values.get(bg)
        assert.ok(a !== undefined && b !== undefined, `缺少 ${fg} 或 ${bg} 的主题色`)
        const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05)
        assert.ok(ratio >= min, `${mode} ${fg} / ${bg} 对比度 ${ratio.toFixed(2)} 低于 ${min}`)
      }
    }
    check(['ink', 'muted', 'accent', 'rise', 'fall', 'success', 'warn', 'error', 'subject', 'rule', 'star'],
      ['base', 'surface', 'selected', 'hover'])
    check(['placeholder'], ['surface', 'field', 'hover'])
    check(['star'], ['gold-bg'])
    check(['on-accent'], ['blue', 'blue-edge', 'primary-hover'])
    check(['blue', 'gold', 'rule-line', 'subject-bar'], ['surface', 'selected'], 3)
  }
})
