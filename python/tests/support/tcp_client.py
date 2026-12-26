"""测试用的本机 TCP Core 客户端：启动真实进程、读取连接记录并说同一套 JSONL 帧。"""

from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from dailyscreen_plugin import endpoint, protocol

PYTHON_SRC = Path(__file__).resolve().parents[2] / "src"


def read_endpoint(data_dir: Path) -> dict[str, Any]:
    value = json.loads((data_dir / protocol.ENDPOINT_FILE).read_text(encoding="utf-8"))
    if value.get("runtimeCredential") is True:
        credential = json.loads(endpoint.credential_path(value["dataDir"]).read_text(encoding="utf-8"))
        if credential.get("instanceId") != value.get("instanceId"):
            raise ValueError("凭据与端点实例不一致")
        value["token"] = credential["token"]
    return value


def core_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = dict(os.environ)
    env["PYTHONPATH"] = str(PYTHON_SRC)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUNBUFFERED"] = "1"
    env.pop("DAILYSCREEN_NOW", None)
    env.pop("DAILYSCREEN_MARKET_FIXTURE", None)
    env.pop("DAILYSCREEN_DATA_DIR", None)
    env.update(extra or {})
    return env


class CoreProcess:
    """一个真实的 TCP Core 子进程；自适应等待连接记录出现。"""

    def __init__(
        self,
        data_dir: Path,
        *,
        env_extra: dict[str, str] | None = None,
        timeout: float = 60.0,
    ) -> None:
        self.data_dir = Path(data_dir)
        self.timeout = timeout
        env = core_env({"DAILYSCREEN_STARTUP_ATTEMPT": "test-attempt", "DAILYSCREEN_RUN_VERSION": "test-version"})
        env.update(env_extra or {})
        self.process = subprocess.Popen(
            [sys.executable, "-m", "dailyscreen_plugin", "--data-dir", str(self.data_dir)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            cwd=str(PYTHON_SRC.parents[1]),
        )
        self._stderr: list[str] = []

    def endpoint(self) -> dict[str, Any]:
        deadline = time.monotonic() + self.timeout
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise AssertionError(f"Core 提前退出（{self.process.returncode}）：{self.stderr()}")
            try:
                return read_endpoint(self.data_dir)
            except (OSError, ValueError):
                time.sleep(0.05)
        raise AssertionError(f"Core 没有在 {self.timeout}s 内发布连接记录：{self.stderr()}")

    def core_pid(self) -> int:
        """真实解释器进程的 PID。

        Windows 上 venv 的 `python.exe` 是重定向器，会再启动基础解释器，
        因此 Popen 的 pid 与实际打开数据库的进程不同；身份一律以连接记录为准。
        """
        return int(self.endpoint()["pid"])

    def failure(self) -> dict[str, Any] | None:
        try:
            return json.loads((self.data_dir / protocol.STARTUP_FILE).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    def stderr(self) -> str:
        stream = self.process.stderr
        if stream is None:
            return ""
        try:
            stream.flush()
        except (OSError, ValueError):
            pass
        if self.process.poll() is not None:
            try:
                return stream.read().decode("utf-8", "replace")
            except (OSError, ValueError):
                return ""
        return ""

    def connect(self, *, client: dict[str, Any] | None = None) -> "CoreConnection":
        record = self.endpoint()
        return CoreConnection.connect(record, client=client)

    def shutdown(self, *, timeout: float = 30.0) -> int:
        try:
            connection = self.connect()
            connection.request({"id": "shutdown", "method": "shutdown"})
            connection.close()
        except (OSError, AssertionError):
            pass
        return self.wait(timeout=timeout)

    def wait(self, *, timeout: float = 30.0) -> int:
        try:
            return self.process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=10)
            raise AssertionError(f"Core 没有在 {timeout}s 内退出：{self.stderr()}")

    def close(self) -> None:
        # Windows 上 venv 的 python.exe 是重定向器：Popen 的 pid 可能先退出，而真正
        # 打开数据库与日志的解释器仍在运行并占用文件。按连接记录里的真实 PID 清理，
        # 避免临时目录删除撞上仍打开的 core.log。
        endpoint_pid: int | None = None
        try:
            endpoint_pid = int(self.endpoint()["pid"])
        except (AssertionError, KeyError, TypeError, ValueError):
            endpoint_pid = None
        if self.process.poll() is None:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/PID", str(self.process.pid), "/T", "/F"],
                    capture_output=True,
                    check=False,
                )
            else:
                self.process.kill()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            pass
        if endpoint_pid is not None and _pid_alive(endpoint_pid):
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(endpoint_pid), "/F"], capture_output=True, check=False)
            else:
                os.kill(endpoint_pid, signal.SIGKILL)
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline and _pid_alive(endpoint_pid):
                time.sleep(0.05)
        for stream in (self.process.stdout, self.process.stderr):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass


