/**
 * DailyScreen 插件 client 半体：在侧栏加一个 DailyScreen 条目，主区域面板显示运行准备状态，
 * 并提供一次真实的核心调用入口。
 * @module client
 */

import * as React from 'react'

import { API_PREFIX, type ErrorResponse, type ExecuteResponse, type ReceiptResponse, type StatusPayload } from '../contracts/api.ts'

/** client 侧宿主上下文切片（只声明用到的部分）。 */
interface SlotRegistration {
  name: string
  id?: string
  key?: string
  order?: number
  label?: string | (() => string)
}

interface ClientSlots {
  inject(key: string, callback: () => () => void): () => void
  register(options: SlotRegistration, component: (props: Record<string, unknown>) => React.ReactNode): () => void
}

interface ClientContext {
  slots: ClientSlots
  effect(callback: () => () => void, label?: string): unknown
}

/** 侧栏条目与它打开的主面板共用同一个 id。 */
const PANEL_ID = 'dailyscreen'

/** 侧栏的全局面板图标槽位（list，id 与主面板 key 对应）。 */
const SIDEBAR_SLOT = 'sidebar.panellist'

/** 主区域的 keyed 面板槽位（key 是侧栏条目 id）。 */
const MAIN_SLOT = 'main'

/** 依赖的宿主 client 服务。 */
export const inject = ['slots']

/** 面板一次调用的可读记录。 */
interface CallRecord {
  at: string
  requestId: string
  status: string
  echo: string
}

function readStatusError(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const error = (body as ErrorResponse).error
    if (typeof error?.message === 'string' && error.message !== '') return error.message
  }
  return fallback
}

async function fetchStatus(): Promise<StatusPayload> {
  const response = await fetch(`${API_PREFIX}/status`, { credentials: 'same-origin', cache: 'no-store' })
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null)
    throw new Error(readStatusError(body, `状态请求失败（HTTP ${response.status}）`))
  }
  return (await response.json()) as StatusPayload
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${API_PREFIX}${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const parsed: unknown = await response.json()
  if (!response.ok) throw new Error(readStatusError(parsed, `请求失败（HTTP ${response.status}）`))
  return parsed as T
}

const styles = {
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    padding: '20px 24px',
    maxWidth: '760px',
    color: 'var(--dsw-alias-text-primary, inherit)',
    fontSize: '13px',
    lineHeight: '1.6',
  },
  header: { display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' },
  title: { fontWeight: 600, fontSize: '14px' },
  badge: (ok: boolean) => ({
    padding: '1px 8px',
    borderRadius: '999px',
    fontSize: '12px',
    border: '1px solid currentColor',
    color: ok ? 'var(--dsw-alias-text-success, #2f7d32)' : 'var(--dsw-alias-text-warning, #b26a00)',
  }),
  actions: { display: 'flex', gap: '8px', flexWrap: 'wrap' },
  button: (primary: boolean) => ({
    padding: '4px 10px',
    borderRadius: '6px',
    border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.4))',
    background: primary ? 'var(--dsw-alias-bg-accent, rgba(64,128,255,0.14))' : 'transparent',
    color: 'inherit',
    fontSize: '13px',
    cursor: 'pointer',
  }),
  grid: {
    display: 'grid',
    gridTemplateColumns: 'max-content 1fr',
    columnGap: '10px',
    rowGap: '2px',
    fontSize: '12px',
  },
  label: { color: 'var(--dsw-alias-text-secondary, rgba(128,128,128,0.9))', whiteSpace: 'nowrap' as const },
  value: { wordBreak: 'break-all' as const, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
  list: { margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: '2px' },
  note: { fontSize: '12px', color: 'var(--dsw-alias-text-secondary, rgba(128,128,128,0.9))' },
  error: { fontSize: '12px', color: 'var(--dsw-alias-text-danger, #c62828)', whiteSpace: 'pre-wrap' as const },
} satisfies Record<string, React.CSSProperties | ((...args: never[]) => React.CSSProperties) | Record<string, unknown>>

function Row(props: { label: string; children: React.ReactNode }): React.ReactElement {
  return (
    <>
      <span style={styles.label as React.CSSProperties}>{props.label}</span>
      <span style={styles.value as React.CSSProperties}>{props.children}</span>
    </>
  )
}

