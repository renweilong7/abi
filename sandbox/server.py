"""
ABI 代码沙箱服务（自托管）

职责：给内置 Agent 提供**隔离的会话容器**（每个会话一个容器），托管 Pi RPC 常驻
worker，并把工作区里的文件上传 / 下载给 ABI 应用。服务本身只做四件事：

  1. 按会话创建一个**独立的 Docker 容器**（每个会话一个容器）
  2. 在该容器里执行 Python / 读写工作区文件 / 托管 Pi RPC worker
  3. 按空闲 TTL 回收容器（持久工作区卷保留）
  4. 通过 WebSocket 把 app 与容器内 Pi worker 的 JSONL stdin/stdout 连通

安全边界（都落在 child container 的配置里）：

  - 执行型 child 默认 network_mode=none；Pi worker 可按 SANDBOX_AGENT_NETWORK
    接入 internal app 网络（仅到 app，无外网 / 平台库）
  - read_only = true           根文件系统只读；/workspace 是持久卷、/tmp 是 tmpfs
  - user = 1000:1000           非 root
  - cap_drop = ALL             去掉全部 Linux capabilities
  - no-new-privileges          禁止提权
  - cgroup 限制                CPU / 内存 / pids
  - 不传任何平台密钥           本服务自己的 SANDBOX_TOKEN 不会进 child

编排服务本身运行在独立的 `sandbox` 容器里，只有它挂载 Docker socket；
用户代码永远只在 child container 里执行。生产环境的强隔离建议把 Docker
换成 gVisor / Kata / Firecracker（本服务的 HTTP 契约不变）。

API（Bearer 鉴权，`SANDBOX_TOKEN`）：

  POST   /v1/sessions                       创建会话（body: {workspaceKey}）
  POST   /v1/sessions/{id}/python           执行 Python 代码
  PUT    /v1/sessions/{id}/files?path=...   上传文件（原始 body）
  GET    /v1/sessions/{id}/files?path=...   下载文件
  GET    /v1/sessions/{id}/files            列出工作区文件
  DELETE /v1/sessions/{id}                  销毁会话容器（保留工作区卷）
  DELETE /v1/workspaces/{key}               删除会话的工作区卷
  POST   /v1/sessions/{id}/agent/start      启动/复用会话内 Pi RPC worker
  PUT    /v1/sessions/{id}/agent/config     写入 Pi agent-dir 配置
  DELETE /v1/sessions/{id}/agent            停止 Pi worker
  WS     /v1/sessions/{id}/agent/rpc        双向转发 Pi RPC JSONL
  GET    /healthz                           健康检查（无需鉴权）
"""

from __future__ import annotations

import asyncio
import hmac
import json
import os
import posixpath
import re
import socket
import secrets
import tempfile
import threading
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any

import docker
from docker.errors import APIError, DockerException, ImageNotFound, NotFound
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response

from agent_worker import AgentWorker, AgentWorkerError

# ------------------------------------------------------------------ 配置

TOKEN = os.environ.get("SANDBOX_TOKEN", "").strip()
IMAGE = os.environ.get("SANDBOX_IMAGE", "abi-sandbox:local").strip()
SESSION_TTL_SECONDS = int(os.environ.get("SANDBOX_SESSION_TTL_SECONDS", str(30 * 60)))
MAX_SESSION_LIFETIME_SECONDS = int(os.environ.get("SANDBOX_MAX_SESSION_LIFETIME_SECONDS", str(2 * 60 * 60)))
MAX_UPLOAD_BYTES = int(os.environ.get("SANDBOX_MAX_UPLOAD_BYTES", str(128 * 1024 * 1024)))
MAX_DOWNLOAD_BYTES = int(os.environ.get("SANDBOX_MAX_DOWNLOAD_BYTES", str(25 * 1024 * 1024)))
MAX_EXEC_TIMEOUT_SECONDS = int(os.environ.get("SANDBOX_MAX_EXEC_TIMEOUT_SECONDS", "120"))
MAX_CODE_BYTES = int(os.environ.get("SANDBOX_MAX_CODE_BYTES", str(200 * 1024)))
MAX_OUTPUT_BYTES = int(os.environ.get("SANDBOX_MAX_OUTPUT_BYTES", str(256 * 1024)))
MAX_WORKSPACE_FILES = int(os.environ.get("SANDBOX_MAX_WORKSPACE_FILES", "200"))

WORKSPACE = "/workspace"
WORKSPACE_VOLUME_PREFIX = "abi-ws-"
TMP_SIZE = os.environ.get("SANDBOX_TMP_SIZE", "64m")
MEMORY_LIMIT = os.environ.get("SANDBOX_MEMORY", "512m")
NANO_CPUS = int(os.environ.get("SANDBOX_NANO_CPUS", str(1_000_000_000)))
PIDS_LIMIT = int(os.environ.get("SANDBOX_PIDS_LIMIT", "128"))
MAX_SESSIONS = int(os.environ.get("SANDBOX_MAX_SESSIONS", "8"))
SANDBOX_UID = int(os.environ.get("SANDBOX_UID", "1000"))
SANDBOX_GID = int(os.environ.get("SANDBOX_GID", "1000"))
# 沙箱内 Pi worker 需要调用 app 的内部 MCP / LLM 代理。只接入内部网络，
# 不接默认 bridge / 外网；未配置时保持 network_mode=none（旧行为）。
AGENT_NETWORK = os.environ.get("SANDBOX_AGENT_NETWORK", "").strip()
AGENT_DIR = ".abi/pi"
MAX_AGENT_CONFIG_BYTES = 2 * 1024 * 1024

