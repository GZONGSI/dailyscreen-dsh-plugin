import * as React from 'react'
import type { Catalog } from './hub-model.ts'
import { describeExpr, Expression, metricRef } from './studio-expression.tsx'
import {
  parameterUses,
  freshId,
  readingUses,
  removeReading,
  type Study,
  type Reading,
  type Trial,
  type Expr,
} from './studio-model.ts'

type Change = (update: (next: Study) => void) => void
type Editor = { d: Study; catalog: Catalog; change?: Change; trial?: Trial; addMetric?: () => void }
const modes = { all: '全部满足', any: '任一满足' } as const
const newTest = (d: Study): Reading => ({
  id: freshId(),
  name: '新条件',
  expr: ['gt', d.readings[0] ? ['read', d.readings[0].id] : ['close'], 0],
})

function Mode({
  value,
  update,
  title,
}: {
  value?: 'all' | 'any'
  update?: (v: 'all' | 'any') => void
  title: string
}) {
  return update ? (
    <select
      value={value ?? 'all'}
      aria-label={title}
      onChange={(e) => update(e.target.value as 'all' | 'any')}
    >
      <option value="all">全部满足</option>
      <option value="any">任一满足</option>
    </select>
  ) : (
    <small>{modes[value ?? 'all']}</small>
  )
}

function Item({
  item,
  d,
  catalog,
  change,
  locate,
  remove,
  children,
  passed,
  trial,
}: Editor & {
  item: Reading
  locate: (s: Study) => Reading
  remove?: () => void
  children?: React.ReactNode
  passed?: number
}) {
  const text = describeExpr(item.expr, d, catalog)
  if (!change)
    return (
      <div className="ih-evidence">
        <div>
          <b>{item.name}</b> {item.paused && <small>已暂停</small>}
          <small>{text}</small>
        </div>
        <div>
          {passed != null && trial && (
            <div className="ih-pass">
              <small>
                <b>{passed}</b> 只达标
              </small>
              <div className="ih-progress">
                <i style={{ width: (100 * passed) / Math.max(1, trial.subjects) + '%' }} />
              </div>
            </div>
          )}
          {children}
        </div>
      </div>
    )
  return (
    <details className="ih-block">
      <summary>
        {item.name || '待命名'} {item.paused && ' · 已暂停'}
        <small>{text}</small>
      </summary>
      <div className="ih-stack">
        <div className="ih-head">
          <label>
            名称{' '}
            <input
              value={item.name}
              maxLength={80}
              onChange={(e) =>
                change((s) => {
                  locate(s).name = e.target.value
                })
              }
            />
          </label>
          {remove && <button onClick={remove}>移除</button>}
        </div>
        <Expression
          expr={item.expr}
          d={d}
          catalog={catalog}
          change={(expr) =>
            change((s) => {
              locate(s).expr = expr
            })
          }
        />
        {children}
      </div>
    </details>
  )
}

