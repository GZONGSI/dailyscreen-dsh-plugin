"""逐股等待。批次冻结使用方法，按交易日依次追加证据，只允许补齐未决缺口。"""

from collections import Counter, defaultdict
from datetime import date, timedelta
from typing import NamedTuple
import json

from ..domain import DomainError
from ..market import store as market
from ..timekit import utc_stamp
from . import boards, builtin, business_dates, daily, parameters as p, tracking_rules as tr
from .composition import Evaluation, label
from .models import invalid, normalize_date

ACTIVE = ("waiting", "advanced", "gap")
CLOSED = ("confirmed", "invalidated", "expired", "stopped")
CHANGES = ("advanced", "confirmed", "invalidated", "expired", "gap", "stopped")


class Replay:
    """一个推进请求共用日历、停牌记录、原有方法和按日截断的事件。"""

    def __init__(self, conn, day, archive=None):
        self.conn = conn
        self.rules = tr.Rules(conn, archive)
        self.periods = daily.suspensions(conn)
        self.start, self.days = market.calendar_window(conn, date.fromisoformat(day))
        self.index = {v.isoformat(): i for i, v in enumerate(self.days)}
        self.events = {}
        self.series = {}

    def market(self, sid, day):
        if day not in self.index:
            raise invalid(f"{day} 没有完整交易日历")
        if (sid, day) not in self.series:
            dates = self.days[: self.index[day] + 1]
            self.series[sid, day] = daily.timeline(self.conn, sid, dates, self.periods[sid])
        return self.series[sid, day]

    def evaluate(self, sid, day, ref):
        rows, basis = self.market(sid, day)
        program = self.rules.readings(ref)
        facts = {}
        if program.business:
            if day not in self.events:
                self.events[day] = business_dates.capture(self.conn, date.fromisoformat(day))
            facts = self.events[day][sid]
        result = Evaluation(program, rows, facts, basis.get("calendarTruncated", False)).result()
        if ref["ruleId"] not in self.rules.legacy:
            return result
        # 历史自定义规则仍按当时的准入档案读取。
        from . import custom

        key = ref["ruleId"]
        plans = custom.capture(self.conn, {key: ref["ruleVersion"]}, {key: ref["params"]})
        days = self.days[: self.index[day] + 1]
        from .. import policies

        snapshots = []
        for sub in (days, days[:-1]):
            if sub:
                period = policies.import_days(self.conn, sub[-1].isoformat())
                snapshots.append(
                    custom.facts(self.conn, sub[-1], *daily.scope_at(self.conn, self.start, sub, period))
                )
        original = custom.evaluate(
            plans[key], sid, rows, snapshots, basis.get("calendarTruncated", False), {}
        )
        return dict(original, readings={**result["readings"], **original["readings"]})

    def evidence(self, sid, day, ref):
        try:
            return self.evaluate(sid, day, ref)
        except (ArithmeticError, ValueError, DomainError) as exc:
            return builtin.unknown("error", day, f"无法核对规则 · {exc}")

    def lock(self, sid, day, ref, settings):
        kind = settings["kind"]
        if kind == "none":
            return None
        rows, basis = self.market(sid, day)
        value = None
        reason = None
        origin = end = day
        unit = "元"
        start = day
        if kind == "reading":
            out = self.evidence(sid, day, ref)
            part = out.get("readings", {}).get(
                settings["id"], dict(value=None, reason=out["reason"], unit="")
            )
            value, reason, unit = part["value"], part["reason"], part["unit"]
            start = part.get("start")
            origin = end = part.get("end") or day
        else:
            count = (
                tr.resolve(settings["offset"], ref) + 1
                if kind == "price"
                else tr.resolve(settings["days"], ref)
            )
            window = rows[-count:]
            start = window[0].date
            if issue := builtin.window_gap(window, count, truncated=basis.get("calendarTruncated", False)):
                reason = issue["reason"]
            else:
                if kind == "price":
                    bar = window[0]
                else:
                    bar = (min if kind == "low" else max)(reversed(window), key=lambda b: b.close)
                origin, value = bar.date, bar.close
        return dict(
            kind=kind,
            date=origin,
            value=value,
            unit=unit,
            start=start,
            end=end,
            reason=reason,
            factor=basis.get("anchorFactor"),
            anchorDate=day,
            digest=basis["digest"],
        )