LABEL_OWNER = "abi.sandbox"
LABEL_SESSION = "abi.sandbox.id"
LABEL_WORKSPACE_FLAG = "abi.workspace"
LABEL_WORKSPACE = "abi.workspace.key"
WORKSPACE_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{8,80}$")

manager: "SandboxManager | None" = None


# ------------------------------------------------------------------ 数据模型


@dataclass
class SandboxSession:
    id: str
    container_id: str
    workspace_key: str
    volume_name: str
    created_at: float
    last_used: float
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    # Pi RPC 常驻 worker（仅 Agent 会话使用；Python-only 会话保持 None）
    agent: Any = None

    def touch(self) -> None:
        self.last_used = time.time()


class SessionLimitError(Exception):
    pass


def workspace_volume_name(workspace_key: str) -> str:
    return f"{WORKSPACE_VOLUME_PREFIX}{workspace_key}"


def validate_workspace_key(value: Any) -> str:
    if not isinstance(value, str) or not WORKSPACE_KEY_RE.fullmatch(value):
        raise HTTPException(status_code=400, detail="workspaceKey 不合法")
    return value


class SandboxManager:
    """Docker 容器的生命周期管理（同步调用，由 endpoint 放进线程池）。

    - 容器是可丢弃的计算资源；
    - `/workspace` 是**按 workspaceKey 持久化**的 Docker 卷：容器重建 / 服务重启后
      用同一个 key 回来的会话会重新挂上同一个卷，脚本、数据、中间结果都还在。
    """

    def __init__(self) -> None:
        self.client = docker.from_env()
        self.sessions: dict[str, SandboxSession] = {}
        self.sessions_by_workspace: dict[str, str] = {}
        self._lock = threading.RLock()
        self.image = IMAGE

    # ---- 清理 ----

    def remove_orphans(self) -> None:
        """服务重启时清掉上次遗留的 child container；**持久工作区卷不动**。"""
        try:
            containers = self.client.containers.list(all=True, filters={"label": f"{LABEL_OWNER}=1"})
        except DockerException:
            return
        for c in containers:
            try:
                c.remove(force=True)
            except Exception:
                pass

    def remove_all(self) -> None:
        for sid in list(self.sessions):
            try:
                self.remove_container(sid)
            except Exception:
                pass

    def ensure_image(self) -> None:
        try:
            self.client.images.get(self.image)
        except ImageNotFound:
            raise RuntimeError(f"沙箱镜像不存在：{self.image}")
        except DockerException as e:
            raise RuntimeError(f"无法访问 Docker：{e}")

    def health(self) -> dict[str, Any]:
        image_present = True
        try:
            self.client.images.get(self.image)
        except ImageNotFound:
            image_present = False
        except DockerException as e:
            return {"ok": False, "docker": False, "error": str(e)}
        try:
            self.client.ping()
            docker_ok = True
        except DockerException:
            docker_ok = False
        return {
            "ok": docker_ok and image_present,
            "docker": docker_ok,
            "image": self.image,
            "imagePresent": image_present,
            "sessions": len(self.sessions),
        }

    # ---- 创建 / 销毁 ----

    def ensure_workspace_volume(self, workspace_key: str) -> str:
        """取或建工作区卷。卷按 workspaceKey 持久存在，容器销毁不删卷。"""
        name = workspace_volume_name(workspace_key)
        try:
            self.client.volumes.get(name)
            return name
        except NotFound:
            pass
        try:
            self.client.volumes.create(
                name=name,
                labels={
                    LABEL_WORKSPACE_FLAG: "1",
                    LABEL_WORKSPACE: workspace_key,
                    "abi.app": "abi",
                },
            )
        except APIError as e:
            # 并发创建同名卷时可能是 409；确认它确实存在就当作成功
            if getattr(e, "status_code", None) != 409:
                raise
            self.client.volumes.get(name)
        return name

    def create_container(self, workspace_key: str, volume_name: str) -> tuple[str, str]:
        sid = "sbx_" + secrets.token_urlsafe(12)
        network_kwargs: dict[str, Any]
        if AGENT_NETWORK:
            # 仅接入 internal 网络（app + sandbox 服务）；没有默认网关 / 外网
            network_kwargs = {"network": AGENT_NETWORK}
        else:
            network_kwargs = {"network_mode": "none"}
        container = self.client.containers.run(
            self.image,
            command=["sleep", "infinity"],
            detach=True,
            name=f"abi-{sid}",
            user=f"{SANDBOX_UID}:{SANDBOX_GID}",
            working_dir=WORKSPACE,
            read_only=True,
            volumes={volume_name: {"bind": WORKSPACE, "mode": "rw"}},
            tmpfs={"/tmp": f"rw,size={TMP_SIZE},mode=1777"},
            mem_limit=MEMORY_LIMIT,
            nano_cpus=NANO_CPUS,
            pids_limit=PIDS_LIMIT,
            cap_drop=["ALL"],
            security_opt=["no-new-privileges:true"],
            init=True,
            labels={
                LABEL_OWNER: "1",
                LABEL_SESSION: sid,
                LABEL_WORKSPACE: workspace_key,
                "abi.app": "abi",
            },
            environment={
                "HOME": "/tmp",
                "TMPDIR": "/tmp",
                "MPLCONFIGDIR": "/tmp/mpl",
                "MPLBACKEND": "Agg",
                "PYTHONDONTWRITEBYTECODE": "1",
                "PYTHONUNBUFFERED": "1",
                "LANG": "C.UTF-8",
                "LC_ALL": "C.UTF-8",
            },
            auto_remove=False,
            **network_kwargs,
        )
        return sid, container.id

    def start_session(self, workspace_key: str) -> SandboxSession:
        with self._lock:
            now = time.time()
            existing_id = self.sessions_by_workspace.get(workspace_key)
            if existing_id:
                existing = self.sessions.get(existing_id)
                if existing:
                    try:
                        container = self.client.containers.get(existing.container_id)
                        expired = (
                            now - existing.last_used > SESSION_TTL_SECONDS
                            or now - existing.created_at > MAX_SESSION_LIFETIME_SECONDS
                        )
                        if container.status == "running" and not expired:
                            existing.touch()
                            return existing
                    except NotFound:
                        pass
                    # 容器已停 / 已过期：删容器重挂同一个卷；工作区内容不受影响
                    self.remove_container(existing_id)
                else:
                    self.sessions_by_workspace.pop(workspace_key, None)

            if len(self.sessions) >= MAX_SESSIONS:
                raise SessionLimitError(f"并发沙箱会话已达上限（{MAX_SESSIONS}）")

            volume_name = self.ensure_workspace_volume(workspace_key)
            sid, container_id = self.create_container(workspace_key, volume_name)
            session = SandboxSession(
                id=sid,
                container_id=container_id,
                workspace_key=workspace_key,
                volume_name=volume_name,
                created_at=time.time(),
                last_used=time.time(),
            )
            self.sessions[sid] = session
            self.sessions_by_workspace[workspace_key] = sid
            return session

    def get_session(self, sid: str) -> SandboxSession:
        session = self.sessions.get(sid)
        if not session:
            raise KeyError(sid)
        return session

    def remove_container(self, sid: str) -> None:
        """销毁容器但保留工作区卷；Pi worker 随容器一起结束。"""
        with self._lock:
            session = self.sessions.get(sid)
            if not session:
                return
            if session.agent is not None:
                try:
                    session.agent.close()
                except Exception:
                    pass
                session.agent = None
            try:
                self.client.containers.get(session.container_id).remove(force=True)
            except NotFound:
                pass
            finally:
                self.sessions.pop(sid, None)
                if self.sessions_by_workspace.get(session.workspace_key) == sid:
                    self.sessions_by_workspace.pop(session.workspace_key, None)

    def remove_workspace(self, workspace_key: str) -> None:
        """删除一个会话的工作区：先销毁该会话的容器，再删卷。"""
        with self._lock:
            for sid, session in list(self.sessions.items()):
                if session.workspace_key == workspace_key:
                    self.remove_container(sid)
            # 服务重启后 session map 可能为空，但带 label 的容器仍可能残留
            try:
                containers = self.client.containers.list(
                    all=True,
                    filters={"label": f"{LABEL_WORKSPACE}={workspace_key}"},
                )
            except DockerException:
                containers = []
            for c in containers:
                try:
                    c.remove(force=True)
                except Exception:
                    pass
            try:
                self.client.volumes.get(workspace_volume_name(workspace_key)).remove()
            except NotFound:
                pass

    def gc(self) -> list[str]:
        now = time.time()
        removed: list[str] = []
        with self._lock:
            for sid, session in list(self.sessions.items()):
                if session.lock.locked():
                    continue
                # 正在与 app 保持 RPC 连接的 worker 不回收；空闲 / 断连后再按 TTL 回收
                if session.agent is not None and session.agent.alive and session.agent.ws_active:
                    continue
                idle = now - session.last_used
                age = now - session.created_at
                if idle > SESSION_TTL_SECONDS or age > MAX_SESSION_LIFETIME_SECONDS:
                    try:
                        self.remove_container(sid)
                        removed.append(sid)
                    except Exception:
                        pass
        return removed

    # ---- Pi RPC worker ----

    @staticmethod
    def _agent_env(extra: dict[str, str]) -> dict[str, str]:
        env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": "/tmp",
            "TMPDIR": "/tmp",
            "MPLCONFIGDIR": "/tmp/mpl",
            "MPLBACKEND": "Agg",
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONUNBUFFERED": "1",
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
        }
        env.update(extra)
        return env

    def start_agent(
        self,
        session: SandboxSession,
        command: list[str],
        env: dict[str, str],
        fingerprint: str | None,
    ) -> tuple[AgentWorker, bool]:
        """启动/复用会话的 Pi RPC worker；返回 (worker, 是否新启动)。"""
        existing = session.agent
        if (
            existing is not None
            and existing.alive
            and (fingerprint is None or existing.fingerprint == fingerprint)
        ):
            return existing, False
        if existing is not None:
            try:
                existing.close()
            except Exception:
                pass
            session.agent = None
        worker = AgentWorker(
            api=self.client.api,
            container_id=session.container_id,
            command=command,
            environment=self._agent_env(env),
            user=f"{SANDBOX_UID}:{SANDBOX_GID}",
            workdir=WORKSPACE,
            fingerprint=fingerprint,
        )
        worker.start()
        session.agent = worker
        return worker, True

    # ---- 文件 ----

    def _container(self, session: SandboxSession):
        return self.client.containers.get(session.container_id)

    def _exec(self, session: SandboxSession, cmd: list[str], *, user: str | None = None):
        return self._container(session).exec_run(
            cmd,
            user=user or f"{SANDBOX_UID}:{SANDBOX_GID}",
            workdir=WORKSPACE,
            demux=True,
        )

    @staticmethod
    def _split_exec(result: Any) -> tuple[int, bytes, bytes]:
        """兼容 docker-py 的新旧返回形态：ExecResult 或 (exit_code, output)。"""
        if hasattr(result, "exit_code"):
            code = int(getattr(result, "exit_code") or 0)
            output = getattr(result, "output", b"")
        else:
            code, output = result
        if isinstance(output, tuple):
            stdout, stderr = output
        else:
            stdout, stderr = output, b""
        return int(code or 0), stdout or b"", stderr or b""

    def _mkdirs(self, session: SandboxSession, rel_path: str) -> None:
        parent = posixpath.dirname(rel_path)
        if parent:
            self._exec(session, ["mkdir", "-p", parent])

    def _exec_with_stdin(self, session: SandboxSession, cmd: list[str], chunks) -> int:
        """用 docker exec 的 stdin 写入容器（read_only rootfs 下 archive API 不可用）。"""
        container = self._container(session)
        exec_id = self.client.api.exec_create(
            container.id,
            cmd,
            stdin=True,
            stdout=True,
            stderr=True,
            user=f"{SANDBOX_UID}:{SANDBOX_GID}",
            workdir=WORKSPACE,
        )["Id"]
        sock = self.client.api.exec_start(exec_id, socket=True)
        raw = getattr(sock, "_sock", None)
        if raw is None:
            sock.close()
            raise RuntimeError("无法获取 exec stdin socket")
        try:
            for chunk in chunks:
                if chunk:
                    raw.sendall(chunk)
            raw.shutdown(socket.SHUT_WR)
            # 读取到 EOF 以等待 exec 结束（写入文件的进程没有 stdout）
            while True:
                data = sock.read(65536)
                if not data:
                    break
        finally:
            try:
                sock.close()
            except Exception:
                pass
        info = self.client.api.exec_inspect(exec_id)
        code = info.get("ExitCode")
        return int(code if code is not None else -1)

    def _write_remote_file(self, session: SandboxSession, rel_path: str, chunks) -> None:
        script = (
            "import os,sys\n"
            "p=sys.argv[1]\n"
            "os.makedirs(os.path.dirname(p) or '.', exist_ok=True)\n"
            "with open(p,'wb') as f:\n"
            "    while True:\n"
            "        b=sys.stdin.buffer.read(1024*1024)\n"
            "        if not b: break\n"
            "        f.write(b)\n"
        )
        code = self._exec_with_stdin(
            session,
            ["python3", "-c", script, f"{WORKSPACE}/{rel_path}"],
            chunks,
        )
        if code != 0:
            raise RuntimeError(f"写入沙箱文件失败（exit {code}）")

    def put_file_from_path(self, session: SandboxSession, rel_path: str, source_file: str) -> None:
        def chunks():
            with open(source_file, "rb") as f:
                while True:
                    b = f.read(1024 * 1024)
                    if not b:
                        break
                    yield b

        self._write_remote_file(session, rel_path, chunks())

    def put_bytes(self, session: SandboxSession, rel_path: str, data: bytes) -> None:
        self._write_remote_file(session, rel_path, [data])

    def put_agent_config(self, session: SandboxSession, rel_path: str, content: str) -> None:
        """写入 Pi agent-dir 的配置（SYSTEM.md / mcp.json / models.json 等）。

        配置在 `.abi/pi` 下；文件 API 刻意屏蔽 `.abi`，避免这些内部控制文件被列表 / 发布。
        只有持有 sandbox token 的 app 能通过这个专用 endpoint 写。
        """
        self.put_bytes(session, f"{AGENT_DIR}/{rel_path}", content.encode("utf-8"))

    def list_files(self, session: SandboxSession) -> list[dict[str, Any]]:
        script = (
            "import json, os\n"
            "root = '/workspace'\n"
            "out = []\n"
            "for dirpath, dirnames, filenames in os.walk(root):\n"
            "    dirnames[:] = [d for d in dirnames if d != '.abi']\n"
            "    for name in filenames:\n"
            "        p = os.path.join(dirpath, name)\n"
            "        rel = os.path.relpath(p, root)\n"
            "        if rel.startswith('.abi/'):\n"
            "            continue\n"
            "        try:\n"
            "            st = os.lstat(p)\n"
            "            if not os.path.isfile(p) or os.path.islink(p):\n"
            "                continue\n"
            "            out.append({'path': rel.replace(os.sep, '/'), 'size': st.st_size})\n"
            "        except OSError:\n"
            "            continue\n"
            "        if len(out) >= 200:\n"
            "            break\n"
            "    if len(out) >= 200:\n"
            "        break\n"
            "print(json.dumps(out, ensure_ascii=False))\n"
        )
        res = self._container(session).exec_run(
            ["python3", "-c", script],
            user=f"{SANDBOX_UID}:{SANDBOX_GID}",
            workdir=WORKSPACE,
            demux=True,
        )
        _code, stdout_bytes, _stderr = self._split_exec(res)
        stdout = stdout_bytes.decode("utf-8", "replace")
        try:
            data = json.loads(stdout.strip() or "[]")
        except json.JSONDecodeError:
            data = []
        return data[:MAX_WORKSPACE_FILES]

    def _exec_stdout(self, session: SandboxSession, cmd: list[str], max_bytes: int) -> bytes:
        container = self._container(session)
        exec_id = self.client.api.exec_create(
            container.id,
            cmd,
            user=f"{SANDBOX_UID}:{SANDBOX_GID}",
            workdir=WORKSPACE,
        )["Id"]
        stream = self.client.api.exec_start(exec_id, stream=True, demux=True)
        out = bytearray()
        for stdout, stderr in stream:
            if stdout:
                if len(out) + len(stdout) > max_bytes:
                    raise ValueError("读取文件超过上限")
                out.extend(stdout)
        info = self.client.api.exec_inspect(exec_id)
        code = info.get("ExitCode")
        if code not in (None, 0):
            raise RuntimeError(f"读取沙箱文件失败（exit {code}）")
        return bytes(out)

    def get_file(self, session: SandboxSession, rel_path: str, max_bytes: int) -> bytes:
        """读取工作区文件：先做 realpath 越界检查，再用 exec 读取（兼容只读 rootfs）。"""
        container = self._container(session)
        script = (
            "import json, os, sys\n"
            "root = '/workspace'\n"
            "p = os.path.realpath(os.path.join(root, sys.argv[1]))\n"
            "ok = p == root or p.startswith(root + os.sep)\n"
            "isfile = os.path.isfile(p)\n"
            "size = os.path.getsize(p) if isfile else 0\n"
            "print(json.dumps({'ok': ok, 'isfile': isfile, 'size': size, 'path': p}))\n"
        )
        check = container.exec_run(
            ["python3", "-c", script, rel_path],
            user=f"{SANDBOX_UID}:{SANDBOX_GID}",
            workdir=WORKSPACE,
            demux=True,
        )
        _check_code, check_out, _check_err = self._split_exec(check)
        stdout = check_out.decode("utf-8", "replace")
        try:
            meta = json.loads(stdout.strip())
        except json.JSONDecodeError:
            raise ValueError("无法校验文件路径")
        if not meta.get("ok"):
            raise ValueError("文件路径越界")
        if not meta.get("isfile"):
            raise FileNotFoundError(rel_path)
        size = int(meta.get("size") or 0)
        if size > max_bytes:
            raise ValueError(f"文件过大（{size} 字节，限制 {max_bytes}）")

        read_script = (
            "import sys\n"
            "with open(sys.argv[1], 'rb') as f:\n"
            "    while True:\n"
            "        b = f.read(1024*1024)\n"
            "        if not b: break\n"
            "        sys.stdout.buffer.write(b)\n"
        )
        data = self._exec_stdout(
            session,
            ["python3", "-c", read_script, meta["path"]],
            max_bytes,
        )
        if len(data) > max_bytes:
            raise ValueError("文件过大")
        return data

    # ---- 执行 ----

    def exec_python(self, session: SandboxSession, code: str, timeout_seconds: int) -> dict[str, Any]:
        container = self._container(session)
        name = f".abi/exec-{secrets.token_hex(8)}.py"
        started = time.time()
        timed_out = False
        output_truncated = False
        try:
            self._mkdirs(session, name)
            self.put_bytes(session, name, code.encode("utf-8"))
            cmd = [
                "timeout",
                "-s",
                "KILL",
                f"{timeout_seconds}s",
                "python3",
                "-B",
                "-s",
                name,
            ]
            exec_id = self.client.api.exec_create(
                container.id,
                cmd,
                workdir=WORKSPACE,
                user=f"{SANDBOX_UID}:{SANDBOX_GID}",
                environment={
                    "PATH": "/usr/local/bin:/usr/bin:/bin",
                    "HOME": "/tmp",
                    "TMPDIR": "/tmp",
                    "MPLCONFIGDIR": "/tmp/mpl",
                    "MPLBACKEND": "Agg",
                    "PYTHONPATH": WORKSPACE,
                    "PYTHONDONTWRITEBYTECODE": "1",
                    "PYTHONUNBUFFERED": "1",
                    "PYTHONIOENCODING": "utf-8",
                    "LANG": "C.UTF-8",
                    "LC_ALL": "C.UTF-8",
                },
            )["Id"]
            out_buf = bytearray()
            err_buf = bytearray()
            stream = self.client.api.exec_start(exec_id, stream=True, demux=True)
            for stdout, stderr in stream:
                if stdout:
                    if len(out_buf) < MAX_OUTPUT_BYTES:
                        out_buf.extend(stdout[: MAX_OUTPUT_BYTES - len(out_buf)])
                    if len(out_buf) >= MAX_OUTPUT_BYTES:
                        output_truncated = True
                if stderr:
                    if len(err_buf) < MAX_OUTPUT_BYTES:
                        err_buf.extend(stderr[: MAX_OUTPUT_BYTES - len(err_buf)])
                    if len(err_buf) >= MAX_OUTPUT_BYTES:
                        output_truncated = True
            info = self.client.api.exec_inspect(exec_id)
            exit_code = int(info.get("ExitCode") if info.get("ExitCode") is not None else -1)
            if exit_code in (124, 137):
                timed_out = True
            return {
                "exitCode": exit_code,
                "stdout": bytes(out_buf).decode("utf-8", "replace"),
                "stderr": bytes(err_buf).decode("utf-8", "replace"),
                "timedOut": timed_out,
                "outputTruncated": output_truncated,
                "durationMs": int((time.time() - started) * 1000),
            }
        finally:
            try:
                # 临时脚本由 sandbox 用户创建，也用 sandbox 用户删除
                self._container(session).exec_run(
                    ["rm", "-f", name],
                    user=f"{SANDBOX_UID}:{SANDBOX_GID}",
                    workdir=WORKSPACE,
                )
            except Exception:
                pass


