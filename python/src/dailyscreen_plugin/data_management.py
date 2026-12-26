"""仅供本人设置页调用的共用目录维护。预览绑定到当前宿主连接，执行只消费一次。"""
from __future__ import annotations

import re
import secrets
import shutil
import sqlite3
import time
from contextlib import ExitStack, closing, contextmanager
from datetime import date, datetime, timezone
from pathlib import Path

from . import cleanup, maintenance, protocol, runtime_record
from .market import store


def busy():
    raise maintenance.MaintenanceError(protocol.ERR_MAINTENANCE_BUSY, "行情、监控、导入或维护正在进行，请稍后重新预览")


@contextmanager
def exclusive_business(core, conn):
    with ExitStack() as stack:
        for lock in (core.market._start_lock, core.monitoring._run_lock, core.collaboration._aux_lock):
            if not lock.acquire(blocking=False):
                busy()
            stack.callback(lock.release)
        if (core.market._threads or store.active_run(conn)
                or store.queued_run(conn) or core.frozen):
            busy()
        yield


def market_scope(conn, before):
    args = (before == "all", before)
    count, bars, first, last = conn.execute(
        "SELECT count(distinct security_id),count(*),min(trade_date),max(trade_date)"
        " FROM market_raw_bars WHERE ? OR trade_date < ?", args
    ).fetchone()
    turnover = conn.execute("SELECT count(*) FROM market_turnover WHERE ? OR trade_date < ?", args).fetchone()[0]
    return dict(stocks=count, bars=bars, first=first, last=last, turnover=turnover)


def clear_market(conn, before):
    """调用方持有写事务。因子区间为左闭右开，首根保留日线可能沿用更早的因子。"""
    if before == "all":
        for table in ("market_turnover", "market_raw_bars", "market_series", "market_factors"):
            conn.execute(f"DELETE FROM {table}")
        return
    affected = list(conn.execute(
        "SELECT DISTINCT security_id FROM market_raw_bars WHERE trade_date < ?", (before,)
    ))
    conn.execute("DELETE FROM market_turnover WHERE trade_date < ?", (before,))
    conn.execute("DELETE FROM market_raw_bars WHERE trade_date < ?", (before,))
    for (key,) in affected:
        first, last, count = conn.execute(
            "SELECT min(trade_date),max(trade_date),count(*) FROM market_raw_bars WHERE security_id=?", (key,)
        ).fetchone()
        if not count:
            conn.execute("DELETE FROM market_series WHERE security_id=?", (key,))
            conn.execute("DELETE FROM market_factors WHERE security_id=?", (key,))
            continue
        conn.execute("DELETE FROM market_factors WHERE security_id=? AND end_date<=?", (key, first))
        anchor = conn.execute(
            "SELECT factor FROM market_factors WHERE security_id=? AND effective_date<=? AND end_date>?",
            (key, last, last),
        ).fetchone()
        if not anchor:
            raise ValueError("剩余日线缺少复权因子，已取消清理")
        # 只截掉前缀，尾部已核实的停牌日可能晚于最后一根日线。
        conn.execute(
            "UPDATE market_series SET first_date=?,latest_date=?,row_count=?,anchor=?,"
            " checked_through=max(checked_through,?),series_version=series_version+1 WHERE security_id=?",
            (first, last, count, anchor[0], first, key),
        )


def db_sizes(conn, root):
    sizes = [p.stat().st_size if p.is_file() else 0 for p in (root / n for n in cleanup.SIDECARS)]
    return dict(total=sum(sizes), database=sizes[0], wal=sizes[1], shm=sizes[2],
                free=conn.execute("pragma freelist_count").fetchone()[0] *
                conn.execute("pragma page_size").fetchone()[0])


def group(name):
    top = name.split("/")[0]
    if name in cleanup.SIDECARS:
        return "共用数据库（含 WAL、SHM）"
    if top == "market-cache":
        return "行情缓存"
    if top in ("backups", "runtime-backups"):
        return "备份"
    if top == "versions" or top.startswith(("python-", "venv")):
        return "版本与运行环境"
    if top in ("research-files", "research-methods", "artifacts", "snapshots"):
        return "本地成果与资料"
    if top in ("imports", "staging"):
        return "导入原件与暂存"
    return "其他文件"


def backups(root, files, skipped, state):
    result = []
    protected = False
    for name in sorted({n.split("/")[1] for n in files if n.startswith("backups/")}, reverse=True):
        prefix = f"backups/{name}/"
        folder = root / "backups" / name
        members = {n for n in files if n.startswith(prefix)}
        meta = maintenance.read_manifest(folder) if prefix + "backup.json" in members else None
        reason = "特殊或未识别的备份"
        if (meta and meta.get("label") == "switch" and re.fullmatch(r"switch-\d{8}T\d{12}Z", name)
                and not any(n.startswith(prefix) for n in skipped)):
            reason = "清单或文件校验失败"
            try:
                allowed = set(cleanup.backup_files(root, members))
                if members == allowed and all(not files[n][0] for n in members if n.endswith("-wal")):
                    maintenance._verified_originals(folder, meta)
                    reason = "" if protected else "最近有效恢复点"
                    protected = True
                    if str(folder) == state.get("backupDir"):
                        reason = "维护引用的恢复点"
            except (OSError, ValueError, sqlite3.Error, KeyError, TypeError):
                pass
        result.append(dict(name=name, at=(meta or {}).get("at"), label=(meta or {}).get("label"),
                           size=sum(files[n][0] for n in members), protected=reason))
    return result


