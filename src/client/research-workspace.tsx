import * as React from 'react'
import { BannerContext } from './feedback-banner.tsx'
import { MONITOR_RULE_FIELDS, MONITOR_RULE_KEYS, MONITOR_RULE_LABELS, type MonitorRuleKey } from '../contracts/monitoring.ts'
import { ToolbarPopup } from './toolbar-popup.tsx'
import { RESEARCH_DIRECTORY, type LocalResearchFile, type ResearchMethod, type ResearchFileRequest, type ResearchReceipt, type ResearchTextFile } from '../contracts/research.ts'
import {
  accessResearchFile, fetchResearchReceipts, importLocalResearch, listLocalResearch,
  listResearchMethods, localResearchDownload, previewLocalResearch,
} from './api.ts'
import { messageOf } from './error.ts'
import { candidateStateName } from './labels.ts'
import { formatValue } from './monitoring-model.ts'
import { insertNativeReference, useReferenceAttachment } from './reference.tsx'
import {
  isBuiltinMethod, listResearchFiles, openResearchFile,
  type ResearchFile,
} from './research-host.ts'
import { beijingStamp, formatTime, readFailure } from './time.ts'

const SECTIONS = { files: '成果文件', methods: '研究方法', receipts: '业务操作' } as const
type Section = keyof typeof SECTIONS

interface Props {
  active: boolean
  range?: { start: string; end: string } | null
  factsToken: number
  onOpenRule(ruleKey: MonitorRuleKey): void
  /** 打开独立「证券详情」（Q47）：不切换页签，也不写任何浏览位置。 */
  onOpenSecurityDetail?: (securityId: string) => void
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function matches(query: string, ...fields: unknown[]): boolean {
  return fields.some((field) => typeof field === 'string' && field.toLowerCase().includes(query.trim().toLowerCase()))
}

function ResearchEmpty({ title, children }: { title: string; children: React.ReactNode }) {
  return <div className="ds-research-empty">
    <svg aria-hidden="true" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
      <path d="M3 8V5a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v1M2 9h20l-2 10H4z" />
    </svg>
    <strong>{title}</strong>
    {children}
  </div>
}

// DSH 的目录操作由宿主探测和启动。文件页插槽属于会话，独立主区共用其公开路由。
const applicationNames: Record<string, string> = {
  explorer: '文件资源管理器', vscode: 'VS Code', gitbash: 'Git Bash',
  windowsterminal: 'Windows Terminal', cursor: 'Cursor', finder: 'Finder', terminal: '终端',
}

function OpenInApp({ directory }: { directory: string }) {
  const [apps, setApps] = React.useState<string[] | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  async function open(app?: string) {
    setApps(null)
    setError('')
    setBusy(true)
    try {
      if (!app) {
        const response = await fetch('open-in-app/apps', { cache: 'no-store' })
        if (!response.ok) throw new Error('DSH 暂未提供应用列表')
        const result = await response.json() as { apps: string[] }
        if (!result.apps?.length) throw new Error('DSH 未检测到可用应用')
        setApps(result.apps)
      } else {
        const response = await fetch('open-in-app/open', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ app, path: directory }),
        })
        if (!response.ok || !(await response.json()).ok) throw new Error('DSH 未能打开 ' + (applicationNames[app] ?? app))
      }
    } catch (error) { setError(messageOf(error)) }
    finally { setBusy(false) }
  }
  return <>
    <button className="ds-monitor-quiet" type="button" disabled={busy} aria-expanded={apps !== null}
      title="打开此方法所在的本地目录" onClick={() => void open()}>在应用中打开 ▾</button>
    {apps && <ToolbarPopup label="在应用中打开" onClose={() => setApps(null)}>
      {apps.map(app => <button key={app} type="button" onClick={() => void open(app)}>
        <img width="16" height="16" alt="" src={'open-in-app/icon/' + encodeURIComponent(app)}
          onError={event => { event.currentTarget.hidden = true }} />
        {applicationNames[app] ?? app}
      </button>)}
    </ToolbarPopup>}
    {error && <p role="alert">{error}</p>}
  </>
}

