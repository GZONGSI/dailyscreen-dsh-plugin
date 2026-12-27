"""只读工作台的名单索引。只保留最近几次查询的逐股依据，价量按可见页读取。"""

from uuid import uuid4

from .models import invalid

PAGE_SIZE = 24


def revision(conn):
    # 本连接写入增加 total_changes，其他连接（含行情后台）提交改变 data_version。
    return conn.total_changes, conn.execute("PRAGMA data_version").fetchone()[0]


def index(core, result, *, chart=None, key=None):
    items = result["items"]
    if len(items) <= PAGE_SIZE:
        return result
    # 排序、筛选、全选仍针对全名单。索引与详情来自同次计算，绝不再次运行规则。
    keep = ("securityId", "name", "reason", "matched", "changed")
    if chart:
        keep += ("scope", "kind", "details", "label", "fitDays", "currentGroups", "chart")
    else:
        keep += ("public", "tests")
    cursor = uuid4().hex
    views = core.monitoring.result_pages
    summary = dict(result, cursor=cursor, items=[{k: s[k] for k in keep if k in s} for s in items])
    if chart:
        # 索引保留排序值、单位及连续天数的截断说明，完整依据由可见页返回。
        for entry, row in zip(summary["items"], items):
            entry["readings"] = {k: v if k == "streak" else {"value": v["value"], "unit": v["unit"]}
                                 for k, v in row["readings"].items()}
    views[cursor] = ({s["securityId"]: s for s in items}, chart, key, summary)
    while len(views) > 6:
        views.pop(next(iter(views)), None)
    return summary


def inspect(core, data):
    from . import daily, parameters, studio

    # 只复用只读检查，不复用事务内的临时结果。
    key = None
    if not core.storage.connection.in_transaction:
        with core.storage.transaction(read_only=True) as conn:
            key = (revision(conn), parameters.latest(conn, core._clock()), daily._digest(data))
        for _, _, cached_key, summary in core.monitoring.result_pages.values():
            if cached_key == key:
                return summary
    return index(core, studio.preview(core, data), key=key)


def read(core, data):
    cursor, ids = data.get("cursor"), data.get("securityIds")
    view = core.monitoring.result_pages.get(cursor) if isinstance(cursor, str) else None
    if not view:
        raise invalid("这份名单已释放，请重新读取")
    rows, chart, _, _ = view
    if not isinstance(ids, list) or len(ids) > PAGE_SIZE or not all(isinstance(s, str) and s in rows for s in ids):
        raise invalid("请查看原名单内的一页证券")
    items = [rows[s] for s in ids]
    if not chart:
        return items
    from . import boards, daily

    with core.storage.transaction(read_only=True) as conn:
        periods = daily.suspensions(conn)
        days, rule, params, window = chart
        return [
            boards.with_chart(item, rule, params, window, *daily.timeline(
                conn, sid, days, periods[sid]
            ))
            for sid, item in zip(ids, items)
        ]