def inventory(root, conn):
    files, skipped = cleanup.scan(root)
    state = runtime_record.maintenance_of(runtime_record.read_record(root)) or {}
    totals, seen = {}, set()
    for name, (size, _, inode) in files.items():
        if inode and inode in seen:
            continue
        seen.add(inode)
        key = group(name)
        totals[key] = totals.get(key, 0) + size
    return dict(directory=str(root), at=datetime.now(timezone.utc).isoformat(), groups=totals,
                unknown=skipped[:30], unknownCount=len(skipped), market=market_scope(conn, "all"),
                sizes=db_sizes(conn, root), backups=backups(root, files, skipped, state))


def plan(root, conn, request):
    action = request.get("action")
    if action == "market":
        before = request.get("before")
        if before != "all" and (not isinstance(before, str) or date.fromisoformat(before).isoformat() != before):
            raise ValueError("请明确指定截止日期或全部")
        return dict(action=action, before=before, market=market_scope(conn, before),
                    signature=store.signature(conn)), {}
    if action == "compact":
        sizes = db_sizes(conn, root)
        return dict(action=action, database=sizes["database"], free=sizes["free"]), {}
    files, skipped = cleanup.scan(root)
    if action == "cache":
        selected = {n: files[n] for n in cleanup.cache_files(root, files)}
        ignored = [n for n in [*files, *skipped] if n.startswith("market-cache") and n not in selected]
    elif action == "backup":
        state = cleanup.checked_record(root).get("maintenance") or {}
        item = next((b for b in backups(root, files, skipped, state) if b["name"] == request.get("name")), None)
        if not item or item["protected"]:
            raise ValueError("备份不存在、受保护或未通过校验")
        members = {n for n in files if n.startswith("backups/" + item["name"] + "/")}
        selected = {n: files[n] for n in cleanup.backup_files(root, members)}
        if set(selected) != members:
            raise ValueError("备份在核验时发生变化，请重新预览")
        ignored = []
    else:
        raise ValueError("未知清理操作")
    return dict(action=action, name=request.get("name"), count=len(selected),
                bytes=sum(x[0] for x in selected.values()), skipped=ignored[:30]), selected


def compact(root, conn):
    def checkpoint():
        if conn.execute("pragma wal_checkpoint(truncate)").fetchone()[0]:
            busy()

    checkpoint()
    files, skipped = cleanup.scan(root)
    originals = sum(info[0] for n, info in files.items() if n.startswith(("imports/", "staging/")))
    if shutil.disk_usage(root).free < 3 * (root / cleanup.DB).stat().st_size + originals:
        raise ValueError("空间不足以创建备份并压缩，已提交的删除仍然有效")
    if any(n.split("/")[0] in ("imports", "staging", "backups") for n in skipped):
        raise ValueError("备份路径或原件不可安全访问")
    backup = maintenance.create_backup(root, root / cleanup.DB, label="compact")
    folder = Path(backup["backupDir"])
    if cleanup.digest(folder / cleanup.DB) != backup["dbSha256"]:
        raise ValueError("压缩前备份核验失败")
    maintenance._verified_originals(folder, backup)
    try:
        conn.execute("VACUUM")
        checkpoint()
    except (sqlite3.Error, maintenance.MaintenanceError) as exc:
        raise ValueError(f"压缩或截断未完成，已保留备份 {folder}，请重新统计后重试压缩") from exc
    if conn.execute("PRAGMA quick_check").fetchone()[0] != "ok" or conn.execute("PRAGMA foreign_key_check").fetchone():
        raise ValueError(f"压缩后完整性异常，请保留备份 {folder}")
    # 成功才回收本次临时恢复点，额外文件或校验异常时保留。
    contents, unknown = cleanup.scan(folder)
    owned = {f"backups/{folder.name}/{n}": info for n, info in contents.items()}
    if unknown or set(cleanup.backup_files(root, owned)) != set(owned):
        return str(folder)
    return str(folder) if cleanup.remove_files(root, owned) else None