def reference(batch, stage):
    item = batch["stages"][stage]
    return item if "ruleId" in item else batch["binding"]


def open_stage(ctx, batch, sid, day, stage=0):
    settings = batch["stages"][stage]
    ref = reference(batch, stage)
    lock = ctx.lock(sid, day, ref, settings["lock"])
    reason = lock and lock.get("reason")
    status = "gap" if reason else "advanced" if stage else "waiting"
    return dict(
        date=day,
        status=status,
        stage=stage,
        stageName=settings["name"],
        entered=day,
        age=0,
        remaining=settings["days"],
        lock=lock,
        reason=reason or ("进入下一阶段" if stage else "发起日"),
    )


def step(ctx, batch, sid, previous, day):
    index = previous["stage"]
    stage = batch["stages"][index]
    ref = reference(batch, index)
    rows, basis = ctx.market(sid, day)
    gap = builtin.gap_at(rows[-1])
    close = dict(
        value=rows[-1].close if not gap else None, unit="元", start=day, end=day, reason=gap and gap["reason"]
    )
    criteria = [stage[k] for k in ("invalidate", "confirm") if k in stage]
    needs_rule = any(c["kind"] == "output" or c.get("id") for c in criteria)
    out = ctx.evidence(sid, day, ref) if needs_rule else {}
    age = ctx.index[day] - ctx.index[previous["entered"]]
    lock = previous["lock"]
    record = dict(
        date=day,
        stage=index,
        stageName=stage["name"],
        entered=previous["entered"],
        age=age,
        remaining=max(0, stage["days"] - age),
        lock=lock,
        close=close["value"],
        basis=basis,
    )
    for k in ("invalidate", "confirm"):
        if k in stage:
            record[k] = tr.test(stage[k], ref, out, close, lock, basis.get("anchorFactor"))
    failed = record.get("invalidate", {"passed": False})
    passed = record["confirm"]
    if failed["passed"] is True:
        status, reason = "invalidated", "达到失效条件"
    elif failed["passed"] is None or passed["passed"] is None:
        missing = failed if failed["passed"] is None else passed
        status, reason = "gap", missing.get("reason") or f"{day} 等待依据不足"
    elif passed["passed"]:
        if index + 1 < len(batch["stages"]):
            result = open_stage(ctx, batch, sid, day, index + 1)
            result["completed"] = record
            return result
        status, reason = "confirmed", "达到确认条件"
    elif age >= stage["days"]:
        status, reason = "expired", "最后一个交易日仍未达到确认条件"
    else:
        status, reason = "waiting", "继续等待"
    return dict(record, status=status, reason=reason)


def put(conn, bid, sid, record):
    conn.execute(
        """INSERT INTO track_steps VALUES(?,?,?,?,?)
        ON CONFLICT(batch_id,security_id,day) DO UPDATE SET status=excluded.status,body=excluded.body
        WHERE track_steps.status IN ('waiting','advanced','gap') AND track_steps.body<>excluded.body""",
        (bid, sid, record["date"], record["status"], daily._json(record)),
    )


def active_count(conn, plan_id):
    if not plan_id:
        return 0
    return conn.execute(
        """SELECT count(*) FROM track_steps t JOIN track_batches b ON b.id=t.batch_id
           WHERE b.plan_id=? AND t.status IN ('waiting','advanced','gap') AND NOT EXISTS (
           SELECT 1 FROM track_steps u WHERE u.batch_id=t.batch_id AND u.security_id=t.security_id AND u.day>t.day)""",
        (plan_id,),
    ).fetchone()[0]


def open_rounds(conn):
    return conn.execute("""SELECT batch_id,security_id,body FROM track_steps t
        WHERE status IN ('waiting','advanced','gap') AND NOT EXISTS
        (SELECT 1 FROM track_steps u WHERE u.batch_id=t.batch_id AND u.security_id=t.security_id AND u.day>t.day)""")


