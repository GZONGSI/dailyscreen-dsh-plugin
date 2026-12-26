import * as React from 'react'
import { API_PREFIX } from '../contracts/api.ts'
import { manageData, MARKET_REQUESTED } from './api.ts'
import { messageOf } from './error.ts'
import { PREF_CHANGED, PREFETCH } from './preferences.ts'

interface Market { stocks: number; bars: number; turnover: number; first: string | null; last: string | null }
interface Sizes { database: number; wal: number; shm: number; free: number; total: number }
interface Inventory {
  at: string; groups: Record<string, number>; sizes: Sizes; market: Market
  unknown: string[]; unknownCount: number
  backups: { name: string; label: string; at: string; size: number; protected: string }[]
}
interface Preview {
  token: string; directory: string; action: string; market?: Market; before?: string
  count?: number; bytes?: number; name?: string; skipped?: string[]; free?: number
}
interface Outcome {
  action: string; released: number; failedCount: number; failed: string[]
  prior: Sizes; sizes: Sizes; backup?: string
}

function size(n: number) {
  if (Math.abs(n) < 1024) return n + ' B'
  if (Math.abs(n) < 1048576) return (n / 1024).toFixed(1) + ' KiB'
  return (n / 1048576).toFixed(2) + ' MiB'
}

function scope(m: Market) {
  return `${m.stocks} 只 · ${m.bars} 条日线 · ${m.turnover} 条换手率` +
    (m.first ? `（${m.first} 至 ${m.last}）` : '')
}

function impact(plan: Preview) {
  if (plan.market) return (plan.before === 'all' ? '全部行情' : `早于 ${plan.before}，保留当日`) +
    ' · ' + scope(plan.market) + '。同步整理复权因子。保留监控和复盘。后续更新可能重新写入，也可能无法补齐。删除后库文件不会立即缩小。'
  if (plan.action === 'compact') return `库内空闲页 ${size(plan.free ?? 0)}。暂停读写，创建并核验临时备份后压缩，成功后移除本次临时备份。实际回收量以完成后的统计为准。`
  return (plan.name ? `删除备份 ${plan.name}，无法撤销` : '删除下载缓存，保留已入库行情，下次按需重取') +
    `。共 ${plan.count} 个文件，约 ${size(plan.bytes ?? 0)}。`
}

function Offline({ directory }: { directory: string }) {
  const [mode, setMode] = React.useState('reset')
  const [notice, setNotice] = React.useState('')
  function clearPreferences() {
    if (!window.confirm('清除当前端 DailyScreen 的启动、图表和浏览位置偏好？其他端需分别清除。')) return
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('dailyscreen.workbench.') || key === PREFETCH) localStorage.removeItem(key)
      }
      sessionStorage.removeItem('dailyscreen.write-conflict')
      window.dispatchEvent(new Event(PREF_CHANGED))
      setNotice('本端偏好已清除，其他端需分别处理。')
    } catch (error) { setNotice(messageOf(error)) }
  }
  return <details className="ds-settings-group ds-storage-danger">
    <summary>危险操作 · 清空业务或卸载清理</summary>
    <p>普通卸载保留个人数据。清理会影响共用目录的所有端，请先备份。</p>
    <label>离线操作<select value={mode} onChange={e => setMode(e.target.value)}>
      <option value="reset">清空业务数据</option><option value="purge">卸载与清除本机数据</option>
    </select></label>
    <p>{mode === 'reset' ? '删除业务库、原件和待办，含笔记、行情、监控、权限和回执。保留已有备份、程序、独立成果和本端偏好。'
      : '同时删除可确认归属的版本、备份、缓存和本地成果副本。保留宿主工作区及外部文件。卸载前可分别清除各端偏好。'}</p>
    {mode === 'purge' && <button onClick={clearPreferences}>清除本端偏好</button>}
    <p role="status">{notice}</p>
    <ol>
      <li><a href={API_PREFIX + '/settings/cleanup.py'} download="cleanup.py">下载独立清理工具</a>，保存到数据目录外。使用外部 Python 3.11 或更高版本。</li>
      <li>先{mode === 'purge' ? '在各端通过宿主移除插件' : '在所有端停用插件'}，等待 Core 正常退出。</li>
      <li>在下载目录的 PowerShell运行预览，核实范围后添加 <code>--apply --backup 目录外的新文件.zip</code>，按提示确认。</li>
    </ol>
    {directory && <code className="ds-settings-path">python -I cleanup.py {mode} '{directory.replaceAll("'", "''")}'</code>}
  </details>
}