def manage(core, connection, request):
    root = cleanup.checked_root(core.storage.db_path.parent)
    if request.get("owner") is not True:
        raise ValueError("仅本人可管理数据")
    if any(not cleanup.plain(p) for name in (*cleanup.SIDECARS, cleanup.RUNTIME)
           if (p := root / name).exists()):
        raise ValueError("数据库或运行记录路径异常")
    with closing(core.storage.connect_worker()) as conn:
        if request.get("action") == "inventory":
            return inventory(root, conn)
        if "token" not in request:
            preview, selected = plan(root, conn, request)
            token = secrets.token_hex(16)
            connection.cleanup_preview = (token, time.monotonic(), preview, selected)
            return dict(preview, token=token, directory=str(root))
        saved = getattr(connection, "cleanup_preview", None)
        connection.cleanup_preview = None
        if not saved or saved[0] != request["token"] or time.monotonic() - saved[1] > 120:
            raise ValueError("预览已失效，请重新预览")
        with exclusive_business(core, conn), runtime_record.runtime_lock(root):
            if (root / cleanup.RUNTIME).exists():
                try:
                    cleanup.checked_record(root)
                except ValueError:
                    busy()
            preview, selected = saved[2:]
            action = preview["action"]
            if action == "market":
                conn.execute("BEGIN IMMEDIATE")
            if plan(root, conn, preview) != (preview, selected):
                raise ValueError("范围已变化，请重新预览")
            before = db_sizes(conn, root)
            failed = []
            backup = None
            if action == "market":
                clear_market(conn, preview["before"])
                conn.commit()
                core.market.cleanup_revision = secrets.token_hex(12)
            elif action == "compact":
                try:
                    backup = compact(root, conn)
                finally:
                    core.market.cleanup_revision = secrets.token_hex(12)
            else:
                failed = cleanup.remove_files(root, selected, stop_on_error=True)
            after = db_sizes(conn, root)
            released = before["total"] - after["total"] if not selected else sum(
                size for name, (size, _, _) in selected.items() if not (root / name).exists()
            )
            return dict(action=action, released=released, prior=before, sizes=after, backup=backup,
                        failed=failed[:30], failedCount=len(failed))


def scheduled(core, now):
    """复用维护循环。当天首次空闲时执行，受保护的升级和手工备份不参与轮换。"""
    from . import policies
    from .timekit import BEIJING
    day = now.astimezone(BEIJING).date()
    with closing(core.storage.connect_worker()) as conn:
        config = policies.get(conn, "care")
        if not (config["backup"] or config["years"] or config["cache"]):
            return
        status = policies.read(conn, "careStatus", {})
        if status.get("day") == day.isoformat() and status.get("config") == config:
            return
        root = cleanup.checked_root(core.storage.db_path.parent)
        with exclusive_business(core, conn), runtime_record.runtime_lock(root):
            conn.execute("BEGIN IMMEDIATE")
            if config != policies.get(conn, "care"):
                return
            result = dict(day=day.isoformat(), config=config)
            try:
                files, skipped = cleanup.scan(root)
                if any(n.split("/")[0] in ("imports", "staging", "backups") for n in skipped):
                    raise ValueError("备份目录或原件不可安全访问")
                before = day.replace(year=day.year-config["years"], day=28 if day.month==2 and day.day==29 else day.day).isoformat()
                trim = config["years"] and any(market_scope(conn, before)[k] for k in ("bars", "turnover"))
                if config["backup"] or trim:
                    # 写锁挡住新的业务提交，备份另开只读连接读取上一个完整快照。
                    copy = maintenance.create_backup(root, core.storage.db_path, label="auto")
                    folder = Path(copy["backupDir"])
                    if cleanup.digest(folder / cleanup.DB) != copy["dbSha256"]:
                        raise ValueError("自动备份未通过校验")
                    maintenance._verified_originals(folder, copy)
                    result["backup"] = folder.name
                    state = runtime_record.maintenance_of(runtime_record.read_record(root)) or {}
                    names = sorted({n.split("/")[1] for n in files if re.fullmatch(
                        r"backups/auto-\d{8}T\d{12}Z/backup\.json", n)}, reverse=True)
                    for name in names[config["copies"]-1:]:
                        old = root / "backups" / name
                        meta = maintenance.read_manifest(old)
                        if not meta or meta.get("label") != "auto" or str(old) == state.get("backupDir"):
                            continue
                        members = {n: v for n, v in files.items() if n.startswith(f"backups/{name}/")}
                        if set(cleanup.backup_files(root, members)) == set(members):
                            if cleanup.remove_files(root, members, stop_on_error=True):
                                raise ValueError("旧自动备份未完全清理")
                if config["cache"]:
                    owned = {n: files[n] for n in cleanup.cache_files(root, files)}
                    if cleanup.remove_files(root, owned):
                        raise ValueError("部分缓存未清理")
                if trim:
                    clear_market(conn, before)
                    result["before"] = before
                policies.store(conn, "careStatus", result)
                conn.commit()
                if trim:
                    core.market.cleanup_revision = secrets.token_hex(12)
            except Exception as exc:
                conn.rollback()
                policies.store(conn, "careStatus", dict(result, error=str(exc)[:240]))
