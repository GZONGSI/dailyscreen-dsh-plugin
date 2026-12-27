"""定义版本和试算。定义保存不写日常方案，不发布历史。"""

from datetime import date
import json

from ..domain import DomainError
from . import admission, builtin, metric_catalog, rule_graphs, business_dates, daily, history, parameters as p
from .composition import Evaluation, Program
from .models import invalid, normalize_date


def load(conn):
    return metric_catalog.catalog(conn) | {
        (k, v): json.loads(raw)
        for k, v, raw in conn.execute(
            "SELECT id,version,definition FROM studio_versions ORDER BY id,version DESC"
        )
    }


def changes(before, after):
    if not before:
        return ["新建" + ("指标" if after["kind"] == "metric" else "规则")]
    result = []
    for k, title in (
        ("name", "名称"),
        ("meaning", "研究问题"),
        ("limits", "适用限制"),
        ("keywords", "检索词"),
        ("constraints", "参数约束"),
        ("mode", "组间关系"),
        ("signal", "信号"),
        ("display", "展示和排序"),
    ):
        if before.get(k) != after.get(k):
            result.append(title)
    for k in ("params", "readings", "groups", "public", "labels"):

        def fields(d):
            return d.get(k, {}) if k == "params" else {i["id"]: i for i in d.get(k, [])}

        a, b = fields(before), fields(after)
        for key in sorted(a.keys() | b.keys()):
            if a.get(key) != b.get(key):
                item = b.get(key) or a[key]
                title = item.get("name") or item["label"]
                if k == "params" and key in a and key in b:
                    left, right = (str(f["default"]) + f["unit"] for f in (a[key], b[key]))
                    if left != right:
                        title += f" {left} → {right}"
                result.append(title)
    return result


def describe(d, version, program):
    return dict(
        id=d["id"],
        name=d["name"],
        version=version,
        kind="studio",
        params=program.params,
        fields=d.get("params", {}),
        definition=d,
        formula=explain(d),
        minBars=program.min_bars,
        bindings=program.bindings,
        units={key: node.unit for key, node in program.readings.items()},
    )


def explain(d):
    parts = []
    for group in d.get("groups", []):
        conditions = [c["name"] for c in group["conditions"] if not c.get("paused")]
        if not conditions or group.get("paused"):
            continue
        joiner = " 且 " if group.get("mode", "all") == "all" else " 或 "
        parts.append(
            ("排除 " if group.get("exclude") else "") + group["name"] + "（" + joiner.join(conditions) + "）"
        )
    return (" 且 " if d.get("mode", "all") == "all" else " 或 ").join(parts)


def metadata(d, program):
    columns = list(program.readings)
    layout = d["display"]
    return dict(
        name=d["name"],
        definition=d,
        formula=explain(d),
        fields=[
            dict(label=program.sources["read"][k]["name"], unit=n.unit) for k, n in program.readings.items()
        ],
        display=dict(
            layout,
            columns=[columns.index(k) for k in layout["columns"]],
            sort=columns.index(layout["sort"]),
            type=d["name"],
        ),
    )


def resolve(conn, archive, key, version):
    if not isinstance(key, str) or type(version) is not int:
        raise invalid("请核对来源身份和版本")
    if (key, version) in archive:
        return archive[key, version]
    if version == 1 and key in rule_graphs.BUILTIN:
        return rule_graphs.BUILTIN[key]
    from . import custom

    if row := custom.records(conn).get(key, {}).get(version):
        return rule_graphs.legacy(row)
    raise invalid("找不到来源版本，请重新核对")


