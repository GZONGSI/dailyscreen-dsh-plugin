import * as React from 'react'
import { commit, query, ruleFor, type Hub, type Diff, type RuleInfo, type Plan } from './hub-model.ts'
import { messageOf } from './error.ts'
import { describeExpr } from './studio-expression.tsx'
import { Differences, Parameters } from './hub-fields.tsx'

type Binding = {
  path: string
  title: string
  detail: string
  previous: string
  choices: Record<string, string>
  value?: string
}
type Impact = {
  before: Plan
  after?: Plan
  links: { path: string; title: string; version: number; next: number; changes: string[]; id: string }[]
  issues: Binding[]
  rebindings: Binding[]
  error?: string
  diff?: Diff
  matched?: number
  changed?: number
  subjects?: number
}
type Report = { targetDate: string; items: Impact[]; snapshot: string; names?: Record<string, string> }

function Definition({ entry, hub }: { entry: RuleInfo; hub: Hub }) {
  const d = entry.definition!
  return (
    <div className="ih-group">
      <h3>
        {d.name} · v{entry.version}
      </h3>
      <Parameters rule={entry} params={entry.params} />
      {d.readings.map((r) => (
        <p key={r.id}>
          <b>{r.name}</b>　{describeExpr(r.expr, d, hub.catalog)}
        </p>
      ))}
      {d.groups?.map((g) => (
        <div key={g.id}>
          <b>
            {g.name} · {g.mode === 'any' ? '任一' : '全部'}
            {g.exclude ? ' · 排除' : ''}
            {g.paused ? ' · 暂停' : ''}
          </b>
          {g.conditions.map((c) => (
            <p key={c.id}>
              {c.name}
              {c.paused ? '（暂停）' : ''} · {describeExpr(c.expr, d, hub.catalog)}
            </p>
          ))}
        </div>
      ))}
      {d.signal && <p>信号 · {describeExpr(d.signal, d, hub.catalog)}</p>}
      {d.public?.map((o) => (
        <p key={o.id}>
          {o.kind === 'state' ? '状态' : '事件'} · {o.name} · {describeExpr(o.expr, d, hub.catalog)}
        </p>
      ))}
    </div>
  )
}

