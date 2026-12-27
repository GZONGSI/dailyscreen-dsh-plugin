import * as React from 'react'
import type { Catalog, Params, PlanDraft, RuleInfo } from './hub-model.ts'
import { ParameterFields } from './hub-fields.tsx'
import {
  binding,
  business,
  hasPullback,
  ops,
  outputs,
  pullback,
  resolve,
  rolling,
  sourceRule,
  stageLabel,
  type Binding,
  type Criterion,
  type Lock,
  type Stage,
  type Scalar,
  type Trigger,
} from './tracking-model.ts'

export function RulePick({
  catalog,
  value,
  change,
  inherit,
}: {
  catalog: Catalog
  value?: RuleInfo
  change: (r: RuleInfo) => void
  inherit?: () => void
}) {
  return (
    <label>
      判断方法
      <select
        disabled={!inherit && !catalog.rules.length}
        value={value ? catalog.rules.indexOf(value) : -1}
        onChange={(e) => (+e.target.value === -1 ? inherit?.() : change(catalog.rules[+e.target.value]!))}
      >
        {inherit && <option value="-1">沿用发起规则和参数</option>}
        {!value && !inherit && (
          <option value="-1" disabled hidden>
            {catalog.rules.length ? '请选择规则' : '暂无规则'}
          </option>
        )}
        {catalog.rules.map((r, i) => (
          <option key={i} value={i}>
            {r.name} · v{r.version}
          </option>
        ))}
      </select>
    </label>
  )
}
function Threshold({
  r,
  params,
  value,
  label,
  change,
}: {
  r: RuleInfo
  params: Params
  value: Scalar
  label: string
  change: (v: Scalar) => void
}) {
  const n = resolve(value, params)
  return (
    <div className="ih-actions ih-threshold">
      <label>
        {label}{' '}
        <input
          aria-label={label}
          type="number"
          step="any"
          disabled={typeof value === 'string'}
          value={Number.isFinite(n) ? n : ''}
          onChange={(e) => change(e.target.valueAsNumber)}
        />
      </label>
      <select
        aria-label={label + '来源'}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => change(e.target.value || n || 0)}
      >
        <option value="">独立设置</option>
        {Object.entries(r.fields).map(([k, f]) => (
          <option key={k} value={'$' + k}>
            沿用{f.label} · {params[k]}
            {f.unit}
          </option>
        ))}
      </select>
    </div>
  )
}

function CriterionFields({
  title,
  r,
  params,
  value: c,
  change,
  lock,
}: {
  title: string
  r: RuleInfo
  params: Params
  value: Criterion
  change: (v: Criterion) => void
  lock: Lock
}) {
  const fields = r.definition?.readings ?? []
  const choices = outputs(r)
  return (
    <div className="ih-stage-condition" data-stop={title === '失效'}>
      <b>{title}</b>
      <div className="ih-actions">
        <select
          aria-label={title + '依据'}
          value={c.kind}
          onChange={(e) => {
            const kind = e.target.value as Criterion['kind']
            change(
              kind === 'output'
                ? { kind, id: 'matched' }
                : kind === 'fixed'
                  ? { kind, op: 'lt' }
                  : {
                      kind,
                      op: title === '失效' ? 'lt' : 'gte',
                      value: 0,
                      ...(kind === 'reading' ? { id: fields[0]?.id } : {}),
                    },
            )
          }}
        >
          <option value="output">规则判断或公开项</option>
          <option value="price">当日收盘</option>
          <option value="reading" disabled={!fields.length}>
            滚动读数
          </option>
          <option value="return" disabled={lock.kind === 'none'}>
            相对固定参照涨跌幅
          </option>
          <option value="fixed" disabled={lock.kind === 'none'}>
            与固定值比较
          </option>
        </select>
        {c.kind === 'output' ? (
          <select
            aria-label={title + '公开项'}
            value={c.id}
            onChange={(e) => change({ ...c, id: e.target.value })}
          >
            {choices.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name} · {o.kind === 'event' ? '事件' : '状态'}
              </option>
            ))}
          </select>
        ) : (
          <>
            {c.kind !== 'price' && (
              <select
                aria-label={title + '读数'}
                value={c.id ?? ''}
                onChange={(e) => change({ ...c, id: e.target.value || undefined })}
              >
                {c.kind !== 'reading' && <option value="">当日收盘</option>}
                {fields.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            )}
            <select
              aria-label={title + '比较'}
              value={c.op}
              onChange={(e) => change({ ...c, op: e.target.value })}
            >
              {Object.entries(ops).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
            {c.kind === 'fixed' ? (
              <small>固定值</small>
            ) : (
              <Threshold
                r={r}
                params={params}
                label={title + '门槛' + (c.kind === 'return' ? ' %' : '')}
                value={c.value ?? 0}
                change={(value) => change({ ...c, value })}
              />
            )}
          </>
        )}
      </div>
    </div>
  )
}

