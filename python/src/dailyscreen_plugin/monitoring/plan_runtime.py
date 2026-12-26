"""方案在判定日冻结成员、规则版本和计算输入。与原榜共用日历、行情和发布。"""

from .. import policies
from . import builtin, business_dates, daily, studio


def capture(conn, day, now, plan, pools, *, allowed=None, archive=None):
    scope = plan["scope"]
    period = policies.import_days(conn, day.isoformat())
    pool_key = period if scope["kind"] == "pool" else (period, daily._json(scope))
    if pool_key not in pools:
        pools[pool_key] = daily.snapshot(conn, day, now, period, selection=scope, allowed=allowed)
    info, inputs = pools[pool_key]
    rid = plan["ruleId"]
    context = dict(plan=plan)
    if archive is None:
        archive = studio.load(conn)
    if d := archive.get((rid, plan["ruleVersion"])):
        program = studio.Program(d, plan["params"], archive)
        context.update(program=program, custom=studio.metadata(d, program))
    elif rid not in builtin.DEFAULTS:
        args = daily.context(conn, day, now, {}, inputs, {rid: plan["ruleVersion"]}, {rid: plan["params"]})
        context.update(args=args, custom=args[0][rid][0])
    business = plan.get("trigger", {}).get("kind") == "business"
    if business or "program" in context and context["program"].business:
        if "events" not in pools:
            pools["events"] = business_dates.capture(conn, day)
        context["events"] = pools["events"]
    if business:
        start, days = daily.calendar(conn, day, now)
        context["since"] = days[-2].isoformat() if len(days) > 1 else None
        context["calendarStart"] = start.isoformat()
    return {plan["id"]: plan}, info, inputs, context


def evaluate(inputs, context):
    plan = context["plan"]
    rid = plan["ruleId"]
    if "program" in context:
        results = studio.evaluate(context["program"], inputs, context.get("events"), isolate=True)
    else:
        results = daily.calculate(inputs, {rid: plan["params"]}, *context.get("args", ()))[rid]
    for item in results:
        item["ruleId"] = rid
        if "since" in context:
            trigger = plan["trigger"]
            events = (
                context["events"]
                .get(item["securityId"], {})
                .get((trigger["id"], trigger.get("groupId", "")), [])
            )
            if (
                events
                and events[-1] >= context["calendarStart"]
                and (not context["since"] or events[-1] > context["since"])
            ):
                item["businessEvent"] = dict(trigger, date=events[-1])
    return results
