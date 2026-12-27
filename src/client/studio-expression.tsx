import * as React from 'react'
import type { Catalog } from './hub-model.ts'
import { unbind, type Expr, type Scalar, type Study, type Metric } from './studio-model.ts'

const operations: Record<string, string> = {
  value: '常数或参数',
  close: '前复权收盘',
  lots: '原始成交量',
  text: '分类文字',
  ref: '指标库',
  read: '已有读数',
  return: '区间涨跌幅',
  volume: '区间均量',
  slope: '拟合日斜率',
  residual: '残差波动率',
  windowReturn: '首尾涨幅（N 根）',
  halfVolume: '前后半窗量比',
  cycle: '本轮回撤读数',
  knownStreak: '连续符合（已知部分）',
  priorMax: '起点至昨日最大阶段',
  require: '要求首项已知后取次项',
  greatest: '两项中较大的有效值',
  known: '是否有依据',
  add: '加',
  sub: '减',
  mul: '乘',
  div: '除以',
  abs: '绝对值',
  if: '判断分支',
  gt: '大于',
  gte: '不低于',
  lt: '小于',
  lte: '不高于',
  eq: '等于',
  ne: '不等于',
  between: '区间内（含端点）',
  all: '全部成立',
  any: '任一成立',
  not: '取反',
  mean: '均值',
  sum: '求和',
  min: '最低',
  max: '最高',
  median: '中位数',
  std: '标准差',
  drawdown: '最大回撤',
  fromHigh: '距最高',
  fromLow: '自低点反弹',
  shift: '向前偏移',
  count: '成立次数',
  streak: '连续成立天数',
  lastDate: '最近成立日期',
  onLast: '上次成立时读数',
  enter: '由否转为是',
  flip: '与昨日不同',
  since: '业务起点以来涨跌',
  at: '起点读数',
  occurrences: '累计发生次数',
  event: '当日发生',
  member: '属于观察组',
  test: '指定条件',
  group: '整组判断',
  matched: '全部入选判断',
  public: '公开项',
}
const compare: Record<string, string> = {
  add: '＋',
  sub: '−',
  div: '÷',
  mul: '×',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  eq: '=',
  ne: '≠',
}
const events: Record<string, string> = {
  selected: '入选',
  dismissed: '暂不关注',
  joined: '加入观察组',
  left: '移出观察组',
  date: '指定日期',
}
const cycleFields: Record<string, string> = {
  peak: '前高价',
  low: '低点价',
  peakDate: '前高日',
  lowDate: '低点日',
  age: '调整天数',
  depthPct: '回撤深度',
  progressPct: '修复进度',
}
const techWindows = ['slope', 'residual', 'windowReturn', 'halfVolume']
const referenceKeys = ['test', 'group', 'read', 'public']
const businessKeys = ['since', 'at', 'occurrences', 'event']
const windowKeys = [
  'sum',
  'mean',
  'median',
  'std',
  'min',
  'max',
  'shift',
  'count',
  'streak',
  'lastDate',
  'onLast',
  'drawdown',
  'fromHigh',
  'fromLow',
]
type Context = { d: Study; catalog: Catalog }
type Editor = Context & { expr: Expr; change: (x: Expr) => void; title?: string }