function DailyScreenPanel(): React.ReactElement {
  const [status, setStatus] = React.useState<StatusPayload | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [lastCall, setLastCall] = React.useState<CallRecord | null>(null)
  // 传输断了只代表结果未知：用同一个 requestId 重试，绝不换身份盲目重发。
  const [pendingRequestId, setPendingRequestId] = React.useState<string | null>(null)
  const alive = React.useRef(true)

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const refresh = React.useCallback(async () => {
    try {
      const next = await fetchStatus()
      if (alive.current) {
        setStatus(next)
        setError(null)
      }
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  const onRetry = async (): Promise<void> => {
    setBusy(true)
    try {
      const next = await postJson<StatusPayload>('/retry', {})
      if (alive.current) {
        setStatus(next)
        setError(null)
      }
    } catch (cause) {
      const next = await fetchStatus().catch(() => null)
      if (alive.current) {
        if (next !== null) setStatus(next)
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const onCall = async (): Promise<void> => {
    const requestId = pendingRequestId ?? crypto.randomUUID()
    setBusy(true)
    try {
      const response = await postJson<ExecuteResponse>('/execute', {
        requestId,
        command: { name: 'smoke.echo', input: { message: '来自工作台的一次真实调用' } },
      })
      // 回执单独再读一次，确认它真的落库了，而不是只拿到内存里的返回。
      const receipt = await fetch(`${API_PREFIX}/receipt?requestId=${encodeURIComponent(response.requestId)}`, {
        credentials: 'same-origin',
        cache: 'no-store',
      }).then((res) => (res.ok ? (res.json() as Promise<ReceiptResponse>) : null))
      const echo = typeof response.result.echo === 'string' ? response.result.echo : ''
      if (alive.current) {
        setLastCall({
          at: new Date().toLocaleTimeString(),
          requestId: response.requestId,
          status: receipt === null ? `${response.status}（回执读取失败）` : `${receipt.receipt.status}`,
          echo,
        })
        setPendingRequestId(null)
        setError(null)
      }
      await refresh()
    } catch (cause) {
      if (alive.current) {
        // 未拿到确定结果：留住这次的身份，交给用户决定重试。
        setPendingRequestId(requestId)
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const ready = status?.ready === true
  const nextStep = status?.python.nextStep
  const startupError = status?.worker.phase === 'failed' ? status.worker.lastExit?.reason : undefined

  return (
    <div style={styles.root as React.CSSProperties}>
      <div style={styles.header as React.CSSProperties}>
        <span style={styles.title as React.CSSProperties}>DailyScreen</span>
        <span style={styles.badge(ready) as React.CSSProperties}>{ready ? 'Python 环境就绪' : '运行准备未完成'}</span>
        {status === null ? null : <span style={styles.note as React.CSSProperties}>插件 {status.plugin.version}</span>}
      </div>

      <div style={styles.actions as React.CSSProperties}>
        <button type="button" style={styles.button(true) as React.CSSProperties} disabled={busy} onClick={() => void onCall()}>
          {pendingRequestId === null ? '执行一次测试调用' : '用原 requestId 重试'}
        </button>
        <button type="button" style={styles.button(false) as React.CSSProperties} disabled={busy} onClick={() => void refresh()}>
          刷新状态
        </button>
        <button type="button" style={styles.button(false) as React.CSSProperties} disabled={busy} onClick={() => void onRetry()}>
          重新准备并重试
        </button>
      </div>

      {error === null ? null : <div style={styles.error as React.CSSProperties}>{error}</div>}
      {error === null && startupError !== undefined ? <div style={styles.error as React.CSSProperties}>{startupError}</div> : null}
      {pendingRequestId === null ? null : (
        <div style={styles.note as React.CSSProperties}>上一次调用没有拿到确定结果，重试会沿用 requestId {pendingRequestId}</div>
      )}
      {nextStep === undefined ? null : <div style={styles.note as React.CSSProperties}>下一步：{nextStep}</div>}

      <div style={styles.grid as React.CSSProperties}>
        <Row label="数据目录">{status?.isolation.dataDir ?? '（待解析）'}</Row>
        <Row label="DSH Home">{status?.isolation.dshHome ?? '（待解析）'}</Row>
        <Row label="Python">{status === null ? '（待检测）' : `${status.python.executable ?? '未找到'}（${status.python.source}）`}</Row>
        <Row label="Worker">
          {status === null ? '（未启动）' : `${status.worker.phase}${status.worker.pid === undefined ? '' : ` · pid ${status.worker.pid}`} · 重启 ${status.worker.restartCount} 次`}
        </Row>
        <Row label="宿主进程">pid {status?.isolation.hostPid ?? '—'}</Row>
      </div>

      <ul style={styles.list as React.CSSProperties}>
        {(status?.python.checks ?? []).map((check) => (
          <li key={check.name} style={styles.note as React.CSSProperties}>
            {check.ok ? '✓' : '✗'} {check.name}：{check.detail}
          </li>
        ))}
      </ul>

      {lastCall === null ? null : (
        <div style={styles.note as React.CSSProperties}>
          上次调用 {lastCall.at} · requestId {lastCall.requestId} · 回执 {lastCall.status}
          {lastCall.echo === '' ? '' : ` · 回显「${lastCall.echo}」`}
        </div>
      )}

      <div style={styles.note as React.CSSProperties}>
        插件停用后 worker 会自行收尾；同一数据目录同时只有一个活动的核心进程。
      </div>
    </div>
  )
}

/** 侧栏条目的图标（尺寸与选中态由宿主传入）。 */
function DailyScreenIcon(props: { size?: number; active?: boolean }): React.ReactElement {
  const size = props.size ?? 18
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={props.active === true ? 2 : 1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="13" rx="2" />
      <path d="M7 20h10" />
      <path d="M7 8.5h4l2 3 2-5 2 2h0" />
    </svg>
  )
}

/**
 * client 半体加载入口：在侧栏加一个 DailyScreen 条目，点击后在主区域打开工作台。
 * @param ctx - 宿主 client 上下文。
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(
    () =>
      ctx.slots.inject(SIDEBAR_SLOT, () =>
        ctx.slots.register({ name: SIDEBAR_SLOT, id: PANEL_ID, order: 40, label: () => 'DailyScreen' }, DailyScreenIcon),
      ),
    'dailyscreen:sidebar',
  )
  ctx.effect(
    () => ctx.slots.inject(MAIN_SLOT, () => ctx.slots.register({ name: MAIN_SLOT, key: PANEL_ID }, DailyScreenPanel)),
    'dailyscreen:panel',
  )
}