def checked(conn, data):
    archive = load(conn)
    raw = data.get("definition")
    if not isinstance(raw, dict):
        raise invalid("请核对定义")
    d = {k: v for k, v in raw.items() if k != "origin"}
    program = Program(d, data.get("params"), archive)
    key = d["id"]
    if (
        "legacy" in d
        or key in p.DEFAULTS
        or any(key == m["id"] for m in metric_catalog.BUILTINS)
        or conn.execute("SELECT 1 FROM indicator_versions WHERE id=?", (key,)).fetchone()
    ):
        raise invalid("内置或已有定义不能被覆盖，请派生")
    v = data.get("version", 0)
    old = conn.execute(
        "SELECT version,kind FROM studio_versions WHERE id=? ORDER BY version DESC LIMIT 1", (key,)
    ).fetchone()
    if type(v) is not int or v != (old[0] if old else 0):
        raise DomainError("state-conflict", "定义版本已变化，请重新核对")
    if d.get("kind") not in ("rule", "metric") or old and old[1] != d["kind"]:
        raise invalid("请核对定义类型")
    if "baseId" in data:
        source = resolve(conn, archive, data["baseId"], data.get("baseVersion", 1))
        if old or source["kind"] != d["kind"]:
            raise invalid("派生来源和新定义类型必须一致，已有定义请直接编辑")
        d["origin"] = dict(id=source["id"], version=data.get("baseVersion", 1), name=source["name"])
    elif old and archive[key, v].get("origin"):
        d["origin"] = archive[key, v]["origin"]
    signature = daily._digest(
        [
            d,
            v,
            data.get("targetDate"),
            data.get("params"),
            data.get("scope"),
            data.get("inline"),
            history.signature(conn, p.latest(conn, data["now"])),
            list(map(tuple, conn.execute("SELECT id,MAX(version) FROM studio_versions GROUP BY id"))),
        ]
    )
    return program, signature


def evaluate(program, inputs, events=None, *, isolate=False):
    items = []
    for sid, (scope, bars, basis) in inputs.items():
        if scope.get("scopeGap"):
            outcome = builtin.unknown("business", bars[-1].date, scope["scopeGap"])
        else:
            try:
                outcome = Evaluation(
                    program, bars, events[sid] if program.business and events is not None else None, basis.get("calendarTruncated", False)
                ).result()
            except (ArithmeticError, ValueError, DomainError) as exc:
                if not isolate:
                    raise
                outcome = builtin.unknown("error", bars[-1].date, f"计算异常，请核对行情与参数 ({exc})")
        items.append(dict(securityId=sid, scope=scope, basis=basis, ruleId=program.d["id"], **outcome))
    return items


def preview(core, data):
    now = core._clock()
    with core.storage.transaction(read_only=True) as conn:
        inspect = data.get("op") == "inspectRule"
        target = data.get("targetDate") or p.latest(conn, now)
        published, plan = None, None
        if inspect:
            archive = load(conn)
            d = resolve(conn, archive, data.get("id"), data.get("version"))
            if not d or d["kind"] != "rule":
                raise invalid("找不到对应规则版本")
            if eid := data.get("evaluationId"):
                from . import boards

                if not isinstance(eid, str) or "scope" in data or "params" in data:
                    raise invalid("原发布不可改写范围或参数")
                frames = boards.published(
                    conn, date.fromisoformat(normalize_date(target, "判定日")), eid, None
                )
                if not frames:
                    raise invalid("当日找不到这份原发布")
                pid, frame = next(iter(frames.items()))
                plan = boards.original_plan(pid, frame)
                if (plan["ruleId"], plan["ruleVersion"]) != (d["id"], data["version"]):
                    raise invalid("规则版本与原发布不符")
                published = [dict(row, securityId=sid) for sid, row in frame["rows"].items()]
                for row in published:
                    if "readings" not in row and "values" in row.get("measurements", {}):
                        row["readings"] = {
                            f"v{i}": value for i, value in enumerate(row["measurements"]["values"])
                        }
            program, signature = Program(d, plan["params"] if plan else data.get("params"), archive), None
        else:
            program, signature = checked(conn, dict(data, now=now))
        inputs = {}
        events = {}
        from .hub import plans, compare, scope_for

        key = program.d["id"]
        version = data.get("version", 0)
        previous = program.archive.get((key, version)) if not inspect else None
        if not previous and data.get("baseId"):
            previous = resolve(conn, program.archive, data["baseId"], data.get("baseVersion", 1))
        before = Program(previous, archive=program.archive) if previous else None
        if target and published is None:
            day = date.fromisoformat(normalize_date(target, "判定日"))
            scope = scope_for(core, conn, data["scope"]) if "scope" in data else None
            _, inputs = daily.snapshot(conn, day, now, selection=scope)
            if program.business or before and before.business:
                events = business_dates.capture(conn, day)
        affected = {(key, version)}
        references = []
        if program.d["kind"] == "metric":
            for identity, item in program.archive.items():
                if (key, version) in Program(item, archive=program.archive).dependencies:
                    affected.add(identity)
                    references.append(item["name"] + " v" + str(identity[1]))
        impacted = [
            plan["name"]
            for plan in plans(conn).values()
            if any(
                (part.get("ruleId"), part.get("ruleVersion")) in affected for part in (plan, *plan["stages"])
            )
        ]
        impacted += references
    items = published if published is not None else evaluate(program, inputs, events)
    names = core.catalog.names_for([row["securityId"] for row in items])
    for row in items:
        row["name"] = names.get(row["securityId"], row["securityId"])
    diff = (
        compare(evaluate(before, inputs, events), items) if before and program.d["kind"] == "rule" else None
    )
    return dict(
        snapshot=signature,
        targetDate=target,
        bindings=program.bindings,
        impacted=impacted,
        plan=plan,
        changes=changes(previous, program.d),
        diff=diff,
        units={k: n.unit for k, n in program.readings.items()},
        admission=None if data.get("inline") or inspect else verify(program),
        minBars=program.min_bars,
        subjects=len(items),
        items=items,
        matched=sum(r["matched"] is True for r in items),
        changed=sum(r["changed"] is True for r in items),
        unknown=sum(r["matched"] is None for r in items),
    )