def _pid_alive(pid: int) -> bool:
    """按 PID 判断进程是否仍在运行。"""
    if pid <= 0:
        return False
    if os.name == "nt":
        import _winapi

        # Popen 持有句柄时，已退出的进程仍可 OpenProcess。检查进程是否已发出退出信号。
        try:
            handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
        except OSError:
            return False
        try:
            return _winapi.WaitForSingleObject(handle, 0) == _winapi.WAIT_TIMEOUT
        finally:
            _winapi.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


class CoreConnection:
    """一条已握手的本机连接；逐帧读写并拒绝不匹配的响应 id。"""

    def __init__(self, sock: socket.socket, ready: dict[str, Any]) -> None:
        self.sock = sock
        self.ready = ready
        self._buffer = b""
        self.closed = False

    @classmethod
    def connect(cls, record: dict[str, Any], *, client: dict[str, Any] | None = None) -> "CoreConnection":
        sock = socket.create_connection(("127.0.0.1", int(record["port"])), timeout=10)
        sock.settimeout(30)
        connection = cls(sock, {})
        connection.send(
            {
                "id": "hello",
                "method": "hello",
                "protocol": protocol.PROTOCOL_VERSION,
                "adapterCapabilities": list(protocol.OPTIONAL_CAPABILITIES),
                "token": record["token"],
                "dataDir": record["dataDir"],
                "instanceId": record["instanceId"],
                "client": client or {"kind": "test", "pid": os.getpid(), "version": "test"},
            }
        )
        first = connection.next_frame()
        if first.get("type") != protocol.READY_TYPE:
            connection.close()
            raise AssertionError(f"握手失败：{first}")
        connection.ready = first
        return connection

    def send(self, frame: dict[str, Any]) -> None:
        self.sock.sendall((json.dumps(frame, ensure_ascii=False) + "\n").encode("utf-8"))

    def next_frame(self, timeout: float = 30.0) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        self.sock.settimeout(timeout)
        while b"\n" not in self._buffer:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError("等待 Core 响应超时")
            self.sock.settimeout(remaining)
            chunk = self.sock.recv(65536)
            if not chunk:
                raise EOFError("Core 已关闭连接")
            self._buffer += chunk
        line, self._buffer = self._buffer.split(b"\n", 1)
        return json.loads(line)

    def request(self, frame: dict[str, Any], timeout: float = 30.0) -> dict[str, Any]:
        self.send(frame)
        reply = self.next_frame(timeout)
        if reply.get("id") != frame.get("id"):
            raise AssertionError(f"响应 id {reply.get('id')!r} 与请求 {frame.get('id')!r} 不一致：{reply}")
        return reply

    def read(self, kind: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        frame: dict[str, Any] = {"id": f"read-{kind}-{time.monotonic_ns()}", "method": "read", "kind": kind}
        if payload is not None:
            frame["input"] = payload
        reply = self.request(frame)
        if not reply.get("ok"):
            raise AssertionError(f"读取失败：{reply}")
        return reply["result"]

    def execute(self, request_id: str, name: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        reply = self.request(
            {
                "id": f"exec-{request_id}",
                "method": "execute",
                "requestId": request_id,
                "actor": {"id": "test-actor"},
                "command": {"name": name, **({"input": payload} if payload is not None else {})},
            }
        )
        return reply

    def ping(self) -> dict[str, Any]:
        reply = self.request({"id": f"ping-{time.monotonic_ns()}", "method": "ping"})
        return reply

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass
