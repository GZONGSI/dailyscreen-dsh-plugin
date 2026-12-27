"""受限读数和三值条件编译。每个方案固定一份参数，逐股求值不读数据库。"""

from collections import defaultdict
from bisect import bisect_left, bisect_right
from dataclasses import dataclass
import math
import re
from statistics import median, pstdev

from ..domain import DomainError
from . import builtin, technical
from .models import invalid, normalize_date

WINDOWS = (
    "sum",
    "mean",
    "min",
    "max",
    "median",
    "std",
    "count",
    "streak",
    "lastDate",
    "onLast",
    "shift",
    "drawdown",
    "fromHigh",
    "fromLow",
)


def number(value):
    return type(value) in (int, float) and abs(value) <= 1e12


def identifier(key):
    return isinstance(key, str) and bool(re.fullmatch("[A-Za-z][A-Za-z0-9_]{0,63}", key))


def label(value):
    return isinstance(value, str) and 0 < len(value.strip()) <= 80


def entries(items, title):
    if not isinstance(items, list):
        raise invalid(f"{title}格式无效")
    result = {}
    for item in items:
        if (
            not isinstance(item, dict)
            or not identifier(item.get("id"))
            or not label(item.get("name"))
            or item["id"] in result
        ):
            raise invalid(f"{title}需指定名称与唯一标识")
        if any(k in item and type(item[k]) is not bool for k in ("paused", "exclude")):
            raise invalid(f"{item['name']} 的暂停或排除选项无效")
        result[item["id"]] = item
    return result


def parameters(d, values):
    fields = d.get("params", {})
    if not isinstance(fields, dict) or not isinstance(values, dict) or values.keys() - fields.keys():
        raise invalid("存在未声明的参数")
    params = {}
    for key, f in fields.items():
        if (
            key in ("enabled", "plan", "importDays", "custom")
            or not identifier(key)
            or not isinstance(f, dict)
            or not label(f.get("label"))
            or not label(f.get("unit"))
        ):
            raise invalid("请核对参数标识、名称与单位")
        lo, hi = f.get("min"), f.get("max")
        if (
            (lo is not None and not number(lo))
            or (hi is not None and not number(hi))
            or lo is not None
            and hi is not None
            and lo > hi
        ):
            raise invalid(f"{f['label']} 的上下限无效")
        for v in (f.get("default"), values.get(key, f.get("default"))):
            if (
                not number(v)
                or (f.get("integer") or f["unit"] == "交易日")
                and type(v) is not int
                or lo is not None
                and (v < lo or v == lo and f.get("exclusiveMin"))
                or hi is not None
                and (v > hi or v == hi and f.get("exclusiveMax"))
            ):
                raise invalid(f"{f['label']} 越界，请核对数值与单位 {f['unit']}")
            params[key] = v
    if not isinstance(d.get("constraints", []), list):
        raise invalid("请核对参数约束")
    for condition in d.get("constraints", []):
        if (
            not isinstance(condition, list)
            or len(condition) != 3
            or not all(isinstance(x, str) for x in condition)
        ):
            raise invalid("请核对参数约束")
        a, op, b = condition
        if (
            a not in params
            or b not in params
            or op not in ("lte", "lt")
            or fields[a]["unit"] != fields[b]["unit"]
        ):
            raise invalid("参数约束引用或单位不匹配")
        if params[a] > params[b] or (op == "lt" and params[a] == params[b]):
            raise invalid(f"上下限冲突，请核对{fields[a]['label']}与{fields[b]['label']}")
    return params


@dataclass(frozen=True, eq=False)
class Node:
    op: str
    args: tuple
    unit: str
    bars: int


def logic(op, values):
    decisive = op == "any"
    if any(v is decisive for v in values):
        return decisive
    return None if None in values or not values else not decisive


def join(mode, children, exclude=False):
    if mode not in ("all", "any"):
        raise invalid("请选择全部或任一")
    node = Node(mode, tuple(children), "是/否", max((c.bars for c in children), default=0))
    return Node("not", (node,), node.unit, node.bars) if exclude else node