function LocalMethod({ method }: { method: LocalResearchFile }) {
  const [source, setSource] = React.useState('')
  const [error, setError] = React.useState('')
  const [loading, setLoading] = React.useState(false)
  async function view() {
    if (source) { setSource(''); return }
    setError('')
    setLoading(true)
    try { setSource((await previewLocalResearch(method.id, 'methods')).text) }
    catch (error) { setError(messageOf(error)) }
    finally { setLoading(false) }
  }
  const body = source.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim() || source
  return <li className="ds-research-row">
    <strong><span className="ds-research-kind">MD</span>{method.title}</strong>
    {method.description && <p>{method.description}</p>}
    <small>{method.path} · 收录于 {formatTime(method.modifiedAt)}</small>
    <div className="ds-research-actions">
      <button type="button" className="ds-monitor-quiet" disabled={loading} aria-expanded={!!source}
        onClick={() => void view()}>{source ? '收起正文' : '查看正文'}</button>
      {method.directory && <OpenInApp directory={method.directory} />}
      <a className="ds-monitor-quiet" href={localResearchDownload(method.id, 'methods')} download={method.path}>下载原件</a>
    </div>
    {error && <p role="alert">{error}</p>}
    {source && <div className="ds-research-preview">{body}</div>}
  </li>
}

function RuleReceipt({ item, onOpenRule }: { item: ResearchReceipt; onOpenRule: Props['onOpenRule'] }) {
  const before = record(item.result.before)
  const rule = record(item.result.rule)
  const key = MONITOR_RULE_KEYS.find((ruleKey) => ruleKey === rule.ruleKey)
  if (key === undefined) return <p>规则身份待确认</p>
  const changed = MONITOR_RULE_FIELDS[key].filter(({ key }) => JSON.stringify(record(before.params)[key]) !== JSON.stringify(record(rule.params)[key]))
  return <>
    <strong>{key} {MONITOR_RULE_LABELS[key].name}</strong>
    <p>规则版本 {String(before.version ?? '未知')} → {String(rule.version ?? '未知')}</p>
    {before.enabled === rule.enabled ? null : <p>{before.enabled ? '已启用' : '已停用'} → {rule.enabled ? '已启用' : '已停用'}</p>}
    {changed.map((field) => <p key={field.key}>{field.label} · {formatValue(record(before.params)[field.key])} → {formatValue(record(rule.params)[field.key])}</p>)}
    {JSON.stringify(before.scope) === JSON.stringify(rule.scope) ? null : <p>适用范围已更新，完整条件见回执详情。</p>}
    <button type="button" className="ds-monitor-quiet" onClick={() => onOpenRule(key)}>打开榜单设置</button>
  </>
}

function ReceiptRow({ item, props }: { item: ResearchReceipt; props: Props }) {
  const { result } = item
  const groupId = string(result.groupId)
  const securityId = string(result.securityId)
  const before = record(result.before)
  const results = Array.isArray(result.results) ? result.results.map(record) : []
  return <li className="ds-research-row">
    {item.commandName === 'monitoring.rule.update' ? <RuleReceipt item={item} onOpenRule={props.onOpenRule} />
      : item.commandName === 'observation.star.set' ? <>
        <strong>{string(record(result.group).name)} · {string(result.securityId)}</strong>
        <p>组内星标 · {before.starred ? '已加星' : '未加星'} → {result.starred ? '已加星' : '未加星'}</p>
        {before.reason !== result.reason ? <p>关注理由 · {string(before.reason) || '无'} → {string(result.reason) || '无'}</p> : null}
        {groupId && securityId && props.onOpenSecurityDetail ? <button type="button" className="ds-monitor-quiet"
          onClick={() => props.onOpenSecurityDetail?.(securityId)}>打开证券详情</button> : null}
      </> : item.commandName === 'observation.membership.save' ? <>
        <strong>观察关系 · {securityId}</strong>
        <p>加入 {Array.isArray(result.addedGroupIds) ? result.addedGroupIds.length : 0} 组 · 移出 {Array.isArray(result.removedGroupIds) ? result.removedGroupIds.length : 0} 组</p>
        {securityId && props.onOpenSecurityDetail ? <button type="button" className="ds-monitor-quiet"
          onClick={() => props.onOpenSecurityDetail?.(securityId)}>打开证券详情</button> : null}
      </> : <>
        <strong>{item.commandName === 'candidate.act' ? '候选归类' : '观察归类'} · 已处理 {String(result.succeeded ?? item.candidateChanges.length)} 只</strong>
        {item.candidateChanges.map((change) => {
          const security = results.find((row) => row.candidateId === change.candidateId)
          return <p key={change.candidateId}>{string(security?.name)} {change.candidateId}
            {' · '}{candidateStateName(change.before)} → {candidateStateName(change.after)}
            {props.onOpenSecurityDetail === undefined ? null : <button type="button" className="ds-monitor-quiet"
              onClick={() => props.onOpenSecurityDetail?.(change.candidateId)}>打开证券详情</button>}
          </p>
        })}
      </>}
    <small className="ds-research-time">{formatTime(item.createdAt)} · 已提交</small>
    <details><summary>技术详情</summary>
      <p>回执 {item.requestId}</p>
      <p>{item.actorId === 'web-panel' ? '工作台' : `操作者 ${item.actorId}`}</p>
      <pre>{JSON.stringify(result, null, 2)}</pre>
    </details>
  </li>
}