def save(conn, data, now, stamp):
    if "params" in data or data.get("inline"):
        raise invalid("临时试调不能作为定义直接保存")
    program, signature = checked(conn, dict(data, now=now))
    if data.get("snapshot") != signature:
        raise DomainError("state-conflict", "定义、依赖或行情已变化，请重新核对")
    d, version = program.d, data.get("version", 0) + 1
    return insert(conn, d, version, program, stamp)


def insert(conn, d, version, program, stamp):
    report = dict(minBars=program.min_bars, bindings=program.bindings, admission=verify(program))
    conn.execute(
        "INSERT INTO studio_versions VALUES(?,?,?,?,?,?)",
        (d["id"], version, d["kind"], daily._json(d), daily._json(report), stamp),
    )
    return dict(id=d["id"], version=version, kind=d["kind"], name=d["name"])


def verify(program):
    """与现有指标准入共用留存收盘样本。独立验证每个输出没有引用未来数据。"""
    from datetime import timedelta

    if program.d["kind"] == "metric" and not all(
        isinstance(program.d.get(k), str) and program.d[k].strip() for k in ("meaning", "limits")
    ):
        raise invalid("请说明指标要回答的问题及适用限制")
    if program.min_bars > 1024:
        raise invalid("历史窗口过长，请缩短后重试")
    retained = dict.fromkeys(program.readings, 0)
    boundary = retained.copy()

    def check(prices, end, counts):
        days = [(end - timedelta(days=len(prices) - i - 1)).isoformat() for i in range(len(prices))]
        bars = [builtin.Day(day, price, 100 + idx % 13) for idx, (day, price) in enumerate(zip(days, prices))]
        events = {key: [days[max(0, program.min_bars - 1)]] for key in program.events if key[0] != "date"}
        last = Evaluation(program, bars, events)
        extended = Evaluation(program, bars + [builtin.Day("9999-12-31", 99999, 99999)], events)
        for k, n in program.readings.items():
            value = last.at(n, len(bars) - 1)
            if value != extended.at(n, len(bars) - 1):
                raise invalid(f"{k} 读取了未来值")
            if value.value is not None:
                counts[k] += 1

    for prices in admission.SAMPLES.values():
        if len(prices) >= program.min_bars:
            check(prices, date.fromisoformat(admission.END), retained)
    if not all(retained.values()):
        # 长窗口、固定参照和仅特定走势才成立的读数，使用有明确来源的边界夹具。
        size = max(program.min_bars + 10, 80)
        ends = {date.fromisoformat(admission.END)}
        ends.update(date.fromisoformat(ref) for op, ref in program.events if op == "date")
        for end in sorted(ends):
            if end.toordinal() < size:
                continue
            for direction in (-1, 1):
                check([50 + direction * i / 50 + i % 7 / 100 for i in range(size)], end, boundary)
    counts = {k: retained[k] + boundary[k] for k in retained}
    for k, n in program.readings.items():
        if (program.d["kind"] == "metric" and not n.bars) or (not counts[k] and (program.active or program.d["kind"] == "metric")):
            raise invalid(f"{k} 未通过准入，留存样本及边界夹具没有可核对的有效输出")
    evidence = (
        f"留存前复权收盘 {sum(retained.values())} 项，边界行情 {sum(boundary.values())} 项。"
        "量能与业务事件使用夹具。逐项检查单位、引用和未来数据隔离。"
    )
    return dict(
        samples=sum(counts.values()),
        outputs=counts,
        retained=retained,
        boundary=boundary,
        sampleDigest=admission.digest(admission.SAMPLES),
        evidence=evidence,
    )