class Program:
    def __init__(self, definition, values=None, archive=None, ancestors=()):
        self.d = d = definition
        if not isinstance(d, dict) or not identifier(d.get("id")) or not label(d.get("name")):
            raise invalid("请填写定义的名称及有效标识")
        if d.get("kind") not in ("rule", "metric"):
            raise invalid("请核对定义类型")
        if d["kind"] == "metric" and any(d.get(k) for k in ("groups", "public", "labels", "signal")):
            raise invalid("独立指标不能依赖规则或触发条件")
        if archive is None:
            # 日常三榜和独立重组没有数据库目录，仍解析同一份内置指标版本。
            from .metric_catalog import BUILTIN_VERSIONS

            archive = BUILTIN_VERSIONS
        self.archive = archive
        self.children = {}
        self.ancestors = (*ancestors, d["id"])
        if len(self.ancestors) > 16:
            raise invalid("指标依赖超过 16 层，请简化")
        self.dependencies = {}
        self.params = parameters(d, {} if values is None else values)
        self.bindings = defaultdict(list)
        self.nodes = {}
        self.path = set()
        self.business = False
        self.events = set()
        self.sources = {}
        self.groups = entries(d.get("groups", []), "条件组")
        self.sources["read"] = entries(d.get("readings"), "读数")
        self.sources["public"] = entries(d.get("public", []), "公开项")
        if self.sources["public"].keys() & {"matched", "changed"}:
            raise invalid("公开项标识不能覆盖当日符合或规则信号")
        if any(not isinstance(g.get("conditions"), list) for g in self.groups.values()):
            raise invalid("组内需要条件列表")
        self.sources["test"] = entries([c for g in self.groups.values() for c in g["conditions"]], "条件")
        self.sources["label"] = entries(d.get("labels", []), "标签")
        if not self.sources["read"]:
            raise invalid("至少需要一个读数")
        self.active = [
            k
            for k, group in self.groups.items()
            if not group.get("paused") and any(not c.get("paused") for c in group["conditions"])
        ]
        self.readings = {k: self.lookup("read", k) for k in self.sources["read"]}
        self.matched = self.lookup("matched", "")
        self.signal = (
            self.expr(d.get("signal", ["enter", ["matched"]]), "变化信号")
            if d["kind"] == "rule"
            else self.matched
        )
        if self.signal.unit != "是/否":
            raise invalid("信号必须是判断")
        self.tests = {k: self.lookup("test", k) for k in self.sources["test"]}
        self.outputs = {k: self.lookup("public", k) for k in self.sources["public"]}
        self.labels = {k: self.lookup("label", k) for k in self.sources["label"]}
        for item in self.sources["public"].values():
            if item.get("kind") not in ("state", "event"):
                raise invalid("公开项须注明状态或事件")
        self.min_bars = max(node.bars for node in self.readings.values())
        # 信号、公开事件及展示分类也可能回看比主读数更长的窗口。
        self.required_bars = max(
            self.min_bars,
            self.matched.bars,
            self.signal.bars,
            *(node.bars for nodes in (self.tests, self.outputs, self.labels) for node in nodes.values()),
        )
        if d.get("kind") == "rule":
            display = d.get("display", {})
            if (
                not isinstance(display, dict)
                or not isinstance(display.get("columns"), list)
                or any(
                    not identifier(k) or k not in self.readings
                    for k in [*display["columns"], display.get("sort")]
                )
                or display.get("direction") not in ("asc", "desc")
                or display.get("chart") not in (20, 60, 120, 250)
            ):
                raise invalid("展示或排序引用了不存在的读数，请改绑或移除")

    def lookup(self, kind, key):
        ref = kind, key
        if ref in self.nodes:
            return self.nodes[ref]
        if ref in self.path:
            raise invalid(f"{kind}.{key} 循环依赖")
        self.path.add(ref)
        if kind == "matched":
            node = join(self.d.get("mode", "all"), [self.lookup("group", k) for k in self.active])
        elif kind == "group" and key in self.groups:
            g = self.groups[key]
            children = [self.lookup("test", c["id"]) for c in g["conditions"] if not c.get("paused")]
            node = join(g.get("mode", "all"), children if key in self.active else [], g.get("exclude"))
        else:
            item = self.sources.get(kind, {}).get(key)
            if not item:
                raise invalid(f"不存在的引用 {kind}.{key}")
            node = self.expr(item.get("expr"), item["name"])
            if kind != "read" and node.unit != "是/否":
                raise invalid(f"{item['name']} 需要布尔判断")
            if kind == "test" and item.get("paused"):
                node = join("all", [])
        self.path.remove(ref)
        self.nodes[ref] = node
        return node

    def value(self, raw, where):
        if number(raw):
            return raw, "*"
        if isinstance(raw, str) and raw.startswith("$") and raw[1:] in self.params:
            key = raw[1:]
            self.bindings[key].append(where)
            return self.params[key], self.d["params"][key]["unit"]
        raise invalid(f"{where} 请核对常数或参数绑定 {raw}")

    def days(self, raw, where, low=1):
        n, unit = self.value(raw, where)
        if unit not in ("*", "交易日") or type(n) is not int or not low <= n <= 512:
            raise invalid(f"{where} 窗口单位必须为交易日，取 {low}～512 的整数")
        return n

    def expr(self, raw, where):
        if not isinstance(raw, list):
            value, unit = self.value(raw, where)
            return Node("num", (value,), unit, 0)
        if not raw or not isinstance(raw[0], str):
            raise invalid(f"{where} 缺少运算")
        op, *args = raw
        if self.d["kind"] == "metric" and op in ("matched", "group", "public", "test"):
            raise invalid(f"{where} 独立指标不能引用规则条件")
        if op in ("read", "test", "group", "public") and len(args) == 1 and isinstance(args[0], str):
            try:
                return self.lookup(op, args[0])
            except DomainError as exc:
                raise invalid(f"{where} 引用错误 · {exc}") from exc
        if op == "matched" and not args:
            return self.lookup("matched", "")
        if op == "ref" and len(args) == 4:
            key, v, out, bindings = args
            if (
                not identifier(key)
                or type(v) is not int
                or not identifier(out)
                or not isinstance(bindings, dict)
            ):
                raise invalid(f"{where} 请指定指标身份、版本、输出及参数")
            if key in self.ancestors:
                raise invalid(f"{where} 循环依赖 {key}")
            target = self.archive.get((key, v))
            if not target or target.get("kind") != "metric":
                raise invalid(f"{where} 指标 {key} v{v} 未准入")
            params = {}
            for k, x in bindings.items():
                value, unit = self.value(x, where + " · " + k)
                if unit not in ("*", target.get("params", {}).get(k, {}).get("unit")):
                    raise invalid(f"{where} 参数 {k} 单位不兼容")
                params[k] = value
            identity = key, v, tuple(sorted(params.items()))
            if identity not in self.children:
                self.children[identity] = Program(target, params, self.archive, self.ancestors)
            child = self.children[identity]
            if out not in child.readings:
                raise invalid(f"{where} 找不到指标 {key} v{v} 的输出 {out}")
            self.business |= child.business
            self.events.update(child.events)
            self.dependencies.update(child.dependencies)
            self.dependencies[key, v] = target
            return child.readings[out]
        if op in technical.WINDOW and len(args) == 1:
            n = self.days(args[0], where + " · 观察周期", 2)
            return Node(op, (n,), "倍" if op == "halfVolume" else "%", n)
        if op == "cycle" and len(args) == 3 and isinstance(args[0], str) and args[0] in technical.CYCLE:
            h = self.days(args[1], where + " · 确认窗口")
            days = self.days(args[2], where + " · 调整期限")
            return Node(op, (args[0], h, days), technical.CYCLE[args[0]], h)
        if op in ("close", "lots") and not args:
            return Node(op, (), "元" if op == "close" else "手", 1)
        if op == "text" and len(args) == 1 and label(args[0]):
            return Node("num", tuple(args), "分类", 0)
        if op in WINDOWS and len(args) == (3 if op == "onLast" else 2):
            n = self.days(args[-1], where + " · 窗口", 0 if op == "shift" else 1)
            source = self.expr(args[0], where)
            if op in ("count", "streak", "lastDate", "onLast"):
                if source.unit != "是/否":
                    raise invalid(f"{where} 必须引用判断")
            elif op != "shift" and source.unit in ("是/否", "分类", "日期"):
                raise invalid(f"{where} 必须引用数值")
            result = self.expr(args[1], where) if op == "onLast" else source
            unit = {
                "count": "次",
                "streak": "交易日",
                "lastDate": "日期",
                "drawdown": "%",
                "fromLow": "%",
                "fromHigh": "%",
            }.get(op, result.unit)
            return Node(op, (source, result, n), unit, max(source.bars, result.bars) + n - (op != "shift"))
        if op == "member" and len(args) == 1 and label(args[0]):
            self.business = True
            return Node(op, tuple(args), "是/否", 1)
        if op in ("since", "at", "occurrences", "event") and len(args) == (3 if op == "at" else 2):
            event, ref = args[:2]
            if event not in ("selected", "dismissed", "joined", "left", "date") or not isinstance(ref, str):
                raise invalid(f"{where} 请核对业务起点")
            if event == "date":
                ref = normalize_date(ref, "参照日")
            elif ref and event not in ("joined", "left"):
                raise invalid(f"{where} 仅入组或移组需要指定观察组")
            self.business = True
            self.events.add((event, ref))
            source = self.expr(args[2], where) if op == "at" else None
            unit = source.unit if source else {"since": "%", "occurrences": "次", "event": "是/否"}[op]
            return Node(op, (event, ref, source), unit, source.bars if source else 1)
        if op in ("return", "volume") and len(args) == 2:
            width = self.days(args[0], where + " · 周期")
            offset = self.days(args[1], where + " · 截止偏移", 0)
            return Node(
                op, (width, offset), "%" if op == "return" else "手", width + offset + (op == "return")
            )
        arity = {
            "div": 2,
            "mul": 2,
            "sub": 2,
            "add": 2,
            "abs": 1,
            "gt": 2,
            "gte": 2,
            "lt": 2,
            "lte": 2,
            "eq": 2,
            "ne": 2,
            "between": 3,
            "not": 1,
            "enter": 1,
            "flip": 1,
            "if": 3,
            "priorMax": 2,
            "knownStreak": 1,
            "require": 2,
            "greatest": 2,
            "known": 1,
        }
        if op in ("all", "any") and args:
            arity[op] = len(args)
        if len(args) != arity.get(op, -1):
            raise invalid(f"{where} 不支持 {op} 或参数个数有误")
        nodes = tuple(self.expr(x, where) for x in args)
        units = {n.unit for n in nodes} - {"*"}
        bars = max(n.bars for n in nodes)
        unit = "是/否"
        if op == "priorMax":
            if nodes[1].unit != "日期" or nodes[0].unit in ("日期", "是/否", "分类"):
                raise invalid(f"{where} 请指定数值读数与起点日期")
            unit = nodes[0].unit
        elif op == "require":
            unit = nodes[1].unit
        elif op == "known":
            unit = "是/否"
        elif op in ("all", "any", "not", "enter", "knownStreak"):
            if op == "knownStreak":
                unit = "交易日"
            if any(n.unit != "是/否" for n in nodes):
                raise invalid(f"{where} 需要布尔条件")
        elif op == "if":
            if nodes[0].unit != "是/否" or len({n.unit for n in nodes[1:]} - {"*"}) > 1:
                raise invalid(f"{where} 需要条件和同单位分支")
            unit = next((n.unit for n in nodes[1:] if n.unit != "*"), "*")
        elif op not in ("eq", "ne", "flip") and units & {"是/否", "日期", "分类"}:
            raise invalid(f"{where} 需要数值")
        elif op == "mul":
            if not any(n.unit in ("*", "倍") for n in nodes):
                raise invalid(f"{where} 乘数必须为倍数")
            unit = next(iter(units - {"倍"}), "倍")
        elif op == "div" and nodes[1].unit in ("*", "倍"):
            unit = nodes[0].unit
        elif len(units) > 1:
            raise invalid(f"{where} 单位不兼容")
        elif op in ("add", "sub", "abs", "greatest"):
            unit = next(iter(units), "*")
        elif op == "div":
            unit = "倍"
        elif (
            op == "between" and all(n.op == "num" for n in nodes[1:]) and nodes[1].args[0] > nodes[2].args[0]
        ):
            raise invalid(f"{where} 上下限倒置")
        return Node(op, nodes, unit, bars + (op in ("enter", "flip")))


