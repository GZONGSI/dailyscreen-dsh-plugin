import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validLogin, watchWencaiLogin } from '../src/client/wencai-login.ts'

test('已登录时忽略临时辅助字段和加载抖动，冷启动恢复一次，退出后不再恢复', async t => {
  // 只替代 IndexedDB 的单条记录，保留真实加密、解密和页面同步流程。
  let current: unknown
  const db = {
    close() {},
    transaction() {
      const tx = {
        oncomplete: () => {},
        objectStore: () => ({
          get: () => ({ result: current }),
          put: (data: unknown) => { current = data },
          delete: () => { current = undefined },
        }),
      }
      queueMicrotask(() => tx.oncomplete())
      return tx
    },
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'indexedDB', original)
    else Reflect.deleteProperty(globalThis, 'indexedDB')
  })
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: { open() {
    const request = { result: db, onsuccess: () => {} }
    queueMicrotask(() => request.onsuccess())
    return request
  } } })
  const core = cookies.map(c => ({ ...c, expires: Date.now() + 60000 }))
  let restored = ''
  let interrupted = false
  async function start(id: number) {
    const login: typeof import('../src/client/wencai-login.ts') = await import(`../src/client/wencai-login.ts?boot=${id}`)
    let page: unknown
    const view = Object.assign(new EventTarget(), {
      getURL: () => 'https://www.iwencai.com/',
      isConnected: true,
      executeJavaScript: async (script: string) => {
        if (!script.includes('location.reload')) return page
        if (interrupted) throw new Error('navigation')
        restored += script
        return true
      },
    }) as unknown as DesktopWebviewElement
    return async (state: string, fields: { name: string; value: string; expires: number | null }[]) => {
      page = { state, cookies: fields }
      return new Promise<string>(resolve => {
        const stop = login.watchWencaiLogin(view, message => { stop(); resolve(message) })
        view.dispatchEvent(new Event('did-finish-load'))
      })
    }
  }
  const check = await start(1)
  assert.match(await check('in', [...core, { name: 'cuc', value: 'temporary', expires: null }]), /加密保存/)
  assert.ok(current)
  await check('loading', [])
  await check('in', core.slice(1))
  await check('out', core)
  await check('in', core)
  assert.ok(current)
  const restart = await start(2)
  interrupted = true
  assert.match(await restart('out', []), /自动重试/)
  assert.ok(current)
  interrupted = false
  assert.match(await restart('out', []), /正在恢复/)
  assert.match(restored, /ticket/)
  assert.doesNotMatch(restored, /temporary/)
  restored = ''
  await restart('loading', [])
  assert.ok(current)
  await restart('in', core)
  assert.match(await restart('out', []), /清除/)
  assert.equal(current, undefined)
  await (await start(3))('out', [])
  assert.equal(restored, '')
})

const cookies = ['userid', 'ticket', 'utk'].map(name => ({ name, value: 'sample', expires: 2000 }))

test('问财只保留有期限的登录字段，任何一项到期即失效', () => {
  assert.equal(validLogin(cookies, 1999), true)
  assert.equal(validLogin(cookies, 2000), false)
  assert.equal(validLogin(cookies.slice(1), 1000), false)
  for (const extra of [
    { name: 'v', value: 'value', expires: 2000 },
    { name: 'user', value: 'value; Domain=other', expires: 2000 },
    { name: 'user', value: '', expires: 2000 },
    { name: 'user', value: 'value', expires: NaN },
  ]) assert.equal(validLogin([...cookies, extra], 1000), false)
})

test('导航到其他来源时不注入登录脚本，销毁后不再同步', async () => {
  const target = new EventTarget()
  let url = 'https://www.iwencai.com.example.org/'
  let calls = 0
  const view = Object.assign(target, {
    getURL: () => url,
    executeJavaScript: async () => { calls++; return false },
  }) as unknown as DesktopWebviewElement
  const stop = watchWencaiLogin(view, () => {})
  const load = async () => {
    target.dispatchEvent(new Event('did-finish-load'))
    await new Promise(resolve => setImmediate(resolve))
  }
  try {
    await load()
    assert.equal(calls, 0)
    url = 'https://www.iwencai.com/screener'
    await load()
    assert.equal(calls, 1)
  } finally {
    stop()
  }
  await load()
  assert.equal(calls, 1)
})