# ------------------------------------------------------------------ 全局管理器 / 生命周期


def _token_ok(authorization: str | None) -> bool:
    if not TOKEN or not authorization or not authorization.startswith("Bearer "):
        return False
    return hmac.compare_digest(authorization[len("Bearer ") :].strip(), TOKEN)


def _require_token(authorization: str | None = Header(default=None)) -> None:
    if not TOKEN:
        raise HTTPException(status_code=503, detail="SANDBOX_TOKEN 未配置")
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="缺少 Bearer token")
    if not _token_ok(authorization):
        raise HTTPException(status_code=401, detail="token 不正确")


def safe_rel_path(raw: str) -> str:
    if not raw or "\x00" in raw or "\\" in raw:
        raise HTTPException(status_code=400, detail="路径不合法")
    p = posixpath.normpath(raw.strip())
    if p in ("", ".", "..") or p.startswith("/") or p.startswith("../"):
        raise HTTPException(status_code=400, detail="路径不合法")
    if p == ".abi" or p.startswith(".abi/"):
        raise HTTPException(status_code=400, detail="不能访问内部路径")
    return p


def safe_agent_config_path(raw: str) -> str:
    if not raw or "\x00" in raw or "\\" in raw:
        raise HTTPException(status_code=400, detail="配置路径不合法")
    p = posixpath.normpath(raw.strip())
    if p in ("", ".", "..") or p.startswith("/") or p.startswith("../"):
        raise HTTPException(status_code=400, detail="配置路径不合法")
    return p