function StageFields({
  catalog,
  base,
  value: s,
  change,
}: {
  catalog: Catalog
  base: Binding
  value: Stage
  change: (s: Stage) => void
}) {
  const current = sourceRule(catalog, s)
  const r = current ?? sourceRule(catalog, base)!
  const params = s.params ?? base.params
  const lock = s.lock
  function patch(v: Partial<Stage>) {
    change({ ...s, ...v })
  }
  function setLock(v: Lock) {
    patch({
      ...(v.kind === 'none' && s.invalidate && ['fixed', 'return'].includes(s.invalidate.kind)
        ? { invalidate: undefined }
        : {}),
      lock: v,
    })
  }
  return (
    <div className="ih-stack">
      <div className="ih-fields">
        <label>
          等待目标
          <input value={s.name} onChange={(e) => patch({ name: e.target.value })} />
        </label>
        <label>
          交易日期限
          <input
            type="number"
            min={1}
            step={1}
            value={s.days || ''}
            onChange={(e) => patch({ days: e.target.valueAsNumber })}
          />
        </label>
        <RulePick
          catalog={catalog}
          value={current}
          change={(r) => change({ ...rolling(s.name), ...binding(r), days: s.days })}
          inherit={() => change({ ...rolling(s.name), days: s.days })}
        />
      </div>
      {current && (
        <details className="ih-block">
          <summary>本段规则参数</summary>
          <ParameterFields rule={current} params={params} change={(params) => patch({ params })} />
        </details>
      )}
      <div className="ih-actions ih-lock">
        <label>
          进入本段时锁定{' '}
          <select
            value={lock.kind}
            onChange={(e) => {
              const kind = e.target.value as Lock['kind']
              setLock(
                kind === 'price'
                  ? { kind, offset: 0 }
                  : kind === 'reading'
                    ? { kind, id: r.definition!.readings[0]!.id }
                    : kind === 'none'
                      ? { kind }
                      : { kind, days: 3 },
              )
            }}
          >
            <option value="none">无固定值，逐日滚动</option>
            <option value="price">当日或此前收盘</option>
            <option value="low">最近最低收盘（含当日）</option>
            <option value="high">最近最高收盘（含当日）</option>
            <option value="reading" disabled={!r.definition?.readings?.length}>
              规则读数
            </option>
          </select>
        </label>
        {lock.kind === 'price' && (
          <Threshold
            r={r}
            params={params}
            label="向前交易日数（0 为当日）"
            value={lock.offset ?? 0}
            change={(offset) => setLock({ ...lock, offset })}
          />
        )}
        {(lock.kind === 'low' || lock.kind === 'high') && (
          <Threshold
            r={r}
            params={params}
            label="回看交易日数"
            value={lock.days ?? 3}
            change={(days) => setLock({ ...lock, days })}
          />
        )}
        {lock.kind === 'reading' && (
          <select
            aria-label="锁定读数"
            value={lock.id}
            onChange={(e) => setLock({ ...lock, id: e.target.value })}
          >
            {r.definition?.readings.map((i) => (
              <option key={i.id} value={i.id}>
                {i.name}
              </option>
            ))}
          </select>
        )}
      </div>
      <CriterionFields
        title="确认"
        r={r}
        params={params}
        lock={lock}
        value={s.confirm}
        change={(confirm) => patch({ confirm })}
      />
      {s.invalidate && (
        <CriterionFields
          title="失效"
          r={r}
          params={params}
          lock={lock}
          value={s.invalidate}
          change={(invalidate) => patch({ invalidate })}
        />
      )}
      <div className="ih-actions">
        <button
          onClick={() =>
            patch({
              invalidate: s.invalidate
                ? undefined
                : lock.kind === 'none'
                  ? { kind: 'price', op: 'lt', value: 0 }
                  : { kind: 'fixed', op: 'lt' },
            })
          }
        >
          {s.invalidate ? '移除失效条件' : '添加失效条件'}
        </button>
      </div>
    </div>
  )
}

