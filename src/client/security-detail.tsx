/**
 * 独立「证券详情」浮层（Spec Q47）：全局搜索、监控提醒、统计与研究成果引用的同一入口。
 *
 * 复用个股详情与 K 线；主区是大尺寸浮层，窄栏覆盖当前工作区。只读加载证券详情
 * （`security.detail`），不写候选队列位置、观察位置或查看标记；打开与关闭不切换
 * 业务页签，关闭后回到原页面和滚动位置。允许编辑笔记和调整观察关系，后者按 Q17、
 * Q36 同步业务状态。没有归类、上一只、下一只或继续定位操作。
 * @module client/security-detail
 */

import { DetailIcon } from './icons.tsx'
import * as React from 'react'
import { TrackingLink } from './tracking-link.ts'
import { BannerContext, useBannerHost } from './feedback-banner.tsx'

import type { ObservationSecurityDetail } from '../contracts/api.ts'
import { fetchObservationSecurity } from './api.ts'
import { messageOf } from './error.ts'
import { SecurityDetailCard } from './observation-detail.tsx'
import { button, card, note } from './theme.ts'

export interface SecurityDetailOverlayProps {
  securityId: string
  embedded?: boolean
  signalDate?: string
  signalClassification?: string | null
  /** 投研中枢回读当前业务事实，判定日及原发布依据继续由来源页提供。 */
  factsToken?: number
  navigation?: React.ReactNode
  children?: React.ReactNode
  /** 窄栏（会话右栏或窄主区）：浮层覆盖整个工作区。 */
  narrow: boolean
  onClose: () => void
  /** 笔记或观察关系变化后回读业务事实；不切换页签、不改浏览位置。 */
  onChanged?: () => void | Promise<void>
  /** 进入周期复盘；缺省不显示入口。 */
  onOpenMonitoringReview?: (input: { securityId: string }) => void
}

/** 从外部入口打开的独立证券详情；生命周期与页签无关。 */
export function SecurityDetailOverlay(props: SecurityDetailOverlayProps): React.ReactElement {
  const startTracking=React.useContext(TrackingLink)
  const { notify, banner } = useBannerHost()
  const dialog = React.useRef<HTMLDialogElement | null>(null)
  const [snapshot, setDetail] = React.useState<ObservationSecurityDetail | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const seq = React.useRef(0)
  const { securityId, onChanged } = props
  const detail = snapshot?.securityId === securityId ? snapshot : null
  const saving = React.useRef<string | null>(null)

  async function load(): Promise<void> {
    const token = ++seq.current
    setLoading(true)
    try {
      const next = await fetchObservationSecurity(securityId)
      if (token !== seq.current) return
      if (next.securityId !== securityId) throw new Error('证券详情与所选证券不一致，请重新读取。')
      setDetail(next)
      setError(null)
    } catch (cause) {
      if (token === seq.current) setError(messageOf(cause))
    } finally {
      if (token === seq.current) setLoading(false)
    }
  }

  React.useEffect(() => {
    // 本浮层保存时已主动取数，不重复处理同一次保存触发的中枢回读。
    if (saving.current !== securityId) void load()
  }, [securityId, props.factsToken])

  // 打开前记下触发入口，关闭后把焦点还回去；页面本身没有被卸载，滚动位置保持原样。
  React.useEffect(() => {
    if (props.embedded) return
    const previous = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement : null
    const element = dialog.current
    if (element !== null && !element.open) element.showModal()
    return () => previous?.focus({ preventScroll: true })
  }, [props.embedded])

  // 内层观察组和笔记面板使用自定义弹窗。沿用它们的取消按钮，保留禁用与草稿确认逻辑。
  const cancel = (event: React.SyntheticEvent<HTMLDialogElement>): void => {
    const panels = event.currentTarget.querySelectorAll('[role="dialog"][aria-modal="true"]')
    const top = panels[panels.length - 1]
    if (!top) return
    event.preventDefault()
    top.querySelector<HTMLButtonElement>('[data-detail-cancel]')?.click()
  }

  const reload = async (): Promise<void> => {
    setBusy(true)
    saving.current = securityId
    try {
      await Promise.all([load(), onChanged?.()])
    } finally {
      saving.current = null
      setBusy(false)
    }
  }

  const body = (
    <>
      {banner}
      {/* 读完再挂载判定详情，避免外层读取完成时把已经展开的日期核对收起。 */}
      {!loading && detail === null && props.children}
      {error === null ? null : <p role="alert" style={{ color: 'var(--ds-error, #b91c1c)', margin: 0 }}>
        {error}
        {detail && <> 仍显示上次读取的详情。<button type="button" style={button(false)}
          disabled={loading || busy} onClick={() => void load()}>重新读取</button></>}
      </p>}
      {loading && detail === null ? (
        <section style={card} aria-label="正在读取证券详情"><span style={note}>正在读取证券详情…</span></section>
      ) : detail === null ? (
        <section style={{ ...card, borderStyle: 'dashed' }} aria-label="没有证券详情">
          <span style={note}>没有读到这只证券的详情；可关闭后重试。</span>
          <button type="button" style={button(false)} disabled={busy} onClick={() => void load()}>重新读取</button>
        </section>
      ) : (
        <BannerContext.Provider value={notify}>
          <SecurityDetailCard
            candidate={detail}
            chartAside={props.children}
            signalDate={props.signalDate}
            signalClassification={props.signalClassification}
            onRefresh={props.signalDate || props.factsToken !== undefined ? load : undefined}
            refreshing={loading}
            busy={busy}
            groupId={null}
            onReload={reload}
            onFeedback={(message, isError) => setError(isError ? message : null)}
            {...(props.onOpenMonitoringReview === undefined ? {} : { onOpenMonitoringReview: props.onOpenMonitoringReview })}
          />
        </BannerContext.Provider>
      )}
    </>
  )
  if (props.embedded) return <>{props.navigation}{body}</>
  return (
    <dialog ref={dialog} className="ds-security-detail" data-narrow={props.narrow ? '' : undefined}
      aria-label="证券详情" onCancel={cancel}
      onKeyDown={(event) => {
        // Chromium 的原生 cancel 有时不可取消，须在 Esc 默认动作之前处理内层弹窗。
        if (event.key === 'Escape' && !event.defaultPrevented) cancel(event)
      }}
      onClose={(event) => { if (event.target === event.currentTarget) props.onClose() }}>
      <header className="ds-security-detail-header">
        <strong>证券详情</strong>
        {startTracking&&!props.navigation&&<button type="button" className="ds-observation-header-control" disabled={busy}
          onClick={()=>{props.onClose();startTracking({source:'证券详情',securityIds:[props.securityId]})}}>发起跟踪</button>}
        {props.navigation ?? <span style={note}>外部引用 · 不改变候选或观察位置</span>}
        <div style={{ flex: 1 }} />
        <button type="button" className="ds-observation-header-control ds-detail-icon" aria-label="关闭证券详情" aria-description="关闭证券详情"
          onClick={props.onClose}><DetailIcon name="close" /></button>
      </header>
      {body}
    </dialog>
  )
}