def lookback(conn, reserve):
    """已发起的轮次按原阶段和规则补日历，与当前方案的启停和参数无关。"""
    opened = {
        (bid, step["stage"], step["entered"])
        for bid, _, raw in open_rounds(conn)
        for step in (json.loads(raw),)
    }
    if not opened:
        return 0
    rules = tr.Rules(conn)
    batches = {}
    earliest = min(day for _, _, day in opened)
    needs = [len(market.trade_dates(conn, start=date.fromisoformat(earliest)))]
    for bid, index, _ in opened:
        if bid not in batches:
            batches[bid] = get(conn, bid)
        b = batches[bid]
        ref = reference(b, index)
        try:
            program = rules.readings(ref)
        except DomainError:
            continue  # 缺失的依赖由逐股推进提示，不能阻断其它方案的日历补取。
        needs.append(program.required_bars)
        for node in program.readings.values():
            if node.op == "cycle":
                needs.append(node.args[1] + node.args[2] * (2 if reserve else 1))
        lock = b["stages"][index]["lock"]
        if lock["kind"] in ("price", "high", "low"):
            needs.append(tr.resolve(lock.get("days", lock.get("offset")), ref) + 1)
    return max(needs)


def first_missing_month(months, entered, target):
    month = date.fromisoformat(entered).replace(day=1)
    end = date.fromisoformat(target)
    while month <= end:
        if month.isoformat()[:7] not in months:
            return month
        month = (month + timedelta(days=31)).replace(day=1)
    return None


def as_of(record, months, day):
    """日历不全只提示缺月，不把未核实的日期写成交易日。"""
    if record["status"] in ("waiting", "advanced") and record["date"] < day:
        missing = first_missing_month(months, record["entered"], day)
        if missing:
            return dict(
                record,
                status="gap",
                calendarGap=missing.isoformat()[:7],
                reason=f"{missing:%Y-%m} 的交易日历不全，已核对至 {record['date']}，待补齐后继续",
            )
    return record


class Progress(NamedTuple):
    revision: int
    steps: list
    starts: dict

    def stale(self, conn):
        return (self.steps or self.starts) and self.revision != revision(conn)

    def apply(self, conn):
        if self.stale(conn):
            raise DomainError("state-conflict", "跟踪进度或计算依据已变化，请重新核对")
        for bid, sid, record in self.steps:
            put(conn, bid, sid, record)
        return len(self.steps)


def revision(conn):
    # 同一请求占用同一连接。其他连接在分段读取、计算到取得写锁期间的提交会改变此值。
    return conn.execute("PRAGMA data_version").fetchone()[0]


def prepare(conn, target, data=None, archive=None):
    """在写事务外逐段计算。提交时复核读取期间的版本，再和发布一起写入。"""
    progress = Progress(revision(conn), [], {})
    if not target:
        return progress
    if data:
        _, active, _, results = data
        for key, items in results.items():
            plan = active[key].get("plan")
            if not (plan and plan.get("trigger") and plan["enabled"] and p.in_period(plan, target)):
                continue
            members = set(trigger_members(plan, items))
            if not members:
                continue
            goal = plan.get("goal") or plan["stages"][0]["name"]
            members.difference_update(row[0] for row in conn.execute(
                "SELECT security_id FROM track_triggers WHERE plan_id=? AND goal=? AND day=?",
                (key, goal, target),
            ))
            if members:
                ctx = Replay(conn, target, archive)
                batch = dict(binding=ctx.rules.binding(plan), stages=plan["stages"])
                entries = {sid: open_stage(ctx, batch, sid, target) for sid in members}
                progress.starts[key] = batch["binding"], entries
    pending = [(bid, sid, json.loads(raw)) for bid, sid, raw in open_rounds(conn)]
    if not pending:
        return progress
    months = market.calendar_months(conn)
    replays = {}
    batches = {}
    for bid, sid, current in pending:
        if current["date"] > target or current["date"] == target and current["status"] != "gap":
            continue
        if bid not in batches:
            batches[bid] = get(conn, bid)
        batch = batches[bid]
        missing = first_missing_month(months, current["entered"], target)
        through = (missing - timedelta(days=1)).isoformat() if missing else target
        if through < current["date"]:
            continue
        if through not in replays:
            replays[through] = Replay(conn, through)
        ctx = replays[through]
        if current["entered"] not in ctx.index or current["date"] not in ctx.index:
            continue
        first = ctx.index[current["date"]] + 1
        if current["status"] == "gap":
            if current["age"] == 0:
                repaired = open_stage(ctx, batch, sid, current["date"], current["stage"])
                if "completed" in current:
                    repaired["completed"] = current["completed"]
                if repaired["status"] == "gap":
                    continue
                progress.steps.append((bid, sid, repaired))
                current = repaired
            else:
                first -= 1
        for when in ctx.days[first:]:
            new = step(ctx, batch, sid, current, when.isoformat())
            if new != current:
                progress.steps.append((bid, sid, new))
            current = new
            if current["status"] in CLOSED or current["status"] == "gap":
                break
    return progress


def get(conn, bid, *, include_origin=True):
    # 原始成员证据只在查看完整记录、复制方案和继续推进时使用。
    body = "body" if include_origin else "json_remove(body, '$.origin')"
    row = conn.execute(f"SELECT {body},subscribed,automatic FROM track_batches WHERE id=?", (bid,)).fetchone()
    if not row:
        raise invalid("跟踪批次不存在")
    pref = conn.execute("SELECT body FROM hub_preferences WHERE id=?", (bid,)).fetchone()
    events = json.loads(pref[0])["events"] if pref else list(CHANGES)
    batch = json.loads(row[0])
    # 早期批次可能只固定了发布编号，缺少逐股读数。只查这一次发布，保留已有快照。
    missing = {sid for sid, item in batch.get("origin", {}).items() if item.get("readings") is None}
    if missing and batch.get("evaluationId"):
        frame = boards.published(conn, date.fromisoformat(batch["start"]), batch["evaluationId"], batch["planId"])
        rows = frame.get(batch["planId"], {}).get("rows", {})
        for sid in missing & rows.keys():
            batch["origin"][sid]["readings"] = rows[sid]["readings"]
    return dict(batch, batchId=bid, subscribed=bool(row[1]), automatic=bool(row[2]), events=events)


def create(conn, bid, batch, entries, stamp, automatic=False):
    saved = dict(batch, securityIds=list(entries), automatic=automatic)
    conn.execute(
        "INSERT INTO track_batches VALUES(?,?,?,?,?,?,?)",
        (
            bid,
            batch.get("planId"),
            batch["start"],
            daily._json(saved),
            int(automatic),
            int(batch.get("subscribed", True)),
            stamp,
        ),
    )
    for sid, record in entries.items():
        put(conn, bid, sid, record)
    return dict(batchId=bid, securityIds=list(entries))


def source_plan(conn, d):
    key, v = d.get("planId"), d.get("planVersion")
    if not isinstance(key, str) or type(v) is not int:
        raise invalid("请核对原方案版本")
    versions, config = p.get(conn, v, key=key)
    if "plan" in config[key]:
        return config[key]["plan"]
    params = p.enabled({key: dict(config[key], enabled=True)})[key]
    if key not in builtin.DEFAULTS:
        from . import custom

        params["custom"] = dict(name=custom.records(conn)[key][v]["definition"]["name"])
    return boards.original_plan(key, dict(params=params, version=versions[key]))


