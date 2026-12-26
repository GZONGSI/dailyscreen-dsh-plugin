import * as React from 'react'
import { states } from './daily-model.ts'
import type { Catalog, Diff, Params, RuleInfo, Scope } from './hub-model.ts'

export function ScopeFields({
  scope,
  catalog,
  day,
  change,
}: {
  scope: Scope
  catalog: Catalog
  day: string
  change: (next: Scope) => void
}) {
  const [ids, setIds] = React.useState(() => scope.securityIds?.join(' ') ?? '')
  return (
    <div className="ih-fields">
      <label>
        研究范围
        <select
          aria-label="研究范围"
          value={scope.kind}
          onChange={(e) => {
            const kind = e.target.value as Scope['kind']
            change(
              kind === 'pool'
                ? { kind }
                : kind === 'group'
                  ? { kind, groupId: Object.keys(catalog.groups)[0] }
                  : kind === 'state'
                    ? { kind, state: 'observed' }
                    : {
                        kind,
                        source: '手工选取',
                        selectedAt: day,
                        securityIds: ids.split(/[,，、\s]+/).filter(Boolean),
                      },
            )
          }}
        >
          <option value="pool">有效候选与观察组</option>
          <option value="group">指定观察组</option>
          <option value="state">按归类</option>
          <option value="fixed">固定名单</option>
        </select>
      </label>
      {scope.kind === 'state' && (
        <label>
          判定日归类
          <select value={scope.state} onChange={(e) => change({ ...scope, state: e.target.value })}>
            {Object.entries(states)
              .filter(([k]) => k !== 'unknown')
              .map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
          </select>
        </label>
      )}
      {scope.kind === 'group' && (
        <label>
          观察组
          <select value={scope.groupId ?? ''} onChange={(e) => change({ ...scope, groupId: e.target.value })}>
            <option disabled value="">
              请选择观察组
            </option>
            {Object.entries(catalog.groups).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      {scope.kind === 'fixed' && (
        <>
          <label>
            选取日
            <input
              type="date"
              value={scope.selectedAt ?? ''}
              onChange={(e) => change({ ...scope, selectedAt: e.target.value })}
            />
          </label>
          <label>
            名单来源
            <input value={scope.source ?? ''} onChange={(e) => change({ ...scope, source: e.target.value })} />
          </label>
          <label className="ih-wide">
            证券代码（含市场，用空格分隔）
            <textarea
              rows={3}
              placeholder="000001.SZ 600519.SH"
              value={ids}
              onChange={(e) => {
                setIds(e.target.value)
                change({
                  ...scope,
                  securityIds: e.target.value
                    .trim()
                    .toUpperCase()
                    .split(/[,，、\s]+/)
                    .filter(Boolean),
                })
              }}
            />
          </label>
        </>
      )}
    </div>
  )
}

export function ParameterFields({
  rule,
  params,
  change,
  openOnly = false,
}: {
  rule: RuleInfo
  params: Params
  change: (v: Params) => void
  openOnly?: boolean
}) {
  return (
    <div className="ih-fields">
      {Object.entries(rule.fields).map(([id, field]) =>
        openOnly && field.open === false ? null : (
          <label key={id}>
            {field.label} {field.unit}
            <input
              aria-label={field.label}
              type="number"
              step={field.integer ? 1 : 'any'}
              min={field.min ?? undefined}
              max={field.max ?? undefined}
              value={Number.isFinite(params[id]) ? params[id] : ''}
              onChange={(e) => change({ ...params, [id]: e.target.valueAsNumber })}
            />
          </label>
        ),
      )}
    </div>
  )
}

export function Parameters({ rule, params }: { rule: RuleInfo; params: Params }) {
  return (
    <div className="ih-readings">
      {Object.entries(rule.fields).map(([id, f]) => (
        <span key={id}>
          {f.label}{' '}
          <b>
            {params[id]}
            {f.unit}
          </b>
        </span>
      ))}
    </div>
  )
}

export function Differences({ diff, open }: { diff: Diff; open: (id: string) => void }) {
  const parts = {
    added: '新增',
    removed: '移出',
    kept: '保留',
    unknown: '未知',
    scopeAdded: '范围增加',
    scopeRemoved: '范围移出',
  }
  return (
    <div className="ih-diffs">
      {(Object.keys(parts) as (keyof Diff)[]).map((k) => (
        <details key={k}>
          <summary>
            {parts[k]} <b>{diff[k].length}</b>
          </summary>
          {diff[k].length
            ? diff[k].map((s) => (
                <button key={s} onClick={() => open(s)}>
                  {s}
                </button>
              ))
            : '无'}
        </details>
      ))}
    </div>
  )
}
