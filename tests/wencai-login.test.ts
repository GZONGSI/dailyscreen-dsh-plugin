import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validLogin, watchWencaiLogin } from '../src/client/wencai-login.ts'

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
