/**
 * 导入草稿：用户正在编辑的代码清单，以及待处理的选股结果交接。
 *
 * 这里只做"编辑与保存"：保存带修订号（别处改过就冲突，由用户重新载入），
 * 交接到达时先问用户怎么处理（替换/追加/保留当前编辑），草稿本身不会自动发布。
 * 只有点「提交草稿」才把它作为文本来源走正常导入，由用户明确提交后才产生候选。
 * @module client/import-draft
 */

import * as React from 'react'

import { MAX_CODE_LINES, MAX_DRAFT_CHARS, type DraftResponse, type HandoffMode } from '../contracts/api.ts'
import type { Command } from '../contracts/protocol.ts'
import * as api from './api.ts'
import { messageOf } from './error.ts'
import { badge, button, card, cardHeader, cardTitle, color, errorText, mono, note, row, stack, textButton } from './theme.ts'

export interface ImportDraftProps {
  /** 工作区是否可见：切回来时重新读一次草稿与交接。 */
  active: boolean
  /** 顶栏「刷新」的一次性回读信号：变化时重读草稿与交接，保留未保存的编辑。 */
  refreshToken?: number
  /** 有提交在途或结果未知时，草稿不能再提交（避免混用身份）。 */
  submitBlocked: boolean
  /** 用户明确提交草稿：把它作为文本来源走正常导入。 */
  onSubmitDraft: (body: string) => Promise<boolean>
  onPrefillBlocked: (blocked: boolean) => void
}

function formatStamp(value: string): string {
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString()
}

interface DraftEditor {
  view: DraftResponse | null
  base: DraftResponse['draft']
  body: string
}

interface DraftWrite {
  requestId: string
  command: Command
  message: string
}