export function Stages({
  catalog,
  base,
  stages,
  change,
}: {
  catalog: Catalog
  base: Binding
  stages: Stage[]
  change: (s: Stage[]) => void
}) {
  const r = sourceRule(catalog, base)!
  return (
    <section className="ih-stack ih-stages">
      {stages.map((s, i) => (
        <div className="ih-group" key={i}>
          <header className="ih-head">
            <h3>
              第 {i + 1} 段 · {s.name}
            </h3>
            <button onClick={() => change(stages.filter((_, j) => j !== i))}>移除阶段</button>
          </header>
          <p className="ih-stage-intro">{stageLabel(catalog, base, s)}</p>
          <StageFields
            catalog={catalog}
            base={base}
            value={s}
            change={(next) => change(stages.map((v, j) => (i === j ? next : v)))}
          />
        </div>
      ))}
      <div className="ih-actions">
        <button onClick={() => change([...stages, rolling()])}>
          {stages.length ? '添加下一段' : '添加等待阶段'}
        </button>
        {hasPullback(r) && <button onClick={() => change([pullback()])}>延续这次回踩</button>}
        {!!stages.length && <button onClick={() => change([rolling()])}>改为每日滚动判断</button>}
      </div>
      {!!stages.length && (
        <p>
          进入日为第 0
          日，下一交易日开始判断。同日先检查失效，再确认或推进，最后到期。缺口可能影响结局时暂停判断。
        </p>
      )}
    </section>
  )
}

export function PlanStages({
  catalog,
  draft,
  patch,
}: {
  catalog: Catalog
  draft: PlanDraft
  patch: (v: Partial<PlanDraft>) => void
}) {
  const r = sourceRule(catalog, draft)!
  const items = outputs(r)
  const t = draft.trigger
  const stageList = draft.stages ?? []
  return (
    <details className="ih-block" open={stageList.length > 0 || undefined}>
      <summary>
        持续跟踪 ·{' '}
        {stageList.length ? (t ? '自动发起' : '手动发起') + ' · ' + stageList.length + ' 段' : '未配置'}
      </summary>
      <div className="ih-stack">
        {stageList.length > 0 && (
          <div className="ih-fields">
            <label>
              跟踪目标
              <input
                value={draft.goal ?? ''}
                placeholder={stageList[0]?.name}
                onChange={(e) => patch({ goal: e.target.value })}
              />
            </label>
            <label>
              发起条件
              <select
                value={t ? t.kind + '.' + t.id : ''}
                onChange={(e) => {
                  const [kind, id] = e.target.value.split('.')
                  const mode =
                    kind === 'business' || items.find((o) => o.id === id)?.kind === 'event'
                      ? 'event'
                      : 'enter'
                  patch({ trigger: kind ? { kind: kind as Trigger['kind'], id: id!, mode } : undefined })
                }}
              >
                <option value="">仅手动发起</option>
                <optgroup label="规则公开项">
                  {items.map((o) => (
                    <option key={o.id} value={'output.' + o.id}>
                      {o.name} · {o.kind === 'state' ? '状态' : '事件'}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="业务事件">
                  {Object.entries(business).map(([k, label]) => (
                    <option key={k} value={'business.' + k}>
                      {label}
                    </option>
                  ))}
                </optgroup>
              </select>
            </label>
            {t?.kind === 'output' && items.find((o) => o.id === t.id)?.kind === 'state' && (
              <label>
                发起方式
                <select
                  value={t.mode ?? 'enter'}
                  onChange={(e) => patch({ trigger: { ...t, mode: e.target.value as 'enter' | 'daily' } })}
                >
                  <option value="enter">进入时</option>
                  <option value="daily">每日符合</option>
                </select>
              </label>
            )}
            {t?.kind === 'business' && ['joined', 'left'].includes(t.id) && (
              <label>
                观察组
                <select
                  value={t.groupId ?? ''}
                  onChange={(e) => patch({ trigger: { ...t, groupId: e.target.value } })}
                >
                  <option value="">任意组</option>
                  {Object.entries(catalog.groups).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}
        {t && (
          <p>
            {t.mode === 'daily'
              ? '持续成立时，原轮结束后的下一交易日才可再次发起。'
              : t.mode === 'event'
                ? '仅在事件实际发生日检查。'
                : '由明确不成立转为成立时发起。恢复运行或原轮到期不会制造进入事件。'}
            {draft.schedule === 'manual' ? '当前方案仅在手动发布时检查发起。' : ''}
          </p>
        )}
        <Stages
          catalog={catalog}
          base={draft}
          stages={stageList}
          change={(stages) =>
            patch({ stages, ...(!stages.length ? { trigger: undefined, goal: undefined } : {}) })
          }
        />
      </div>
    </details>
  )
}
