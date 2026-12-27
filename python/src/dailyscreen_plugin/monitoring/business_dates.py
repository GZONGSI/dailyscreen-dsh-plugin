"""业务日期按事实发生时间保存，行情参照另行对齐。"""

from collections import defaultdict
from datetime import datetime, timedelta

from ..statistics.store import legacy_observation_gap
from ..timekit import BEIJING, utc_stamp


def beijing_date(stamp):
    return datetime.fromisoformat(stamp).astimezone(BEIJING).date().isoformat()


def capture(conn, day):
    cutoff = utc_stamp(datetime.combine(day + timedelta(days=1), datetime.min.time(), BEIJING))
    gap = legacy_observation_gap(conn)
    coverage = {"gap": beijing_date(gap)} if gap else {}
    # 固定名单里没有任何业务事件的证券也受同一历史覆盖范围约束。
    facts = defaultdict(lambda: defaultdict(list, coverage))
    for sid, selected in conn.execute(
        "SELECT DISTINCT security_id,import_date FROM daily_selections WHERE import_date<=? ORDER BY import_date",
        (day.isoformat(),),
    ):
        facts[sid]["selected", ""].append(selected)
    for sid, stamp in conn.execute(
        """SELECT c.security_id,h.acted_at FROM candidate_history h JOIN candidates c USING(candidate_id)
           WHERE h.to_state='dismissed' AND h.acted_at < ? ORDER BY h.acted_at,h.id""",
        (cutoff,),
    ):
        facts[sid]["dismissed", ""].append(beijing_date(stamp))
    for sid, gid, action, stamp in conn.execute(
        "SELECT security_id,group_id,event,acted_at FROM observation_membership_events "
        "WHERE acted_at < ? ORDER BY acted_at,id",
        (cutoff,),
    ):
        event = "joined" if action == "join" else "left"
        # 同一交易日进出多次只保留当日最后的成员状态，次数另按原始事件计。
        day_key = beijing_date(stamp)
        membership = facts[sid]["member", gid]
        if membership and membership[-1][0] == day_key:
            membership.pop()
        membership.append((day_key, action == "join"))
        for group in ("", gid):
            facts[sid][event, group].append(beijing_date(stamp))
    return facts