def _manager() -> SandboxManager:
    if manager is None:
        raise HTTPException(status_code=503, detail="代码沙箱未启用（SANDBOX_TOKEN 未配置）")
    return manager


@asynccontextmanager
async def lifespan(app: FastAPI):
    global manager
    # token 为空时让服务保持运行但关闭 API：应用侧也会因为没有 token 不注册沙箱工具。
    # 这样不懂沙箱的部署可以先不配置，而不会让 compose 整体起不来。
    if not TOKEN:
        manager = None
        yield
        return
    manager = SandboxManager()
    manager.remove_orphans()
    manager.ensure_image()

    async def gc_loop() -> None:
        while True:
            await asyncio.sleep(30)
            try:
                await asyncio.to_thread(manager.gc)
            except Exception:
                pass

    task = asyncio.create_task(gc_loop())
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        await asyncio.to_thread(manager.remove_all)


app = FastAPI(
    title="ABI sandbox",
    version="0.1.0",
    lifespan=lifespan,
    # 沙箱是内部服务：关闭暴露接口清单的 /docs、/openapi.json
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)


# ------------------------------------------------------------------ 路由


@app.get("/healthz")
async def healthz():
    if manager is None:
        return JSONResponse({"ok": False, "reason": "SANDBOX_TOKEN 未配置"}, status_code=503)
    data = await asyncio.to_thread(manager.health)
    return JSONResponse(data, status_code=200 if data.get("ok") else 503)


