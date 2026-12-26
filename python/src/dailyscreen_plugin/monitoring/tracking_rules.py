"""发起与推进条件。阶段只使用绑定版本的公开项、读数或本轮锁定的值。"""

from . import custom, parameters, rule_graphs, studio
from .composition import Program, compare, label, number
from .models import invalid

OPS = {"lt": "低于", "lte": "不高于", "gt": "高于", "gte": "不低于", "eq": "等于", "ne": "不等于"}
BUSINESS = {"selected": "入选", "dismissed": "暂不关注", "joined": "加入观察组", "left": "移出观察组"}


class Rules:
    def __init__(self, conn, archive=None):
        self.conn = conn
        self.archive = archive or studio.load(conn)
        self.legacy = custom.records(conn)
        self.cache = {}

    def program(self, ref):
        key, v = ref.get("ruleId"), ref.get("ruleVersion")
        params = ref.get("params", {})
        if not isinstance(key, str) or type(v) is not int or not isinstance(params, dict):
            raise invalid("请核对引用规则、版本与参数")
        d = (
            rule_graphs.BUILTIN.get(key)
            if v == 1 and key in rule_graphs.BUILTIN
            else self.archive.get((key, v))
        )
        if not d or d["kind"] != "rule":
            if self.legacy.get(key, {}).get(v):
                return None
            raise invalid(f"找不到规则 {key} v{v}")
        if not all(number(x) for x in params.values()):
            raise invalid("请核对跟踪参数")
        identity = key, v, tuple(sorted(params.items()))
        if identity not in self.cache:
            self.cache[identity] = Program(d, params, self.archive)
        return self.cache[identity]

    def readings(self, ref):
        if program := self.program(ref):
            return program
        key, version = ref["ruleId"], ref["ruleVersion"]
        d = rule_graphs.legacy(self.legacy[key][version])
        return Program(d, ref["params"], self.archive)

    def binding(self, ref):
        program = self.program(ref)
        key, version = ref["ruleId"], ref["ruleVersion"]
        if program:
            params = program.params
        else:
            params = custom.values(self.legacy[key][version])
            params.pop("importDays", None)
            params.pop("enabled", None)
            if ref.get("params"):
                params = parameters.patch({key: params}, {key: ref["params"]})[key]
        return dict(ruleId=key, ruleVersion=version, params=params)


def outputs(program):
    result = dict(matched=dict(name="当日符合", kind="state"), changed=dict(name="规则信号", kind="event"))
    if program:
        result.update(program.sources["public"])
    return result


def scalar(value, binding, program, unit):
    if number(value):
        return value
    if isinstance(value, str) and value.startswith("$") and value[1:] in binding["params"]:
        if program and program.d["params"][value[1:]]["unit"] != unit:
            raise invalid(f"参数 {value} 与 {unit} 单位不匹配")
        return binding["params"][value[1:]]
    raise invalid(f"请核对 {unit} 取值或参数 {value}")


def reading(program, key):
    if not program or not isinstance(key, str) or key not in program.readings:
        raise invalid(f"读数 {key} 不存在，请改绑")
    unit = program.readings[key].unit
    if unit in ("日期", "分类", "是/否"):
        raise invalid(f"读数 {key} 不是可比较的数值")
    return unit


def check_lock(lock, ref, program):
    if not isinstance(lock, dict):
        raise invalid("请指定参照取法")
    kind = lock.get("kind")
    if kind == "none":
        return dict(kind=kind), None
    if kind == "reading":
        return dict(kind=kind, id=lock.get("id")), reading(program, lock.get("id"))
    if kind not in ("price", "low", "high"):
        raise invalid("未知固定参照")
    key = "offset" if kind == "price" else "days"
    raw = lock.get(key, 0 if kind == "price" else 3)
    n = scalar(raw, ref, program, "交易日")
    if type(n) is not int or n < int(kind != "price") or n > 512:
        raise invalid("请核对参照窗口（交易日）")
    return {"kind": kind, key: raw}, "元"