@dataclass(frozen=True, slots=True)
class Reading:
    value: object
    start: str | None = None
    end: str | None = None
    reason: str | None = None
    event_date: str | None = None

    def record(self, unit):
        return dict(
            value=self.value,
            start=self.start,
            end=self.end,
            reason=self.reason,
            unit=unit,
            eventDate=self.event_date,
        )


def compare(op, a, b):
    if op == "ne":
        return a != b
    if op == "eq":
        return a == b
    if op == "gt":
        return a > b
    if op == "lt":
        return a < b
    if op == "gte":
        return builtin.reached(a, b)
    return builtin.reached(b, a)


class Evaluation:
    """逐证券计算。缓存限本次证券，历史比较始终固定同一组参数。"""

    def __init__(self, program, bars, facts=None, truncated=False):
        self.program = program
        self.bars = bars
        self.facts = facts or {}
        self.truncated = truncated
        self.cache = {}
        self.fits = {}
        self.cycles = {}
        self.dates = [b.date for b in bars]

    def at(self, node, i):
        if i < 0:
            return Reading(None, reason="没有更早交易日")
        key = node, i
        if key not in self.cache:
            value = self.calculate(node, i)
            if isinstance(value.value, float) and not math.isfinite(value.value):
                raise invalid("读数超出数值范围，请简化表达式")
            self.cache[key] = value
        return self.cache[key]

    def calculate(self, node, i):
        op, args = node.op, node.args
        date = self.bars[i].date
        if op == "num":
            return Reading(args[0])
        if op in WINDOWS:
            return self.window(node, i)
        if op in technical.WINDOW:
            (n,) = args
            rows = self.bars[max(0, i - n + 1) : i + 1]
            period = rows[0].date, date
            if problem := builtin.window_gap(rows, n, truncated=self.truncated):
                return Reading(None, *period, problem["reason"])
            if op in technical.FIT:
                if (i, n) not in self.fits:
                    self.fits[i, n] = builtin.trend_fit(rows)
                return Reading(self.fits[i, n][technical.FIT[op]], *period)
            if op == "windowReturn":
                return Reading(100 * (rows[-1].close / rows[0].close - 1), *period)
            value, reason = technical.volume_ratio(rows)
            return Reading(value, *period, reason)
        if op == "cycle":
            field, h, limit = args
            if (i, h, limit) not in self.cycles:
                self.cycles[i, h, limit] = technical.cycle(self.bars[: i + 1], h, limit, self.truncated)
            cycle = self.cycles[i, h, limit]
            reason = None if field in cycle else cycle.get("reason", f"{date} 无有效回撤")
            return Reading(cycle.get(field), cycle.get("peakDate", cycle.get("coverageFrom")), date, reason)
        if op == "priorMax":
            source, anchor = args
            origin = self.at(anchor, i)
            if not origin.value:
                return Reading(None, end=date, reason=origin.reason or "本轮起点未知")
            start = bisect_left(self.dates, origin.value)
            if start > i or self.dates[start] != origin.value:
                return Reading(None, end=date, reason=f"{origin.value} 缺少起点日线")
            values = [self.at(source, j) for j in range(start, i)]
            missing = next((v for v in values if v.value is None), None)
            if missing:
                return missing
            return Reading(
                max((v.value for v in values), default=0),
                origin.value,
                self.dates[i - 1] if start < i else date,
            )
        if op == "knownStreak":
            for j in range(i, -1, -1):
                ref = self.at(args[0], j)
                if ref.value is not True:
                    return Reading(
                        i - j if j < i or ref.value is False else None,
                        self.dates[min(j + 1, i)],
                        date,
                        ref.reason if ref.value is None else None,
                    )
            return Reading(i + 1, self.dates[0], date, f"{self.dates[0]} 前缺少历史，请补齐日线和交易日历")
        if op == "if":
            test = self.at(args[0], i)
            if test.value is None:
                return test
            return self.at(args[1 if test.value else 2], i)
        if op in ("close", "lots"):
            day = self.bars[i]
            if problem := builtin.gap_at(day):
                return Reading(None, date, date, problem["reason"])
            v = day.close if op == "close" else day.volume
            return Reading(v, date, date, None if v is not None else f"{date} 缺少成交量")
        if op == "member":
            history = self.facts.get(("member", args[0]), [])
            pos = bisect_right(history, (date, True))
            if self.facts.get("gap") and (not pos or history[pos - 1][0] <= self.facts["gap"]):
                return Reading(None, end=date, reason=f"{date} 观察组历史不完整")
            return Reading(bool(pos and history[pos - 1][1]), date, date)
        if op in ("since", "at", "occurrences", "event"):
            event, ref, source = args
            history = [ref] if event == "date" else self.facts.get((event, ref), [])
            count = bisect_right(history, date)
            if (
                event in ("joined", "left")
                and self.facts.get("gap")
                and (not count or op == "occurrences" or history[count - 1] <= self.facts["gap"])
            ):
                return Reading(None, end=date, reason=f"{date} 观察组历史不完整")
            if op == "occurrences":
                return Reading(count, history[0] if count else None, date)
            if not count:
                return Reading(False if op == "event" else None, end=date, reason=f"{date} 此前无对应事件")
            origin = history[count - 1]
            if origin < self.dates[0]:
                return Reading(None, end=date, reason=f"{origin} 前后日历不足", event_date=origin)
            start = bisect_left(self.dates, origin)
            if op == "event":
                return Reading(start == i, self.dates[start], date, event_date=origin)
            if op == "at":
                fixed = self.at(source, start)
                return Reading(fixed.value, fixed.start, fixed.end, fixed.reason, origin)
            if problem := builtin.window_gap(self.bars[start : i + 1], i - start + 1):
                return Reading(None, self.dates[start], date, problem["reason"], origin)
            return Reading(
                100 * (self.bars[i].close / self.bars[start].close - 1),
                self.dates[start],
                date,
                event_date=origin,
            )
        if op in ("volume", "return"):
            width, offset = args
            end = i - offset
            start = end - width + 1 - (op == "return")
            if start < 0:
                return Reading(None, end=date, reason=f"{date} 日历或行情不足，至少需 {node.bars} 日")
            rows = self.bars[start : end + 1]
            period = rows[0].date, rows[-1].date
            if problem := builtin.window_gap(rows, len(rows)):
                return Reading(None, *period, problem["reason"])
            if op == "volume":
                for bar in rows:
                    if bar.volume is None or bar.volume < 0 or not math.isfinite(bar.volume):
                        return Reading(None, *period, f"{bar.date} 成交量缺失或异常")
                return Reading(math.fsum(b.volume for b in rows) / width, *period)
            return Reading(100 * (rows[-1].close - rows[0].close) / rows[0].close, *period)
        readings = [self.at(n, i) for n in args]
        if op in ("enter", "flip"):
            readings.append(self.at(args[0], i - 1))
        values = [r.value for r in readings]
        start = min((r.start for r in readings if r.start), default=date)
        end = max((r.end for r in readings if r.end), default=date)
        reason = next((r.reason for r in readings if r.reason), None)
        if op == "known":
            value = values[0] is not None
        elif op == "require":
            value = values[1] if values[0] is not None else None
        elif op == "greatest":
            value = max((v for v in values if v is not None), default=None)
        elif op in ("all", "any"):
            value = logic(op, values)
        elif op == "enter":
            value = logic("all", [values[0], None if values[1] is None else not values[1]])
        elif None in values:
            value = None
        elif op == "not":
            value = not values[0]
        elif op == "flip":
            value = values[0] != values[1]
        elif op == "abs":
            value = abs(values[0])
        elif op == "mul":
            value = values[0] * values[1]
        elif op == "add":
            value = values[0] + values[1]
        elif op == "sub":
            value = values[0] - values[1]
        elif op == "div":
            if not values[1]:
                return Reading(None, start, end, f"{end} 分母为零")
            value = values[0] / values[1]
        elif op == "between":
            value = compare("gte", values[0], values[1]) and compare("lte", values[0], values[2])
        else:
            value = compare(op, *values)
        return Reading(value, start, end, reason if value is None else None)

    def window(self, node, i):
        source, result, n = node.args
        op = node.op
        date = self.dates[i]
        if op == "shift":
            return self.at(source, i - n)
        if op in ("streak", "lastDate", "onLast"):
            for j in range(i, i - n, -1):
                test = self.at(source, j)
                if test.value is None:
                    return Reading(None, test.start, date, test.reason or "缺失历史判断")
                if op == "streak" and not test.value:
                    return Reading(i - j, self.dates[j], date)
                if op != "streak" and test.value:
                    return (
                        self.at(result, j) if op == "onLast" else Reading(self.dates[j], self.dates[j], date)
                    )
            return Reading(
                n if op == "streak" else None,
                self.dates[i - n + 1],
                date,
                None if op == "streak" else f"{date} 最近 {n} 日无事件",
            )
        if i + 1 < n:
            return Reading(None, end=date, reason=f"{date} 不足 {n} 个交易日")
        values = []
        for j in range(i - n + 1, i + 1):
            part = self.at(source, j)
            if part.value is None:
                return Reading(None, self.dates[i - n + 1], date, part.reason or f"{self.dates[j]} 缺失读数")
            values.append(part.value)
        if op in ("drawdown", "fromHigh", "fromLow"):
            if min(values) <= 0:
                return Reading(None, end=date, reason=f"{date} 参照价格非正")
            if op == "drawdown":
                high = values[0]
                value = 0
                for v in values:
                    high = max(high, v)
                    value = max(value, 100 * (high - v) / high)
            else:
                base = max(values) if op == "fromHigh" else min(values)
                value = 100 * (values[-1] / base - 1)
        else:
            value = {
                "sum": math.fsum,
                "mean": lambda a: math.fsum(a) / n,
                "min": min,
                "max": max,
                "median": median,
                "std": pstdev,
                "count": sum,
            }[op](values)
        return Reading(value, self.dates[i - n + 1], date)

    def evidence(self, node, i):
        record = self.at(node, i).record(node.unit)
        if node.op in ("gt", "gte", "lt", "lte", "between", "eq", "ne"):
            actual, *limits = [self.at(part, i).value for part in node.args]
            if number(actual) and all(map(number, limits)):
                unit = next((part.unit for part in node.args if part.unit != "*"), "*")
                record["comparison"] = dict(
                    op=node.op,
                    actual=actual,
                    limits=limits,
                    unit=unit,
                    distance=min(abs(actual - v) for v in limits),
                )
        return record

    def result(self, i=None):
        p = self.program
        i = len(self.bars) - 1 if i is None else i
        read = lambda n: self.at(n, i)
        readings = {k: read(n).record(n.unit) for k, n in p.readings.items()}
        matched = read(p.matched)
        signal = read(p.signal)
        public = {k: read(n).value for k, n in p.outputs.items()}
        prior = {
            k: self.at(n, i - 1).value
            for k, n in p.outputs.items()
            if p.sources["public"][k]["kind"] == "state"
        }
        tests = {k: read(n).value for k, n in p.tests.items()}
        evidence = {k: self.evidence(n, i) for k, n in p.tests.items()}
        outputs = {k: read(n).record(n.unit) for k, n in p.outputs.items()}
        previous = self.at(p.matched, i - 1)
        reason = (
            ("新进入" if signal.value else "昨日依据不足" if signal.value is None else "持续符合")
            if matched.value
            else ("退出" if previous.value and matched.value is False else "未符合")
        )
        if p.signal.op == "enter" and p.signal.args[0] is p.matched and matched.value and signal.value:
            reentry = any(self.at(p.matched, j).value is True for j in range(i - 2, -1, -1))
            reason = "重新进入" if reentry else "可核实历史内首次进入"
        if matched.value is None:
            reason = matched.reason or "未指定有效条件"
        kind = next(
            (p.sources["label"][k]["name"] for k, n in p.labels.items() if read(n).value is True),
            "符合" if matched.value else "未符合",
        )
        return dict(
            matched=matched.value,
            changed=signal.value,
            reason=reason,
            status="evaluated" if matched.value is not None else "missing",
            public=public,
            previousPublic=prior,
            priorMatch=previous.value,
            tests=tests,
            readings=readings,
            evidence=evidence,
            outputs=outputs,
            signal=signal.record("是/否"),
            measurements=dict(
                values=list(readings.values()),
                checks=list(tests.values()),
                previous=previous.value,
                type=kind,
            ),
        )