@app.post("/v1/sessions", dependencies=[Depends(_require_token)])
async def create_session(body: dict[str, Any]):
    workspace_key = validate_workspace_key(body.get("workspaceKey"))
    try:
        session = await asyncio.to_thread(_manager().start_session, workspace_key)
    except SessionLimitError as e:
        raise HTTPException(status_code=429, detail=str(e))
    except ImageNotFound:
        raise HTTPException(status_code=503, detail="沙箱镜像不存在")
    except DockerException as e:
        raise HTTPException(status_code=502, detail=f"创建沙箱失败：{str(e)[:300]}")
    return {
        "id": session.id,
        "expiresAt": int(session.created_at + SESSION_TTL_SECONDS),
        "workspaceKey": workspace_key,
    }


@app.delete("/v1/workspaces/{workspace_key}", dependencies=[Depends(_require_token)])
async def delete_workspace(workspace_key: str):
    key = validate_workspace_key(workspace_key)
    try:
        await asyncio.to_thread(_manager().remove_workspace, key)
    except DockerException as e:
        raise HTTPException(status_code=502, detail=f"删除工作区失败：{str(e)[:300]}")
    return {"status": "ok"}


async def _get_session(sid: str) -> SandboxSession:
    try:
        return _manager().get_session(sid)
    except KeyError:
        raise HTTPException(status_code=404, detail="沙箱会话不存在（可能已过期）")


@app.post("/v1/sessions/{sid}/python", dependencies=[Depends(_require_token)])
async def run_python(sid: str, body: dict[str, Any]):
    code = body.get("code")
    if not isinstance(code, str) or not code.strip():
        raise HTTPException(status_code=400, detail="code 不能为空")
    if len(code.encode("utf-8")) > MAX_CODE_BYTES:
        raise HTTPException(status_code=413, detail="代码过长")
    try:
        timeout_seconds = int(body.get("timeoutMs") or 30_000) // 1000
    except (TypeError, ValueError):
        timeout_seconds = 30
    timeout_seconds = max(1, min(MAX_EXEC_TIMEOUT_SECONDS, timeout_seconds))

    session = await _get_session(sid)
    async with session.lock:
        session.touch()
        try:
            result = await asyncio.wait_for(
                asyncio.to_thread(_manager().exec_python, session, code, timeout_seconds),
                timeout=timeout_seconds + 20,
            )
        except asyncio.TimeoutError:
            # 容器内 timeout 已经兜了一层；进程若仍不返回，直接销毁容器保证资源释放
            await asyncio.to_thread(_manager().remove_container, sid)
            raise HTTPException(status_code=504, detail="沙箱执行超时，会话已销毁")
        except (NotFound, DockerException) as e:
            raise HTTPException(status_code=502, detail=f"沙箱执行失败：{str(e)[:300]}")
        except Exception as e:
            raise HTTPException(status_code=502, detail=f"沙箱执行失败：{str(e)[:300]}")
        try:
            files = await asyncio.to_thread(_manager().list_files, session)
        except Exception:
            files = []
        session.touch()
        return {**result, "files": files}


