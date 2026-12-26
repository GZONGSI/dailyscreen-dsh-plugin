import * as React from 'react'
import type { ImportBatchDetail, ImportBatchSummary, ImportStockRow } from '../contracts/api.ts'
import { effectLabel, outcomeLabel } from './labels.ts'
import { renderPager } from './pagination.tsx'
import { badge, color, metricColor, numeric, table, td, th } from './theme.ts'

export function renderBatchStocks(page: ImportBatchDetail, onPage: (offset: number) => void): React.ReactElement {
  return <>
    {renderPager({ label: '批次证券', offset: page.offset, limit: page.limit, total: page.stockTotal,
      onPage })}
    <div className="ds-import-stock-table"><table style={table} aria-label="导入明细">
      <thead>
        <tr>
          <th style={th}>位置</th>
          <th style={th}>证券名称</th>
          <th style={th}>股票代码</th>
          <th style={th}>导入结果</th>
          <th style={th}>备注</th>
        </tr>
      </thead>
      <tbody>
        {page.stocks.map((stock: ImportStockRow) => (
          <tr key={`${stock.label}-${stock.rawCode}-${stock.outcome}`}>
            <td style={td}>{stock.label}</td>
            <td style={td}>{stock.name === '' ? '—' : stock.name}</td>
            <td style={{ ...td, ...numeric }} aria-description={`原始代码：${stock.rawCode}`}>{stock.code || stock.normalizedCode || stock.rawCode}</td>
            <td style={td}>
              <span style={badge(stock.effect === 'new' ? 'subject' : stock.effect === 'reopened' ? 'warn' : 'idle')}>
                {stock.effect ? effectLabel(stock.effect) : outcomeLabel(stock.outcome)}
              </span>
            </td>
            <td style={{ ...td, color: color.muted }}>{stock.reason ?? '—'}</td>
          </tr>
        ))}
      </tbody>
    </table></div>
  </>
}

export function ImportMetrics({ batch }: { batch: ImportBatchSummary | null }): React.ReactElement {
  const counts = batch?.counts
  return (
    <dl className="ds-import-metrics">
      {([
        ['来源总数', counts?.declared], ['解析条数', counts?.parsed],
        ['去重证券', counts?.unique, metricColor.subject], ['识别证券', counts?.recognized, metricColor.subject],
        ['跳过', counts?.skipped, metricColor.warn], ['新增候选项', counts?.new, metricColor.subject],
        ['合并候选项', counts?.merged, metricColor.rule], ['重新归类', counts?.reopened, metricColor.warn],
        ['导入日', batch?.importDate],
      ] as const).map(([label, value, tone]) => (
        <div key={label}><dt>{label}</dt><dd style={{ color: value ? tone : undefined }}>{value ?? '—'}</dd></div>
      ))}
    </dl>
  )
}
