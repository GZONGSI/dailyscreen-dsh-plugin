import * as React from 'react'
import { fmt, states } from './daily-model.ts'
import type { Hub } from './hub-model.ts'
import type {
  Axis,
  Breakdown,
  ChangePerformance,
  OpenGroup,
  ReadingColumn,
  Report,
} from './performance-model.ts'
import { Measures } from './performance-table.tsx'

type Props = { hub: Hub; report: Report; open: OpenGroup; change: ChangePerformance }

export function ColumnOptions({ columns }: { columns: ReadingColumn[] }) {
  return columns.map((c) => (
    <option key={c.id} value={c.id} disabled={!!c.reason}>
      {c.name}
      {c.unit && ' · ' + c.unit}
      {c.reason && '（' + c.reason + '）'}
    </option>
  ))
}

export function MissingReadings({ report }: { report: Report }) {
  const unready = report.columns.filter((c) => c.reason || c.missing.length)
  if (!unready.length) return null
  return (
    <details>
      <summary>{unready.length} 项读数有缺口或限制</summary>
      {unready.map((c) => (
        <p key={c.id}>
          {c.name} · v{c.versions.join('/v')} · {c.reason ?? '部分证据缺失'}　{c.missing.join('、')}
        </p>
      ))}
      {report.versions.length > 1 && <small>在上方选择一个方案版本，可按该版的定义统一回算。</small>}
    </details>
  )
}

function Boundaries({ axis, apply }: { axis: Axis; apply: (bounds?: number[]) => void }) {
  const [draft, setDraft] = React.useState(axis.bounds.join(', '))
  const parts = draft.trim().split(/[,，\s]+/)
  const values = parts.map(Number)
  const valid = parts.every(Boolean) && values.every(Number.isFinite)
  return (
    <div className="db-tools">
      <label>
        {axis.name} · {axis.unit}　
        <input
          type="text"
          aria-label={axis.name + '分组边界'}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="用逗号分隔"
        />
      </label>
      <button disabled={!valid || draft === axis.bounds.join(', ')} onClick={() => apply(values)}>
        应用边界
      </button>
      {axis.source === '手动边界' && <button onClick={() => apply()}>恢复默认边界</button>}
      <small>{valid ? axis.source : '请输入逗号分隔的数值'}</small>
    </div>
  )
}

function CrossTable({ data, open }: { data: Report['breakdown']; open: OpenGroup }) {
  const { x, y, cells } = data
  if (!x || !y || !cells) return null
  const title = x.name + ' × ' + y.name
  return (
    <>
      <small>
        可判定范围 · 行为{x.name}，列为{y.name}。每格为涨跌中位及有效 / 总数。
      </small>
      <div className="db-scroll ps-table">
        <table aria-label="读数交叉" className="ps-cross">
          <thead>
            <tr>
              <th>{title}</th>
              {y.labels.map((label, j) => (
                <th key={j}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {cells.map((row, i) => (
              <tr key={i}>
                <th>{x.labels[i]}</th>
                {row.map((m, j) => (
                  <td key={j}>
                    {m.total ? (
                      <button
                        className="db-link"
                        data-sign={m.median == null ? '' : Math.sign(m.median)}
                        onClick={() =>
                          open(
                            '可判定 · ' + x.name + ' ' + x.labels[i] + ' × ' + y.name + ' ' + y.labels[j],
                            m.group,
                          )
                        }
                      >
                        <b>{fmt(m.median, '%', true)}</b>
                        <small>
                          {m.count} / {m.total}
                        </small>
                      </button>
                    ) : (
                      <small>无样本</small>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}

export function Grouping({ hub, report, open, change }: Props) {
  const cross = hub.route.performance?.view === 'conditions'
  const data = report.breakdown
  const { x, y, field } = data
  const scope = cross ? '可判定范围' : report.list === 'matched' ? '全部符合' : '当日信号'
  const set = (patch: Breakdown) =>
    change({
      [cross ? 'cross' : 'breakdown']: {
        x: field,
        y: y?.id ?? '',
        bounds: x?.source === '手动边界' ? x.bounds : undefined,
        boundsY: y?.source === '手动边界' ? y.bounds : undefined,
        ...patch,
      },
    })
  const fields = cross ? report.columns.filter((c) => c.numeric) : report.columns
  const describe = (value: string) =>
    field === 'group'
      ? (hub.catalog.groups[value] ?? value)
      : field === 'state'
        ? (states[value] ?? value)
        : value
  return (
    <section className="ps-section" data-block="groups">
      <div className="db-line">
        <h3>
          {cross ? '读数交叉' : '分组表现'}{' '}
          <small>
            {scope} · 后 {report.primary} 日
          </small>
        </h3>
        <div className="db-tools">
          {(!cross || fields.length > 0) && (
            <select
              aria-label="分组字段"
              value={field}
              onChange={(e) =>
                set({ x: e.target.value, bounds: undefined, y: undefined, boundsY: undefined })
              }
            >
              {!cross && (
                <>
                  <option value="kind">命中类型</option>
                  <option value="state">判定日归类</option>
                  <option value="group">判定日观察组</option>
                </>
              )}
              <ColumnOptions columns={fields} />
            </select>
          )}
          {cross && fields.length > 1 && (
            <>
              ×{' '}
              <select
                aria-label="交叉字段"
                value={y?.id ?? ''}
                onChange={(e) => set({ y: e.target.value, boundsY: undefined })}
              >
                <option value="">仅看单指标</option>
                <ColumnOptions columns={fields.filter((c) => c.id !== field)} />
              </select>
            </>
          )}
        </div>
      </div>
      {field === 'group' && <small>同一证券日可能属于多个观察组，各组数量不可相加。</small>}
      {data.notice && <p role="status">{data.notice}</p>}
      <MissingReadings report={report} />
      {x && (
        <>
          <small>按判定日原始值分组，左闭右开。边界相等划入右组，缺值单列。</small>
          <Boundaries
            key={JSON.stringify([x.id, x.unit, x.bounds])}
            axis={x}
            apply={(bounds) => set({ bounds })}
          />
        </>
      )}
      {y && (
        <Boundaries
          key={JSON.stringify([y.id, y.unit, y.bounds])}
          axis={y}
          apply={(boundsY) => set({ boundsY })}
        />
      )}
      {cross && !fields.length ? (
        <p>没有可用的数值读数，仍可查看条件与基础表现。</p>
      ) : y ? (
        <CrossTable data={data} open={open} />
      ) : data.rows.length ? (
        <Measures
          title={x?.name ?? '分组'}
          context={scope}
          open={open}
          rows={data.rows.map((r) => ({ ...r, name: describe(r.name) }))}
        />
      ) : (
        <small>当前名单没有可分组的样本。</small>
      )}
    </section>
  )
}