@app.put("/v1/sessions/{sid}/files", dependencies=[Depends(_require_token)])
async def upload_file(sid: str, request: Request, path: str = Query(...)):
    rel = safe_rel_path(path)
    session = await _get_session(sid)
    async with session.lock:
        session.touch()
        fd, tmp_path = tempfile.mkstemp(prefix="abi-upload-")
        os.close(fd)
        total = 0
        try:
            with open(tmp_path, "wb") as out:
                async for chunk in request.stream():
                    total += len(chunk)
                    if total > MAX_UPLOAD_BYTES:
                        raise HTTPException(status_code=413, detail="上传文件过大")
                    out.write(chunk)
            try:
                await asyncio.to_thread(_manager().put_file_from_path, session, rel, tmp_path)
            except (NotFound, DockerException) as e:
                raise HTTPException(status_code=502, detail=f"写入沙箱失败：{str(e)[:300]}")
            except Exception as e:
                raise HTTPException(status_code=502, detail=f"写入沙箱失败：{str(e)[:300]}")
        finally:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        session.touch()
    return {"status": "ok", "path": rel, "bytes": total}


@app.get("/v1/sessions/{sid}/files", dependencies=[Depends(_require_token)])
async def download_file(
    sid: str,
    path: str = Query(...),
    maxBytes: int = Query(default=0),
):
    rel = safe_rel_path(path)
    limit = MAX_DOWNLOAD_BYTES if maxBytes <= 0 else min(maxBytes, MAX_DOWNLOAD_BYTES)
    session = await _get_session(sid)
    async with session.lock:
        session.touch()
        try:
            data = await asyncio.to_thread(_manager().get_file, session, rel, limit)
        except FileNotFoundError:
            # 422 而不是 404：404 留给「会话不存在」，避免应用把路径写错当成会话过期
            raise HTTPException(status_code=422, detail="文件不存在")
        except ValueError as e:
            raise HTTPException(status_code=413, detail=str(e))
        except (NotFound, DockerException) as e:
            raise HTTPException(status_code=502, detail=f"读取沙箱文件失败：{str(e)[:300]}")
        except Exception as e:
            raise HTTPException(status_code=502, detail=f"读取沙箱文件失败：{str(e)[:300]}")
        session.touch()
    return Response(content=data, media_type="application/octet-stream")


@app.get("/v1/sessions/{sid}/files/list", dependencies=[Depends(_require_token)])
async def list_files(sid: str):
    session = await _get_session(sid)
    async with session.lock:
        session.touch()
        try:
            files = await asyncio.to_thread(_manager().list_files, session)
        except (NotFound, DockerException) as e:
            raise HTTPException(status_code=502, detail=f"列出沙箱文件失败：{str(e)[:300]}")
        except Exception as e:
            raise HTTPException(status_code=502, detail=f"列出沙箱文件失败：{str(e)[:300]}")
    return {"files": files}


@app.delete("/v1/sessions/{sid}", dependencies=[Depends(_require_token)])
async def delete_session(sid: str):
    await _get_session(sid)
    # 刻意不等 session.lock：用户点「停止」时 Python 可能正在执行、锁被长期持有；
    # 销毁容器必须立刻发生（force remove 会中断容器里的进程）。
    await asyncio.to_thread(_manager().remove_container, sid)
    return {"status": "ok"}


# ------------------------------------------------------------------ Pi RPC worker


def _validate_agent_start(body: dict[str, Any]) -> tuple[list[str], dict[str, str], str | None]:
    command = body.get("command")
    if (
        not isinstance(command, list)
        or not command
        or len(command) > 64
        or any(not isinstance(v, str) or not v or len(v) > 8192 or "\x00" in v for v in command)
    ):
        raise HTTPException(status_code=400, detail="command 必须是非空字符串数组")
    # 只允许启动 Pi CLI；解析参数由 app 构造，服务不拼 shell
    if command[0] not in ("pi", "/usr/local/bin/pi"):
        raise HTTPException(status_code=400, detail="只允许启动 pi CLI")
    if "--mode" not in command or "rpc" not in command:
        raise HTTPException(status_code=400, detail="Pi worker 必须以 --mode rpc 启动")

    env_raw = body.get("env") or {}
    if not isinstance(env_raw, dict) or len(env_raw) > 60:
        raise HTTPException(status_code=400, detail="env 不合法")
    env: dict[str, str] = {}
    for k, v in env_raw.items():
        if not isinstance(k, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k):
            raise HTTPException(status_code=400, detail="env 变量名不合法")
        if not isinstance(v, str) or len(v) > 16384:
            raise HTTPException(status_code=400, detail="env 变量值不合法")
        env[k] = v

    fingerprint = body.get("fingerprint")
    if fingerprint is not None:
        if not isinstance(fingerprint, str) or len(fingerprint) > 500:
            raise HTTPException(status_code=400, detail="fingerprint 不合法")
    return command, env, fingerprint