export function UpgradePanel({ hub, entry, versions }: { hub: Hub; entry: RuleInfo; versions: RuleInfo[] }) {
  const [selected, setSelected] = React.useState<string[]>([])
  const [bindings, setBindings] = React.useState<Record<string, Record<string, string>>>({})
  const [report, setReport] = React.useState<Report>()
  const [checked, setChecked] = React.useState('')
  const [error, setError] = React.useState('')
  const [receipt, setReceipt] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [confirmation, setConfirmation] = React.useState<string>()
  const options = JSON.stringify({ id: entry.id, version: entry.version, planIds: selected, bindings })
  // 快照包含选中的方案、改绑项、版本和评估依据。仅刷新工作台时保留同一份确认。
  React.useEffect(() => setConfirmation(undefined), [options])
  React.useEffect(() => {
    let live = true
    setChecked('')
    setError('')
    query<Report>('previewUpgrade', JSON.parse(options))
      .then((r) => {
        if (live) {
          setChecked(options)
          setReport(r)
        }
      })
      .catch((e) => {
        if (live) setError(messageOf(e))
      })
    return () => {
      live = false
    }
  }, [options, hub.refresh])
  function bind(pid: string, key: string, value: string) {
    setBindings({ ...bindings, [pid]: { ...bindings[pid], [key]: value } })
  }
  async function upgrade() {
    setBusy(true)
    setError('')
    try {
      const result = await commit<{ plans: Plan[]; evaluations: unknown[] }>('upgrade', {
        ...JSON.parse(options),
        snapshot: report!.snapshot,
      })
      setReceipt(
        '已升级 ' +
          result.plans.map((p) => p.name + ' v' + p.version).join('、') +
          '，重评 ' +
          result.evaluations.length +
          ' 份。',
      )
      setReport(undefined)
      setSelected([])
      setBindings({})
      hub.reload()
    } catch (e) {
      setError(messageOf(e))
      setChecked('')
      setConfirmation(undefined)
    } finally {
      setBusy(false)
    }
  }
  const items = report?.items ?? []
  const chosen = items.filter((r) => selected.includes(r.before.id))
  const ready =
    selected.length > 0 &&
    chosen.length === selected.length &&
    chosen.every((r) => r.after && !r.issues.length && !r.error)
  const previous = versions.filter((v) =>
    items.some((r) => r.links.some((l) => l.id === entry.id && l.version === v.version)),
  )
  return (
    <section className="ih-card ih-upgrade" aria-label="选择性升级">
      <header className="ih-head">
        <div>
          <h3>
            升级到 v{entry.version} · {items.length} 份方案仍引用旧版
          </h3>
          <p>只切换勾选的方案及所需依赖。已发起的跟踪继续沿用原版本，暂停方案保持暂停。</p>
        </div>
        {report?.targetDate && <small>同日试算 · {report.targetDate}</small>}
      </header>
      {receipt && <p role="status">{receipt}</p>}
      {error ? (
        <p role="alert">
          {error}{' '}
          <button
            onClick={() => {
              setReport(undefined)
              setSelected([])
              setBindings({})
              hub.reload()
            }}
          >
            刷新并重新核对
          </button>
        </p>
      ) : (
        checked !== options && <p role="status">正在核对方案、阶段与订阅…</p>
      )}
      {previous.map((old) => (
        <details className="ih-block" key={old.version}>
          <summary>
            对照定义、默认值和公开项 · v{old.version} → v{entry.version}
          </summary>
          <div className="ih-fields">
            <Definition entry={old} hub={hub} />
            <Definition entry={entry} hub={hub} />
          </div>
        </details>
      ))}
      {items.map(
        ({
          before: p,
          after,
          links,
          issues,
          rebindings,
          error: problem,
          diff,
          matched,
          changed,
          subjects,
        }) => (
          <div className="ih-group" key={p.id}>
            <label>
              <input
                type="checkbox"
                checked={selected.includes(p.id)}
                disabled={busy}
                onChange={(e) => {
                  setSelected(e.target.checked ? [...selected, p.id] : selected.filter((k) => k !== p.id))
                }}
              />
              <b>
                {p.name} · v{p.version}
              </b>
              　{p.enabled ? '已启用' : '已暂停'}
            </label>
            {links.map((l) => (
              <p key={l.path}>
                {l.title} → v{l.next}　{l.changes.join('、')}
              </p>
            ))}
            {problem && <p role="alert">{problem}。请调整原定义或移出本次升级。</p>}
            {(issues.length > 0 || rebindings.length > 0) && (
              <div className="ih-fields">
                {[...issues, ...rebindings].map((b) => (
                  <label key={b.path}>
                    {b.title} · {b.detail}
                    <select
                      disabled={busy}
                      value={bindings[p.id]?.[b.path] ?? ''}
                      onChange={(e) => bind(p.id, b.path, e.target.value)}
                    >
                      <option value="" hidden={!bindings[p.id]?.[b.path]}>
                        {bindings[p.id]?.[b.path] ? '取消选择' : '请选择改绑项'}
                      </option>
                      {Object.entries(b.choices).map(([k, label]) => (
                        <option key={k} value={k}>
                          {label}
                        </option>
                      ))}
                    </select>
                    {!Object.keys(b.choices).length && (
                      <small>新版没有兼容输出，请调整定义或取消勾选。</small>
                    )}
                  </label>
                ))}
              </div>
            )}
            {after && (
              <>
                <details>
                  <summary>
                    实际参数 · 方案 v{p.version} → v{after.version}
                  </summary>
                  <p>原参数</p>
                  <Parameters rule={ruleFor(hub.catalog, p)} params={p.params} />
                  <p>升级后</p>
                  <Parameters
                    rule={ruleFor(hub.catalog, after) ?? ruleFor(hub.catalog, p)}
                    params={after.params}
                  />
                </details>
                {diff && (
                  <>
                    <p>
                      升级后符合 {matched}/{subjects} · 信号 {changed}
                    </p>
                    <Differences diff={diff} name={(id) => report?.names?.[id]} open={hub.openStock} />
                  </>
                )}
              </>
            )}
          </div>
        ),
      )}
      {!!items.length && (
        <div className="ih-actions">
          {!ready && !!chosen.length && <small>请先完成改绑或移出不兼容的方案。</small>}
          {confirmation && checked === options && confirmation !== report?.snapshot && (
            <p role="alert">方案或试算依据已变化，请重新核对整批影响。</p>
          )}
          {confirmation && confirmation === report?.snapshot ? (
            <div className="ih-summary" role="alertdialog" aria-label="确认整批升级">
              <b>即将升级 {chosen.map((r) => r.before.name).join('、')}</b>
              <p>核对无误后一起更新。运行期内已启用的方案会重评最新收盘，并按同版判断是否出现新信号。</p>
              <div className="ih-actions">
                <button disabled={busy} onClick={() => setConfirmation(undefined)}>
                  返回检查
                </button>
                <button
                  className="ih-primary"
                  disabled={busy || !ready || checked !== options}
                  onClick={() => void upgrade()}
                >
                  {busy ? '提交中…' : '确认整批升级'}
                </button>
              </div>
            </div>
          ) : (
            <button
              className="ih-primary"
              disabled={!ready || checked !== options || busy}
              onClick={() => setConfirmation(report?.snapshot)}
            >
              升级所选方案 · {selected.length}
            </button>
          )}
        </div>
      )}
    </section>
  )
}