function choices(d: Study, op: string) {
  return op === 'test'
    ? d.groups.flatMap((g) => g.conditions)
    : op === 'group'
      ? d.groups
      : op === 'public'
        ? d.public
        : d.readings
}
export function metricRef(m: Metric, out?: string): Expr {
  return ['ref', m.id, m.version, out ?? m.definition.readings[0]!.id, { ...m.params }]
}
function defaults(op: string, d: Study, catalog: Catalog): Expr {
  const condition: Expr = ['gt', ['return', 1, 0], 0]
  const read: Expr = d.readings.length ? ['read', d.readings[0]!.id] : ['close']
  if (referenceKeys.includes(op)) return [op, choices(d, op)[0]?.id ?? '']
  if (op === 'ref') return metricRef(catalog.metrics[0]!)
  if (op === 'member') return [op, Object.keys(catalog.groups)[0] ?? '']
  if (['close', 'lots', 'matched'].includes(op)) return [op]
  if (op === 'value') return 0
  if (op === 'text') return [op, '类别']
  if (op === 'if') return [op, condition, 1, 0]
  if (op === 'between') return [op, read, 0, 1]
  if (op === 'all' || op === 'any') return [op, condition, ['gt', ['lots'], 0]]
  if (['not', 'enter', 'flip'].includes(op)) return [op, condition]
  if (op === 'abs' || op === 'known') return [op, read]
  if (op === 'knownStreak') return [op, condition]
  if (op === 'priorMax') return [op, read, ['cycle', 'lowDate', 20, 60]]
  if (op === 'cycle') return [op, 'depthPct', 20, 60]
  if (techWindows.includes(op)) return [op, 20]
  if (businessKeys.includes(op)) return op === 'at' ? [op, 'selected', '', ['close']] : [op, 'selected', '']
  if (op === 'onLast') return [op, condition, ['close'], 20]
  if (windowKeys.includes(op))
    return [op, ['count', 'streak', 'lastDate'].includes(op) ? condition : ['close'], op === 'shift' ? 1 : 20]
  if (op === 'return' || op === 'volume') return [op, 3, 0]
  return [op, read, op === 'div' || op === 'mul' ? 1 : 0]
}

export function describeExpr(expr: Expr, d: Study, catalog: Catalog): string {
  if (typeof expr === 'number') return String(expr)
  if (typeof expr === 'string') {
    if (!expr.startsWith('$')) return expr
    const f = d.params[expr.slice(1)]
    return f ? f.label + ' ' + f.default + f.unit : '待改绑 ' + expr
  }
  const [op, ...args] = expr
  const show = (a: (typeof args)[number]) => describeExpr(a as Expr, d, catalog)
  if (referenceKeys.includes(op)) return choices(d, op).find((i) => i.id === args[0])?.name ?? '待改绑'
  if (op === 'ref') {
    const m = catalog.metrics.find((m) => m.id === args[0] && m.version === args[1])
    const out = m?.definition.readings.find((r) => r.id === args[2])
    return (
      (m?.name ?? '失效引用') +
      ' v' +
      args[1] +
      ' · ' +
      (out?.name ?? '待改绑') +
      ' ' +
      Object.values(args[3] as Record<string, Scalar>)
        .map(show)
        .join(' / ')
    )
  }
  if (op === 'text') return String(args[0])
  if (op === 'member') return '属于观察组 · ' + (catalog.groups[String(args[0])] ?? args[0] ?? '请选择')
  if (businessKeys.includes(op))
    return (
      (events[String(args[0])] ?? '') +
      (catalog.groups[String(args[1])] ?? args[1] ?? '') +
      ' · ' +
      operations[op] +
      (args[2] ? ' ' + show(args[2]) : '')
    )
  if (op === 'cycle')
    return '本轮' + cycleFields[String(args[0])] + '（' + args.slice(1).map(show).join('，') + '）'
  if (compare[op]) return args.map(show).join(' ' + compare[op] + ' ')
  if (op === 'between') return show(args[0]!) + ' ∈ [' + args.slice(1).map(show).join(', ') + ']'
  if (op === 'return' || op === 'volume')
    return (
      operations[op] +
      '（' +
      show(args[0]!) +
      '，' +
      (unbind(d, args[1] as Scalar) === 0
        ? '含当日'
        : typeof args[1] === 'number'
          ? '向前偏移 ' + args[1] + ' 交易日'
          : show(args[1]!)) +
      '）'
    )
  return (operations[op] ?? op) + (args.length ? '（' + args.map(show).join('，') + '）' : '')
}

