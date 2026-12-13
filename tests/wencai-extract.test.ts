import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

import type { WencaiReadResult } from '../src/contracts/wencai.ts'
import { saveCodesTxt, type FileActions } from '../src/client/wencai-transfer.ts'

const source = readFileSync(new URL('../resources/page-assistant/extract.js', import.meta.url), 'utf8')

function resultPage(pages: string[], {
  fixed = false,
  switchQuery = false,
  declared,
  chip,
  legacy = false,
}: {
  fixed?: boolean
  switchQuery?: boolean
  declared?: number
  chip?: number
  legacy?: boolean
} = {}) {
  let page = 1
  const location = { href: 'https://www.iwencai.com/screener/result?w=first' }
  const cell = (innerText: string) => ({ innerText })
  const headers = ['成交量', '股票代码'].map(cell)
  const row = () => ({ cells: [cell('123456'), cell(pages[page - 1] ?? '')], innerText: '123456 —' })
  const fixedHeader = { querySelectorAll: () => headers }
  const table = {
    closest: () => fixed ? fixedHeader : null,
    querySelectorAll: (selector: string) => selector === 'tbody tr' ? [row()] : fixed ? [] : headers,
  }
  function link(disabled: boolean, click: () => void) {
    return { className: disabled ? 'disabled' : '', getAttribute: () => null, querySelector: () => null, click }
  }
  const total = declared ?? pages.length
  const document = {
    title: '问财 fixture',
    querySelectorAll: (selector: string) => selector.endsWith('tbody tr') ? [row()] : [table],
    querySelector(selector: string) {
      if (selector.endsWith('tbody tr')) return row()
      if (selector === '.list-item-num') return cell(`(${chip ?? total}个)`)
      // 新版结果页：总数在结果标题上（.table-count > .total-count），另有「已选条件」列表。
      if (selector === '.table-count .total-count') return legacy ? null : cell(String(total))
      if (selector === '.condition-list') return legacy ? null : { className: 'condition-list' }
      if (selector === 'li.page-item.active') return cell(String(page))
      if (selector === '.next-link') return link(page === pages.length, () => {
        page += 1
        if (switchQuery) location.href = 'https://www.iwencai.com/screener/result?w=second'
      })
      if (selector === '.prev-link') return link(page === 1, () => { page -= 1 })
      return null
    },
  }
  const context = { URL, location, document, setTimeout }
  runInNewContext(source, context)
  return (context as typeof context & {
    __dailyscreenWencai: { startRead: () => Promise<WencaiReadResult> }
  }).__dailyscreenWencai
}

test('按固定列表头读取实际代码，保留前导零并翻完整分页', async () => {
  const result = await resultPage(['000001', '000002'], { fixed: true }).startRead()
  assert.equal(result.complete, true)
  assert.deepEqual(Array.from(result.codes), ['000001', '000002'])
  assert.equal(result.pagesRead, 2)
  assert.equal(result.restoredPage, 1)
})

test('结果总数取结果标题，不把已选条件里单个条件的命中数当总数', async () => {
  // 真实页面：条件标签写「最高价创近120天新高 (104个)」，结果标题是「选出A股 103」。
  const result = await resultPage(['000001', '000002', '000003'], { chip: 4 }).startRead()
  assert.equal(result.declaredTotal, 3)
  assert.equal(result.complete, true)
  assert.deepEqual(Array.from(result.codes), ['000001', '000002', '000003'])
})

test('旧版结果页没有条件列表时，仍从 .list-item-num 读总数', async () => {
  const result = await resultPage(['000001', '000002'], { legacy: true }).startRead()
  assert.equal(result.declaredTotal, 2)
  assert.equal(result.complete, true)
})

test('代码列缺值时，不采用同一行的六位成交量', async () => {
  const result = await resultPage(['—']).startRead()
  assert.equal(result.complete, false)
  assert.equal(result.codes.length, 0)
  assert.match(result.reason ?? '', /股票代码列/)
})

test('声明总数相同的新问句不能接续旧问句分页', async () => {
  const result = await resultPage(['000001', '000003'], { switchQuery: true }).startRead()
  assert.equal(result.complete, false)
  assert.deepEqual(Array.from(result.codes), ['000001'])
  assert.match(result.reason ?? '', /结果页已变化/)
})

test('TXT 通过公共保存服务输出，Web 下载与 Desktop 取消语义明确', async () => {
  await assert.rejects(saveCodesTxt(undefined, ['000001'], null, 'download'), /保存服务尚不可用/)
  const fileActions: FileActions = {
    canSaveAs: true,
    async save(file, mode) {
      assert.equal(await (await file.read?.(new AbortController().signal))?.text(), '000001\n')
      return { status: mode === 'saveAs' ? 'cancelled' : 'requested' }
    },
  }
  assert.equal((await saveCodesTxt(fileActions, ['000001'], null, 'download')).kind, 'requested')
  assert.equal((await saveCodesTxt(fileActions, ['000001'], null, 'saveAs')).kind, 'cancelled')
  await assert.rejects(saveCodesTxt({ ...fileActions, canSaveAs: false }, ['000001'], null, 'saveAs'), /保存服务尚不可用/)
})
