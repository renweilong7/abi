"""
Pi RPC 常驻 worker 的 Docker exec 传输层

sandbox 服务通过 docker exec 在一个会话容器里启动 `pi --mode rpc`，并保持
stdin/stdout 连接。app 通过 sandbox 服务的 WebSocket 发送 Pi RPC JSONL 命令、
接收事件。worker 本身不解析 Pi 协议，只做双向字节转发，因此这里没有业务逻辑，
也没有平台密钥。

每个会话最多一个 worker；容器销毁时 worker 也随之结束。Pi 的会话文件在
/workspace/.abi/pi 里（持久卷），容器重建后可用同一个 --session-id 恢复上下文。
"""
from __future__ import annotations

import json
import socket
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any

from docker.utils.socket import frames_iter


class AgentWorkerError(Exception):
    pass


@dataclass
class AgentWorker:
    api: Any
    container_id: str
    command: list[str]
    environment: dict[str, str]
    user: str
    workdir: str
    fingerprint: str | None = None
    exec_id: str = ""
    sock: Any = None
    raw: Any = None
    created_at: float = field(default_factory=time.time)
    last_activity: float = field(default_factory=time.time)
    closed: bool = False
    exit_code: int | None = None
    error: str | None = None
    _lines: deque[str] = field(default_factory=lambda: deque(maxlen=4000))
    _stderr: deque[str] = field(default_factory=lambda: deque(maxlen=100))
    _cond: Any = field(default_factory=lambda: threading.Condition())
    _send_lock: Any = field(default_factory=threading.Lock)
    _reader: Any = None
    _ws_active: bool = False

    def start(self) -> "AgentWorker":
        try:
            created = self.api.exec_create(
                self.container_id,
                self.command,
                stdin=True,
                stdout=True,
                stderr=True,
                tty=False,
                user=self.user,
                workdir=self.workdir,
                environment=self.environment,
            )
            self.exec_id = created["Id"]
            self.sock = self.api.exec_start(self.exec_id, socket=True, tty=False)
            self.raw = getattr(self.sock, "_sock", None)
            if self.raw is None:
                self.sock.close()
                raise AgentWorkerError("无法获取 agent exec socket")
        except Exception as e:
            self.closed = True
            raise AgentWorkerError(f"启动 Pi worker 失败：{e}") from e

        self._reader = threading.Thread(target=self._read_loop, name=f"pi-rpc-{self.exec_id[:8]}", daemon=True)
        self._reader.start()
        return self

    def _read_loop(self) -> None:
        buf = b""
        try:
            for stream, chunk in frames_iter(self.sock, tty=False):
                if not chunk:
                    continue
                self.last_activity = time.time()
                if stream == 1:
                    buf += chunk
                    while b"\n" in buf:
                        line, buf = buf.split(b"\n", 1)
                        self._append_line(line)
                elif stream == 2:
                    text = chunk.decode("utf-8", "replace")
                    for line in text.splitlines():
                        if line.strip():
                            with self._cond:
                                self._stderr.append(line[:1000])
            if buf:
                self._append_line(buf)
        except Exception as e:
            self.error = f"读取 Pi worker 输出失败：{e}"
        finally:
            try:
                info = self.api.exec_inspect(self.exec_id)
                self.exit_code = info.get("ExitCode")
            except Exception:
                pass
            self.closed = True
            with self._cond:
                self._cond.notify_all()

    def _append_line(self, raw: bytes) -> None:
        line = raw.rstrip(b"\r").decode("utf-8", "replace")
        if not line:
            return
        # 截断单条异常大的输出，防止模型输出一个超大 JSON 撑爆内存
        if len(line) > 4 * 1024 * 1024:
            line = json.dumps({"type": "abi_worker_error", "message": "单条 RPC 事件超过 4MB，已截断"})
        with self._cond:
            self._lines.append(line)
            self._cond.notify_all()

    @property
    def alive(self) -> bool:
        return not self.closed

    @property
    def ws_active(self) -> bool:
        return self._ws_active

    def send_line(self, line: str) -> None:
        if self.closed:
            raise AgentWorkerError("Pi worker 已退出")
        if not line or "\n" in line or "\r" in line:
            raise AgentWorkerError("命令必须是一行 JSON")
        data = (line + "\n").encode("utf-8")
        with self._send_lock:
            self.raw.sendall(data)
        self.last_activity = time.time()

    def drain(self, max_items: int = 200) -> list[str]:
        with self._cond:
            out: list[str] = []
            while self._lines and len(out) < max_items:
                out.append(self._lines.popleft())
            return out

    def wait_for(self, timeout: float = 0.2) -> None:
        """等新事件（WS 的空闲阻塞用，避免忙轮询）。"""
        with self._cond:
            if not self._lines and not self.closed:
                self._cond.wait(timeout)

    def try_attach_ws(self) -> bool:
        with self._cond:
            if self._ws_active:
                return False
            self._ws_active = True
            return True

    def detach_ws(self) -> None:
        with self._cond:
            self._ws_active = False

    def stderr_tail(self) -> list[str]:
        with self._cond:
            return list(self._stderr)

    def close(self) -> None:
        """让 Pi 的 stdin 收到 EOF，从而优雅退出；必要时关闭 socket。容器删除会强杀它。"""
        if self.closed:
            return
        try:
            self.raw.shutdown(socket.SHUT_WR)
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass
        self.closed = True
        with self._cond:
            self._cond.notify_all()
