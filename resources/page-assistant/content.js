/**
 * DailyScreen 问财页面助手桥。
 *
 * 由扩展 manifest 在 document_start 注入，依赖同一世界先加载的 extract.js。
 * 职责只有三件事：向打开自己的 DailyScreen 页面（window.opener 或 iframe 父页面）报到；
 * 响应 ping；把一次 read 的进度、结果或错误原样 postMessage 回去。
 *
 * 规则来源：src/contracts/wencai.ts 的 WencaiAssistantOutbound / WencaiAssistantInbound。
 * 边界：
 * - 不做网络请求、不读 Cookie、不上报股票名称或行情字段；只转发提取器产出的代码集合。
 * - targetOrigin 用 '*'：发起的 DailyScreen 页面可能来自不同 origin（Web GUI），
 *   由插件侧核对 event.origin 和 event.source。
 * - 同一时刻只允许一次读取；重复请求回 error，不并发翻页。
 * - 面向用户的 error.message 不含堆栈、Cookie 或带查询参数 URL；细节只留在本页控制台。
 */
(() => {
  'use strict'

  const KIND = 'dailyscreen-wencai'
  const PROTOCOL = 1
  const api = globalThis.__dailyscreenWencai

  // extract.js 没加载成功时保持沉默，让插件显示“页面助手未连接”，而不是伪装可用。
  if (!api) return

  const version = chrome.runtime.getManifest().version
  let reading = false

  function assistantWindow() {
    if (window.opener) return window.opener
    if (window.parent && window.parent !== window) return window.parent
    return null
  }

  function isAssistantSource(source) {
    if (!source) return false
    if (window.opener && source === window.opener) return true
    return window.parent !== window && source === window.parent
  }

  function post(message) {
    const target = assistantWindow()
    if (!target) return
    try {
      target.postMessage(message, '*')
    } catch {
      // 打开方页面已经关闭时忽略。
    }
  }

  function postHello() {
    post({
      kind: KIND,
      type: 'hello',
      protocol: PROTOCOL,
      version,
      probe: api.probe(),
    })
  }

  window.addEventListener('message', (event) => {
    const data = event.data
    if (!data || data.kind !== KIND) return
    if (!isAssistantSource(event.source)) return

    if (data.type === 'ping') {
      post({
        kind: KIND,
        type: 'pong',
        protocol: PROTOCOL,
        version,
        probe: api.probe(),
      })
      return
    }

    if (data.type !== 'read') return
    const requestId = typeof data.requestId === 'string' ? data.requestId : ''
    if (requestId === '') return
    if (reading) {
      post({
        kind: KIND,
        type: 'error',
        protocol: PROTOCOL,
        requestId,
        message: '当前页面助手正在读取上一次结果，请等这次读取结束后再试。',
      })
      return
    }

    reading = true
    let readPromise
    try {
      readPromise = api.startRead((progress) => {
        post({ kind: KIND, type: 'progress', protocol: PROTOCOL, requestId, progress })
      })
    } catch (error) {
      reading = false
      console.warn('[dailyscreen-wencai] startRead failed', error)
      post({
        kind: KIND,
        type: 'error',
        protocol: PROTOCOL,
        requestId,
        message: '页面助手启动读取失败，请刷新问财结果页后重试。',
      })
      return
    }

    Promise.resolve(readPromise)
      .then((result) => {
        post({ kind: KIND, type: 'result', protocol: PROTOCOL, requestId, result })
      })
      .catch((error) => {
        console.warn('[dailyscreen-wencai] read failed', error)
        post({
          kind: KIND,
          type: 'error',
          protocol: PROTOCOL,
          requestId,
          message: '读取问财结果失败，请刷新结果页后重试。',
        })
      })
      .finally(() => {
        reading = false
      })
  })

  postHello()
})()