/** 草稿卡：编辑、保存、处理交接、明确提交。 */
export function ImportDraft(props: ImportDraftProps): React.ReactElement {
  const [{ view, base, body }, setEditor] = React.useState<DraftEditor>({ view: null, base: null, body: '' })
  const [working, setWorking] = React.useState(false)
  const [unconfirmed, setUnconfirmed] = React.useState<DraftWrite | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [readError, setReadError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const alive = React.useRef(true)
  const writeInFlight = React.useRef(false)
  const loadId = React.useRef(0)
  /** 在途草稿回读：连续刷新合并成一次请求，避免旧请求的失败盖住新结果。 */
  const loadInFlight = React.useRef<Promise<void> | null>(null)

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const revision = base?.revision ?? 0
  const dirty = body !== (base?.body ?? '')
  const prefillBlocked = dirty || working || unconfirmed !== null
  const { onPrefillBlocked } = props
  React.useLayoutEffect(() => {
    onPrefillBlocked(prefillBlocked)
    return () => onPrefillBlocked(false)
  }, [onPrefillBlocked, prefillBlocked])

  const load = React.useCallback(async (discardEdits = false, reportError = true): Promise<void> => {
    const id = ++loadId.current
    try {
      const next = await api.fetchDraft()
      if (!alive.current || id !== loadId.current) return
      setEditor((current) => {
        if (!discardEdits && current.body !== (current.base?.body ?? '')) {
          return { ...current, view: next }
        }
        return { view: next, base: next.draft, body: next.draft?.body ?? '' }
      })
      setReadError(null)
    } catch (cause) {
      // 已被更新的回读取代时静默丢弃：旧请求失败不能出现在新请求成功之后。
      if (!alive.current || id !== loadId.current) return
      if (reportError) {
        setReadError(messageOf(cause))
        return
      }
      throw cause
    }
  }, [])

  const refresh = React.useCallback(async (discardEdits = false): Promise<void> => {
    if (writeInFlight.current) return
    const running = loadInFlight.current
    if (running !== null) return running
    const promise = load(discardEdits)
    loadInFlight.current = promise
    try {
      await promise
    } finally {
      if (loadInFlight.current === promise) loadInFlight.current = null
    }
  }, [load])

  React.useEffect(() => {
    if (props.active) void refresh()
  }, [props.active, props.refreshToken, refresh])

  const onEdit = (value: string): void => {
    setEditor((current) => ({ ...current, body: value }))
    setNotice(null)
  }

  const write = async (operation: DraftWrite, recovering = false): Promise<void> => {
    if (writeInFlight.current) return
    writeInFlight.current = true
    ++loadId.current
    setWorking(true)
    setError(null)
    setNotice(null)
    let committed = false
    try {
      const receipt = recovering ? await api.fetchReceipt(operation.requestId) : null
      if (receipt === null) await api.execute(operation.requestId, operation.command)
      committed = true
      await load(true, false)
      if (alive.current) {
        setUnconfirmed(null)
        setNotice(operation.message)
      }
    } catch (cause) {
      if (!alive.current) return
      if (!committed && cause instanceof api.ApiFailure && (cause.rejected || cause.code === 'not-found')) {
        setUnconfirmed(null)
        setError(messageOf(cause))
      } else {
        setUnconfirmed(operation)
        const state = committed ? '写入已确认，暂时读不到最新草稿' : '写入结果未知'
        setError(`${state}：${messageOf(cause)}。请点「核对回执并重试」。`)
      }
    } finally {
      writeInFlight.current = false
      if (alive.current) setWorking(false)
    }
  }

  const save = (nextBody: string, message: string): void => {
    void write({
      requestId: crypto.randomUUID(),
      command: { name: 'import.draft.write', input: { body: nextBody, expectedRevision: revision } },
      message,
    })
  }

  const applyHandoff = (mode: HandoffMode): void => {
    const handoff = view?.handoff
    if (handoff === null || handoff === undefined) return
    void write({
      requestId: crypto.randomUUID(),
      command: {
        name: 'import.draft.apply',
        input: { handoffId: handoff.handoffId, mode, expectedRevision: revision },
      },
      message: mode === 'keep'
        ? '已保留当前编辑，这次交接没有改动草稿。'
        : mode === 'append'
          ? '已把交接里的代码追加到草稿。'
          : '已用交接的代码替换草稿。',
    })
  }

  const submit = async (): Promise<void> => {
    if (dirty || body.trim() === '' || props.submitBlocked) return
    setWorking(true)
    setError(null)
    try {
      const submitted = await props.onSubmitDraft(body)
      if (alive.current && submitted) setNotice('已按草稿内容提交导入；候选只会在这次提交发布后出现。')
    } catch (cause) {
      if (alive.current) setError(messageOf(cause))
    } finally {
      if (alive.current) setWorking(false)
    }
  }

  const busy = working || props.submitBlocked || unconfirmed !== null
  const handoff = view?.handoff ?? null
  const tooLong = body.length > MAX_DRAFT_CHARS
  const lineCount = body.split('\n').filter((line) => line.trim() !== '').length

  return (
    <section style={card}>
      <div style={cardHeader}>
        <span style={cardTitle}>代码草稿</span>
        {base === null ? (
          <span style={badge('idle')}>还没有草稿</span>
        ) : (
          <span style={badge('ok')}>修订 {revision}</span>
        )}
        {dirty ? <span style={badge('warn')}>有未保存的修改</span> : null}
        <span style={note}>{lineCount} 行</span>
        {base === null ? null : (
          <span style={note}>保存于 {formatStamp(base.updatedAt)}</span>
        )}
      </div>
      <span style={note}>
        每行一个股票代码（前导零原样保留），也可以粘贴整张表格。保存后可随时回来继续编辑；
        只有点「提交草稿」才会识别并发布候选。
      </span>

      {handoff === null ? null : (
        <div style={{ ...stack, gap: '6px', borderTop: `1px solid ${color.border}`, paddingTop: '8px' }}>
          <div style={row}>
            <span style={badge('warn')}>新交接</span>
            <span style={note}>
              {handoff.source} · {handoff.codeCount} 个代码 · {formatStamp(handoff.createdAt)}
            </span>
          </div>
          <span style={{ ...note, ...mono }}>
            预填：{(handoff.codePreview ?? []).join(' · ')}
            {handoff.codeCount > (handoff.codePreview ?? []).length
              ? ` … 共 ${handoff.codeCount} 个`
              : ''}
          </span>
          <span style={note}>
            {dirty
              ? '当前有未保存的修改：先保存或放弃修改，再决定怎么处理这次交接。'
              : '请选择如何处理这次交接：'}
          </span>
          <div style={row}>
            <button type="button" style={button(true)} disabled={busy || dirty} onClick={() => void applyHandoff('append')}>
              追加到草稿
            </button>
            <button type="button" style={button(false)} disabled={busy || dirty} onClick={() => void applyHandoff('replace')}>
              替换草稿
            </button>
            <button type="button" style={button(false)} disabled={busy || dirty} onClick={() => void applyHandoff('keep')}>
              保留当前编辑
            </button>
          </div>
        </div>
      )}

      <textarea
        value={body}
        readOnly={working || unconfirmed !== null}
        onChange={(event) => onEdit(event.target.value)}
        spellCheck={false}
        rows={8}
        aria-label="代码草稿正文"
        placeholder={'000001\n600519\n…'}
        style={{
          width: '100%',
          boxSizing: 'border-box',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: '12px',
          lineHeight: '1.5',
          padding: '8px',
          borderRadius: '8px',
          border: `1px solid ${color.border}`,
          background: 'transparent',
          color: 'inherit',
          resize: 'vertical',
        }}
      />
      <div style={row}>
        <button
          type="button"
          style={button(true)}
          disabled={busy || tooLong || (!dirty && base !== null)}
          onClick={() => void save(body, '草稿已保存。')}
        >
          保存草稿
        </button>
        <button
          type="button"
          style={button(false)}
          disabled={busy || body.trim() === '' || dirty}
          onClick={() => void submit()}
        >
          提交草稿
        </button>
        <button type="button" style={button(false)} disabled={busy} onClick={() => void save('', '已清空草稿。')}>
          清空
        </button>
        <button
          type="button"
          style={button(false)}
          disabled={busy || !dirty}
          onClick={() => {
            setError(null)
            void refresh(true)
            setNotice(null)
          }}
        >
          放弃修改
        </button>
        {unconfirmed === null ? null : (
          <button type="button" style={button(true)} disabled={working} onClick={() => void write(unconfirmed, true)}>
            核对回执并重试
          </button>
        )}
      </div>
      {tooLong ? <p style={errorText}>草稿最多 {MAX_DRAFT_CHARS} 个字符，请删减后再保存。</p> : null}
      {lineCount > MAX_CODE_LINES ? (
        <p style={errorText}>一次最多提交 {MAX_CODE_LINES} 行代码，请拆分后再保存。</p>
      ) : null}
      {dirty ? <span style={note}>有未保存的修改：保存后才能提交，或点「放弃修改」恢复已保存的内容。</span> : null}
      {view === null ? null : <span style={note}>{view.nextStep}</span>}
      {notice === null ? null : <span style={{ ...note, ...mono }}>{notice}</span>}
      {error === null ? null : <p style={errorText} role="alert">{error}</p>}
      {readError === null ? null : (
        <p style={errorText} role="alert">
          {readError}{' '}
          <button type="button" style={textButton} disabled={working || unconfirmed !== null}
            onClick={() => void refresh()}>
            重新读取
          </button>
        </p>
      )}
    </section>
  )
}