export function BoundNumber({
  d,
  value,
  title,
  change,
}: {
  d: Study
  value: Scalar
  title: string
  change: (n: Scalar) => void
}) {
  const isBound = typeof value === 'string'
  const field = isBound ? d.params[value.slice(1)] : null
  return (
    <div className="ih-actions">
      <label>
        {title}{' '}
        <input
          type="number"
          step="any"
          aria-label={title}
          disabled={isBound}
          value={Number.isFinite(unbind(d, value)) ? unbind(d, value) : ''}
          onChange={(e) => change(e.target.valueAsNumber)}
        />
      </label>
      {Object.keys(d.params).length > 0 && (
        <select
          aria-label={title + ' · 绑定参数'}
          value={isBound ? value : ''}
          onChange={(e) => change(e.target.value || unbind(d, value))}
        >
          <option value="">{isBound ? '解绑并保留 ' + unbind(d, value) + (field?.unit ?? '') : '独立数值'}</option>
          {isBound && !field && <option value={value}>失效，需改绑</option>}
          {Object.entries(d.params).map(([k, f]) => (
            <option key={k} value={'$' + k}>
              {f.label} · {f.default}
              {f.unit}
            </option>
          ))}
        </select>
      )}
    </div>
  )
}

export function Expression({ expr, d, catalog, change, title = '运算' }: Editor) {
  const [op, ...args] = Array.isArray(expr) ? expr : (['value', expr] as const)
  const metrics = catalog.metrics.filter(
    (m) => m.id !== d.id && !('legacy' in m.definition && m.definition.legacy === 'archived'),
  )
  const metric = metrics.find((m) => m.id === args[0] && m.version === args[1])
  const refs = choices(d, op)
  function part(i: number, a: (typeof args)[number]) {
    const next = [...args]
    next[i] = a
    change([op, ...next])
  }
  function scalar(i: number, name: string) {
    return <BoundNumber key={i} d={d} value={args[i] as Scalar} title={name} change={(v) => part(i, v)} />
  }
  function operand(i: number, name: string) {
    return (
      <Expression key={i} d={d} catalog={catalog} title={name} expr={args[i] as Expr} change={(x) => part(i, x)} />
    )
  }
  function operands() {
    if (op === 'value') return <BoundNumber d={d} title="取值" value={expr as Scalar} change={change} />
    if (op === 'text')
      return <input aria-label="分类文字" value={String(args[0])} onChange={(e) => part(0, e.target.value)} />
    if (op === 'member') {
      const groups = Object.entries(catalog.groups)
      return (
        <select aria-label="所属观察组" disabled={!groups.length} value={String(args[0])} onChange={(e) => part(0, e.target.value)}>
          {!catalog.groups[String(args[0])] && (
            <option value={String(args[0])} disabled hidden>{String(args[0]) || (groups.length ? '请选择观察组' : '暂无观察组')}</option>
          )}
          {groups.map(([k, n]) => (
            <option key={k} value={k}>
              {n}
            </option>
          ))}
        </select>
      )
    }
    if (referenceKeys.includes(op))
      return (
        <select aria-label="引用对象" disabled={!refs.length} value={String(args[0])} onChange={(e) => part(0, e.target.value)}>
          {!refs.some((r) => r.id === args[0]) && <option value={String(args[0])} disabled hidden>{refs.length ? '请选择有效引用' : '暂无可用引用'}</option>}
          {refs.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
      )
    if (op === 'ref') {
      const binding = args[3] as Record<string, Scalar>
      return (
        <>
          <select
            aria-label="指标及版本"
            disabled={!metrics.length}
            value={metric ? metrics.indexOf(metric) : -1}
            onChange={(e) => change(metricRef(metrics[+e.target.value]!))}
          >
            {!metric && <option value={-1} disabled hidden>{metrics.length ? '请选择有效指标' : '暂无可用指标'}</option>}
            {metrics.map((m, i) => (
              <option value={i} key={i}>
                {m.name} · v{m.version}
              </option>
            ))}
          </select>
          {metric && (
            <>
              <select aria-label="选择指标输出" value={String(args[2])} onChange={(e) => part(2, e.target.value)}>
                {metric.definition.readings.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} · {metric.units[r.id]}
                  </option>
                ))}
              </select>
              {Object.entries(metric.fields).map(([k, f]) => (
                <BoundNumber
                  key={k}
                  d={d}
                  title={f.label + '（' + f.unit + '）'}
                  value={binding[k] ?? metric.params[k]!}
                  change={(v) => part(3, { ...binding, [k]: v })}
                />
              ))}
            </>
          )}
        </>
      )
    }
    if (businessKeys.includes(op))
      return (
        <>
          <select
            aria-label="业务起点"
            value={String(args[0])}
            onChange={(e) => {
              const key = e.target.value
              change([op, key, key === 'date' ? (catalog.latest ?? '') : '', ...args.slice(2)])
            }}
          >
            {Object.entries(events).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
          {args[0] === 'date' && (
            <input
              type="date"
              aria-label="指定日期"
              value={String(args[1])}
              onChange={(e) => part(1, e.target.value)}
            />
          )}
          {(args[0] === 'joined' || args[0] === 'left') && (
            <select aria-label="起点观察组" value={String(args[1])} onChange={(e) => part(1, e.target.value)}>
              <option value="">任一观察组</option>
              {Object.entries(catalog.groups).map(([k, n]) => (
                <option key={k} value={k}>
                  {n}
                </option>
              ))}
            </select>
          )}
          {op === 'at' && operand(2, '起点采用')}
          <small>按最近一次实际日期，非交易日顺延。</small>
        </>
      )
    if (techWindows.includes(op)) return scalar(0, '观察周期（交易日）')
    if (op === 'cycle')
      return (
        <>
          <select aria-label="周期读数" value={String(args[0])} onChange={(e) => part(0, e.target.value)}>
            {Object.entries(cycleFields).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          {scalar(1, '确认前高（交易日）')}
          {scalar(2, '最长调整（交易日）')}
        </>
      )
    if (op === 'volume' || op === 'return')
      return (
        <>
          {scalar(0, '周期（交易日）')}
          {scalar(1, '截止偏移（0 含当日）')}
        </>
      )
    if (windowKeys.includes(op))
      return (
        <>
          {scalar(args.length - 1, op === 'shift' ? '向前偏移（交易日）' : '回看（交易日）')}
          {operand(0, '判断或读数')}
          {op === 'onLast' && operand(1, '事件时读数')}
        </>
      )
    return (
      <>
        {args.map((_, i) =>
          operand(
            i,
            (op === 'if' ? ['如果', '成立时', '不成立时'] : op === 'between' ? ['读数', '下限', '上限'] : [])[i] ??
              '第 ' + (i + 1) + ' 项',
          ),
        )}
        {['all', 'any'].includes(op) && (
          <div className="ih-actions">
            <button onClick={() => change([op, ...args, ['gt', ['close'], 0]])}>增加判断</button>
            {args.length > 1 && <button onClick={() => change([op, ...args.slice(0, -1)])}>移除末项</button>}
          </div>
        )}
      </>
    )
  }
  return (
    <div className="ih-expr">
      <label>
        {title}{' '}
        <select
          aria-label={title + ' · 运算'}
          value={op}
          onChange={(e) => {
            const key = e.target.value
            if (key === 'ref') change(metricRef(metrics[0]!))
            else if (compare[key] && compare[op]) change([key, ...args])
            else change(defaults(key, d, catalog))
          }}
        >
          {Object.entries(operations)
            .filter(([key]) => d.kind === 'rule' || !['group', 'test', 'public', 'matched'].includes(key))
            .map(([k, name]) => (
              <option key={k} value={k} disabled={k === 'ref' && !metrics.length}>
                {name}
              </option>
            ))}
        </select>
      </label>
      {operands()}
    </div>
  )
}
