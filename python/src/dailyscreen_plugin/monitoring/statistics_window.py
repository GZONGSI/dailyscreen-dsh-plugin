"""判定日产生样本，观察截止只决定可以回读的行情。"""

from bisect import bisect_left
from datetime import date

from . import boards, builtin, daily, parameters
from .models import invalid, normalize_date


def check_cutoff(target, latest):
    if latest and target.isoformat() > latest:
        raise invalid("观察截止不得晚于最新可用收盘日 " + latest)


def interval(days, floor, payload, horizon):
    end = date.fromisoformat(normalize_date(payload.get("decisionEnd", days[-1].isoformat()), "判定终日"))
    stop = bisect_left(days, end)
    if stop == len(days) or days[stop] != end:
        raise invalid("判定终日须为观察截止日及以前已覆盖的交易日")
    if payload.get("matureOnly"):
        stop = min(stop, len(days) - horizon - 1)
    if payload.get("start"):
        start = date.fromisoformat(normalize_date(payload["start"], "判定起日"))
        if start < floor or start > end:
            raise invalid("请选择已覆盖的统计区间，或先补齐交易日历")
        first = bisect_left(days, start)
    else:
        period = payload.get("period", 20)
        if type(period) != int or period <= 0:
            raise invalid("交易日数须为正整数")
        first = max(0, stop + 1 - period)
    if stop < first:
        raise invalid("区间内尚无到期判定日，请延长观察截止或调整判定区间")
    return days[first : stop + 1], days[first:]


def capture_days(core, key, now, days, version, adjust, peers):
    """试调和基准同日只捕获一次行情、范围及业务事件，分别运行完整规则。"""
    if version is not None:
        with core.storage.transaction(read_only=True) as conn:
            versions, base = parameters.get(conn, version, key=key)
            base[key]["enabled"] = True
            if peers:
                current, values = parameters.get(conn)
                for other in builtin.DEFAULTS:
                    if other != key:
                        versions[other], base[other] = current[other], values[other]
            if adjust is not None:
                available = base[key].get("plan", {}).get("params", base[key])
                if not isinstance(adjust, dict) or set(adjust) - set(available) or "enabled" in adjust:
                    raise invalid("请选择该版本开放的参数")
                tested = parameters.patch({key: base[key]}, {key: adjust}, conn=conn, open_only=True)
    elif adjust is not None:
        raise invalid("请先选择试调的基准版本")
    for day in days:
        with core.storage.transaction(read_only=True) as conn:
            if version is None:
                frame = boards.published(conn, day, None, (key, *builtin.DEFAULTS) if peers else key)
            else:
                pools = {}
                before = daily.capture_config(conn, day.isoformat(), now, versions, base, pools=pools)
                if adjust is not None:
                    after = daily.capture_config(
                        conn, day.isoformat(), now, {key: version}, tested, pools=pools
                    )
        if version is not None:
            frame = boards.computed_frames(before)
        yield frame, boards.computed_frames(after)[key] if adjust is not None else None


def difference(before, after, field="matched"):
    if before is None:
        return "enteredScope"
    if after is None:
        return "leftScope"
    if any(item[field] is None or item["scope"].get("scopeGap") for item in (before, after)):
        return "unknown"
    if before[field]:
        return "kept" if after[field] else "removed"
    return "added" if after[field] else "neither"