export function StorageSettings({ directory }: { directory: string }) {
  const [data, setData] = React.useState<Inventory>()
  const [plan, setPlan] = React.useState<Preview>()
  const [before, setBefore] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const panel = React.useRef<HTMLDivElement>(null)
  const running = React.useRef(false)
  async function run(input: Record<string, string>) {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError('')
    setPlan(undefined)
    setNotice('')
    try {
      if (input.token) {
        const outcome = await manageData<Outcome>(input)
        const delta = outcome.released
        setNotice((outcome.failedCount ? `部分完成，${outcome.failedCount} 项失败，请重新预览。 ${outcome.failed.join('、')}` : '操作完成。') +
          (outcome.action === 'market' ? '行情已删除，库内空闲页可复用，压缩可回收空间。' : '') +
          (outcome.action === 'market' || outcome.action === 'compact' ?
            `数据库及伴随文件 ${size(outcome.prior.total)} → ${size(outcome.sizes.total)}。` : '') +
          (delta >= 0 ? '减少 ' + size(delta) : '增加 ' + size(-delta)) +
          (outcome.backup ? '。已保留备份 ' + outcome.backup : ''))
        window.dispatchEvent(new Event(MARKET_REQUESTED))
      } else if (input.action !== 'inventory') {
        setPlan(await manageData<Preview>(input))
        return
      }
      setData(await manageData<Inventory>({ action: 'inventory' }))
    } catch (error) {
      setError(messageOf(error) + (input.token ? '。请重新统计核对结果，已提交的删除不会因压缩失败而撤销。' : ''))
    } finally {
      running.current = false
      setBusy(false)
    }
  }
  React.useEffect(() => { void run({ action: 'inventory' }) }, [])
  React.useEffect(() => { if (plan || notice || error) panel.current?.scrollIntoView({ block: 'nearest' }) }, [plan, notice, error])
  const disabled = busy || !!plan
  return <div className="ds-storage">
    <div className="ds-storage-row"><h3>存储空间</h3>
      <button disabled={busy} onClick={() => void run({ action: 'inventory' })}>{busy ? '处理中…' : '重新统计'}</button>
    </div>
    {data && <>
      <div className="ds-settings-group">
        <div className="ds-storage-row"><span>已统计合计<small>各端共用 · {new Date(data.at).toLocaleString()}</small></span>
          <strong>{size(Object.values(data.groups).reduce((a,b) => a+b, 0))}</strong></div>
        {Object.entries(data.groups).map(([key, bytes]) => <div className="ds-storage-row" key={key}>
          <span>{key}</span><span>{size(bytes)}</span>
        </div>)}
      </div>
      {data.unknownCount > 0 && <p>{data.unknownCount} 项大小未知，已跳过 {data.unknown.join('、')}</p>}
      <p>数据库内可复用 {size(data.sizes.free)}，尚未释放到磁盘。</p>
      <div className="ds-settings-actions">
        <button disabled={disabled} onClick={() => void run({ action: 'cache' })}>清理行情缓存</button>
        <button disabled={disabled} onClick={() => void run({ action: 'compact' })}>压缩数据库</button>
      </div>
      <h3>已入库行情</h3>
      <div className="ds-settings-group">
        <label><span>清理此日期之前<small>保留所选日期及以后的行情</small></span>
          <input aria-label="清理此日期之前" type="date" value={before} disabled={disabled} onChange={e => setBefore(e.target.value)} /></label>
        <p>{scope(data.market)}</p>
        <div className="ds-settings-actions">
          <button disabled={disabled || !before} onClick={() => void run({ action: 'market', before })}>按日期清理</button>
          <button disabled={disabled} onClick={() => void run({ action: 'market', before: 'all' })}>清理全部行情</button>
        </div>
      </div>
      <details className="ds-settings-group"><summary>管理备份（{data.backups.length}）</summary>
        {data.backups.map(item => <div className="ds-storage-row" key={item.name}>
          <span aria-description={item.name}>{item.label === 'switch' ? '版本切换' : item.label ?? '未知'} · {item.at ? new Date(item.at).toLocaleString() : item.name}<br />
            {size(item.size)} {item.protected}</span>
          {!item.protected && <button disabled={disabled} onClick={() => void run({ action: 'backup', name: item.name })}>删除</button>}
        </div>)}
      </details>
    </>}
    <div ref={panel}>
      {plan && <div className="ds-storage-preview">
        <strong>确认影响所有共用端</strong><p>{plan.directory}</p><p>{impact(plan)}</p>
        {!!plan.skipped?.length && <p>保留未识别项 {plan.skipped.join('、')}</p>}
        <div className="ds-settings-actions">
          <button onClick={() => setPlan(undefined)}>取消</button>
          <button disabled={busy || plan.count === 0} onClick={() => void run({ token: plan.token })}>
            {plan.action === 'compact' ? '确认压缩' : '确认删除'}
          </button>
        </div>
      </div>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </div>
    <Offline directory={directory}/>
  </div>
}