@app.post("/v1/sessions/{sid}/agent/start", dependencies=[Depends(_require_token)])
async def start_agent(sid: str, body: dict[str, Any]):
    command, env, fingerprint = _validate_agent_start(body)
    session = await _get_session(sid)
    async with session.lock:
        session.touch()
        try:
            worker, started = await asyncio.to_thread(
                _manager().start_agent, session, command, env, fingerprint
            )
        except AgentWorkerError as e:
            raise HTTPException(status_code=502, detail=str(e)[:500])
        except (NotFound, DockerException) as e:
            raise HTTPException(status_code=502, detail=f"启动 Pi worker 失败：{str(e)[:300]}")
    return {
        "status": "started" if started else "running",
        "execId": worker.exec_id,
        "fingerprint": worker.fingerprint,
    }


@app.put("/v1/sessions/{sid}/agent/config", dependencies=[Depends(_require_token)])
async def put_agent_config(sid: str, body: dict[str, Any]):
    files = body.get("files")
    if not isinstance(files, dict) or not files:
        raise HTTPException(status_code=400, detail="files 不能为空")
    if len(files) > 40:
        raise HTTPException(status_code=400, detail="配置文件过多")
    normalized: dict[str, str] = {}
    total = 0
    for rel, content in files.items():
        if not isinstance(rel, str) or not isinstance(content, str):
            raise HTTPException(status_code=400, detail="files 必须是 路径 → 文本")
        clean = safe_agent_config_path(rel)
        total += len(content.encode("utf-8"))
        if total > MAX_AGENT_CONFIG_BYTES:
            raise HTTPException(status_code=413, detail="agent 配置过大")
        normalized[clean] = content
    session = await _get_session(sid)
    async with session.lock:
        session.touch()
        try:
            for rel, content in normalized.items():
                await asyncio.to_thread(_manager().put_agent_config, session, rel, content)
        except (NotFound, DockerException) as e:
            raise HTTPException(status_code=502, detail=f"写入 agent 配置失败：{str(e)[:300]}")
        except Exception as e:
            raise HTTPException(status_code=502, detail=f"写入 agent 配置失败：{str(e)[:300]}")
    return {"status": "ok", "files": sorted(normalized)}


@app.delete("/v1/sessions/{sid}/agent", dependencies=[Depends(_require_token)])
async def stop_agent(sid: str):
    session = await _get_session(sid)
    async with session.lock:
        worker = session.agent
        if worker is not None:
            await asyncio.to_thread(worker.close)
            session.agent = None
        session.touch()
    return {"status": "ok"}


@app.websocket("/v1/sessions/{sid}/agent/rpc")
async def agent_rpc(websocket: WebSocket, sid: str):
    """把 app 的 WebSocket 与容器内 Pi RPC stdin/stdout 连通。

    app 连接前需先调用 /agent/start。WS 断开不结束 Pi 进程；worker 常驻，下一次
    连接可继续（同一会话、同一 session-id）。Pi 进程退出时 WS 会收到
    `abi_worker_exit` 后关闭。
    """
    if not TOKEN:
        await websocket.close(code=1013)
        return
    if not _token_ok(websocket.headers.get("authorization")):
        await websocket.close(code=1008)
        return

    try:
        session = _manager().get_session(sid)
    except KeyError:
        await websocket.close(code=4404)
        return

    worker = session.agent
    if worker is None or not worker.alive:
        await websocket.accept()
        await websocket.send_text(json.dumps({"type": "abi_worker_error", "message": "Pi worker 尚未启动或已退出"}))
        await websocket.close(code=1011)
        return
    if not worker.try_attach_ws():
        await websocket.close(code=1008)
        return

    await websocket.accept()
    session.touch()

    async def pump_out() -> None:
        while True:
            for line in await asyncio.to_thread(worker.drain):
                await websocket.send_text(line)
            if worker.closed:
                await websocket.send_text(
                    json.dumps(
                        {
                            "type": "abi_worker_exit",
                            "code": worker.exit_code,
                            "stderr": worker.stderr_tail(),
                        },
                        ensure_ascii=False,
                    )
                )
                return
            await asyncio.to_thread(worker.wait_for, 0.2)

    async def pump_in() -> None:
        while True:
            try:
                text = await websocket.receive_text()
            except WebSocketDisconnect:
                return
            if len(text) > 8 * 1024 * 1024:
                await websocket.send_text(
                    json.dumps({"type": "abi_worker_error", "message": "单条 RPC 命令超过 8MB，已拒绝"})
                )
                return
            try:
                await asyncio.to_thread(worker.send_line, text)
            except AgentWorkerError as e:
                await websocket.send_text(json.dumps({"type": "abi_worker_error", "message": str(e)}))
                return

    out_task = asyncio.create_task(pump_out())
    in_task = asyncio.create_task(pump_in())
    try:
        done, pending = await asyncio.wait({out_task, in_task}, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        for task in done:
            try:
                task.result()
            except (WebSocketDisconnect, RuntimeError):
                pass
    finally:
        worker.detach_ws()
        for task in (out_task, in_task):
            if not task.done():
                task.cancel()
        try:
            await websocket.close()
        except Exception:
            pass
