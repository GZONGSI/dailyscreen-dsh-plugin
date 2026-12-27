import * as React from 'react'
import type { BusinessHistory, StatsStateKey } from '../contracts/statistics.ts'
import { STATS_STATE_LABELS, STATS_ACTION_LABELS } from '../contracts/statistics.ts'
import { fetchBusinessHistory } from './api.ts'
import { BatchDialog, RecordDialog, useRecordPage } from './security-evidence.tsx'
import { renderPager } from './pagination.tsx'
import { formatTime } from './time.ts'
import { note } from './theme.ts'

const state = (key: StatsStateKey | null) => (key ? STATS_STATE_LABELS[key] : '未知')
export function BusinessRecords({
  id,
  name,
  end,
  close,
}: {
  id: string
  name: string
  end: string
  close: () => void
}) {
  const read = React.useCallback((offset: number) => fetchBusinessHistory(id, end, offset), [id, end])
  const { page, status, setOffset } = useRecordPage<BusinessHistory>(read)
  const [batch, setBatch] = React.useState('')
  return (
    <RecordDialog title="证券业务记录" onClose={close}>
      <div className="ds-records">
        <header>
          <strong>
            {name} · {id}
          </strong>
          <span>截至 {end}</span>
        </header>
        {!page ? (
          status
        ) : (
          <>
            <p style={note}>
              {page.classificationFrom
                ? '归类记录从 ' + page.classificationFrom + ' 起，更早状态未知。'
                : '缺少候选入队记录，历史状态未知。'}
              {page.observationGap && ' 观察关系在 ' + page.observationGap + ' 前存在记录缺口。'}
            </p>
            {page.items.map((e) => (
              <div className="ds-record-change" key={e.kind + e.id}>
                <time>{e.kind === 'import' ? '导入日 ' + e.day : formatTime(e.at)}</time>
                {e.kind === 'import' ? (
                  <button className="ds-detail-link" onClick={() => setBatch(e.id)}>
                    导入 · {e.name || '未命名批次'} <small>接收于 {formatTime(e.at)}</small>
                  </button>
                ) : e.kind === 'classification' ? (
                  <div>
                    {STATS_ACTION_LABELS[e.action]} · {state(e.before)} → {state(e.after)}
                  </div>
                ) : (
                  <div>
                    {e.event === 'join' ? '加入' : '移出'}「{e.name}」
                  </div>
                )}
              </div>
            ))}
            {!page.total && <p>截至所选日没有可核对的业务记录。</p>}
            {renderPager({
              label: '证券业务记录',
              offset: page.offset,
              limit: page.limit,
              total: page.total,
              onPage: setOffset,
            })}
          </>
        )}
        {batch && <BatchDialog id={batch} onClose={() => setBatch('')} />}
      </div>
    </RecordDialog>
  )
}
