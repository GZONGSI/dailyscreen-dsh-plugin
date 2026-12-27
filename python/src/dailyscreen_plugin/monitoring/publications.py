"""工坊按日查看名单。原结果不可变，列表折叠不改变引用和当日指针。"""

from . import history, parameters
from .models import invalid, normalize_date

PAGE_SIZE = 5


def members(conn, identity):
    matched, signals = set(), set()
    for sid, match, signal in conn.execute(
        """SELECT security_id,json_extract(outcome,'$.matched'),json_extract(outcome,'$.changed')
           FROM daily_outcomes WHERE evaluation_id=?""", (identity,)
    ):
        if match:
            matched.add(sid)
        if signal:
            signals.add(sid)
    return matched, signals


def changes(conn, entries):
    previous = None
    for row in entries:
        matches, signals = members(conn, row["evaluationId"])
        version = row["version"]
        if previous is not None:
            old, prior_signals, prior_version = previous
            if matches == old and signals == prior_signals and version == prior_version:
                continue
            row.update(added=sorted(matches - old), removed=sorted(old - matches),
                       signalAdded=sorted(signals - prior_signals), signalRemoved=sorted(prior_signals - signals),
                       versionChanged=version != prior_version)
        previous = matches, signals, version
        yield dict(row, matched=len(matches), changed=len(signals))


def read(conn, now, data, catalog):
    key = data.get("ruleKey")
    view, page = data.get("view", "current"), data.get("page", 0)
    if not isinstance(key, str) or not key:
        raise invalid("请选择方案")
    if view not in ("current", "changes", "all") or type(page) is not int or page < 0:
        raise invalid("请核对历史名单的范围和页码")
    params = parameters.catalog(conn, now, key)
    target = normalize_date(data["targetDate"], "交易日") if data.get("targetDate") else params["latest"]
    rows = conn.execute(
        """SELECT e.evaluation_id,e.published_at,json_extract(e.definition,'$.version'),c.evaluation_id
           FROM daily_evaluations e LEFT JOIN daily_current c USING(target_date,rule_key)
           WHERE e.target_date=? AND e.rule_key=? ORDER BY e.rowid""", (target, key)
    )
    entries = []
    current = None
    for i, (identity, stamp, version, active) in enumerate(rows, 1):
        entry = dict(index=i, evaluationId=identity, publishedAt=stamp, version=version)
        entries.append(entry)
        if identity == active:
            current = entry

    def summary(row):
        matched, signals = members(conn, row["evaluationId"])
        return dict(row, matched=len(matched), changed=len(signals))

    result = dict(total=len(entries), names={}, firstId=entries[0]["evaluationId"] if entries else None,
                  current=summary(current) if current else None,
                  versions=sorted({v["version"] for v in params["history"]}, reverse=True),
                  job=history.progress(history.load(conn), key), records=[], count=0, pageSize=PAGE_SIZE)
    if view != "current":
        items = list(changes(conn, entries)) if view == "changes" else entries
        offset = page * PAGE_SIZE
        items.reverse()
        batch = items[offset:offset + PAGE_SIZE]
        if view == "changes":
            ids = {sid for row in batch for k in ("added", "removed", "signalAdded", "signalRemoved")
                   for sid in row.get(k, [])}
            result["names"] = catalog.names_for(sorted(ids))
        result.update(count=len(items), records=batch if view == "changes" else [summary(r) for r in batch])
    return result
