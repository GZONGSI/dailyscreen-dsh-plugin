/**
 * 问财交接契约测试：消息校验、代码规范化、完整性核对与两种去向的内容。
 * 这里只测纯规则；页面读取与 guest 生命周期由各自 Adapter 的测试覆盖。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildWencaiReadUrl,
  buildWencaiTxt,
  isWencaiOrigin,
  isWencaiReadComplete,
  normalizeWencaiCodes,
  parseWencaiAssistantMessage,
  wencaiTxtName,
  WENCAI_ASSISTANT_KIND,
  WENCAI_ASSISTANT_PROTOCOL,
  WENCAI_MAX_CODES,
  type WencaiPageProbe,
  type WencaiReadResult,
} from '../src/contracts/wencai.ts'

const probe: WencaiPageProbe = {
  state: 'results',
  href: 'https://www.iwencai.com/screener/result?w=x',
  title: '同花顺问财',
  query: '创新高',
  declaredTotal: 2,
  message: null,
}

const result: WencaiReadResult = {
  query: '创新高',
  declaredTotal: 2,
  codes: ['000001', '600519'],
  pagesRead: 1,
  complete: true,
  reason: null,
  loginRequired: false,
  restoredPage: 1,
  readAt: '2026-11-20T00:00:00.000Z',
}

test('问财来源只接受 iwencai 的 http(s) 页面', () => {
  assert.equal(isWencaiOrigin('https://www.iwencai.com'), true)
  assert.equal(isWencaiOrigin('https://iwencai.com'), true)
  assert.equal(isWencaiOrigin('http://www.iwencai.com'), true)
  assert.equal(isWencaiOrigin('https://evil.example.com'), false)
  assert.equal(isWencaiOrigin('https://www.iwencai.com.evil.example'), false)
  assert.equal(isWencaiOrigin('not a url'), false)
})

test('代码规范化保留前导零、按首次出现去重，非法内容整体拒绝', () => {
  assert.deepEqual(normalizeWencaiCodes(['000001', '600519', '000001']), ['000001', '600519'])
  assert.deepEqual(normalizeWencaiCodes(['000001.SZ']), null)
  assert.deepEqual(normalizeWencaiCodes(['12345']), null)
  assert.deepEqual(normalizeWencaiCodes(['000001', 'bad']), null)
  assert.deepEqual(normalizeWencaiCodes([]), null)
  assert.deepEqual(normalizeWencaiCodes([123456]), null)
  const tooMany = Array.from({ length: WENCAI_MAX_CODES + 1 }, (_, index) => String(index).padStart(6, '0'))
  assert.deepEqual(normalizeWencaiCodes(tooMany), null)
})

test('完整性必须由声明总数、去重代码数与读取页数共同证明', () => {
  assert.equal(isWencaiReadComplete(result), true)
  assert.equal(isWencaiReadComplete({ ...result, complete: false }), false)
  assert.equal(isWencaiReadComplete({ ...result, declaredTotal: null }), false)
  assert.equal(isWencaiReadComplete({ ...result, codes: ['000001'] }), false)
  assert.equal(isWencaiReadComplete({ ...result, pagesRead: 0 }), false)
})

test('页面助手消息只接受本协议与完整形状', () => {
  const hello = {
    kind: WENCAI_ASSISTANT_KIND,
    type: 'hello',
    protocol: WENCAI_ASSISTANT_PROTOCOL,
    version: '1.0.0',
    probe,
  }
  assert.deepEqual(parseWencaiAssistantMessage(hello), hello)
  assert.equal(parseWencaiAssistantMessage({ ...hello, protocol: 2 }), null)
  assert.equal(parseWencaiAssistantMessage({ ...hello, kind: 'other' }), null)
  assert.equal(parseWencaiAssistantMessage({ ...hello, probe: { ...probe, state: 'unknown' } }), null)
  assert.equal(parseWencaiAssistantMessage({ ...hello, probe: { ...probe, declaredTotal: -1 } }), null)
  assert.equal(parseWencaiAssistantMessage(null), null)

  const progress = {
    kind: WENCAI_ASSISTANT_KIND,
    type: 'progress',
    protocol: WENCAI_ASSISTANT_PROTOCOL,
    requestId: 'req-1',
    progress: { phase: 'reading', page: 2, totalPages: 3, codes: 100, declaredTotal: 120, message: null },
  }
  assert.deepEqual(parseWencaiAssistantMessage(progress), progress)
  assert.equal(parseWencaiAssistantMessage({ ...progress, requestId: '' }), null)

  const complete = {
    kind: WENCAI_ASSISTANT_KIND,
    type: 'result',
    protocol: WENCAI_ASSISTANT_PROTOCOL,
    requestId: 'req-1',
    result,
  }
  assert.deepEqual(parseWencaiAssistantMessage(complete), complete)
  assert.equal(parseWencaiAssistantMessage({ ...complete, result: { ...result, codes: ['bad'] } }), null)
  assert.equal(parseWencaiAssistantMessage({ ...complete, result: { ...result, complete: 'yes' } }), null)

  // 登录页/非结果页可以返回空代码，但必须明确 loginRequired；完整结果不接受空列表。
  const loginResult = {
    ...result,
    codes: [],
    declaredTotal: null,
    pagesRead: 0,
    complete: false,
    reason: '需要登录',
    loginRequired: true,
    restoredPage: null,
  }
  const loginMessage = { ...complete, result: loginResult }
  assert.deepEqual(parseWencaiAssistantMessage(loginMessage), loginMessage)
  assert.equal(isWencaiReadComplete(loginResult), false)
  assert.equal(
    parseWencaiAssistantMessage({ ...loginMessage, result: { ...loginResult, loginRequired: false } }),
    null,
  )
  assert.equal(
    parseWencaiAssistantMessage({ ...loginMessage, result: { ...loginResult, declaredTotal: 3, codes: [] } }),
    null,
  )

  const error = {
    kind: WENCAI_ASSISTANT_KIND,
    type: 'error',
    protocol: WENCAI_ASSISTANT_PROTOCOL,
    requestId: 'req-1',
    message: '需要登录',
  }
  assert.deepEqual(parseWencaiAssistantMessage(error), error)
})

test('结果页地址、TXT 内容与文件名可复查', () => {
  assert.equal(
    buildWencaiReadUrl('创120日新高'),
    'https://www.iwencai.com/screener/result?querytype=stock&w=%E5%88%9B120%E6%97%A5%E6%96%B0%E9%AB%98',
  )
  assert.equal(buildWencaiReadUrl('   '), 'https://www.iwencai.com/screener/result?querytype=stock')
  assert.equal(buildWencaiTxt(['000001', '600519']), '000001\n600519\n')
  assert.equal(wencaiTxtName('创120日新高 / 测试', new Date(2026, 10, 20)), 'wencai-创120日新高-测试-20261120.txt')
  assert.equal(wencaiTxtName(null, new Date(2026, 10, 20)), 'wencai-codes-20261120.txt')
  assert.equal(wencaiTxtName('///', new Date(2026, 10, 20)), 'wencai-codes-20261120.txt')
})
