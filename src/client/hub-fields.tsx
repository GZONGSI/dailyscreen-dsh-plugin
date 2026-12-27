import * as React from 'react'
import { states } from './daily-model.ts'
import { PageControls } from './hub-list.tsx'
import type { Catalog, Diff, Params, RuleInfo, Scope } from './hub-model.ts'

export function parseSecurityIds(input: string) {
  return [...new Set(input.trim().toUpperCase().split(/[,，、\s]+/).filter(Boolean))]
}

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
  const groups = Object.entries(catalog.groups)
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
                  ? { kind, groupId: groups[0]?.[0] }
                  : kind === 'state'
                    ? { kind, state: 'observed' }
                    : {
                        kind,
                        source: '手工选取',
                        selectedAt: day,
                        securityIds: parseSecurityIds(ids),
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
          <select disabled={!groups.length} value={scope.groupId ?? ''} onChange={(e) => change({ ...scope, groupId: e.target.value })}>
            <option disabled value="" hidden>
              {groups.length ? '请选择观察组' : '暂无观察组'}
            </option>
            {groups.map(([id, name]) => (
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
            <input
              value={scope.source ?? ''}
              onChange={(e) => change({ ...scope, source: e.target.value })}
            />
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
                  securityIds: parseSecurityIds(e.target.value),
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
  baseline,
  change,
  openOnly = false,
}: {
  rule: RuleInfo
  params: Params
  baseline?: Params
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
              aria-description={
                baseline && baseline[id] !== params[id] ? '原值 ' + baseline[id] + field.unit : undefined
              }
              data-changed={baseline && baseline[id] !== params[id]}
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

export function Differences({
  diff,
  name,
  open,
}: {
  diff: Diff
  name: (id: string) => string | undefined
  open: (id: string) => void
}) {
  const parts = {
    added: '新增',
    removed: '移出',
    kept: '保留',
    unknown: '未知',
    scopeAdded: '范围增加',
    scopeRemoved: '范围移出',
  }
  const [expanded, setExpanded] = React.useState<keyof Diff>()
  const [page, setPage] = React.useState(0)
  const members = expanded && diff[expanded]
  const size = 8
  const index = members ? Math.min(page, Math.max(0, Math.ceil(members.length / size) - 1)) : 0
  return (
    <div className="ih-diffs">
      {(Object.keys(parts) as (keyof Diff)[]).map((k) =>
        diff[k].length ? (
          <button
            key={k}
            aria-expanded={expanded === k}
            onClick={() => {
              setPage(0)
              setExpanded(expanded === k ? undefined : k)
            }}
          >
            {parts[k]} <b>{diff[k].length}</b>
          </button>
        ) : (
          <small key={k}>{parts[k]} 0</small>
        ),
      )}
      {expanded && members && members.length > 0 && (
        <div role="group" aria-label={parts[expanded] + '的证券'} className="ih-diff-members">
          <div className="ih-actions" key={expanded + index}>
            {members.slice(index * size, (index + 1) * size).map((id) => {
              const label = name(id)
              return (
                <button key={id} onClick={() => open(id)}>
                  {label && label !== id && <b>{label} </b>}
                  {id}
                </button>
              )
            })}
          </div>
          <PageControls index={index} total={members.length} pageSize={size} go={setPage} />
        </div>
      )}
    </div>
  )
}