def preview(core, conn, now, d):
    if not isinstance(d, dict) or not label(d.get("goal")) or not label(d.get("source")):
        raise invalid("请填写等待目标与发起理由")
    day = normalize_date(d.get("start"), "发起日")
    daily.calendar(conn, date.fromisoformat(day), now)
    names = d.get("securityIds")
    if not isinstance(names, list) or not names or not all(isinstance(s, str) for s in names):
        raise invalid("请选择实际跟踪的证券")
    names = list(dict.fromkeys(names))
    labels = core.catalog.names_for(names)
    if missing := set(names) - labels.keys():
        raise invalid("未识别的证券 " + "、".join(sorted(missing)))
    ctx = Replay(conn, day)
    batch = dict(
        goal=d["goal"].strip(),
        source=d["source"].strip(),
        start=day,
        securityIds=names,
        subscribed=d.get("subscribed", True),
    )
    if type(batch["subscribed"]) is not bool:
        raise invalid("请核对是否关注此批次")
    ref = d
    if d.get("planId"):
        ref = source_plan(conn, d)
        batch.update(planId=ref["id"], planVersion=ref["version"], planName=ref["name"])
        if eid := d.get("evaluationId"):
            part = boards.published(conn, date.fromisoformat(day), eid, ref["id"]).get(ref["id"])
            if not part or part["version"] != ref["version"] or set(names) - part["rows"].keys():
                raise invalid("名单与原方案发布、版本或发起日不一致")
            batch["evaluationId"] = eid
            batch["origin"] = {
                sid: {
                    k: part["rows"][sid].get(k)
                    for k in ("matched", "changed", "reason", "public", "readings", "businessEvent")
                }
                for sid in names
            }
        if d.get("adjust"):
            adjusted = p.patch(
                {ref["id"]: dict(ref["params"], plan=ref)}, {ref["id"]: d["adjust"]}, conn=conn
            )
            ref = adjusted[ref["id"]]["plan"]
            batch["adjust"] = d["adjust"]
    binding = ctx.rules.binding(ref)
    batch["binding"] = binding
    batch["stages"] = tr.stages(ctx.rules, binding, d.get("stages"))
    if not batch["stages"]:
        raise invalid("请至少指定一个等待阶段")
    entries = {sid: open_stage(ctx, batch, sid, day) for sid in names}
    overlaps = []
    for bid, sid, raw in open_rounds(conn):
        if sid in entries:
            prev = get(conn, bid)
            current = json.loads(raw)
            overlaps.append(
                dict(
                    batchId=bid,
                    securityId=sid,
                    goal=prev["goal"],
                    start=prev["start"],
                    stage=current["stageName"],
                    age=current["age"],
                    remaining=current["remaining"],
                    status=current["status"],
                )
            )
    overlaps.sort(key=lambda o: (o["batchId"], o["securityId"]))
    gaps = {sid: item["reason"] for sid, item in entries.items() if item["status"] == "gap"}
    snapshot = daily._digest([d, batch, entries, overlaps])
    return dict(batch=batch, members=entries, names=labels, gaps=gaps, overlaps=overlaps, snapshot=snapshot)


def included_members(trial, choice):
    if trial["gaps"]:
        raise invalid("缺少固定参照，请补齐或重新选择成员")
    if trial["overlaps"] and choice not in ("separate", "skip"):
        raise invalid("选中成员已有活动轮，请明确另开或跳过重叠成员")
    excluded = {o["securityId"] for o in trial["overlaps"]} if choice == "skip" else set()
    entries = {sid: item for sid, item in trial["members"].items() if sid not in excluded}
    if not entries:
        raise invalid("跳过已有轮次后没有需要发起的成员")
    return entries


def start(core, conn, now, data):
    d = data.get("track")
    choice = data.get("overlap")
    bid = "track-" + daily._digest([d, data.get("snapshot"), choice])[:32]
    if conn.execute("SELECT 1 FROM track_batches WHERE id=?", (bid,)).fetchone():
        return dict(batchId=bid, securityIds=get(conn, bid)["securityIds"])
    trial = preview(core, conn, now, d)
    if trial["snapshot"] != data.get("snapshot"):
        raise DomainError("state-conflict", "跟踪依据、成员或重叠进度已变化，请重新核对")
    entries = included_members(trial, choice)
    batch = trial["batch"]
    if batch.get("origin"):
        batch["origin"] = {sid: batch["origin"][sid] for sid in entries}
    return create(conn, bid, batch, entries, utc_stamp(now))


def steps(conn, day, bid=None, sid=None):
    if bid and sid:
        return conn.execute(
            """SELECT batch_id,security_id,body FROM track_steps
               WHERE batch_id=? AND security_id=? AND day<=? ORDER BY day""",
            (bid, sid, day),
        )
    return conn.execute(
        """SELECT batch_id,security_id,body FROM track_steps
        WHERE day<=? AND (? IS NULL OR batch_id=?) AND (? IS NULL OR security_id=?)
        ORDER BY day,batch_id,security_id""",
        (day, bid, bid, sid, sid),
    )


