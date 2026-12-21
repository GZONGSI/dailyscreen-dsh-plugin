/** 仅由桌面工作台使用。数据留在 dsh-app 的 IndexedDB，永不经过 HTTP、worker 或日志。 */
import { WENCAI_ORIGIN } from '../contracts/wencai.ts'

const names = ['user', 'userid', 'u_name', 'escapename', 'ticket', 'user_status', 'utk', 'sess_tk', 'cuc']
type LoginCookie = { name: string; value: string; expires: number }
type RecordData = { key: CryptoKey; iv: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer }

function persistentCookies(cookies: LoginCookie[], now = Date.now()): LoginCookie[] {
  return cookies.filter(c => names.includes(c.name) && c.value && !/[;\r\n]/.test(c.value)
    && Number.isFinite(c.expires) && c.expires > now)
}

export function validLogin(cookies: LoginCookie[], now = Date.now()): boolean {
  return ['userid', 'ticket', 'utk'].every(name => cookies.some(c => c.name === name))
    && persistentCookies(cookies, now).length === cookies.length
}

async function record(change?: RecordData | null): Promise<RecordData | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('dailyscreen-wencai', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('login')
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
  try {
    return await new Promise<RecordData | undefined>((resolve, reject) => {
      const tx = db.transaction('login', change === undefined ? 'readonly' : 'readwrite')
      const store = tx.objectStore('login')
      if (change === null) store.delete('current')
      else if (change) store.put(change, 'current')
      const read = store.get('current')
      tx.oncomplete = () => resolve(read.result)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

async function decrypt(data: RecordData): Promise<string> {
  const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.iv }, data.key, data.ciphertext)
  return new TextDecoder().decode(bytes)
}

async function save(text: string): Promise<void> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text))
  const saved = await record({ key, iv, ciphertext })
  if (!saved || await decrypt(saved) !== text) throw new Error('保存失败')
}

// 只在精确匹配的问财主页面执行。保留原始过期时间，不保存设备、统计或临时 Cookie。
const inspect = `location.origin === ${JSON.stringify(WENCAI_ORIGIN)} && (async () => {
  const cookies = (await cookieStore.getAll()).filter(c =>
    c.domain === 'iwencai.com' && c.path === '/' && ${JSON.stringify(names)}.includes(c.name)
  ).map(({name,value,expires}) => ({name,value,expires})).sort((a,b) => a.name.localeCompare(b.name))
  const user = document.querySelector('.user-info')
  const label = user?.innerText.trim()
  return { cookies, state: !label ? 'loading' : label.replaceAll('退出登录', '').includes('登录') ? 'out' : 'in' }
})()`

function restore(cookies: LoginCookie[]): string {
  return `location.origin === ${JSON.stringify(WENCAI_ORIGIN)} && (() => {
    for (const c of ${JSON.stringify(cookies)}) {
      document.cookie = c.name + '=' + c.value + '; Domain=iwencai.com; Path=/; Secure; Expires=' + new Date(c.expires).toUTCString()
    }
    location.reload()
    return true
  })()`
}

// 主区与右栏共用一个分区。首次打开才可恢复，之后凭据消失表示退出，不能再次写回。
let initialized = false
let savedDigest = ''
// 只采信发起恢复或看到过登录成功的页面，避免另一个旧页签误报退出。
const rejectedSince = new WeakMap<DesktopWebviewElement, number>()
let running = false
export const LOGIN_SAVED = '问财登录已在本机加密保存'
export const LOGIN_CLEARED = '已清除本机保存的问财登录状态'
const messages = {
  idle: '', restoring: '正在恢复问财登录状态…', expired: '问财登录已失效，请重新登录',
  cleared: LOGIN_CLEARED, saved: LOGIN_SAVED,
}
let state: keyof typeof messages = 'idle'

async function synchronize(view: DesktopWebviewElement): Promise<void> {
  if (!view.getURL().startsWith(WENCAI_ORIGIN + '/')) return
  const page = await view.executeJavaScript(inspect) as { cookies: LoginCookie[]; state: 'in' | 'out' | 'loading' } | false
  if (!page) return
  // 辅助字段可能只在本次会话有效，或比核心凭据提前过期。
  const fields = persistentCookies(page.cookies)
  const active = validLogin(fields)
  if (!initialized) {
    const saved = await record()
    if (saved && !active) {
      const cookies = persistentCookies(JSON.parse(await decrypt(saved).catch(() => '[]')))
      if (validLogin(cookies) && !page.cookies.some(c => c.name === 'userid' && c.value)) {
        // 导航可能中断脚本，确认写回后才结束冷启动，以便下次轮询重试。
        if (!await view.executeJavaScript(restore(cookies))) return
        initialized = true
        state = 'restoring'
        rejectedSince.set(view, 0)
        return
      }
      await record(null)
      state = 'expired'
    }
    initialized = true
  }
  // 页面加载期间可能短暂显示登录入口。已经恢复但网站拒绝时不反复刷新。
  const since = rejectedSince.get(view)
  if (page.state === 'in' || (page.state === 'loading' && since !== undefined)) rejectedSince.set(view, 0)
  else if (page.state === 'out' && since === 0) rejectedSince.set(view, Date.now())
  if (!active) {
    if (page.state === 'out' && since !== undefined && (savedDigest || state === 'restoring')) {
      await record(null)
      savedDigest = ''
      state = 'cleared'
    }
    return
  }
  if (page.state !== 'in') {
    if (page.state === 'out' && since && Date.now() - since >= 5000 && state !== 'expired') {
      await record(null)
      savedDigest = ''
      state = 'expired'
    }
    return
  }
  const text = JSON.stringify(fields)
  const digest = String(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))
  if (digest === savedDigest) return
  await save(text)
  savedDigest = digest
  state = 'saved'
}

export function watchWencaiLogin(view: DesktopWebviewElement, report: (message: string) => void): () => void {
  let stopped = false
  const check = async () => {
    if (running || stopped) return
    running = true
    try {
      await synchronize(view)
      if (!stopped) report(messages[state])
    } catch {
      if (!stopped && view.isConnected) report('未能同步问财登录状态，将自动重试')
    } finally {
      running = false
    }
  }
  const timer = setInterval(check, 2000)
  view.addEventListener('did-finish-load', check)
  return () => {
    stopped = true
    clearInterval(timer)
    view.removeEventListener('did-finish-load', check)
  }
}
