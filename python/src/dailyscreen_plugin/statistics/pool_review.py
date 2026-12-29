"""会话复盘。固定起点成员，Core 内计算分布、筛选和少量样本，不返回全池日线。"""

from bisect import bisect_left
from collections import defaultdict
from datetime import date, datetime, timedelta

from ..domain import scoped_security_ids
from ..market import store as market
from ..market.calendar import CLOSE_AT
from ..monitoring import board_statistics, business_dates, composition, daily, parameters, studio
from ..timekit import BEIJING, utc_stamp
from . import review
from .models import invalid, normalize_choice, normalize_date, normalize_optional_id, page_bounds

BASE_FIELDS = dict(returnPct="%", drawdown="%", positiveDays="交易日", aboveBaseDays="交易日",
                   lastChangePct="%", startPrice="元", endPrice="元", state="分类", selection="分类")
DEFAULT_FIELDS = ("returnPct", "drawdown", "positiveDays", "aboveBaseDays", "lastChangePct", "state", "entry")


def _window(conn, data, now):
    latest = parameters.latest(conn, now)
    end = data.get("end", latest)
    if not end:
        raise invalid("没有可核实的已收盘行情，请先核对行情和交易日历")
    end = date.fromisoformat(normalize_date(end, "end"))
    through = min(end, now.date() - timedelta(days=int(now.time() < CLOSE_AT)))
    floor, days = market.calendar_window(conn, through)
    if not days:
        raise invalid("截止日附近没有连续可用的交易日历")
    if "asOf" in data:
        if "start" in data:
            raise invalid("start 按当日收盘固定名单，asOf 按指定时点固定，二选一")
        cutoff = review._as_of(data["asOf"])
        if cutoff.date() > min(end, now.date()):
            raise invalid("asOf 不得晚于今天或 end")
        first = review._after_close(cutoff)
        if first < floor:
            raise invalid("起点至截止日的交易日历不连续")
        index = bisect_left(days, first)
    else:
        if "start" in data:
            first = date.fromisoformat(normalize_date(data["start"], "start"))
            index = bisect_left(days, first)
            if index == len(days) or days[index] != first:
                raise invalid("start 需要连续日历内已收盘的交易日，盘后或周末请用 asOf")
        else:
            index = max(0, len(days) - 6)
        cutoff = datetime.combine(days[index], review.SESSION_END, BEIJING)
    return latest, cutoff, floor, days, index


def _metrics(conn, requests):
    if not isinstance(requests, list) or len(requests) > 5:
        raise invalid("metrics 每次最多选 5 个指标读数")
    archive = studio.load(conn) if requests else {}
    result = {}
    for spec in requests:
        if not isinstance(spec, dict) or set(spec) - {"id", "version", "params", "output", "key"}:
            raise invalid("每个指标需要 id、version 和 output，可给 params、key")
        name, version, output = spec.get("id"), spec.get("version"), spec.get("output")
        if not isinstance(name, str) or type(version) is not int or not isinstance(output, str):
            raise invalid("请选择有效的指标 id、version 和 output")
        definition = archive.get((name, version))
        if not definition or definition["kind"] != "metric":
            raise invalid("未找到指定指标版本")
        program = composition.Program(definition, spec.get("params"), archive)
        key = spec.get("key", name + "." + output)
        if output not in program.readings or ("key" in spec and not composition.identifier(key)):
            raise invalid("请核对指标输出 output 和读数别名 key")
        if key in result or key in BASE_FIELDS or key in (
            "entry", "securityId", "name", "rank", "excluded", "groups", "firstSelectedAt", "firstSelectedOn",
        ):
            raise invalid("读数名称重复，请用 key 区分")
        result[key] = (program, output)
    return result


