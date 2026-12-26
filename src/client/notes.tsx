/**
 * 个股笔记：快捷新增、查看全部、编辑与删除。
 *
 * 笔记按证券归属，候选与观察详情共用同一份正文。写入只动笔记；编辑与删除带上
 * 读取时的版本，冲突时保留输入并明确提示。Enter 换行，Ctrl/Cmd+Enter 保存。
 * @module client/notes
 */

import * as React from 'react'

import type { Note } from '../contracts/api.ts'
import { MAX_NOTE_CHARS } from '../contracts/api.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'
import { recoverCommand, rejected, type PendingCommand } from './commands.ts'
import { messageOf } from './error.ts'
import { DetailIcon } from './icons.tsx'
import { formatTime } from './time.ts'
import { badge, button, cardHeader, cardTitle, color, errorText, note, row, stack } from './theme.ts'

const MAX_BODY = MAX_NOTE_CHARS

interface Editor {
  id: string | null
  initial: string
  revision: number
}

interface PendingWrite extends PendingCommand {
  kind: 'save' | 'delete'
}

export interface NoteSectionProps {
  inline?: boolean
  securityId: string
  name: string
  code: string
  notes: Note[]
  noteTotal: number
  notesLimit: number
  disabled?: boolean
  onChanged: () => void | Promise<void>
  entry?: { surface: 'new' | 'all'; onClose: (notice?: string) => void }
}