def through_outcome(source):
    """按日读取到每轮首次结局，复盘和会话引用使用同一条时间线。"""
    ended = set()
    for bid,sid,raw in source:
        if (bid,sid) in ended:
            continue
        step=json.loads(raw)
        if step["status"] in CLOSED:
            ended.add((bid,sid))
        yield bid,sid,step


def report(core, conn, now, data):
    day = normalize_date(data.get("targetDate") or p.latest(conn, now), "判定日")
    if day > (p.latest(conn, now) or ""):
        raise invalid("请选择已收盘日期")
    brief = data.get("brief") is True
    batch_id, security_id = data.get("batchId"), data.get("securityId")
    start = normalize_date(data["startedFrom"], "发起起日") if data.get("startedFrom") else None
    end = normalize_date(data["startedTo"], "发起终日") if data.get("startedTo") else None
    source_filter = data.get("source") or ""
    if start and end and start>end:
        raise invalid("发起终日不能早于发起起日")
    if source_filter not in ("", "manual", "automatic"):
        raise invalid("请选择手动或自动发起")
    timeline_only = bool(data.get("timelineOnly") and batch_id and security_id and
                         not (data.get("planId") or source_filter or start or end))
    if brief:
        # 进度列表只看每轮截至判定日的最后一步，时间线按选中的批次与证券读取。
        source = conn.execute(
            """SELECT batch_id, security_id, body FROM track_steps
               WHERE (batch_id, security_id, day) IN (
                 SELECT batch_id, security_id, COALESCE(
                    MIN(CASE WHEN status IN ('confirmed','expired','invalidated','stopped') THEN day END),
                    MAX(day)) FROM track_steps
                 WHERE day<=? AND (? IS NULL OR batch_id=?) AND (? IS NULL OR security_id=?)
                 GROUP BY batch_id, security_id
               )""",
            (day, batch_id, batch_id, security_id, security_id),
        )
    else:
        source = steps(conn, day, batch_id, security_id)
    logs = defaultdict(list)
    for bid, sid, step in through_outcome(source):
        logs[bid, sid].append(step)
    labels = core.catalog.names_for(list({k[1] for k in logs}))
    months = market.calendar_months(conn)
    batches = {}
    rows = []
    for (bid, sid), timeline in logs.items():
        if bid not in batches:
            batches[bid] = {} if timeline_only else get(conn, bid, include_origin=not brief)
        batch = batches[bid]
        if (start and batch["start"]<start) or (end and batch["start"]>end):
            continue
        if source_filter and batch["automatic"] != (source_filter == "automatic"):
            continue
        current = as_of(timeline[-1], months, day)
        if data.get("planId") and data["planId"] != batch.get("planId"):
            continue
        if data.get("status") and current["status"] != data["status"]:
            continue
        if brief:
            current = {k: current[k] for k in (
                "date", "status", "stage", "stageName", "age", "entered", "remaining", "reason"
            )}
            timeline = []
        rows.append(
            dict(batchId=bid, securityId=sid, name=labels.get(sid, sid), current=current, timeline=timeline)
        )
    rows.sort(key=lambda r: (r["current"]["date"], r["batchId"], r["securityId"]), reverse=True)
    if brief and batch_id and (focus := data.get("focus")):
        # 从今日关注带着证券进入本批次时，一并读回该轮时间线，避免等列表后再取。
        row = next((r for r in rows if r["securityId"] == focus), None)
        if row:
            timeline = [step for _, _, step in through_outcome(steps(conn, day, batch_id, focus))]
            row.update(timeline=timeline, current=as_of(timeline[-1], months, day))
    return dict(
        targetDate=day,
        batches={} if timeline_only else {r["batchId"]: batches[r["batchId"]] for r in rows},
        rows=rows,
        counts=Counter(r["current"]["status"] for r in rows),
    )


