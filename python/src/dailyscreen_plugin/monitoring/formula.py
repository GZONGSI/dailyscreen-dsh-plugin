"""受限单证券公式。编译期固定依赖和窗口，运行期只接触传入的前复权收盘。"""

import math
import operator
from time import monotonic

from .models import invalid

BINARY = {"add": operator.add, "sub": operator.sub, "mul": operator.mul, "div": operator.truediv,
          "eq": operator.eq, "gt": operator.gt}
WINDOW = ("lag", "sum", "mean")
CATALOG = dict(input="close 正的前复权收盘（元）", output="value", units=["yuan", "ratio"],
               operators=[*BINARY, *WINDOW, "abs", "if", "ref"], window=dict(min=2, max=250, default=20),
               missing="缺失不可计算，if 只计算选中分支", limits=dict(nodes=64, depth=16, bars=512))
PATH = ["sum", ["abs", ["sub", "close", ["lag", "close", 1]]], "N"]
TREND = dict(id="trendEfficiency", name="趋势效率", aliases=["方向效率"],
             meaning="净位移除以路径长度，横盘为零", unit="ratio", window=20,
             formula=["if", ["eq", PATH, 0], 0, ["div", ["sub", "close", ["lag", "close", "N"]], PATH]],
             limits="仅描述方向和路径，不衡量涨幅或预测收益")


def window(n):
    if type(n) is not int or not 2 <= n <= 250:
        raise invalid("N 必须为 2～250 的整数")
    return n


def compile_formula(definition, versions, n=None, *, existing=False):
    """返回不可变计算树、最少根数。单位用价格幂表示，布尔条件单独检查。"""
    budget = 64
    cost = 0

    def build(d, size, ancestors, depth, path):
        if d["id"] in ancestors:
            raise invalid(f"{path} 循环依赖 {d['id']}")
        chain = ancestors | {d["id"]}

        def visit(x, level, at):
            nonlocal budget, cost
            budget -= 1
            if budget < 0 or level > 16:
                raise invalid(f"{at} 表达式或依赖超限（64 节点、16 层）")
            if x == "close":
                return "close", 1, 1
            if type(x) in (float, int) and abs(x) <= 1e12:
                return float(x), 0, 0
            if not isinstance(x, list) or not x or not isinstance(x[0], str):
                raise invalid(f"{at} 仅支持 close、有限常数或目录中的运算")
            op, *args = x
            if op == "ref" and len(args) == 4:
                key, version, param, output = args
                if not isinstance(key, str) or type(version) is not int or output != "value":
                    raise invalid(f"{at} 引用须指定指标、整数版本、N 和 value")
                if key in chain:
                    raise invalid(f"{at} 循环依赖 {key}")
                row = versions.get((key, version))
                if not row or row["status"] == "fault" or (row["status"] == "archived" and not existing and len(chain) == 1):
                    raise invalid(f"{at} {key} v{version} 未准入、已归档或异常")
                if row["kind"] != "indicator":
                    raise invalid(f"{at} 只能引用已准入指标，{key} 是规则")
                child = row["definition"]
                if param is not None and "window" not in child:
                    raise invalid(f"{at} 依赖不接受窗口")
                if param == "N" and size is None:
                    raise invalid(f"{at} 未声明参数 N")
                if "window" in child and param is None:
                    raise invalid(f"{at} 引用必须锁定窗口")
                return build(child, size if param == "N" else param, chain, level + 1, at + "." + key)
            if op in WINDOW and len(args) == 2:
                width = size if args[1] == "N" else args[1]
                if type(width) is not int or not 1 <= width <= 250:
                    raise invalid(f"{at} 窗口须为 1～250，禁止未来值")
                tree, unit, bars = visit(args[0], level + 1, at + "[1]")
                if unit is None or bars == 0:
                    raise invalid(f"{at} 需要数值序列")
                cost += width if op != "lag" else 1
                return (op, tree, width), unit, bars + width - (op != "lag")
            arity = 2 if op in BINARY else 1 if op == "abs" else 3 if op == "if" else -1
            if len(args) != arity:
                raise invalid(f"{at} 不支持运算 {op} 或参数数量错误")
            children = [visit(a, level + 1, f"{at}[{i}]") for i, a in enumerate(args, 1)]
            trees, units, lengths = zip(*children)
            if op == "if":
                if units != (None, 0, 0) and units != (None, 1, 1):
                    raise invalid(f"{at} if 需要布尔条件及同单位数值分支")
                unit = units[1]
            elif None in units:
                raise invalid(f"{at} 数学运算需要数值")
            elif op == "mul":
                unit = sum(units)
            elif op == "div":
                unit = units[0] - units[1]
                if trees[1] == 0:
                    raise invalid(f"{at} 分母恒为零")
            else:
                if len(set(units)) > 1 and not (op in ("eq", "gt") and 0 in trees):
                    raise invalid(f"{at} 单位不一致")
                unit = None if op in ("eq", "gt") else units[0]
            return (op, *trees), unit, max(lengths)

        if "window" in d:
            window(size)
        elif size is not None:
            raise invalid("公式未声明窗口")
        tree, unit, bars = visit(d["formula"], depth, path)
        if d["unit"] not in ("yuan", "ratio") or unit != int(d["unit"] == "yuan") or not bars:
            raise invalid(f"{path} 输出单位不符或不含行情输入")
        if bars > 512 or cost > 1024:
            raise invalid(f"{path} 前史或窗口计算量超限")
        return tree, unit, bars

    tree, _, bars = build(definition, definition.get("window") if n is None else n, set(), 1, "formula")
    return tree, bars


class Missing(ValueError):
    pass


class Series:
    """一个实例固定一份实际输入，依赖共用展开后的子表达式，不能跨输入污染。"""

    def __init__(self, prices, deadline=None):
        self.prices = tuple(prices)
        self.deadline = deadline or monotonic() + 1
        self.cache = {}

    def at(self, tree, i):
        key = tree, i
        if key not in self.cache:
            if len(self.cache) >= 32768:
                raise invalid("指标计算超过 32768 个中间值")
            self.cache[key] = self._at(tree, i)
        return self.cache[key]

    def _at(self, tree, i):
        if monotonic() > self.deadline:
            raise invalid("指标计算超时，请缩短窗口或简化依赖")
        if i < 0:
            raise Missing("前史不足")
        if tree == "close":
            price = self.prices[i]
            if price is None or not math.isfinite(price) or price <= 0:
                raise Missing(f"第 {i + 1} 根收盘缺失或非正")
            return price
        if isinstance(tree, float):
            return tree
        op, a, *args = tree
        if op == "lag":
            return self.at(a, i - args[0])
        if op in ("sum", "mean"):
            width = args[0]
            total = math.fsum(self.at(a, j) for j in range(i - width + 1, i + 1))
            return total if op == "sum" else total / width
        left = self.at(a, i)
        if op == "if":
            return self.at(args[0] if left else args[1], i)
        if op == "abs":
            return abs(left)
        answer = BINARY[op](left, self.at(args[0], i))
        if not math.isfinite(answer):
            raise Missing("结果非有限")
        return answer

    def result(self, compiled, end=None):
        tree, bars = compiled
        i = len(self.prices) - 1 if end is None else end
        if i < bars - 1 or i >= len(self.prices):
            return dict(value=None, reason=f"需要至少 {bars} 根，现有 {min(i+1, len(self.prices))} 根")
        try:
            return dict(value=self.at(tree, i))
        except Missing as exc:
            return dict(value=None, reason=str(exc))
        except ArithmeticError:
            return dict(value=None, reason="除零或数值溢出")
