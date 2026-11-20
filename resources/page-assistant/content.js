/**
 * DailyScreen 问财页面助手桥。
 *
 * 由扩展 manifest 在 document_start 注入，依赖同一世界先加载的 extract.js。
 * 向用户在扩展弹窗中确认的 DailyScreen 来源报到，并处理读取和取消。
 *
 * 规则来源：src/contracts/wencai.ts 的 WencaiAssistantOutbound / WencaiAssistantInbound。
 * 边界：
 * - 不做网络请求、不读 Cookie、不上报股票名称或行情字段；只转发提取器产出的代码集合。
 * - 发送页面状态与读取结果前，要求 origin 已由用户确认，且发送方是 opener。
 * - 同一时刻只允许一次读取；重复请求回 error，不并发翻页。
 * - 面向用户的 error.message 不含堆栈、Cookie 或带查询参数 URL；细节只留在本页控制台。
 */
(() => {
  'use strict'

  const KIND = 'dailyscreen-wencai'
  const PROTOCOL = 3
  const ORIGIN_KEY = 'workbenchOrigin'
  const opener = window.opener
  const api = globalThis.__dailyscreenWencai

  // extract.js 没加载成功时保持沉默，让插件显示“页面助手未连接”，而不是伪装可用。
  if (!api || !opener) return

  const version = chrome.runtime.getManifest().version
  let activeRead = null
  let pendingOrigin = null
  let trustedOrigin = null

  function updateOrigin(origin) {
    if (origin === trustedOrigin) return
    activeRead?.controller.abort()
    trustedOrigin = origin
  }

  let storageChanged = false
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[ORIGIN_KEY]) return
    storageChanged = true
    updateOrigin(changes[ORIGIN_KEY].newValue ?? null)
  })
  const loaded = chrome.storage.local.get(ORIGIN_KEY).then((saved) => {
    if (!storageChanged) updateOrigin(saved[ORIGIN_KEY] ?? null)
  }).catch(() => {
    // 读取本地设置失败时，工作台仍可显示下一步，等待用户确认来源。
  })

  function canPair(origin) {
    try {
      const url = new URL(origin)
      return url.origin === origin && (
        url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
      )
    } catch {
      return false
    }
  }

  function post(message, origin = trustedOrigin) {
    if (!origin) return
    try {
      opener.postMessage({ kind: KIND, protocol: PROTOCOL, ...message }, origin)
    } catch {
      // 打开方页面已经关闭时忽略。
    }
  }

  function postProbe(type) {
    if (!trustedOrigin) return
    post({
      type,
      version,
      probe: api.probe(),
    })
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('connect.html')) return
    if (message?.type === 'pending-workbench') {
      respond({ origin: pendingOrigin })
      return
    }
    const origin = pendingOrigin
    if (message?.type !== 'approve-workbench' || origin === null || message.origin !== origin) {
      respond({ ok: false })
      return
    }
    void chrome.storage.local.set({ [ORIGIN_KEY]: origin }).then(() => {
      updateOrigin(origin)
      // 如果确认期间另一个来源发来请求，保留该请求供用户单独确认。
      if (pendingOrigin === origin) pendingOrigin = null
      postProbe('hello')
      respond({ ok: true })
    }, () => respond({ ok: false }))
    return true
  })

  window.addEventListener('message', async (event) => {
    if (!event.isTrusted) return
    const data = event.data
    if (!data || data.kind !== KIND) return
    if (event.source !== opener || data.protocol !== PROTOCOL) return
    await loaded

    if (data.type === 'connect') {
      if (event.origin === trustedOrigin) {
        pendingOrigin = null
        postProbe('hello')
      } else if (canPair(event.origin)) {
        pendingOrigin = event.origin
        post({ type: 'approval-required' }, pendingOrigin)
      }
      return
    }
    if (event.origin !== trustedOrigin) return

    if (data.type === 'ping') {
      postProbe('pong')
      return
    }

    const requestId = typeof data.requestId === 'string' ? data.requestId : ''
    if (requestId === '') return
    if (data.type === 'cancel') {
      if (activeRead?.requestId === requestId) activeRead.controller.abort()
      return
    }
    if (data.type !== 'read') return
    if (activeRead && !activeRead.controller.signal.aborted) {
      post({
        type: 'error',
        requestId,
        message: '当前页面助手正在读取上一次结果，请等这次读取结束后再试。',
      })
      return
    }

    const previous = activeRead
    const controller = new AbortController()
    const { signal } = controller
    const read = { requestId, controller, settled: null }
    activeRead = read
    read.settled = Promise.resolve(previous?.settled)
      .then(() => {
        signal.throwIfAborted()
        return api.startRead((progress) => {
          if (!signal.aborted) post({ type: 'progress', requestId, progress }, event.origin)
        }, signal)
      })
      .then((result) => {
        if (!signal.aborted) post({ type: 'result', requestId, result }, event.origin)
      })
      .catch((error) => {
        if (signal.aborted) return
        console.warn('[dailyscreen-wencai] read failed', error)
        post({
          type: 'error',
          requestId,
          message: '读取问财结果失败，请刷新结果页后重试。',
        }, event.origin)
      })
      .finally(() => {
        if (activeRead === read) activeRead = null
      })
  })
  void loaded.then(() => postProbe('hello'))
})()