def _options(data, metrics):
    units = BASE_FIELDS | {key: p.readings[out].unit for key, (p, out) in metrics.items()}
    order = normalize_choice(data.get("orderBy", "returnPct"), tuple(units), "orderBy")
    direction = normalize_choice(data.get("direction", "desc"), ("asc", "desc"), "direction")
    fields = data.get("fields", [*DEFAULT_FIELDS, *metrics])
    if not isinstance(fields, list) or not fields or any(f not in (*units, "entry") for f in fields):
        raise invalid("fields 需指定有效的样本字段或已选指标读数")
    conditions = data.get("where", [])
    if not isinstance(conditions, list):
        raise invalid("where 应为条件数组")
    for rule in conditions:
        if not isinstance(rule, dict) or set(rule) != {"field", "op", "value"}:
            raise invalid("筛选条件需要 field、op 和 value")
        field = normalize_choice(rule["field"], tuple(units), "field")
        unit, value = units[field], rule["value"]
        if unit in ("是/否", "分类", "日期"):
            if rule["op"] not in ("eq", "ne") or not isinstance(value, bool if unit == "是/否" else str):
                raise invalid("布尔、分类和日期读数只接受同类型 eq 或 ne 比较")
        elif not composition.number(value) or rule["op"] not in ("eq", "ne", "lt", "gt", "gte", "lte"):
            raise invalid("数值读数需要数值和 eq/ne/lt/gt/gte/lte")
    return order, direction, fields, conditions


def _outcome(bars, basis):
    if len(bars) < 2:
        return dict(excluded="未到期")
    if basis.get("adjustError"):
        return dict(excluded="复权依据不足")
    value = board_statistics.path_result(bars)
    if "returnPct" in value:
        value.update(positiveDays=sum(b.close > a.close for a, b in zip(bars, bars[1:])),
                     aboveBaseDays=sum(b.close > bars[0].close for b in bars[1:]),
                     lastChangePct=100 * (bars[-1].close / bars[-2].close - 1))
    return value


def _entry(conn, row, days, floor, periods):
    """只为入选样本补算。入选前最后一个已知收盘与入选后首个收盘分列。"""
    moment = review._as_of(row["firstSelectedAt"])
    first = review._after_close(moment)
    result = dict(firstSelectedAt=row["firstSelectedAt"], firstSelectedOn=row["firstSelectedOn"])
    if first < floor:
        return dict(**result, excluded="交易日历不足")
    index = bisect_left(days, first)
    start = max(0, index - 6)
    sid = row["securityId"]
    bars, basis = daily.timeline(conn, sid, days[start:], periods[sid])
    split = index - start

    def change(window):
        value = _outcome(window, basis)
        if "excluded" in value:
            return dict(excluded=value["excluded"])
        return dict(start=window[0].date, end=window[-1].date, returnPct=value["returnPct"])

    result["before5"] = change(bars[:split]) if split == 6 else dict(excluded="交易日历不足")
    result["since"] = change(bars[split:])
    return result


def _summarize(rows, metrics):
    stats = board_statistics.summarize(rows)
    count = stats["count"]
    returns = [r["returnPct"] for r in rows if "returnPct" in r]
    result = dict(raw=len(rows), valid=count, excluded=stats["excluded"], positive=stats["positive"],
                  negative=sum(v < 0 for v in returns), flat=returns.count(0),
                  minReturnPct=min(returns, default=None), maxReturnPct=max(returns, default=None),
                  positiveRatePct=stats["positive"] * 100 / count if count else None,
                  medianReturnPct=stats["median"], meanReturnPct=stats["mean"],
                  medianDrawdownPct=stats["medianDrawdown"], worstDrawdownPct=stats["worstDrawdown"])
    if metrics:
        result["metrics"] = {}
        for key, (program, output) in metrics.items():
            part = studio.distribution_of([r[key] for r in rows], program.readings[output].unit)
            if len(part.get("categories", {})) > 8:
                part["categories"] = dict(part["categories"].most_common(8))
                part["categoriesTruncated"] = True
            result["metrics"][key] = part
    return result