/** 笔记摘要 + 全部笔记/编辑器。 */
export function NoteSection(props: NoteSectionProps): React.ReactElement {
  const [surface, setSurface] = React.useState<'new' | 'all' | null>(props.entry?.surface ?? null)
  const [editor, setEditor] = React.useState<Editor | null>(props.entry?.surface === 'new'
    ? { id: null, initial: '', revision: 0 }
    : null)
  const [draft, setDraft] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState<PendingWrite | null>(null)
  const [closing, setClosing] = React.useState<'surface' | 'editor' | null>(null)
  const [deleting, setDeleting] = React.useState<Note | null>(null)
  const [older, setOlder] = React.useState<Note[]>([])
  const [loadingOlder, setLoadingOlder] = React.useState(false)
  const [olderError, setOlderError] = React.useState<string | null>(null)
  const [focusRequest, setFocusRequest] = React.useState(props.entry?.surface === 'new' ? 1 : 0)
  const [conflict, setConflict] = React.useState(false)
  const [reloadPending, setReloadPending] = React.useState(false)
  const fieldRef = React.useRef<HTMLTextAreaElement | null>(null)
  const flight = React.useRef(false)
  const composing = React.useRef(false)
  const latest = props.notes[0]
  const shownNotes = React.useMemo(() => {
    const seen = new Set(props.notes.map((item) => item.noteId))
    return [...props.notes, ...older.filter((item) => !seen.has(item.noteId))]
  }, [props.notes, older])
  const more = shownNotes.length < props.noteTotal
  const surfaceTitle = surface === 'all' ? '全部笔记' : editor?.id ? '编辑笔记' : '新增笔记'
  const dirty = editor !== null && draft !== editor.initial

  React.useEffect(() => {
    setOlder([])
    setOlderError(null)
  }, [props.securityId, latest?.noteId])

  React.useEffect(() => {
    if (focusRequest === 0 || busy) return
    requestAnimationFrame(() => fieldRef.current?.focus())
  }, [focusRequest, busy])

  React.useEffect(() => {
    if (!reloadPending || editor === null || editor.id === null) return
    const latest = shownNotes.find((item) => item.noteId === editor.id)
    if (latest === undefined || latest.revision === editor.revision) return
    setEditor({ ...editor, initial: latest.body, revision: latest.revision })
    setReloadPending(false)
    setConflict(false)
    setNotice('已读取最新版本，草稿保留；再次保存会覆盖最新正文。')
  }, [shownNotes, reloadPending, editor])

  const start = (item: Note | null): void => {
    setEditor({
      id: item?.noteId ?? null,
      initial: item?.body ?? '',
      revision: item?.revision ?? 0,
    })
    setDraft(item?.body ?? '')
    setError(null)
    setNotice(null)
    setPending(null)
    setConflict(false)
    setReloadPending(false)
    setFocusRequest((value) => value + 1)
  }

  const dismissSurface = (notice?: string): void => {
    setSurface(null)
    props.entry?.onClose(notice)
  }

  const close = (target: 'surface' | 'editor'): void => {
    if (flight.current || busy || pending !== null) return
    if (dirty) {
      setClosing(target)
      return
    }
    setEditor(null)
    setDraft('')
    setError(null)
    setPending(null)
    if (target === 'surface') dismissSurface()
  }

  const discard = (): void => {
    const target = closing
    setClosing(null)
    setEditor(null)
    setDraft('')
    setError(null)
    setPending(null)
    if (target === 'surface') dismissSurface()
  }

  const loadOlder = async (): Promise<void> => {
    if (loadingOlder || !more) return
    setLoadingOlder(true)
    setOlderError(null)
    try {
      const page = await api.fetchNotes(props.securityId, shownNotes.length, props.notesLimit)
      setOlder((values) => [...values, ...page.notes])
    } catch (cause) {
      setOlderError(messageOf(cause))
    } finally {
      setLoadingOlder(false)
    }
  }

  const save = async (retry = false): Promise<void> => {
    if (flight.current || editor === null || (pending !== null && !retry)) return
    if (!draft.trim()) {
      setError('笔记内容不能为空')
      return
    }
    flight.current = true
    setBusy(true)
    setError(null)
    setNotice(null)
    const body = draft.slice(0, MAX_BODY)
    const operation: PendingWrite = retry && pending?.kind === 'save' ? pending : {
      kind: 'save',
      name: editor.id === null ? 'note.create' : 'note.update',
      input: editor.id === null
        ? { securityId: props.securityId, body }
        : { noteId: editor.id, body, expectedRevision: editor.revision },
      requestId: crypto.randomUUID(),
    }
    try {
      const result = await recoverCommand(operation.name, operation.input, operation.requestId, retry)
      const saved = result.note as unknown as Note | undefined
      if (saved !== undefined) {
        setOlder((values) => values.map((item) => item.noteId === saved.noteId ? saved : item))
      }
      setPending(null)
      setEditor(null)
      setDraft('')
      setConflict(false)
      await props.onChanged()
      if (surface === 'new') dismissSurface('笔记已保存。')
    } catch (cause) {
      setPending(rejected(cause) ? null : operation)
      setConflict(cause instanceof ApiFailure && cause.code === 'state-conflict')
      setError(
        rejected(cause)
          ? messageOf(cause)
          : '没有拿到确定结果；可用原请求核对，不会重复写入。',
      )
    } finally {
      flight.current = false
      setBusy(false)
    }
  }

  const remove = async (retry = false): Promise<void> => {
    if (flight.current || deleting === null || (pending !== null && !retry)) return
    flight.current = true
    setBusy(true)
    setError(null)
    const operation: PendingWrite = retry && pending?.kind === 'delete' ? pending : {
      kind: 'delete',
      name: 'note.delete',
      input: { noteId: deleting.noteId, expectedRevision: deleting.revision },
      requestId: crypto.randomUUID(),
    }
    try {
      await recoverCommand(operation.name, operation.input, operation.requestId, retry)
      setOlder((values) => values.filter((item) => item.noteId !== deleting.noteId))
      setPending(null)
      setDeleting(null)
      await props.onChanged()
    } catch (cause) {
      setPending(rejected(cause) ? null : operation)
      setError(
        rejected(cause)
          ? messageOf(cause)
          : '没有拿到确定结果；可用原请求核对，不会重复删除。',
      )
    } finally {
      flight.current = false
      setBusy(false)
    }
  }

  const form = editor === null ? null : (
    <div style={stack}>
      <label style={{ ...note, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <span>笔记内容</span>
        <textarea
          ref={fieldRef}
          aria-label="笔记内容"
          rows={7}
          maxLength={MAX_BODY}
          value={draft}
          disabled={busy || pending !== null}
          onChange={(event) => setDraft(event.target.value)}
          onCompositionStart={() => {
            composing.current = true
          }}
          onCompositionEnd={() => {
            composing.current = false
          }}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              (event.ctrlKey || event.metaKey) &&
              !event.nativeEvent.isComposing &&
              !composing.current &&
              event.keyCode !== 229
            ) {
              event.preventDefault()
              void save()
            }
          }}
          style={{
            width: '100%',
            boxSizing: 'border-box',
            resize: 'vertical',
            padding: 4,
            borderRadius: 8,
            border: `1px solid ${color.borderStrong}`,
            background: 'transparent',
            color: 'inherit',
            font: 'inherit',
          }}
        />
      </label>
      <span style={note}>Enter 换行 · Ctrl/Cmd+Enter 保存</span>
      {error === null ? null : <p style={errorText} role="alert">{error}</p>}
      {conflict && editor.id !== null ? (
        <button
          type="button"
          style={button(false)}
          disabled={busy || reloadPending}
          onClick={() => {
            setReloadPending(true)
            void props.onChanged()
          }}
        >
          {reloadPending ? '正在读取最新版本…' : '读取最新并保留草稿'}
        </button>
      ) : null}
      {pending?.kind === 'save' ? (
        <button type="button" style={button(false)} disabled={busy} onClick={() => void save(true)}>
          用原请求核对保存结果
        </button>
      ) : null}
      <div style={row}>
        <button
          type="button"
          style={button(false)}
          disabled={busy || pending !== null}
          onClick={() => close(surface === 'new' ? 'surface' : 'editor')}
        >
          取消编辑
        </button>
        <button type="button" style={button(true)} disabled={busy || pending !== null || !draft.trim()} onClick={() => void save()}>
          {busy ? '正在保存…' : editor.id === null ? '保存笔记' : '保存修改'}
        </button>
      </div>
    </div>
  )

  const actionProps = (label: string, danger = false) => props.inline
    ? { className: 'ds-observation-header-control ds-detail-icon ds-note-action', 'aria-description': label, 'aria-label': label,
        style: danger ? { color: color.error } : undefined }
    : { style: button(false, danger) }

  const notesList = (
    <ul aria-label="个股笔记列表" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
      {shownNotes.map((item) => (
        <li
          key={item.noteId}
          data-note-id={item.noteId}
          style={{ borderTop: `1px solid ${color.border}`, paddingTop: 8 }}
        >
          <p style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0 }}>{item.body}</p>
          <div style={row}>
            <span style={note}>保存于 {formatTime(item.updatedAt)} · 版本 {item.revision}</span>
            <div style={{ ...row, marginInlineStart: 'auto', flexWrap: props.inline ? 'nowrap' : 'wrap' }}>
              <button type="button" {...actionProps('编辑这条笔记')} disabled={props.disabled || busy || editor !== null}
                onClick={() => {
                  if (props.inline) setSurface('new')
                  start(item)
                }}>
                {props.inline ? <DetailIcon name="rename" /> : '编辑这条笔记'}
              </button>
              <button type="button" {...actionProps('删除这条笔记', true)} disabled={props.disabled || busy || editor !== null}
                onClick={() => {
                  setError(null)
                  setDeleting(item)
                }}>
                {props.inline ? <DetailIcon name="trash" /> : '删除这条笔记'}
              </button>
            </div>
          </div>
        </li>
      ))}
      {props.noteTotal === 0 ? <li style={note}>暂无笔记，记录你的跟踪想法。</li> : null}
    </ul>
  )

  const olderControls = (
    <div style={row}>
      {more ? (
        <button type="button" {...actionProps(loadingOlder ? '正在读取更早记录' : '加载更早记录')} disabled={loadingOlder}
          onClick={() => void loadOlder()}>
          {props.inline ? <DetailIcon name="moreBelow" /> : loadingOlder ? '正在读取更早记录…' : '加载更早记录'}
        </button>
      ) : null}
      <span style={note}>已显示 {shownNotes.length} / {props.noteTotal} 条</span>
      {olderError === null ? null : <span style={{ ...note, color: color.error }} role="alert">{olderError}</span>}
    </div>
  )

  return (
    <>
      {props.entry === undefined ? <section aria-label="个股笔记" className="ds-note-section">
        <div className="ds-note-head">
          <span className="ds-note-title">个股笔记</span>
          <span style={badge('idle')}>{props.noteTotal} 条</span>
          {props.inline || latest === undefined ? null : <span style={note}>最近保存 {formatTime(latest.updatedAt)}</span>}
          <span style={{ flex: 1 }} />
          <button type="button" {...(props.inline ? actionProps('新增笔记') : { className: 'ds-detail-link' })}
            disabled={props.disabled || busy}
            onClick={() => {
              setSurface('new')
              start(null)
            }}>
            {props.inline ? <DetailIcon name="plus" /> : '新增笔记'}
          </button>
          {props.inline ? null : <button type="button" className="ds-detail-link" disabled={props.disabled || busy}
            onClick={() => {
              setSurface('all')
              setEditor(null)
              setDraft('')
              setError(null)
              setNotice(null)
            }}>
            查看全部笔记
          </button>}
        </div>
        {props.inline ? <>{notesList}{more && olderControls}</> : latest === undefined ? (
          <span style={note}>暂无笔记；新增一条记录跟踪想法。</span>
        ) : (
          <button type="button" className="ds-note-latest" disabled={props.disabled || busy}
            aria-description={latest.body}
            onClick={() => {
              setSurface('all')
              setEditor(null)
              setDraft('')
              setError(null)
            }}>
            {latest.body.length > 80 ? `${latest.body.slice(0, 80)}…` : latest.body}
          </button>
        )}
        {notice === null ? null : <span style={note} role="status">{notice}</span>}
      </section> : null}

      {surface === null ? null : (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50, padding: 16 }}>
          <section
            role="dialog"
            aria-modal="true"
            aria-label={surfaceTitle}
            style={{ width: 'min(520px, 100%)', maxHeight: '80vh', overflow: 'auto', background: color.surface, color: color.text, border: `1px solid ${color.borderStrong}`, borderRadius: 12, padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}
          >
            <div style={cardHeader}>
              <span style={cardTitle}>{surfaceTitle}</span>
              <span style={note}>{props.name} · {props.code} · 同股跨导入日期共用</span>
              <span style={{ flex: 1 }} />
              <button type="button" data-detail-cancel="" style={button(false)} disabled={busy || pending !== null} aria-label="关闭笔记"
                onClick={() => close('surface')}>
                关闭
              </button>
            </div>
            {surface === 'all' && editor === null ? (
              <button type="button" style={button(false)} disabled={busy} onClick={() => start(null)}>
                新增笔记
              </button>
            ) : null}
            {form}
            {surface === 'all' && editor === null ? notesList : null}
            {surface === 'all' && editor === null ? olderControls : null}
            {surface === 'new' ? null : notice === null ? null : <span style={note} role="status">{notice}</span>}
            {error !== null && editor === null ? <p style={errorText} role="alert">{error}</p> : null}
          </section>
        </div>
      )}

      {closing === null ? null : (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 60, padding: 16 }}>
          <section role="dialog" aria-modal="true" aria-label="放弃未保存的修改" style={{ width: 'min(380px, 100%)', background: color.surface, color: color.text, border: `1px solid ${color.borderStrong}`, borderRadius: 12, padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <strong>放弃未保存的修改？</strong>
            <span style={note}>已保存的笔记会保留，本次未保存的内容将丢弃。</span>
            <div style={{ ...row, justifyContent: 'flex-end' }}>
              <button type="button" data-detail-cancel="" style={button(false)} onClick={() => setClosing(null)}>
                继续编辑
              </button>
              <button type="button" style={button(true)} onClick={discard}>
                放弃草稿
              </button>
            </div>
          </section>
        </div>
      )}

      {deleting === null ? null : (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 60, padding: 16 }}>
          <section role="dialog" aria-modal="true" aria-label="删除笔记" style={{ width: 'min(420px, 100%)', background: color.surface, color: color.text, border: `1px solid ${color.borderStrong}`, borderRadius: 12, padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <strong>删除这条笔记？</strong>
            <span style={note}>删除后无法恢复；归类状态与观察关系不受影响。</span>
            {error === null ? null : <p style={errorText} role="alert">{error}</p>}
            {pending?.kind === 'delete' ? (
              <button type="button" style={button(false)} disabled={busy} onClick={() => void remove(true)}>
                用原请求核对删除结果
              </button>
            ) : null}
            <div style={{ ...row, justifyContent: 'flex-end' }}>
              <button type="button" data-detail-cancel="" style={button(false)} disabled={busy || pending !== null} onClick={() => {
                setDeleting(null)
                setError(null)
                setPending(null)
              }}>
                取消
              </button>
              <button type="button" style={button(false, true)} disabled={busy || pending !== null} onClick={() => void remove()}>
                {busy ? '正在删除…' : '确认删除这条笔记'}
              </button>
            </div>
          </section>
        </div>
      )}
    </>
  )
}