def check_test(condition, ref, program, locked):
    if not isinstance(condition, dict):
        raise invalid("请指定确认或失效依据")
    key = condition.get("id")
    kind = condition.get("kind")
    if kind == "output":
        if not isinstance(key, str) or key not in outputs(program):
            raise invalid(f"规则未公开 {key}，请改绑")
        return dict(kind=kind, id=key)
    op = condition.get("op")
    if not isinstance(op, str) or op not in OPS:
        raise invalid("请核对比较方式")
    if kind in ("fixed", "return"):
        source = reading(program, key) if key else "元"
        if not locked or source != locked:
            raise invalid("需选择与比较项单位相同的固定参照")
        if kind == "fixed":
            return dict(kind=kind, op=op, id=key)
        unit = "%"
    elif kind == "reading":
        unit = reading(program, key)
    elif kind == "price":
        unit = "元"
    else:
        raise invalid("请核对等待条件")
    scalar(condition.get("value"), ref, program, unit)
    return dict(kind=kind, id=key, op=op, value=condition["value"])


def stages(rules, plan, raw):
    if not isinstance(raw, list):
        raise invalid("请按顺序指定等待阶段")
    result = []
    for index, step in enumerate(raw):
        if not isinstance(step, dict) or not label(step.get("name")):
            raise invalid(f"请填写第 {index + 1} 段目标")
        if type(step.get("days")) is not int or step["days"] < 1:
            raise invalid("等待期限须为正整数交易日")
        s = dict(name=step["name"].strip(), days=step["days"])
        if "ruleId" in step:
            s.update(rules.binding(step))
        ref = s if "ruleId" in s else plan
        program = rules.readings(ref)
        s["lock"], unit = check_lock(step.get("lock", {"kind": "none"}), ref, program)
        s["confirm"] = check_test(step.get("confirm"), ref, program, unit)
        if step.get("invalidate") is not None:
            s["invalidate"] = check_test(step["invalidate"], ref, program, unit)
        result.append(s)
    return result


def resolve(value, ref):
    return ref["params"][value[1:]] if isinstance(value, str) else value


def test(condition, ref, out, close, lock, factor):
    kind = condition["kind"]
    key = condition.get("id")
    if kind == "output":
        hit = out.get(key) if key in ("matched", "changed") else out.get("public", {}).get(key)
        evidence = out.get("outputs", {}).get(key)
        return dict(
            kind=kind,
            id=key,
            passed=hit,
            actual=hit,
            evidence=evidence,
            reason=((evidence or {}).get("reason") or out.get("reason")) if hit is None else None,
        )
    observation = out.get("readings", {}).get(key) if key else close
    actual = (observation or {}).get("value")
    reason = observation.get("reason") if observation else out.get("reason")
    baseline = None
    if kind in ("fixed", "return"):
        baseline = lock.get("value")
        if lock["unit"] == "元" and baseline is not None:
            if factor and lock.get("factor"):
                baseline = round(baseline * factor / lock["factor"], 2)
            else:
                baseline = None
        if baseline is None or kind == "return" and not baseline:
            actual = None
            reason = lock.get("reason") or "原参照或复权依据不可用"
        elif kind == "return" and actual is not None:
            actual = 100 * (actual - baseline) / baseline
    threshold = baseline if kind == "fixed" else resolve(condition["value"], ref)
    return dict(
        kind=kind,
        id=key,
        op=condition["op"],
        value=threshold,
        actual=actual,
        baseline=baseline,
        unit="%" if kind == "return" else (observation or {}).get("unit"),
        passed=None if actual is None else compare(condition["op"], actual, threshold),
        distance=actual - threshold if actual is not None else None,
        reason=reason if actual is None else None,
        evidence=observation,
    )


def trigger(rules, plan, raw):
    from ..statistics.store import current_groups

    if not isinstance(raw, dict) or not plan["stages"]:
        raise invalid("自动发起须先指定等待阶段")
    key = raw.get("id")
    if not isinstance(key, str):
        raise invalid("请选择公开项或业务事件")
    kind = raw.get("kind")
    if kind == "business" and key in BUSINESS:
        group = raw.get("groupId", "")
        if group and (key not in ("joined", "left") or group not in current_groups(rules.conn)):
            raise invalid("请选择业务事件对应的观察组")
        return dict(kind=kind, id=key, groupId=group, mode="event")
    if kind != "output" or key not in outputs(rules.program(plan)):
        raise invalid(f"发起项 {key} 未公开，请核对引用规则")
    item = outputs(rules.program(plan))[key]
    mode = raw.get("mode") or ("enter" if item["kind"] == "state" else "event")
    if mode not in (("daily", "enter") if item["kind"] == "state" else ("event",)):
        raise invalid("持续状态请选择进入时或每日符合，事件只在发生日发起")
    return dict(kind=kind, id=key, mode=mode)