def read(core, data):
    ids = scoped_security_ids(data)
    if not ids and (ids is not None or data.get("research") is not True):
        raise invalid("请指定非空证券范围或查询历史候选池")
    _, limit = page_bounds(data, default=3, maximum=10)
    grouping = normalize_choice(data.get("groupBy", "classification"),
                                ("classification", "selection", "observation", "none"), "groupBy")
    batch = normalize_optional_id(data.get("batchId"), "batchId")
    group_id = normalize_optional_id(data.get("groupId"), "groupId")
    with core.storage.transaction(read_only=True) as conn:
        latest, cutoff, floor, days, index = _window(conn, data, core._clock().astimezone(BEIJING))
        until = utc_stamp(cutoff)
        scope = "batch" if batch else "pool"
        info = dict(scope=dict(kind=scope, restricted=ids is not None), asOf=cutoff.isoformat(), latest=latest,
                    day0=days[index].isoformat() if index < len(days) else None,
                    end=days[-1].isoformat(), intervals=max(0, len(days) - index - 1), adjust="qfq")
        if not batch:
            # 起点后才入池的只报告数量，禁止用期末成分回填早期表现。
            end_stamp = utc_stamp(datetime.combine(days[-1], review.SESSION_END, BEIJING))
            first = {sid: stamp for sid, stamp in conn.execute(
                "SELECT security_id,MIN(created_at) FROM daily_selections WHERE created_at<=? GROUP BY security_id",
                (max(until, end_stamp),),
            ) if ids is None or sid in ids}
            ids = {sid for sid, stamp in first.items() if stamp <= until}
            info.update(newAfterCutoff=len(first) - len(ids), firstSelectedAt=min(first.values(), default=None))
        meta, members = review._members(conn, batch, ids, until)
        info.update(meta, total=len(members), groupBy=grouping)
        if group_id and meta["unknownObservation"]:
            raise invalid("该时点的观察成员历史不完整，不能按组筛选")
        metrics = _metrics(conn, data.get("metrics", []))
        order, direction, fields, conditions = _options(data, metrics)
        events = business_dates.capture(conn, days[-1]) if any(p.business for p, _ in metrics.values()) else None
        periods = daily.suspensions(conn)
        groups, names, selected = defaultdict(list), {}, []
        unknown = 0
        for row in members:
            sid = row["securityId"]
            if group_id and not any(g["groupId"] == group_id for g in row["groups"]):
                continue
            # 按指标本身的回看窗口计算，避免在起点人为截断指标所需的前史。
            start = 0 if metrics else index
            bars, basis = daily.timeline(conn, sid, days[start:], periods[sid]) if start < len(days) else ([], {})
            row.update(_outcome(bars[index - start:], basis))
            for key, (program, output) in metrics.items():
                item = studio.evaluate(program, {sid: ({}, bars, basis)}, events, isolate=True)[0]
                row[key] = item.get("readings", {}).get(output, {}).get("value")
            if any(row.get(c["field"]) is None for c in conditions):
                unknown += 1
                continue
            if not all(composition.compare(c["op"], row[c["field"]], c["value"]) for c in conditions):
                continue
            selected.append(row)
            keys = [row["state"]] if grouping == "classification" else review._groups(row, grouping, "cutoff")
            for key in keys:
                groups[key].append(row)
            if grouping == "observation":
                for g in row["groups"] or []:
                    names[g["groupId"]] = g["name"]

        if metrics:
            info["metricInputs"] = {key: dict(id=p.d["id"], version=spec["version"], output=out, params=p.params)
                                    for (key, (p, out)), spec in zip(metrics.items(), data["metrics"])}
        info.update(overall=_summarize(selected, metrics), filterUnknown=unknown, groupNames=names,
                    groups={key: _summarize(items, metrics) for key, items in sorted(groups.items())})
        # _members 按证券身份排序，同值时顺序可复现。缺少排序读数者不参加排名。
        ranked = sorted((r for r in selected if r.get(order) is not None),
                        key=lambda r: r[order], reverse=direction == "desc")
        highlights = ranked[:limit]
        labels = core.catalog.names_for([r["securityId"] for r in highlights])
        items = []
        for rank, row in enumerate(highlights, 1):
            sid = row["securityId"]
            sample = dict(securityId=sid, name=labels.get(sid, ""), rank=rank)
            for field in fields:
                sample[field] = _entry(conn, row, days, floor, periods) if field == "entry" else row.get(field)
            if "excluded" in row:
                sample["excluded"] = row["excluded"]
            items.append(sample)
        return dict(**info, orderBy=order, direction=direction, ranked=len(ranked),
                    highlights=items, truncated=len(ranked) > limit)
