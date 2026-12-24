"""DailyScreen 离线清理。独立 Python 3.11+，无需安装插件或依赖。"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import sqlite3
import stat
import sys
import zipfile
from contextlib import closing, contextmanager
from pathlib import Path

DB = "dailyscreen.sqlite3"
RUNTIME = "core-runtime.json"
MARKER = ".dailyscreen-cleanup.json"
SIDECARS = (DB, DB + "-wal", DB + "-shm")
CACHE = re.compile(
    r"market-cache/(?:hsjday\.zip(?:\.part)?|package\.json(?:\.tmp)?|tdx-members\.json(?:\.tmp)?"
    r"|tdx-members/[a-zA-Z0-9_-]+/\d{6}\.(?:SH|SZ|BJ)\.day)"
)
BUSINESS = re.compile(
    r"imports/[a-f0-9]{32}\.src|staging/[a-f0-9]{32}|\.upload-[a-f0-9]{32}\.tmp"
    r"|pending/profile-[a-f0-9]{24}/[a-f0-9]{32}\.json(?:\.\d+\.tmp)?"
)


def plain(path: Path) -> bool:
    info = path.lstat()
    return (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)) and not (
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def checked_root(path: Path) -> Path:
    root = path.expanduser().absolute()
    if root in (Path.home(), Path(root.anchor)) or root.name.lower() == ".dsh":
        raise ValueError("不可在系统根、用户目录或宿主目录运行")
    if root != root.resolve(strict=True) or not all(plain(p) for p in [root, *root.parents]):
        raise ValueError("目录路径不能包含链接或重解析点")
    return root


def scan(root: Path) -> tuple[dict, list[str]]:
    """不跟随链接。保存文件身份以核对确认前后的变化。"""
    files, skipped = {}, []

    def visit(folder):
        try:
            children = list(folder.iterdir())
        except OSError:
            skipped.append(folder.relative_to(root).as_posix())
            return
        for p in children:
            name = p.relative_to(root).as_posix()
            try:
                if not plain(p):
                    skipped.append(name)
                elif p.is_dir():
                    visit(p)
                else:
                    info = p.stat()
                    files[name] = (info.st_size, info.st_mtime_ns, info.st_ino)
            except OSError:
                skipped.append(name)

    visit(root)
    return files, sorted(skipped)


def remove_files(root: Path, files: dict, *, stop_on_error=False) -> list[str]:
    failed = []
    directories = set()
    for name, expected in files.items():
        path = root / name
        try:
            if not path.is_relative_to(root) or ".." in path.parts or path.resolve() != path:
                raise ValueError("路径变化")
            parent = path.parent
            while parent != root:
                if not plain(parent):
                    raise ValueError("目录已变化")
                directories.add(parent)
                parent = parent.parent
            info = path.lstat()
            if not plain(path) or (info.st_size, info.st_mtime_ns, info.st_ino) != tuple(expected):
                raise ValueError("文件已变化")
            path.unlink()
        except (OSError, ValueError) as exc:
            failed.append(f"{name}（{exc}）")
            if stop_on_error:
                break
    for folder in sorted(directories, key=lambda p: len(p.parts), reverse=True):
        try:
            if folder.resolve() == folder and plain(folder):
                folder.rmdir()  # 只收空目录
        except OSError:
            pass
    return failed


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read_json(path):
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"清单格式异常 {path.name}")
    return data


def cache_files(root, files):
    """只认领有来源清单的包和成员。未知文件留在原处。"""
    for name in files:
        if name not in ("market-cache/package.json", "market-cache/package.json.tmp",
                        "market-cache/tdx-members.json", "market-cache/tdx-members.json.tmp"):
            continue
        try:
            meta = read_json(root / name)
        except (ValueError, OSError):
            continue
        if not isinstance(meta.get("version"), str):
            continue
        if name.startswith("market-cache/package."):
            if not (isinstance(meta.get("date"), str) and isinstance(meta.get("bytes"), int)
                    and re.fullmatch("[a-f0-9]{64}", str(meta.get("sha256")))):
                continue
            archive = "market-cache/hsjday.zip" + (".part" if name.endswith(".tmp") else "")
            if archive in files:
                if files[archive][0] != meta["bytes"] or digest(root / archive) != meta["sha256"]:
                    continue
                yield archive
        else:
            if meta.get("format") != "tdx-members-v1" or not isinstance(meta.get("members"), dict):
                continue
            for key, row in meta["members"].items():
                path = f"market-cache/{meta.get('dir')}/{key}.day"
                if (CACHE.fullmatch(path) and path in files and isinstance(row, dict)
                        and digest(root / path) == row.get("sha256")):
                    yield path
        yield name


def owned_log(path):
    with path.open("rb") as stream:
        return bool(re.match(rb"\d{4}-\d\d-\d\dT\S+ \[dailyscreen-core\] ", stream.readline(160)))


def owned_diagnostic(root, name):
    try:
        if name.startswith(".core-host/"):
            return {"instanceId", "connectionId", "token", "savedAt"} <= read_json(root / name).keys()
        if name == "core-startup.json":
            failure = read_json(root / name)
            return failure.get("dataDir") == str(root) and {"attempt", "code", "pid"} <= failure.keys()
        with (root / name).open(encoding="utf8") as stream:
            for line in stream:
                event = json.loads(line)
                if (not isinstance(event, dict) or not {"at", "version"} <= event.keys()
                        or not (event.get("ok") is True or "code" in event)):
                    return False
        return True
    except (OSError, ValueError):
        return False


def version_files(root, files, record, previous=None):
    # 续作时将已删文件的摘要补回，仍以运行记录和版本清单的整包摘要为准。
    removed = {n: sha for n, sha in (previous or {}).get("payload", {}).items() if n not in files}
    for key, entry in record.get("versions", {}).items():
        prefix = f"versions/{key}/"
        manifest = prefix + "version.json"
        if manifest not in files or entry.get("dir") != str(root / "versions" / key):
            continue
        try:
            meta = read_json(root / manifest)
        except (ValueError, OSError):
            continue
        names = sorted(n for n in (*files, *removed) if n.startswith(prefix)
                       and n != manifest and "/__pycache__/" not in n)
        h = hashlib.sha256()
        for name in names:
            h.update(name[len(prefix):].encode() + b"\0" + bytes.fromhex(removed[name] if name in removed else digest(root / name)) + b"\n")
        if meta.get("version") == key and meta.get("digest") == entry.get("digest") == h.hexdigest():
            yield manifest
            yield from (name for name in names if name in files)
            for name in files:
                if name.startswith(prefix) and "/__pycache__/" in name and name.endswith(".pyc"):
                    source = name.split("/__pycache__/")[0] + "/" + Path(name).name.split(".")[0] + ".py"
                    if source in names:
                        yield name


def backup_files(root, files, previous=None):
    for name in files:
        if not re.fullmatch(r"backups/[\w-]+/backup\.json", name):
            continue
        folder = name.removesuffix("backup.json")
        try:
            meta = read_json(root / name)
        except (ValueError, OSError):
            continue
        originals = meta.get("originalDigests", {})
        if not isinstance(originals, dict) or not all(isinstance(v, dict) for v in originals.values()):
            continue
        if (meta.get("dataDir") != str(root) or meta.get("dbPath") != str(root / folder / DB)
                or not re.fullmatch("[a-f0-9]{64}", str(meta.get("dbSha256")))):
            continue
        if folder + DB not in files:
            if previous and folder + DB in previous["files"] and name in previous["files"]:
                yield name  # 库已删除，仅余上次验证过的清单
            continue
        if digest(root / folder / DB) != meta["dbSha256"]:
            continue
        for group in ("imports", "staging"):
            for filename, expected in originals.get(group, {}).items():
                file = folder + group + "/" + filename
                if file in files and digest(root / file) == expected:
                    yield file
        for part in reversed(SIDECARS):
            if folder + part in files:
                yield folder + part
        yield name


def checked_record(root):
    """删除不能使用启动时对损坏记录的空值回退，否则会丢掉维护引用。"""
    record = read_json(root / RUNTIME)
    state = record.get("maintenance")
    if record.get("dataDir") != str(root) or (state is not None and (
        not isinstance(state, dict) or state.get("phase") not in ("resumed", "rolled-back")
        or state.get("restore") is not None
        or (state.get("backupDir") is not None and not isinstance(state["backupDir"], str))
    )):
        raise ValueError("目录不匹配或维护、恢复尚未完成")
    return record


def offline_plan(root: Path, mode: str, environment: bool = False):
    files, skipped = scan(root)
    if RUNTIME not in files and MARKER in files and mode == "purge":
        # 删除运行记录和移除中断标记之间退出。只允许收尾，不能再认领任何文件。
        prior = read_json(root / MARKER)
        names = set(prior.get("files", {}))
        if (prior.get("mode") == mode and prior.get("environment") == environment
                and {DB, RUNTIME} <= names and not names.intersection(files)
                and not skipped and "worker.lock" not in files and "core-endpoint.json" not in files):
            return {}, sorted(n for n in files if n != MARKER and not n.startswith("core-runtime.lock/"))
    if RUNTIME not in files or any(n in skipped for n in (*SIDECARS, MARKER, "worker.guard")):
        raise ValueError("缺少可信运行记录，或关键文件是链接、无法访问")
    record = checked_record(root)
    if not isinstance(record.get("current"), dict) or not record["current"].get("version"):
        raise ValueError("无法确认当前运行版本")
    if "worker.lock" in files or "worker.lock" in skipped:
        raise ValueError("仍有 Core 锁记录，请正常关闭各端后重试")
    if "core-endpoint.json" in files or "core-endpoint.json" in skipped:
        raise ValueError("仍有 Core 端点记录，无法确认正常退出")
    if any(n.split("/")[0] in {"pending", "imports", "staging"} for n in skipped):
        raise ValueError("待办或原件目录不可安全访问")
    if MARKER in files:
        previous = read_json(root / MARKER)
        if previous.get("mode") != mode or previous.get("environment") != environment:
            raise ValueError("上次清理未完成，请按原参数重新预览")
    else:
        previous = None
    if (not previous and DB not in files) or files.get(DB + "-wal", (0,))[0] or DB + "-journal" in files:
        raise ValueError("业务库不存在或 WAL 未结算，请先正常启动并退出插件")
    originals = {}
    if DB in files:
        with closing(sqlite3.connect((root / DB).as_uri() + "?immutable=1", uri=True)) as conn:
            tables = {r[0] for r in conn.execute("select name from sqlite_master where type='table'")}
            if not {"receipts", "market_series", "observation_memberships"} <= tables:
                raise ValueError("无法确认 DailyScreen 业务库")
            originals = {"imports/" + name: value for name, value in conn.execute(
                "SELECT archive_name, content_digest FROM import_sources"
            )}
    elif previous:
        originals = previous.get("originals", {})
    selected = {n for n in files if n in SIDECARS or BUSINESS.fullmatch(n) and (
        not n.startswith("imports/") or n in originals and digest(root / n) == originals[n]
    )}
    if mode == "purge":
        selected.add(RUNTIME)
        selected.update(cache_files(root, files))
        selected.update(version_files(root, files, record, previous))
        selected.update(backup_files(root, files, previous))
        for n in files:
            if ((n in ("core.log", "core.log.1") and owned_log(root / n))
                    or (n == "ai-market.disabled" and not files[n][0])):
                selected.add(n)
            if (n in ("core-startup.json", "core-failures.json")
                    or re.fullmatch(r"\.core-host/profile-[a-f0-9]{24}\.json", n)) and owned_diagnostic(root, n):
                selected.add(n)
            match = re.fullmatch(r"research-(files|methods)/([a-f0-9]{64})\.(\w+)/info\.json", n)
            if match:
                original = n.removesuffix("info.json") + "original." + match[3]
                if original in files and digest(root / original) == match[2]:
                    selected.update((n, original))
                elif previous and original not in files and original in previous["files"] and n in previous["files"]:
                    selected.add(n)
        # 仅限本人另行确认、当前记录指向的独立 venv。外部解释器永不处理。
        if environment:
            exe = Path(record["current"]["python"])
            venv = exe.parent.parent
            if not (venv.parent == root and re.fullmatch(r"venv(?:-python-[\d.]+)?", venv.name)
                    and (venv.name + "/pyvenv.cfg" in files or previous and venv.name + "/pyvenv.cfg" in previous["files"])
                    and not sys.executable.startswith(str(venv))):
                raise ValueError("无法证明是本目录的专用环境，请使用外部 Python 并取消环境选项")
            selected.update(n for n in files if n.startswith(venv.name + "/") and
                            re.fullmatch(r"[^/]+/(?:pyvenv\.cfg|\.gitignore|Scripts/(?:pythonw?\.exe|[aA]ctivate(?:\.bat|\.ps1)?|deactivate\.bat))", n))
    if previous:
        # 中断记录只能收窄范围，不能授权删除额外文件。
        original = previous["files"]
        if (DB not in original or selected - original.keys()
                or any(list(files[n]) != stamp for n, stamp in original.items() if n in files)):
            raise ValueError("上次清理后有文件变化，停止以保护新数据")
    skipped += sorted(n for n in files if n not in selected and n != MARKER
                      and not n.startswith("core-runtime.lock/owner-"))
    # 保留清单到其内容全部删完，某个文件占用时不破坏下次核验所需的证据。
    def order(n):
        if n.endswith(("/backup.json", "/version.json", "/info.json")) or n.startswith("market-cache/") and ".json" in n:
            return 2, n
        return (1 if n.endswith("/" + DB) else 0), n
    return {n: files[n] for n in sorted(selected, key=order)}, skipped


@contextmanager
def exclusive(root):
    guard = root / "worker.guard"
    if not plain(guard) or not guard.is_file():
        raise ValueError("缺少原始 worker.guard")
    with guard.open("r+b") as handle:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        lock = root / "core-runtime.lock"
        token = f"{os.getpid()}-cleanup-{secrets.token_hex(8)}"
        staged = root / f"core-runtime.lock.pending-{token}"
        owner = "owner-" + token
        staged.mkdir()
        try:
            (staged / owner).touch(exist_ok=False)
            if lock.exists():
                # 本工具先持有同一 worker.guard，才能发布专属 owner。
                # 获得 guard 后仍残留的清理锁来自已中断的工具，不触碰宿主的锁。
                owners = list(lock.iterdir()) if plain(lock) else []
                if (len(owners) != 1 or not plain(owners[0]) or not owners[0].is_file()
                        or not re.fullmatch(r"owner-\d+-cleanup-[a-f0-9]{16}", owners[0].name)):
                    raise ValueError("存在运行记录锁，请确认维护已结束")
                owners[0].unlink()
                lock.rmdir()
            staged.rename(lock)
            staged = lock
            yield
        finally:
            (staged / owner).unlink(missing_ok=True)
            staged.rmdir()


def archive(root, selected, target):
    target = target.expanduser().resolve()
    if target.is_relative_to(root):
        raise ValueError("备份必须位于清理目录外")
    with zipfile.ZipFile(target, "x", zipfile.ZIP_DEFLATED) as z:
        for name in dict.fromkeys([*selected, RUNTIME]):
            z.write(root / name, name)
    with zipfile.ZipFile(target) as z:
        if z.testzip() or set(z.namelist()) != {*selected, RUNTIME}:
            raise ValueError("备份校验失败")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["reset", "purge"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("--environment", action="store_true", help="确认目录内当前 venv 只供本插件使用")
    parser.add_argument("--apply", action="store_true", help="不加时只预览")
    parser.add_argument("--backup", type=Path, help="目录外的新 ZIP 文件")
    args = parser.parse_args()
    root = checked_root(args.directory)
    if Path(sys.executable).resolve().is_relative_to(root):
        raise ValueError("请使用目录外的 Python 解释器")
    if args.environment and args.mode != "purge":
        raise ValueError("重置不清理运行环境")
    marker = root / MARKER
    with exclusive(root):
        selected, skipped = offline_plan(root, args.mode, args.environment)
        print(root, "所有共用端", "清空业务库" if args.mode == "reset" else "清除插件数据及备份")
        print("将删除", len(selected), "个文件，字节", sum(v[0] for v in selected.values()))
        print(*selected, sep="\n")
        print("保留或未识别", *skipped, sep="\n")
        print("宿主包和各端偏好需分别移除。未备份的数据无法恢复。")
        if not args.apply:
            return
        if input("确认所有端已停用，输入目录名：") != root.name:
            raise ValueError("目录名不匹配")
        if input("输入 DELETE 确认永久删除：" if args.backup else "输入 DELETE 确认不备份并永久删除：") != "DELETE":
            raise ValueError("取消")
        if offline_plan(root, args.mode, args.environment) != (selected, skipped):
            raise ValueError("范围已变化，请重新预览")
        if args.backup and selected:
            archive(root, selected, args.backup)
            print("已校验备份", args.backup)
        if offline_plan(root, args.mode, args.environment) != (selected, skipped):
            raise ValueError("范围已变化，请重新预览")
        if not marker.exists():
            # 先完整落盘再发布，避免写到一半的 JSON 阻断续作。
            temporary = root / (MARKER + "." + secrets.token_hex(8) + ".tmp")
            with temporary.open("x", encoding="utf8") as f:
                originals = {n: digest(root / n) for n in selected if n.startswith("imports/")}
                payload = {n: digest(root / n) for n in selected if n.startswith("versions/")
                           and "/__pycache__/" not in n and not n.endswith("/version.json")}
                json.dump(dict(mode=args.mode, files=selected, environment=args.environment,
                               originals=originals, payload=payload), f)
                f.flush()
                os.fsync(f.fileno())
            try:
                os.link(temporary, marker)
            finally:
                temporary.unlink()
        # 旧待办清退后才能删库。主库仍被占用时保留原件，运行记录留到最后。
        remaining = selected.copy()
        runtime = remaining.pop(RUNTIME, None)
        pending = {n: remaining.pop(n) for n in selected if n.startswith("pending/")}
        database = {DB: remaining.pop(DB)} if DB in remaining else {}
        for batch in (pending, database, remaining, {RUNTIME: runtime} if runtime else {}):
            failed = remove_files(root, batch, stop_on_error=True)
            if failed:
                raise OSError("未完成，请按原参数重新预览：" + "、".join(failed))
        marker.unlink()
        print("已删除", len(selected), "个文件。保留 worker.guard 作为目录互斥标记。")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, sqlite3.Error, KeyError, EOFError, TypeError, AttributeError, zipfile.BadZipFile) as error:
        raise SystemExit(f"清理停止：{error}") from error