def metrics(conn):
    archive = load(conn)
    result = []
    for (_, v), d in archive.items():
        if d["kind"] == "metric":
            program = Program(d, archive=archive)
            kind = "legacy" if "legacy" in d else "builtin" if d in metric_catalog.BUILTINS else "studio"
            result.append(
                dict(
                    describe(d, v, program), kind=kind, units={k: n.unit for k, n in program.readings.items()}
                )
            )
    return result


def profile(core, data):
    now = core._clock()
    with core.storage.transaction(read_only=True) as conn:
        archive = load(conn)
        key, version = data.get("id"), data.get("version")
        d = archive.get((key, version))
        if not d or d["kind"] != "metric":
            raise invalid("请选择有效指标版本")
        program = Program(d, data.get("params"), archive)
        # 内置规则由计算图提供，不写入用户的版本表。
        definitions = archive | {(k, 1): item for k, item in rule_graphs.BUILTIN.items()}
        references = [
            dict(id=k, name=item["name"], version=v)
            for (k, v), item in definitions.items()
            if (key, version) in Program(item, archive=archive).dependencies
        ]
        target = data.get("targetDate") or p.latest(conn, now)
        inputs, events = {}, {}
        if target:
            day = date.fromisoformat(normalize_date(target, "判定日"))
            _, inputs = daily.snapshot(conn, day, now)
            if program.business:
                events = business_dates.capture(conn, day)
        saved = conn.execute(
            "SELECT report,created_at FROM studio_versions WHERE id=? AND version=?", (key, version)
        ).fetchone()
        report, stamp = (
            (json.loads(saved[0]), saved[1])
            if saved
            else (dict(minBars=program.min_bars, admission=verify(program)), None)
        )
    items = evaluate(program, inputs, events)
    selected = next((item for item in items if item["securityId"] == data.get("securityId")), None)
    if not data.get("securityId") and items:
        selected = items[0]
    from collections import Counter
    from statistics import median

    distribution = {}
    for k, node in program.readings.items():
        values = [r.get("readings", {}).get(k, {}).get("value") for r in items]
        known = [v for v in values if v is not None]
        part = dict(unit=node.unit, count=len(known), missing=len(values) - len(known))
        if known and node.unit not in ("是/否", "分类", "日期"):
            low, high = min(known), max(known)
            part.update(min=low, max=high, median=median(known))
            if data.get("paged"):
                bins = [0] * (12 if high > low else 1)
                for value in known:
                    bucket = int(12 * (value - low) / (high - low)) if high > low else 0
                    bins[min(bucket, len(bins) - 1)] += 1
                part["bins"] = bins
        else:
            part.update(categories=Counter(str(v) for v in known))
        distribution[k] = part
    result = dict(
        stock=selected,
        distribution=distribution,
        subjects=len(items),
        targetDate=target,
        securities=core.catalog.names_for(list(inputs)),
        references=references,
        definition=d,
        version=version,
        report=report,
        minBars=program.min_bars,
        createdAt=stamp,
    )
    if data.get("paged"):
        from . import pages

        # 更换核对证券只读这个截面的单股详情，分布与样本使用同一次计算。
        page = pages.index(core, dict(items=items))
        if "cursor" in page:
            result["cursor"] = page["cursor"]
        else:
            result["items"] = items
    return result
