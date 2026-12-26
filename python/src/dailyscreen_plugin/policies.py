"""本人设置的目录级运行策略。界面偏好不写入业务库。"""
import json
from datetime import timedelta

from .domain import DomainError
from .timekit import BEIJING

DEFAULT_IMPORT_DAYS = 60
UNLIMITED = -1
SCOPE = dict(imports=True, observed=True, dismissed=True)
DEFAULTS = {
    "tracking": dict(**SCOPE, newDay=True, poolChange=True, corrections=True, depth=0),
    "quotes": dict(hour=16, attempts=7, fill=True, observedOnly=False),
    "collab": dict(confirmAll=False, days=60),
    "care": dict(backup=False, copies=3, years=0, cache=False),
}
CHOICES = dict(depth=(0, 20, 60, 120), importDays=(DEFAULT_IMPORT_DAYS, 120, 250, UNLIMITED),
               hour=range(16, 23), attempts=(1, 2, 4, 7), days=(30, 60, 90, 180),
               copies=(1, 3, 5, 10), years=(0, 1, 3, 5))


def read(conn, name, default=None):
    row = conn.execute("SELECT body FROM plugin_policies WHERE name=?", (name,)).fetchone()
    return json.loads(row[0]) if row else default


def store(conn, name, value):
    conn.execute("INSERT OR REPLACE INTO plugin_policies VALUES(?,?)",
                 (name, json.dumps(value, ensure_ascii=False, sort_keys=True)))


def get(conn, name):
    value = {**DEFAULTS[name], **read(conn, name, {})}
    if name == "tracking":
        from .monitoring import history
        value.update(history.policy(conn))
    return value


def scope(conn, day):
    rows = read(conn, "ranges", {})
    return rows.get(max((d for d in rows if d <= day), default=""), SCOPE)


def import_days(conn, day, legacy=None):
    # 旧版仅在规则中保存期限。首个共享期限生效前，按当时的版本回放。
    return scope(conn, day).get("importDays", (legacy or {}).get("importDays", DEFAULT_IMPORT_DAYS))


def effective(now):
    return (now.astimezone(BEIJING).date() + timedelta(days=1)).isoformat()


def schedule_scope(conn, value, now):
    ranges = read(conn, "ranges", {})
    ranges[effective(now)] = {k: value[k] for k in (*SCOPE, "importDays")}
    store(conn, "ranges", ranges)


def update(conn, name, value, expected, now):
    # 兼容旧设置入口，仍走同一套校验和范围生效记录。
    if name == "monitoring":
        from .monitoring import history
        if not isinstance(value, dict) or value.keys() != history.DEFAULT_POLICY.keys():
            raise DomainError("invalid-input", "请核对投研中枢设置")
        if expected != history.policy(conn):
            raise DomainError("state-conflict", "投研中枢设置已变化，请重新读取")
        name = "tracking"
        expected = get(conn, name)
        value = {**expected, **value}
    current = get(conn, name)
    if not isinstance(value, dict) or value.keys() != current.keys() or any(
        type(value[k]) is not type(v) or (k in CHOICES and value[k] not in CHOICES[k])
        for k, v in current.items()
    ):
        raise DomainError("invalid-input", "请核对设置值")
    if expected != current:
        raise DomainError("state-conflict", "设置已在其他位置变化，请重新读取")
    if name == "tracking":
        from .monitoring import history
        if not value["imports"] and not value["observed"]:
            raise DomainError("invalid-input", "请至少保留一种监控来源")
        if any(value[k] != current[k] for k in (*SCOPE, "importDays")):
            schedule_scope(conn, value, now)
        job = history.load(conn)
        job["policy"] = {k: value[k] for k in history.DEFAULT_POLICY}
        history.save(conn, job)
    store(conn, name, {k: value[k] for k in DEFAULTS[name]})


def window(options):
    hour = options["hour"]
    last = min(22, hour + options["attempts"] - 1)
    evening = f"{hour}:30–{last}:30 每小时补取" if last != hour else f"{hour}:30 一轮"
    return evening + ("；白天启动补更" if options["fill"] else "")