def stop(conn, now, data):
    bid, sid = data.get("batchId"), data.get("securityId")
    day = p.latest(conn, now)
    if not label(data.get("reason")) or not bid or not sid:
        raise invalid("请选择活动轮并说明结束原因")
    raw = conn.execute(
        "SELECT body FROM track_steps WHERE batch_id=? AND security_id=? ORDER BY day DESC LIMIT 1",
        (bid, sid),
    ).fetchone()
    if not raw:
        raise invalid("跟踪不存在")
    current = json.loads(raw[0])
    if (
        not day
        or current["status"] not in ACTIVE
        or current["date"] != data.get("expectedDate")
        or current["date"] > day
        or "expectedStatus" in data
        and data["expectedStatus"] != as_of(current, market.calendar_months(conn), day)["status"]
    ):
        raise DomainError("state-conflict", "进度已变化，请重新核对")
    record = dict(current, status="stopped", reason=data["reason"], date=day, prior=current)
    put(conn, bid, sid, record)
    return dict(batchId=bid, securityId=sid, current=record)


def preferences(conn, data):
    bid = data.get("batchId")
    if not isinstance(bid, str) or type(data.get("subscribed")) is not bool:
        raise invalid("请选择批次及关注方式")
    batch = get(conn, bid, include_origin=False)
    events = data.get("events", batch["events"])
    if not isinstance(events, list) or any(k not in CHANGES for k in events):
        raise invalid("请核对跟踪变化类型")
    conn.execute("UPDATE track_batches SET subscribed=? WHERE id=?", (int(data["subscribed"]), bid))
    conn.execute(
        "INSERT INTO hub_preferences VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
        (bid, daily._json(dict(events=list(dict.fromkeys(events))))),
    )
    return dict(batchId=bid, subscribed=data["subscribed"], events=events)


def trigger_members(plan, items):
    trigger = plan["trigger"]
    key = trigger["id"]
    if trigger["kind"] == "business":
        for row in items:
            if row.get("businessEvent"):
                yield row["securityId"]
        return
    for row in items:
        hit = row.get(key) if key in ("matched", "changed") else row.get("public", {}).get(key)
        if hit is not True:
            continue
        if trigger["mode"] == "enter":
            prev = (
                row.get("priorMatch")
                if key == "matched"
                else row.get("previousPublic", {}).get(key)
            )
            if prev is not False:
                continue
        yield row["securityId"]


def begin_automatic(conn, day, stamp, plan, eid, items, prepared):
    """真实发布才检查发起。被活动轮覆盖的信号也记录一次，不在重试或到期后补发。"""
    binding, members = prepared
    key = plan["id"]
    goal = plan.get("goal") or plan["stages"][0]["name"]
    active = set()
    for sid, start, latest, status in conn.execute(
        """SELECT t.security_id,b.start,MAX(t.day),t.status
           FROM track_batches b JOIN track_steps t ON b.id=t.batch_id
           WHERE b.plan_id=? AND json_extract(b.body,'$.goal')=?
           GROUP BY t.batch_id,t.security_id""",
        (key, goal),
    ):
        if start <= day and (status in ACTIVE or latest >= day):
            active.add(sid)
    bid = "track-" + daily._digest([key, goal, eid])[:32]
    batch = dict(
        goal=goal,
        source=plan["name"] + " · 自动发起",
        start=day,
        planId=key,
        planVersion=plan["version"],
        planName=plan["name"],
        binding=binding,
        evaluationId=eid,
        stages=plan["stages"],
        trigger=plan["trigger"],
        origin={},
    )
    entries = {}
    for row in items:
        sid = row["securityId"]
        if sid not in members:
            continue
        inserted = conn.execute(
            "INSERT OR IGNORE INTO track_triggers VALUES(?,?,?,?,?,?)",
            (key, goal, sid, day, eid, None if sid in active else bid),
        )
        if not inserted.rowcount or sid in active:
            continue
        entries[sid] = members[sid]
        batch["origin"][sid] = {
            k: row.get(k) for k in ("matched", "changed", "reason", "public", "readings", "businessEvent")
        }
    if entries:
        create(conn, bid, batch, entries, stamp, automatic=True)


def template(conn, bid):
    batch = get(conn, bid)
    plan = dict(
        name=batch["goal"],
        **batch["binding"],
        enabled=False,
        scope=dict(kind="pool"),
        schedule="manual",
        goal=batch["goal"],
        stages=batch["stages"],
    )
    if "trigger" in batch:
        plan["trigger"] = batch["trigger"]
    return plan