export function Readings(props: Editor) {
  const { catalog, d, change, addMetric } = props
  const [remove, setRemove] = React.useState('')
  const [replace, setReplace] = React.useState('')
  const [search, setSearch] = React.useState('')
  const metrics = catalog.metrics.filter(
    (m) =>
      m.id !== d.id &&
      !('legacy' in m.definition && m.definition.legacy === 'archived') &&
      [m.name, m.definition.meaning, ...(m.definition.keywords ?? [])].join(' ').includes(search),
  )
  const uses = change && remove ? readingUses(d, remove) : []
  return (
    <div className="ih-stack">
      <h3>
        {d.kind === 'rule' ? '可用读数' : '输出读数'} · {d.readings.length}
      </h3>
      <div>
        {d.readings.map((r, i) => (
          <Item
            {...props}
            key={r.id}
            item={r}
            locate={(s) => s.readings[i]!}
            remove={
              change
                ? () => {
                    setRemove(r.id)
                    setReplace('')
                  }
                : undefined
            }
          >
            {change && d.kind === 'rule' && (
              <div className="ih-actions">
                <label>
                  <input
                    type="checkbox"
                    checked={d.display.columns.includes(r.id)}
                    onChange={() =>
                      change((s) => {
                        s.display.columns = s.display.columns.includes(r.id)
                          ? s.display.columns.filter((k) => k !== r.id)
                          : [...s.display.columns, r.id]
                      })
                    }
                  />
                  展示
                </label>
                <button
                  aria-pressed={d.display.sort === r.id}
                  onClick={() =>
                    change((s) => {
                      s.display.sort = r.id
                    })
                  }
                >
                  默认排序
                </button>
                <select
                  aria-label="将读数用于"
                  value=""
                  onChange={(e) =>
                    change((s) => {
                      const id = e.target.value
                      const expr: Expr =
                        props.trial?.units[r.id] === '是/否' ? ['read', r.id] : ['gt', ['read', r.id], 0]
                      if (id === 'signal') s.signal = ['enter', expr]
                      else if (id === 'label') s.labels.push({ id: freshId(), name: r.name, expr })
                      else {
                        if (!s.groups.length)
                          s.groups.push({ id: freshId(), name: '入选条件', conditions: [] })
                        const group = s.groups.find((g) => g.id === id) ?? s.groups[0]!
                        group.conditions.push({ id: freshId(), name: r.name, expr })
                      }
                    })
                  }
                >
                  <option disabled value="" hidden>
                    设为条件、标签或信号
                  </option>
                  {d.groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      加入「{g.name}」
                    </option>
                  ))}
                  {!d.groups.length && <option value="new">设为入选条件</option>}
                  <option value="label">用于分类</option>
                  <option value="signal">用于进入信号</option>
                </select>
              </div>
            )}
          </Item>
        ))}
      </div>
      {change && remove && (
        <div className="ih-summary" role="alertdialog" aria-label="移除读数">
          <b>移除「{d.readings.find((r) => r.id === remove)?.name}」</b>
          <p>{uses.length ? '受影响项 · ' + uses.join('、') : '没有其他引用。'}</p>
          {!!uses.length && (
            <select aria-label="改绑到其他读数" value={replace} onChange={(e) => setReplace(e.target.value)}>
              <option value="">一并移除依赖，信号失效时恢复默认</option>
              {d.readings
                .filter((r) => r.id !== remove)
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    改绑到 {r.name}
                  </option>
                ))}
            </select>
          )}
          <div className="ih-actions">
            <button onClick={() => setRemove('')}>取消</button>
            <button
              onClick={() => {
                change((s) => Object.assign(s, removeReading(s, remove, replace || undefined)))
                setRemove('')
              }}
            >
              {replace ? '改绑并移除' : '确认移除'}
            </button>
          </div>
        </div>
      )}
      {change && (
        <>
          <div className="ih-actions">
            <button
              onClick={() =>
                change((s) => s.readings.push({ id: freshId(), name: '新读数', expr: ['close'] }))
              }
            >
              添加读数
            </button>
            {addMetric && <button onClick={addMetric}>新建临时指标</button>}
          </div>
          <details className="ih-block">
            <summary>引用指标库的读数</summary>
            <div className="ih-stack">
              <input
                type="search"
                aria-label="查找可用指标"
                placeholder="问题、指标名或检索词"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              {metrics.map((m) => (
                <div className="ih-stack" key={m.id + m.version}>
                  <h3>
                    {m.name} · v{m.version}
                  </h3>
                  <div className="ih-actions">
                    {m.definition.readings.map((r) => (
                      <button
                        key={r.id}
                        onClick={() =>
                          change((s) =>
                            s.readings.push({ name: r.name, id: freshId(), expr: metricRef(m, r.id) }),
                          )
                        }
                      >
                        添加{r.name} · {m.units[r.id]}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {!metrics.length && <p>无匹配指标。</p>}
            </div>
          </details>
        </>
      )}
    </div>
  )
}

export function Conditions(props: Editor) {
  const { d, change, trial } = props
  return (
    <div className="ih-stack">
      <div className="ih-head">
        <h3>入选条件</h3>
        <Mode
          title="组间关系"
          value={d.mode}
          update={
            change
              ? (v) =>
                  change((s) => {
                    s.mode = v
                  })
              : undefined
          }
        />
      </div>
      {!d.groups.some((g) => !g.paused && g.conditions.some((c) => !c.paused)) && (
        <p>没有有效条件。可浏览范围，启用扫描前须添加条件。</p>
      )}
      {d.groups.map((g, i) => (
        <section className="ih-group" key={g.id} data-paused={g.paused}>
          <header className="ih-head">
            {change ? (
              <input
                aria-label="条件组名称"
                value={g.name}
                onChange={(e) =>
                  change((s) => {
                    s.groups[i]!.name = e.target.value
                  })
                }
              />
            ) : (
              <h3>
                {g.name} {g.exclude ? ' · 排除' : ''} {g.paused ? ' · 已暂停' : ''}
              </h3>
            )}
            <Mode
              value={g.mode}
              title="组内关系"
              update={
                change
                  ? (v) =>
                      change((s) => {
                        s.groups[i]!.mode = v
                      })
                  : undefined
              }
            />
          </header>
          {change && (
            <div className="ih-actions">
              <label>
                <input
                  type="checkbox"
                  checked={!!g.exclude}
                  onChange={() =>
                    change((s) => {
                      s.groups[i]!.exclude = !g.exclude
                    })
                  }
                />
                排除这组
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={!!g.paused}
                  onChange={() =>
                    change((s) => {
                      s.groups[i]!.paused = !g.paused
                    })
                  }
                />
                暂停整组
              </label>
              <button onClick={() => change((s) => s.groups.splice(i, 1))}>移除组</button>
            </div>
          )}
          {g.conditions.map((c, j) => (
            <Item
              {...props}
              key={c.id}
              item={c}
              locate={(s) => s.groups[i]!.conditions[j]!}
              passed={trial?.items.filter((r) => r.tests?.[c.id]).length}
              remove={change ? () => change((s) => s.groups[i]!.conditions.splice(j, 1)) : undefined}
            >
              {change && (
                <label>
                  <input
                    type="checkbox"
                    checked={!!c.paused}
                    onChange={() =>
                      change((s) => {
                        s.groups[i]!.conditions[j]!.paused = !c.paused
                      })
                    }
                  />
                  暂停条件
                </label>
              )}
            </Item>
          ))}
          {change && (
            <button onClick={() => change((s) => s.groups[i]!.conditions.push(newTest(s)))}>添加条件</button>
          )}
        </section>
      ))}
      {change && (
        <button
          onClick={() =>
            change((s) =>
              s.groups.push({ id: freshId(), name: '入选条件 ' + (s.groups.length + 1), conditions: [] }),
            )
          }
        >
          添加条件组
        </button>
      )}
      {(change || d.labels.length > 0) && (
        <>
          <h3>分类标签</h3>
          <p>按顺序采用第一个成立的标签，仅作说明。</p>
        </>
      )}
      {d.labels.map((l, i) => (
        <Item
          {...props}
          item={l}
          key={l.id}
          locate={(s) => s.labels[i]!}
          remove={change ? () => change((s) => s.labels.splice(i, 1)) : undefined}
        >
          {change && (
            <select
              aria-label={l.name + '用作入选条件'}
              value=""
              onChange={(e) =>
                change((s) => {
                  const group = s.groups.find((g) => g.id === e.target.value)
                  const condition = { ...s.labels.splice(i, 1)[0]!, id: freshId() }
                  if (group) group.conditions.push(condition)
                  else
                    s.groups.push({
                      id: freshId(),
                      name: '入选条件 ' + (s.groups.length + 1),
                      conditions: [condition],
                    })
                })
              }
            >
              <option value="" disabled hidden>
                改为入选条件
              </option>
              {d.groups.map((g) => (
                <option key={g.id} value={g.id}>
                  移入「{g.name}」
                </option>
              ))}
              <option value="@new">移入新条件组</option>
            </select>
          )}
        </Item>
      ))}
      {change && (
        <button onClick={() => change((s) => s.labels.push({ ...newTest(s), name: '新标签' }))}>
          添加分类标签
        </button>
      )}
    </div>
  )
}

export function Outputs(props: Editor) {
  const { d, catalog, change } = props
  const signal = d.signal ?? ['enter', ['matched']]
  return (
    <div className="ih-stack">
      <h3>信号触发</h3>
      <p>{describeExpr(signal, d, catalog)}</p>
      {change && (
        <Expression
          d={d}
          catalog={catalog}
          expr={signal}
          change={(x) =>
            change((s) => {
              s.signal = x
            })
          }
        />
      )}
      <h3>供方案使用的状态与事件</h3>
      <p>状态表示当日成立，事件记录某天的变化。公开项可独立于入选条件。</p>
      {d.public.map((o, i) => (
        <Item
          {...props}
          key={o.id}
          item={o}
          locate={(s) => s.public[i]!}
          remove={change ? () => change((s) => s.public.splice(i, 1)) : undefined}
        >
          {change ? (
            <div className="ih-fields">
              <label>
                公开为
                <select
                  value={o.kind}
                  onChange={(e) =>
                    change((s) => {
                      s.public[i]!.kind = e.target.value as 'state' | 'event'
                    })
                  }
                >
                  <option value="state">状态</option>
                  <option value="event">事件</option>
                </select>
              </label>
              <label>
                时间和证据
                <input
                  value={o.description ?? ''}
                  onChange={(e) =>
                    change((s) => {
                      s.public[i]!.description = e.target.value
                    })
                  }
                />
              </label>
            </div>
          ) : (
            <small>
              {o.kind === 'state' ? '状态' : '事件'} {o.description}
            </small>
          )}
        </Item>
      ))}
      {change && (
        <div className="ih-actions">
          <button
            onClick={() =>
              change((s) =>
                s.public.push({ id: freshId(), name: '新状态', expr: ['matched'], kind: 'state' }),
              )
            }
          >
            公开状态
          </button>
          <button
            onClick={() =>
              change((s) =>
                s.public.push({
                  id: freshId(),
                  name: '进入状态',
                  expr: [
                    'enter',
                    s.public.find((r) => r.kind === 'state')
                      ? ['public', s.public.find((r) => r.kind === 'state')!.id]
                      : ['matched'],
                  ],
                  kind: 'event',
                }),
              )
            }
          >
            公开事件
          </button>
        </div>
      )}
      <h3>展示与排序</h3>
      {change ? (
        <div className="ih-fields">
          <label>
            默认排序
            <select
              value={d.display.sort}
              onChange={(e) =>
                change((s) => {
                  s.display.sort = e.target.value
                })
              }
            >
              {d.readings.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            顺序
            <select
              value={d.display.direction}
              onChange={(e) =>
                change((s) => {
                  s.display.direction = e.target.value as 'asc' | 'desc'
                })
              }
            >
              <option value="asc">从小到大</option>
              <option value="desc">从大到小</option>
            </select>
          </label>
          <label>
            走势图天数
            <select
              value={d.display.chart}
              onChange={(e) =>
                change((s) => {
                  s.display.chart = +e.target.value
                })
              }
            >
              {[20, 60, 120, 250].map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
        </div>
      ) : (
        <p>
          {d.readings.find((r) => r.id === d.display.sort)?.name} ·{' '}
          {d.display.direction === 'asc' ? '升序' : '降序'} · {d.display.chart} 日
        </p>
      )}
      <div className="ih-actions">
        {d.readings.map((r) =>
          change ? (
            <label key={r.id}>
              <input
                type="checkbox"
                checked={d.display.columns.includes(r.id)}
                onChange={() =>
                  change((s) => {
                    s.display.columns = d.display.columns.includes(r.id)
                      ? d.display.columns.filter((k) => k !== r.id)
                      : [...d.display.columns, r.id]
                  })
                }
              />
              {r.name}
            </label>
          ) : d.display.columns.includes(r.id) ? (
            <span key={r.id}>{r.name}</span>
          ) : null,
        )}
      </div>
    </div>
  )
}

export function ParameterEditor({ d, change }: Editor) {
  const keys = Object.keys(d.params)
  return (
    <div className="ih-stack">
      <h3>参数联动</h3>
      <p>修改共享值会改变以下绑定项。需单独保留当前值时，在读数或条件中解绑。</p>
      {Object.entries(d.params).map(([key, f]) => {
        const uses = parameterUses(d, key)
        return (
          <div className="ih-group" key={key}>
            <div className="ih-head">
              <b>
                {f.label} · {f.default}
                {f.unit}
              </b>
              <small>{uses.length} 处引用</small>
            </div>
            <p>{uses.join('、') || '尚未绑定'}</p>
            {change ? (
              <details className="ih-block">
                <summary>调整默认值和约束</summary>
                <div className="ih-stack">
                  <div className="ih-fields">
                    <label>
                      参数名称
                      <input
                        value={f.label}
                        onChange={(e) =>
                          change((s) => {
                            s.params[key]!.label = e.target.value
                          })
                        }
                      />
                    </label>
                    <label>
                      单位
                      <select
                        value={f.unit}
                        onChange={(e) =>
                          change((s) => {
                            const field = s.params[key]!
                            field.unit = e.target.value
                            field.integer = ['交易日', '次'].includes(field.unit)
                          })
                        }
                      >
                        {['交易日', '%', '倍', '元', '手', '次', '级', '天'].map((u) => (
                          <option key={u}>{u}</option>
                        ))}
                      </select>
                    </label>
                    {(['default', 'min', 'max'] as const).map((k, i) => (
                      <label key={k}>
                        {['默认值', '最小值', '最大值'][i]}
                        <input
                          type="number"
                          step={f.integer ? 1 : 'any'}
                          value={Number.isFinite(f[k]) ? f[k]! : ''}
                          onChange={(e) =>
                            change((s) => {
                              if (k === 'default') s.params[key]!.default = e.target.valueAsNumber
                              else s.params[key]![k] = e.target.value === '' ? null : e.target.valueAsNumber
                            })
                          }
                        />
                      </label>
                    ))}
                  </div>
                  <div className="ih-actions">
                    <label>
                      <input
                        type="checkbox"
                        checked={!!f.exclusiveMin}
                        onChange={() =>
                          change((s) => {
                            s.params[key]!.exclusiveMin = !f.exclusiveMin
                          })
                        }
                      />
                      不含最小值
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={!!f.exclusiveMax}
                        onChange={() =>
                          change((s) => {
                            s.params[key]!.exclusiveMax = !f.exclusiveMax
                          })
                        }
                      />
                      不含最大值
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={f.open !== false}
                        onChange={() =>
                          change((s) => {
                            s.params[key]!.open = f.open === false
                          })
                        }
                      />
                      开放日常调整
                    </label>
                    <button
                      disabled={!!uses.length}
                      onClick={() =>
                        change((s) => {
                          delete s.params[key]
                          s.constraints = s.constraints.filter(([a, , b]) => a !== key && b !== key)
                        })
                      }
                    >
                      移除参数
                    </button>
                  </div>
                </div>
              </details>
            ) : (
              <small>
                {f.exclusiveMin ? '(' : '['}
                {f.min ?? '不限'} ～ {f.max ?? '不限'}
                {f.exclusiveMax ? ')' : ']'} · {f.open === false ? '仅工坊' : '开放日常调整'}
              </small>
            )}
          </div>
        )
      })}
      {change && (
        <button
          onClick={() =>
            change((s) => {
              s.params[freshId()] = {
                label: '新参数 ' + (keys.length + 1),
                unit: '交易日',
                default: 20,
                min: 1,
                max: 250,
                integer: true,
                open: true,
              }
            })
          }
        >
          添加共享参数
        </button>
      )}
      <h3>参数间约束</h3>
      {d.constraints.map(([a, op, b], i) =>
        change ? (
          <div className="ih-actions" key={i}>
            {([0, 1, 2] as const).map((j) =>
              j === 1 ? (
                <select
                  key={j}
                  aria-label="参数约束"
                  value={op}
                  onChange={(e) =>
                    change((s) => {
                      s.constraints[i]![1] = e.target.value as 'lt' | 'lte'
                    })
                  }
                >
                  <option value="lt">小于</option>
                  <option value="lte">不高于</option>
                </select>
              ) : (
                <select
                  key={j}
                  aria-label={j ? '上限参数' : '下限参数'}
                  value={j ? b : a}
                  onChange={(e) =>
                    change((s) => {
                      s.constraints[i]![j] = e.target.value
                    })
                  }
                >
                  {keys.map((k) => (
                    <option key={k} value={k}>
                      {d.params[k]!.label}
                    </option>
                  ))}
                </select>
              ),
            )}
            <button onClick={() => change((s) => s.constraints.splice(i, 1))}>移除约束</button>
          </div>
        ) : (
          <p key={i}>
            {d.params[a]?.label} {op === 'lt' ? '<' : '≤'} {d.params[b]?.label}
          </p>
        ),
      )}
      {change && (
        <button
          disabled={keys.length < 2}
          onClick={() => change((s) => s.constraints.push([keys[0]!, 'lte', keys[1]!]))}
        >
          添加上下限约束
        </button>
      )}
    </div>
  )
}
