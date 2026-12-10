import * as React from 'react'
import { MONITOR_RULE_FIELDS, MONITOR_RULE_KEYS, MONITOR_RULE_LABELS, type MonitorRuleKey } from '../contracts/monitoring.ts'
import { RESEARCH_DIRECTORY, type ResearchFileRequest, type ResearchReceipt, type ResearchTextFile } from '../contracts/research.ts'
import { accessResearchFile, fetchResearchReceipts } from './api.ts'
import { messageOf } from './error.ts'
import { candidateStateName } from './labels.ts'
import { formatValue } from './monitoring-model.ts'
import { insertNativeReference, useReferenceAttachment } from './reference.tsx'
import {
  isBuiltinMethod, listResearchFiles, listResearchMethods, openResearchFile,
  type ResearchFile, type ResearchMethod,
} from './research-host.ts'
import { beijingStamp } from './time.ts'

const SECTIONS = { files: '成果文件', methods: '研究方法', receipts: '业务操作' } as const
type Section = keyof typeof SECTIONS

interface Props {
  active: boolean
  factsToken: number
  onOpenRule(ruleKey: MonitorRuleKey): void
  onOpenCandidate?: (id: string) => void
  onOpenObservation?: (securityId: string) => void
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
        {groupId && securityId && props.onOpenObservation ? <button type="button" className="ds-monitor-quiet"
          onClick={() => props.onOpenObservation?.(securityId)}>打开观察对象</button> : null}
      </> : item.commandName === 'observation.membership.save' ? <>
        <strong>观察关系 · {securityId}</strong>
        <p>加入 {Array.isArray(result.addedGroupIds) ? result.addedGroupIds.length : 0} 组 · 移出 {Array.isArray(result.removedGroupIds) ? result.removedGroupIds.length : 0} 组</p>
        {securityId && props.onOpenObservation ? <button type="button" className="ds-monitor-quiet"
          onClick={() => props.onOpenObservation?.(securityId)}>打开观察对象</button> : null}
      </> : <>
        <strong>{item.commandName === 'candidate.act' ? '候选归类' : '观察归类'} · 已处理 {String(result.succeeded ?? item.candidateChanges.length)} 只</strong>
        {item.candidateChanges.map((change) => {
          const security = results.find((row) => row.candidateId === change.candidateId)
          return <p key={change.candidateId}>{string(security?.name)} {change.candidateId}
            {' · '}{candidateStateName(change.before)} → {candidateStateName(change.after)}
            {props.onOpenCandidate === undefined ? null : <button type="button" className="ds-monitor-quiet"
              onClick={() => props.onOpenCandidate?.(change.candidateId)}>打开候选</button>}
          </p>
        })}
      </>}
    <small>{beijingStamp(item.createdAt).slice(0, 16)} · 已提交</small>
    <details><summary>回执详情</summary>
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
  const [files, setFiles] = React.useState<ResearchFile[]>([])
  const [methods, setMethods] = React.useState<ResearchMethod[]>([])
  const [receipts, setReceipts] = React.useState<ResearchReceipt[]>([])
  const [before, setBefore] = React.useState<number | null>(null)
  const [nextBefore, setNextBefore] = React.useState<number | null>(null)
  const [truncated, setTruncated] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [loadError, setLoadError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [actionError, setActionError] = React.useState('')
  const [editing, setEditing] = React.useState<ResearchTextFile | null>(null)
  const [text, setText] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [revision, setRevision] = React.useState(0)
  const [lastRead, setLastRead] = React.useState<{ key: string; at: string } | null>(null)
  const receiptQuery = section === 'receipts' ? query : ''
  const loadKey = JSON.stringify([sessionId, section, receiptQuery, before])

  React.useEffect(() => {
    if (!props.active) return
    const controller = new AbortController()
    const { signal } = controller
    const current = { sessionId, host: host ?? null, inputActions: null }
    setLoading(true)
    setLoadError('')
    async function load() {
      if (section === 'files') {
        const data = await listResearchFiles(current, signal)
        if (!signal.aborted) { setFiles(data.items); setTruncated(data.truncated) }
      } else if (section === 'methods') {
        const data = await listResearchMethods(current, signal)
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
  }, [props.active, props.factsToken, section, receiptQuery, before, revision, sessionId, host, loadKey])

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
    setNotice('已将文件附到当前会话草稿。')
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
        setNotice(request.action === 'copy-method' ? '已复制到项目 Skills，可以修改后在会话中使用。' : '已保存并读回文件。')
        setRevision((value) => value + 1)
      }
    } catch (error) {
      setActionError(messageOf(error))
    } finally {
      setBusy(false)
    }
  }

  const visibleFiles = files.filter((file) => matches(query, file.path, file.title, file.stamp?.purpose,
    ...(file.stamp?.objects.flatMap((item) => item ? [item.name, item.securityId] : []) ?? [])))
  const visibleMethods = methods.filter((method) => matches(query, method.name, method.description, method.whenToUse, method.path))
  const lastVisibleRead = lastRead?.key === loadKey ? lastRead : null
  const showResults = (!loading && !loadError) || lastVisibleRead !== null

  return <section className="ds-research" aria-label="研究成果">
    <div className="ds-monitor-seg" role="group" aria-label="成果来源">
      {(Object.keys(SECTIONS) as Section[]).map((key) => <button key={key} type="button"
        aria-pressed={section === key} disabled={editing !== null || busy} onClick={() => {
          setSection(key); setQuery(''); setBefore(null); setNotice(''); setActionError('')
        }}>{SECTIONS[key]}</button>)}
    </div>
    {editing === null ? <input type="search" className="ds-research-search" aria-label="查找研究成果"
      placeholder={section === 'files' ? '按标题、证券或文件名查找' : section === 'methods' ? '按方法名称或用途查找' : '按规则、证券或观察组查找'}
      value={query} onChange={(event) => { setQuery(event.target.value); setBefore(null) }} /> : null}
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
        {loadError}{lastVisibleRead === null ? '' : `。保留 ${beijingStamp(lastVisibleRead.at).slice(0, 16)} 的结果。`}
      </p> : null}
      {showResults && section === 'files' ? <>
        {visibleFiles.length === 0 ? <p>{query ? '没有符合条件的成果。' : `还没有成果文件。可请 Agent 将研究保存到工作区的 ${RESEARCH_DIRECTORY}/。`}</p> : null}
        {truncated ? <p>宿主限制了本次目录返回数量，可在 DSH 文件树查看其余文件。</p> : null}
        <ul className="ds-research-list">{visibleFiles.map((file) => <li key={file.path} className="ds-research-row">
          <strong>{file.title}</strong>
          <small>{file.path}</small>
          {file.modifiedAt === null ? null : <small>更新于 {beijingStamp(file.modifiedAt).slice(0, 16)}</small>}
          {file.stamp === null ? null : <>
            <p>{file.stamp.objects.filter((item) => item && typeof item.securityId === 'string')
              .map((item) => `${item.name} ${item.securityId}`).join('、')}</p>
            <small>生成于 {string(file.stamp.generatedAtBeijing).slice(0, 16)} · 行情截至 {string(file.stamp.marketDataAsOf) || '待确认'}</small>
          </>}
          <div className="ds-research-actions">
            <button type="button" className="ds-monitor-quiet" onClick={() => open(file.path)}>打开文件</button>
            {sessionId !== null && /\.(md|html)$/i.test(file.path) ? <button type="button" className="ds-monitor-quiet" disabled={busy}
              onClick={() => void edit({ action: 'read', sessionId, path: file.path })}>编辑文件</button> : null}
            {attachment?.inputActions ? <button type="button" className="ds-monitor-quiet" onClick={() => attach(file)}>附到会话</button> : null}
          </div>
        </li>)}</ul>
      </> : null}
      {showResults && section === 'methods' ? <>
        {visibleMethods.length === 0 ? <p>没有符合条件的研究方法。</p> : null}
        <ul className="ds-research-list">{visibleMethods.map((method) => {
          return <li key={method.name} className="ds-research-row">
            <strong>/{method.name}</strong><p>{method.description}</p>
            <div className="ds-research-actions">
              {method.path === undefined ? null : <button type="button" className="ds-monitor-quiet" onClick={() => open(method.path!)}>打开 Skill</button>}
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
        {receipts.length === 0 ? <p>没有符合条件的已提交操作。</p> : null}
        <ul className="ds-research-list">{receipts.map((item) => <ReceiptRow key={item.requestId} item={item} props={props} />)}</ul>
        <div className="ds-research-actions">
          {before === null ? null : <button type="button" className="ds-monitor-quiet" onClick={() => setBefore(null)}>返回最新</button>}
          {nextBefore === null ? null : <button type="button" className="ds-monitor-quiet" onClick={() => setBefore(nextBefore)}>更早操作</button>}
        </div>
      </> : null}
    </>}
  </section>
}
