"""Core 掌握样本及参考算法。验证结果与批准位均不从请求读取。"""

from hashlib import sha256
import json
import math
from random import Random
import re
from time import monotonic

from .formula import TREND, Series, compile_formula, window
from .indicator_samples import CENTS, START, END
from .models import invalid

SAMPLES = {sid: tuple(x / 100 for x in values) for sid, values in CENTS.items()}
ALGORITHM = 1


def digest(value):
    return sha256(json.dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()


def normalize(raw):
    fields = {"name", "id", "meaning", "formula", "unit", "limits"}
    if not isinstance(raw, dict) or set(raw) - fields - {"window", "aliases"} or fields - set(raw):
        raise invalid("请提供 id、name、meaning、formula、unit、limits，仅另支持 window 和 aliases")
    aliases = raw.get("aliases", [])
    if not isinstance(aliases, list) or len(aliases) > 12:
        raise invalid("aliases 应为最多 12 个别名")
    for s in [*aliases, *(raw[k] for k in fields - {"formula"})]:
        if not isinstance(s, str) or not s.strip() or len(s) > 300:
            raise invalid("名称、别名、含义、单位和局限须为 1～300 字")
    if not re.fullmatch("[a-zA-Z][a-zA-Z0-9_]{0,47}", raw["id"]):
        raise invalid("id 请使用字母开头的英文标识，最长 48 位")
    if "window" in raw:
        window(raw["window"])
    if raw["unit"] not in ("yuan", "ratio"):
        raise invalid("单位只能是 yuan 或 ratio")
    if len(json.dumps(raw)) > 12000:
        raise invalid("定义超过资源上限")
    return dict(raw, aliases=aliases)


def names(d):
    return {x.strip().casefold() for x in [d["name"], d["id"], *d["aliases"]]}


def canonical(x):
    if not isinstance(x, list):
        return float(x) if type(x) in (int, float) else x
    op, *args = x
    args = [canonical(a) for a in args]
    if op in ("mul", "add", "eq"):
        args.sort(key=repr)
    return [op, *args]


def identity(d):
    return digest([ALGORITHM, canonical(d["formula"]), d.get("window"), d["unit"]])


def reference(prices):
    # 单独按上涨和下跌额累计，不使用公式里的首尾位移和绝对值求和。
    changes = [b - a for a, b in zip(prices, prices[1:])]
    up = math.fsum(x for x in changes if x > 0)
    down = -math.fsum(x for x in changes if x < 0)
    return (up - down) / (up + down) if up + down else 0


def sample_reference(tree, prices):
    """小样本逐列展开作对照，不走生产求值器的索引和缓存。"""
    if tree == "close":
        return prices
    if isinstance(tree, float):
        return [tree] * len(prices)
    op, left, *args = tree
    a = sample_reference(left, prices)
    if op == "lag":
        width = args[0]
        return ([None] * width + list(a))[:len(a)]
    if op in ("sum", "mean"):
        width = args[0]
        output = []
        for i in range(len(a)):
            part = a[max(0, i+1-width):i+1]
            if len(part) < width or None in part:
                output.append(None)
            else:
                output.append(math.fsum(part) / (width if op == "mean" else 1))
        return output
    if op == "abs":
        return [abs(x) if x is not None else None for x in a]
    b = sample_reference(args[0], prices)
    if op == "if":
        c = sample_reference(args[1], prices)
        return [None if p is None else x if p else y for p, x, y in zip(a, b, c)]
    fn = {"add": lambda x, y: x+y, "sub": lambda x, y: x-y, "mul": lambda x, y: x*y,
          "div": lambda x, y: x/y if y else None, "gt": lambda x, y: x > y, "eq": lambda x, y: x == y}[op]
    return [fn(x, y) if x is not None and y is not None else None for x, y in zip(a, b)]


def check(prices, actual, expected):
    value = actual["value"]
    if value is expected or (value is not None and expected is not None and
                             math.isclose(value, expected, abs_tol=1e-10, rel_tol=1e-10)):
        return
    raise invalid(f"验证失败，输入 {prices}，预期 {expected}，实测 {actual}")


def verify(d, versions, deadline, *, existing=False):
    compiled = compile_formula(d, versions, existing=existing)
    bars = compiled[1]
    trend = bool(names(d) & names(TREND)) or d["formula"] == TREND["formula"]
    if trend and ("window" not in d or d["unit"] != "ratio"):
        raise invalid("趋势效率必须使用窗口 N 和 ratio")
    if "window" in d:
        if compile_formula(d, versions, 2, existing=existing) == compile_formula(d, versions, 250, existing=existing):
            raise invalid("窗口参数 N 未使用")
    report = dict(algorithm=ALGORITHM, minBars=bars, input="正的前复权收盘（元）", output="value",
                  unit=d["unit"], missing="前史不足、缺口或非法数值不可计算",
                  evidence="结构检查和有限样本，不能证明全部输入或预测收益",
                  coverage=["上涨", "下跌", "震荡", "上市初期", "复权因子变更"],
                  uncovered=["停复牌", "异常成交"], start=START, end=END, real={},
                  sampleDigest=digest(SAMPLES), cases=[])
    if "window" in d:
        report["window"] = dict(default=d["window"], min=2, max=250)
    if trend:
        cases = [([1, 2, 3, 4, 5], 1), ([5, 4, 3, 2, 1], -1), ([1, 2, 3, 2, 1], 0),
                 ([1, 3, 2, 4, 3], 2 / 6), ([5]*5, 0), ([1]*4, None), ([1, 2, None, 4, 5], None)]
        small = compile_formula(d, versions, 4, existing=existing)
        for prices, expected in cases:
            actual = Series(prices, deadline).result(small)
            check(prices, actual, expected)
            report["cases"].append(dict(input=prices, expected=expected, **actual))
        rng = Random(5)
        for n in (2, 4, d["window"], 250):
            test = compile_formula(d, versions, n, existing=existing)
            if test[1] != n + 1:
                raise invalid(f"趋势效率 N={n} 应需要 {n+1} 根")
            for _ in range(8):
                prices = [rng.randint(1, 10000) for _ in range(n + 1)]
                expected = reference(prices)
                for scale in (1, 17):
                    sample = [x * scale for x in prices]
                    check(sample, Series(sample, deadline).result(test), expected)
        report.update(randomCases=32, seed=5, properties="涨跌额独立参考、绝对值≤1、正比例缩放")
    for price in (None, -1, 0, 1, 1e100):
        sample = [price] * bars
        result = Series(sample, deadline).result(compiled)
        if price is None or price <= 0:
            check(sample, result, None)
        report["cases"].append(dict(constant=price, length=bars, **result))
    sample = [1 + i*17 % 29 for i in range(bars)]
    try:
        expected = sample_reference(compiled[0], sample)[-1]
    except ArithmeticError as exc:
        raise invalid("对照样例数值超限") from exc
    actual = Series(sample, deadline).result(compiled)
    check(sample, actual, expected)
    report["reference"] = dict(input="从 i=0 起取 1+(17*i)%29", length=bars, expected=expected, **actual)
    values = []
    for sid, prices in SAMPLES.items():
        last = Series(prices, deadline).result(compiled)
        report["real"][sid] = dict(bars=len(prices), **last)
        if len(prices) < bars:
            check(prices, last, None)
            continue
        batch = Series((*prices, None, 99999), deadline)
        for i in sorted({bars-1, (len(prices)+bars)//2-1, len(prices)-1}):
            part = prices[:i+1]
            actual = batch.result(compiled, i)
            single = Series(part, deadline).result(compiled)
            check(part, actual, single["value"])
            if trend:
                check(part, actual, reference(part[-bars:]))
            if actual["value"] is not None:
                values.append(actual["value"])
    if not values:
        raise invalid(f"待验证，真实行情没有有效输出，需要 {bars} 根，实测 {report['real']}")
    if monotonic() > deadline:
        raise invalid("验证超时，请简化依赖")
    return dict(report, distribution=dict(count=len(values), min=min(values), max=max(values)))