export function ResearchWorkspace(props: Props): React.ReactElement {
  const attachment = useReferenceAttachment()
  const sessionId = attachment?.sessionId ?? null
  const host = attachment?.host
  const [section, setSection] = React.useState<Section>('files')
  const [query, setQuery] = React.useState('')
  const [files, setFiles] = React.useState<Array<ResearchFile & { id?: string }>>([])
  const [methods, setMethods] = React.useState<ResearchMethod[]>([])
  const [receipts, setReceipts] = React.useState<ResearchReceipt[]>([])
  const [before, setBefore] = React.useState<number | null>(null)
  const [nextBefore, setNextBefore] = React.useState<number | null>(null)
  const [truncated, setTruncated] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [loadError, setLoadError] = React.useState('')
  const notify = React.useContext(BannerContext)
  const [notice, setNotice] = React.useState('')
  const [actionError, setActionError] = React.useState('')
  const [editing, setEditing] = React.useState<ResearchTextFile | null>(null)
  const [text, setText] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [revision, setRevision] = React.useState(0)
  const [lastRead, setLastRead] = React.useState<{ key: string; at: string } | null>(null)
  const [showLocal, setShowLocal] = React.useState(false)
  const [savedMethods, setSavedMethods] = React.useState<LocalResearchFile[]>([])
  const local = section !== 'receipts' && (sessionId === null || showLocal)
  const kind = section === 'methods' ? 'methods' : 'files'
  const picker = React.useRef<HTMLInputElement>(null)
  const [preview, setPreview] = React.useState<{ id: string; text: string } | null>(null)
  async function collect(source: Parameters<typeof importLocalResearch>[0]) {
    setBusy(true)
    setActionError('')
    setNotice('')
    try {
      const saved = await importLocalResearch(source, kind)
      if (local && section === 'files' && !inRange(saved.modifiedAt)) {
        setNotice(`已收录到本地 · ${saved.path}，收录时间不在所选范围内，请切换到全部日期。`)
      } else notify(`已收录到本地 · ${saved.path}`)
      if (local) {
        setQuery('')
        setPreview(null)
        setRevision(value => value + 1)
      }
    } catch (error) {
      setActionError(messageOf(error))
    } finally {
      setBusy(false)
    }
  }
  async function view(id: string) {
    if (preview?.id === id) { setPreview(null); return }
    setBusy(true)
    setActionError('')
    try { setPreview({ id, ...await previewLocalResearch(id) }) }
    catch (error) { setActionError(messageOf(error)) }
    finally { setBusy(false) }
  }
  function selectSection(key: Section) {
    setPreview(null); setSection(key); setQuery(''); setBefore(null); setNotice(''); setActionError('')
  }
  const receiptQuery = section === 'receipts' ? query : ''
  const loadKey = JSON.stringify([sessionId, section, local, receiptQuery, before])

  React.useEffect(() => {
    if (!props.active) return
    const controller = new AbortController()
    const { signal } = controller
    const current = { sessionId, host: host ?? null, inputActions: null }
    setLoading(true)
    setLoadError('')
    async function load() {
      if (local) {
        const items = await listLocalResearch(signal, kind)
        if (signal.aborted) return
        if (kind === 'methods') setSavedMethods(items)
        else { setFiles(items); setTruncated(false) }
      } else if (section === 'files') {
        const data = await listResearchFiles(current, signal)
        if (!signal.aborted) { setFiles(data.items); setTruncated(data.truncated) }
      } else if (section === 'methods') {
        const data = await listResearchMethods(sessionId!, signal)
        if (!signal.aborted) setMethods(data)
      } else {
        const data = await fetchResearchReceipts(receiptQuery.trim(), before, signal)
        if (!signal.aborted) { setReceipts(data.items); setNextBefore(data.nextBefore) }
      }
    }
    void load().then(() => {
      if (!signal.aborted) setLastRead({ key: loadKey, at: new Date().toISOString() })
    }).catch((error: unknown) => {
      if (!signal.aborted) setLoadError(messageOf(error))
    }).finally(() => {
      if (!signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [props.active, local, kind, props.factsToken, section, receiptQuery, before, revision, sessionId, host, loadKey])

  const open = (path: string): void => {
    if (attachment === null) return
    setActionError('')
    try { openResearchFile(attachment, path) } catch (error) { setActionError(messageOf(error)) }
  }

  const attach = (file: ResearchFile): void => {
    if (attachment === null) return
    setActionError('')
    const ref = /\s/u.test(file.path) ? `@"${file.path}"` : `@${file.path}`
    if (/["\u0000-\u001f]/u.test(file.path) || !insertNativeReference(attachment, {
      source: 'reference', label: file.title, appearance: 'file', ref, clipboardText: ref,
    })) {
      setActionError('未能插入文件引用，请在当前会话的输入框可编辑时重试。')
      return
    }
    notify('已将文件附到当前会话草稿。')
  }

  const edit = async (request: ResearchFileRequest): Promise<void> => {
    setBusy(true)
    setActionError('')
    setNotice('')
    try {
      const data = await accessResearchFile(request)
      setEditing(data)
      setText(data.text)
      if (request.action !== 'read' && request.action !== 'read-method') {
        if (data.archiveWarning) setNotice(data.archiveWarning)
        else notify(request.action === 'copy-method' ? '已复制到项目 Skills，可以修改后在会话中使用。' : '已保存并读回文件。')
        setRevision((value) => value + 1)
      }
    } catch (error) {
      setActionError(messageOf(error))
    } finally {
      setBusy(false)
    }
  }

  const inRange = (time: string | null) => {
    if (!props.range) return true
    const day = time ? beijingStamp(time).slice(0, 10) : ''
    return day >= props.range.start && day <= props.range.end
  }
  const visibleReceipts = receipts.filter(item => inRange(item.createdAt))
  const visibleFiles = files.filter((file) => Boolean(file.id) === local && inRange(file.modifiedAt) && matches(query, file.path, file.title, file.stamp?.purpose,
    ...(file.stamp?.objects.flatMap((item) => item ? [item.name, item.securityId] : []) ?? [])))
  const localMethods = savedMethods.filter(method => matches(query, method.title, method.description, method.path))
  const visibleMethods = methods.filter((method) => matches(query, method.name, method.description, method.whenToUse, method.path))
  const lastVisibleRead = lastRead?.key === loadKey ? lastRead : null
  const showResults = lastVisibleRead !== null

  return <section className="ds-research" aria-label="研究成果">
    <div className="ds-research-toolbar">
      <div className="ds-monitor-seg" role="group" aria-label="成果来源">
        {(Object.keys(SECTIONS) as Section[]).map((key) => <button key={key} type="button"
          aria-pressed={section === key} disabled={editing !== null || busy}
          onClick={() => selectSection(key)}>{SECTIONS[key]}</button>)}
      </div>
      {section !== 'receipts' && sessionId && !editing && <button type="button" className="ds-monitor-quiet" disabled={busy}
        onClick={() => { setShowLocal(!showLocal); selectSection(section) }}>{local ? '返回工作区' : kind === 'methods' ? '查看本地方法' : '查看本地成果'}</button>}
      {local && <>
        <input type="file" hidden ref={picker} accept={kind === 'methods' ? '.md' : '.md,.html,.docx,.pdf'} onChange={event => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) void collect(file)
        }} />
        <button type="button" className="ds-monitor-quiet" disabled={busy} onClick={() => picker.current?.click()}>{kind === 'methods' ? '导入方法' : '导入文件'}</button>
      </>}
      {!editing && <label className="ds-research-search">
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" />
        </svg>
        <input type="search" aria-label="查找研究成果"
          placeholder={section === 'files' ? '按标题、证券或文件名查找' : section === 'methods' ? '按方法名称或用途查找' : '按规则、证券或观察组查找'}
          value={query} onChange={(event) => { setQuery(event.target.value); setBefore(null) }} />
      </label>}
    </div>
    {!editing && showResults && <div className="ds-research-meta">
      <span>{section === 'files' ? `${local ? '本地' : '工作区'} · ${visibleFiles.length} 份文件` : section === 'methods' ? `${local ? '本地' : '工作区'} · ${local ? localMethods.length : visibleMethods.length} 个方法` : `本页 ${visibleReceipts.length} 条操作`}</span>
      {props.range && <span>{section === 'methods' ? '不限日期' :
        section === 'files' ? (local ? '按收录时间筛选' : '按更新时间筛选') : '按本页提交时间筛选'}</span>}
    </div>}
    {notice && <p role="status">{notice}</p>}
    {actionError && <p role="alert">{actionError}</p>}
    {editing !== null && sessionId !== null ? <div className="ds-research-editor">
      <strong>{editing.path}</strong>
      <textarea aria-label="编辑研究文件" value={text} disabled={busy} onChange={(event) => setText(event.target.value)} />
      <div className="ds-research-actions">
        <button type="button" className="ds-monitor-primary-action" disabled={busy || text === editing.text}
          onClick={() => {
            const fields = { sessionId, path: editing.path, version: editing.version, text }
            void edit(editing.methodName === undefined
              ? { action: 'save', ...fields }
              : { action: 'save-method', name: editing.methodName, ...fields })
          }}>
          {busy ? '正在保存…' : '保存文件'}
        </button>
        <button type="button" className="ds-monitor-quiet" disabled={busy} onClick={() => { setEditing(null); setActionError('') }}>
          {text === editing.text ? '返回列表' : '放弃更改并返回'}
        </button>
      </div>
    </div> : <>
      {loading ? <p role="status">正在回读{SECTIONS[section]}…</p> : loadError ? <p role="status">
        {readFailure(loadError, lastVisibleRead?.at ?? null)}
      </p> : null}
      {showResults && section === 'files' ? <>
        {visibleFiles.length === 0 && <ResearchEmpty title={query || props.range ? '没有匹配的成果' : '还没有成果文件'}>
          <p>{query || props.range ? '试试其他关键词或日期范围。' : local ? '通过 DailyScreen 保存的成果会自动收录。也可以导入 MD、HTML、DOCX 或 PDF 文件，单份不超过 8 MB。' : `请让 Agent 将研究成果保存到工作区的 ${RESEARCH_DIRECTORY}/ 目录。`}</p>
        </ResearchEmpty>}
        {truncated ? <p>宿主限制了本次目录返回数量，可在 DSH 文件树查看其余文件。</p> : null}
        <ul className="ds-research-list">{visibleFiles.map((file) => <li key={file.id ?? file.path} className="ds-research-row">
          <strong><span className="ds-research-kind">{file.path.split('.').pop()?.toUpperCase()}</span>{file.title}</strong>
          {file.path !== file.title && <small>{file.path}</small>}
          {file.modifiedAt === null ? null : <small>{file.id ? '收录于' : '更新于'} {formatTime(file.modifiedAt)}</small>}
          {file.stamp === null ? null : <>
            <p>{file.stamp.objects.filter((item) => item && typeof item.securityId === 'string')
              .map((item) => `${item.name} ${item.securityId}`).join('、')}</p>
            <small>生成于 {formatTime(string(file.stamp.generatedAtBeijing))} · 行情截至 {string(file.stamp.marketDataAsOf) || '待确认'}</small>
          </>}
          <div className="ds-research-actions">
            {file.id ? <>
              <button type="button" className="ds-monitor-quiet" disabled={busy} aria-expanded={preview?.id === file.id}
                onClick={() => void view(file.id!)}>{preview?.id === file.id ? '收起正文' : '查看正文'}</button>
              <a className="ds-monitor-quiet" download={file.path} href={localResearchDownload(file.id)}>下载原件</a>
            </> : <button type="button" className="ds-monitor-quiet" onClick={() => open(file.path)}>打开文件</button>}
            {!file.id && sessionId && <button type="button" className="ds-monitor-quiet" disabled={busy}
              onClick={() => void collect({ sessionId, path: file.path })}>收录到本地</button>}
            {!file.id && sessionId !== null && /\.(md|html)$/i.test(file.path) ? <button type="button" className="ds-monitor-quiet" disabled={busy}
              onClick={() => void edit({ action: 'read', sessionId, path: file.path })}>编辑文件</button> : null}
            {!file.id && attachment?.inputActions ? <button type="button" className="ds-monitor-quiet" onClick={() => attach(file)}>附到会话</button> : null}
          </div>
          {file.id && file.id === preview?.id && <div className="ds-research-preview">
            {preview.text.replace(/^#\s+([^\n]+)\n+/, (heading, title) => title === file.title ? '' : heading) || preview.text || '此文件暂不支持正文预览，请下载原件查看。'}
          </div>}
        </li>)}</ul>
      </> : null}
      {showResults && section === 'methods' && local && <>
        {localMethods.length === 0 && <ResearchEmpty title="没有匹配的方法"><p>试试其他关键词，或导入 Markdown 方法文件。</p></ResearchEmpty>}
        <ul className="ds-research-list">{localMethods.map(method => <LocalMethod key={method.id} method={method} />)}</ul>
      </>}
      {showResults && section === 'methods' && !local ? <>
        {visibleMethods.length === 0 ? <ResearchEmpty title={query ? '没有匹配的方法' : '暂无研究方法'}><p>{query ? '试试其他名称或用途。' : '当前会话没有可用的研究方法。'}</p></ResearchEmpty> : null}
        <ul className="ds-research-list">{visibleMethods.map((method) => {
          return <li key={method.name} className="ds-research-row">
            <strong><span className="ds-research-kind">{isBuiltinMethod(method.name) ? '内置' : '项目'}</span>/{method.name}</strong><p>{method.description}</p>
            <div className="ds-research-actions">
              {method.path === undefined ? null : <button type="button" className="ds-monitor-quiet" onClick={() => open(method.path!)}>打开 Skill</button>}
              {sessionId && method.path && !isBuiltinMethod(method.name) && <button type="button" className="ds-monitor-quiet" disabled={busy}
                onClick={() => void collect({ sessionId, name: method.name })}>收录到本地</button>}
              {sessionId !== null && method.path !== undefined && !isBuiltinMethod(method.name) ? <button type="button"
                className="ds-monitor-quiet" disabled={busy}
                onClick={() => void edit({ action: 'read-method', sessionId, name: method.name })}>编辑 Skill</button> : null}
              {sessionId !== null && isBuiltinMethod(method.name) ? <button type="button" className="ds-monitor-quiet" disabled={busy}
                onClick={() => void edit({ action: 'copy-method', sessionId, name: method.name })}>复制为项目 Skill</button> : null}
            </div>
          </li>
        })}</ul>
      </> : null}
      {showResults && section === 'receipts' ? <>
        {visibleReceipts.length === 0 ? <ResearchEmpty title="本页没有匹配的操作"><p>可调整关键词、日期范围{nextBefore !== null ? '，或查看更早操作' : ''}。</p></ResearchEmpty> : null}
        <ul className="ds-research-list">{visibleReceipts.map((item) => <ReceiptRow key={item.requestId} item={item} props={props} />)}</ul>
        <div className="ds-research-actions">
          {before === null ? null : <button type="button" className="ds-monitor-quiet" onClick={() => setBefore(null)}>返回最新</button>}
          {nextBefore === null ? null : <button type="button" className="ds-monitor-quiet" onClick={() => setBefore(nextBefore)}>更早操作</button>}
        </div>
      </> : null}
    </>}
  </section>
}
