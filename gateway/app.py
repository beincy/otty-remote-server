from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import secrets
import time
import uuid
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Annotated, Any
from urllib.parse import urlencode

from fastapi import (
    Depends,
    FastAPI,
    Header,
    HTTPException,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from starlette.datastructures import Headers
from starlette.routing import Mount

from .asr import AsrRequest, AsrSettings, pcm16_to_wav_b64, transcribe
from .mcp_registry import PERMISSIONS, McpRegistry, digest, mcp_permission
from .mcp_server import GroupRouter, serve_mcp
from .pwa import mount_pwa
from .tts import (
    DEFAULT_TTS_SAMPLE_RATE,
    TtsRequest,
    TtsSettings,
    synthesize,
    synthesize_pcm,
)

logger = logging.getLogger(__name__)

MIN_SECRET_LENGTH = 16
FORWARDED_METHODS = ["GET", "POST", "DELETE"]
DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{3,64}$")
TAB_ID_RE = re.compile(r"^t_[A-Za-z0-9_-]+$")
MAX_VOICE_SECONDS = 30
MIN_VOICE_PCM_BYTES = 3200
DEVICE_INBOX_LIMIT = 10
TTS_WS_CHUNK_BYTES = 2048
TTS_PACE_INTERVAL_BYTES = 4096
TTS_PACE_SLEEP_SECS = 0.045


def normalize_device_id(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    candidate = value.strip()
    return candidate if DEVICE_ID_RE.fullmatch(candidate) else ""


def format_walkie_message(text: str, reply_url: str) -> str:
    """Append concise curl callback instructions so any agent can reply to the walkie-talkie."""
    clean = text.strip()
    if not reply_url:
        return clean
    return (
        f"{clean}\n\n"
        f"[对讲机回复要求] 此消息来自用户的手持 AI 对讲机。"
        f"处理完成后，请直接执行下面的 curl 把结果推送回对讲机"
        f"（本轮对话内可多次调用；用户发送新消息或设备断开连接后该链接自动失效）：\n"
        f"curl -s -X POST '{reply_url}' -H 'Content-Type: application/json' -d '{{\"text\":\"你的回复内容\"}}'\n"
        f"回复必须精简、纯文本无Markdown、适合口语播报：直接给出结果和结论，"
        f"禁止扩展和发散（除非用户追问）；如有重要注意事项可简要提醒，不要展开具体细节。"
    )


def build_public_reply_url(
    websocket: WebSocket, reply_id: str, public_base_url: str = ""
) -> str:
    base = public_base_url.strip().rstrip("/")
    if not base:
        proto = (
            websocket.headers.get("x-forwarded-proto")
            or ("https" if websocket.url.scheme == "wss" else "http")
        ).split(",")[0].strip()
        host = (
            websocket.headers.get("x-forwarded-host")
            or websocket.headers.get("host")
            or websocket.url.netloc
        ).split(",")[0].strip()
        prefix = (
            websocket.headers.get("x-forwarded-prefix")
            or str(websocket.scope.get("root_path") or "")
        ).rstrip("/")
        if not prefix and websocket.url.path.startswith("/otty/"):
            prefix = "/otty"
        base = f"{proto}://{host}{prefix}"
    return f"{base}/reply/{reply_id}"


def token_digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def default_instance_id(token: str) -> str:
    return f"inst_{token_digest(token)[:12]}"


@dataclass(frozen=True)
class GatewaySettings:
    register_key: str
    cors_origins: tuple[str, ...] = ()
    # MCP checks Origin itself and never trusts the permissive PWA CORS list.
    mcp_allowed_origins: tuple[str, ...] = ()
    # Where MCP group routes/subscriptions/write receipts persist across
    # restarts (the Workers version keeps them in Durable Object SQLite).
    mcp_store: Path | None = None
    # Optional explicit public gateway base URL (e.g. https://example.com/otty)
    # used to construct walkie-talkie reply callback URLs behind path-stripping proxies.
    public_url: str = ""

    def __post_init__(self):
        if len(self.register_key.strip()) < MIN_SECRET_LENGTH:
            raise ValueError(
                f"Set OTTY_GATEWAY_REGISTER_KEY (or GATEWAY_REGISTER_KEY) to at least "
                f"{MIN_SECRET_LENGTH} characters before starting the gateway"
            )

    @classmethod
    def from_env(cls) -> GatewaySettings:
        key = (
            os.getenv("OTTY_GATEWAY_REGISTER_KEY")
            or os.getenv("GATEWAY_REGISTER_KEY")
            or ""
        )
        origins = (
            os.getenv("OTTY_GATEWAY_CORS_ORIGINS")
            or os.getenv("OTTY_SERVER_CORS_ORIGINS")
            or ""
        )
        mcp_origins = os.getenv("OTTY_MCP_ALLOWED_ORIGINS") or ""
        store = (os.getenv("OTTY_GATEWAY_MCP_STORE") or "").strip()
        public_url = (os.getenv("OTTY_GATEWAY_PUBLIC_URL") or "").strip().rstrip("/")
        return cls(
            register_key=key,
            cors_origins=tuple(x.strip() for x in origins.split(",") if x.strip()),
            mcp_allowed_origins=tuple(
                x.strip() for x in mcp_origins.split(",") if x.strip()
            ),
            mcp_store=Path(store).expanduser() if store else None,
            public_url=public_url,
        )


@dataclass
class InstanceSession:
    instance_id: str
    token_hash: str
    websocket: WebSocket
    pending: dict[str, asyncio.Future[dict[str, Any]]] = field(default_factory=dict)
    subscribers: set[WebSocket] = field(default_factory=set)
    ws_devices: dict[WebSocket, str] = field(default_factory=dict)
    device_inbox: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    last_tabs: list[dict[str, Any]] | None = None
    # Identifies one tunnel connection; stale MCP pushes after a reconnect
    # carry an old connection_id and are ignored.
    connection_id: str = ""
    # Local MCP ceiling declared via mcp.configure; MCP starts disabled on
    # every new connection and must be explicitly configured again.
    mcp_enabled: bool = False
    mcp_permissions: tuple[str, ...] = ()

    def matches_token(self, candidate: str) -> bool:
        return secrets.compare_digest(self.token_hash, token_digest(candidate))

    def bind_device(self, ws: WebSocket, device_id: str) -> str:
        clean = normalize_device_id(device_id)
        if clean:
            self.ws_devices[ws] = clean
        return clean

    def unbind_device(self, ws: WebSocket) -> None:
        self.ws_devices.pop(ws, None)

    def has_online_device(self, device_id: str) -> bool:
        return any(
            dev == device_id and ws in self.subscribers
            for ws, dev in self.ws_devices.items()
        )

    def resolve_tab_label(self, tab_id: str | None) -> str:
        if not tab_id or not self.last_tabs:
            return ""
        for tab in self.last_tabs:
            if isinstance(tab, dict) and tab.get("id") == tab_id:
                for key in ("title", "agent", "id"):
                    val = tab.get(key)
                    if isinstance(val, str) and val.strip():
                        return val.strip()[:64]
        return ""

    async def flush_device_inbox(self, ws: WebSocket, device_id: str) -> int:
        queued = self.device_inbox.pop(device_id, [])
        if not queued:
            return 0
        sent = 0
        for idx, item in enumerate(queued):
            try:
                await ws.send_json(item)
                sent += 1
            except (OSError, RuntimeError, WebSocketDisconnect):
                self.device_inbox[device_id] = queued[idx:]
                break
        return sent

    async def push_device_reply(
        self,
        device_id: str,
        text: str,
        *,
        tab_id: str | None = None,
        agent: str | None = None,
    ) -> dict[str, Any]:
        resolved_agent = (agent or "").strip() or self.resolve_tab_label(tab_id) or "Agent"
        payload: dict[str, Any] = {
            "type": "event",
            "event": "device.reply",
            "id": f"msg_{uuid.uuid4().hex[:12]}",
            "instance_id": self.instance_id,
            "device_id": device_id,
            "tab_id": tab_id or "",
            "agent": resolved_agent,
            "text": text.strip(),
            "ts": int(time.time() * 1000),
        }
        targets = [
            ws
            for ws, dev in list(self.ws_devices.items())
            if dev == device_id and ws in self.subscribers
        ]
        delivered = 0
        dead: list[WebSocket] = []
        for ws in targets:
            try:
                await ws.send_json(payload)
                delivered += 1
            except (OSError, RuntimeError, WebSocketDisconnect):
                dead.append(ws)
        for ws in dead:
            self.subscribers.discard(ws)
            self.ws_devices.pop(ws, None)
        if delivered == 0:
            box = self.device_inbox.setdefault(device_id, [])
            box.append(payload)
            if len(box) > DEVICE_INBOX_LIMIT:
                del box[:-DEVICE_INBOX_LIMIT]
        return {
            "delivered": delivered > 0,
            "queued": delivered == 0,
            "online_connections": delivered,
            "device_id": device_id,
            "tab_id": tab_id or "",
            "agent": resolved_agent,
            "message_id": payload["id"],
        }

    async def stream_device_tts(
        self,
        device_id: str,
        message_id: str,
        pcm: bytes,
        sample_rate: int = DEFAULT_TTS_SAMPLE_RATE,
        pace_sleep: float = TTS_PACE_SLEEP_SECS,
    ) -> int:
        """Stream synthesized mono 16-bit PCM frames to all online sockets of device_id."""
        if not pcm:
            return 0
        targets = [
            ws
            for ws, dev in list(self.ws_devices.items())
            if dev == device_id and ws in self.subscribers
        ]
        if not targets:
            return 0
        start_frame = {
            "type": "event",
            "event": "device.tts.start",
            "id": message_id,
            "instance_id": self.instance_id,
            "device_id": device_id,
            "sample_rate": sample_rate,
            "channels": 1,
            "bits": 16,
            "total_bytes": len(pcm),
        }
        alive: list[WebSocket] = []
        for ws in targets:
            try:
                await ws.send_json(start_frame)
                alive.append(ws)
            except (OSError, RuntimeError, WebSocketDisconnect):
                self.subscribers.discard(ws)
                self.ws_devices.pop(ws, None)
        if not alive:
            return 0

        paced = 0
        for offset in range(0, len(pcm), TTS_WS_CHUNK_BYTES):
            chunk = pcm[offset : offset + TTS_WS_CHUNK_BYTES]
            still_alive: list[WebSocket] = []
            for ws in alive:
                try:
                    await ws.send_bytes(chunk)
                    still_alive.append(ws)
                except (OSError, RuntimeError, WebSocketDisconnect):
                    self.subscribers.discard(ws)
                    self.ws_devices.pop(ws, None)
            alive = still_alive
            if not alive:
                return 0
            paced += len(chunk)
            if pace_sleep > 0 and paced >= TTS_PACE_INTERVAL_BYTES and offset + TTS_WS_CHUNK_BYTES < len(pcm):
                paced = 0
                await asyncio.sleep(pace_sleep)

        end_frame = {
            "type": "event",
            "event": "device.tts.end",
            "id": message_id,
            "instance_id": self.instance_id,
            "device_id": device_id,
        }
        delivered = 0
        for ws in alive:
            try:
                await ws.send_json(end_frame)
                delivered += 1
            except (OSError, RuntimeError, WebSocketDisconnect):
                self.subscribers.discard(ws)
                self.ws_devices.pop(ws, None)
        return delivered

    async def broadcast(self, payload: dict[str, Any]):
        dead: list[WebSocket] = []
        for ws in list(self.subscribers):
            try:
                await ws.send_json(payload)
            except (OSError, RuntimeError, WebSocketDisconnect):
                dead.append(ws)
        for ws in dead:
            self.subscribers.discard(ws)
            self.ws_devices.pop(ws, None)


@dataclass
class ReplyBinding:
    reply_id: str
    instance_id: str
    websocket: WebSocket
    device_id: str
    tab_id: str


class GatewayHub:
    def __init__(
        self,
        registry: McpRegistry | None = None,
        tts_settings: TtsSettings | None = None,
    ):
        self.by_id: dict[str, InstanceSession] = {}
        self.by_token: dict[str, InstanceSession] = {}
        # Keep subscribers connected even while an instance reconnects.
        self.waiting_subscribers: dict[str, set[WebSocket]] = {}
        self.waiting_ws_devices: dict[str, dict[WebSocket, str]] = {}
        self.waiting_device_inbox: dict[str, dict[str, list[dict[str, Any]]]] = {}
        # Ephemeral per-turn walkie-talkie reply URLs:
        # reply_id -> active binding; replaced on new turn, revoked on WS disconnect.
        self.reply_bindings: dict[str, ReplyBinding] = {}
        self.ws_reply_id: dict[WebSocket, str] = {}
        self.expired_reply_ids: set[str] = set()
        self.registry = registry
        self.tts_settings = tts_settings or TtsSettings.from_env()
        self._bg_tasks: set[asyncio.Task[Any]] = set()

    def issue_reply_id(
        self,
        instance_id: str,
        websocket: WebSocket,
        device_id: str,
        tab_id: str,
    ) -> str:
        """Issue a fresh unique reply_id for this client WS and revoke any previous one."""
        old_id = self.ws_reply_id.pop(websocket, None)
        if old_id:
            self.reply_bindings.pop(old_id, None)
            self._remember_expired(old_id)
        reply_id = secrets.token_urlsafe(18)
        self.reply_bindings[reply_id] = ReplyBinding(
            reply_id=reply_id,
            instance_id=instance_id,
            websocket=websocket,
            device_id=device_id,
            tab_id=tab_id,
        )
        self.ws_reply_id[websocket] = reply_id
        return reply_id

    def revoke_reply_for_ws(self, websocket: WebSocket) -> None:
        old_id = self.ws_reply_id.pop(websocket, None)
        if old_id:
            self.reply_bindings.pop(old_id, None)
            self._remember_expired(old_id)

    def _remember_expired(self, reply_id: str) -> None:
        self.expired_reply_ids.add(reply_id)
        if len(self.expired_reply_ids) > 1024:
            self.expired_reply_ids.clear()

    def schedule_device_tts(
        self, session: InstanceSession, device_id: str, message_id: str, text: str
    ) -> bool:
        """Kick off async TTS synthesis on the gateway and stream PCM to an online device."""
        clean = text.strip()
        if not clean or not self.tts_settings.enabled:
            return False
        if not session.has_online_device(device_id):
            return False

        async def _run() -> None:
            req = TtsRequest(text=clean, sample_rate=DEFAULT_TTS_SAMPLE_RATE)
            try:
                pcm, sr = await synthesize_pcm(self.tts_settings, req)
            except Exception as exc:  # noqa: BLE001 - TTS failure must never break text delivery
                logger.warning("Device TTS synthesis skipped for %s: %s", device_id, exc)
                return
            current = self.by_id.get(session.instance_id) or session
            if pcm:
                await current.stream_device_tts(device_id, message_id, pcm, sample_rate=sr)

        task = asyncio.create_task(_run())
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)
        return True

    async def register(
        self, instance_id: str, token: str, websocket: WebSocket
    ) -> InstanceSession:
        digest = token_digest(token)
        old = self.by_id.get(instance_id) or self.by_token.get(digest)
        carried_subs: set[WebSocket] = set(
            self.waiting_subscribers.pop(instance_id, set())
        )
        carried_devices: dict[WebSocket, str] = dict(
            self.waiting_ws_devices.pop(instance_id, {})
        )
        carried_inbox: dict[str, list[dict[str, Any]]] = dict(
            self.waiting_device_inbox.pop(instance_id, {})
        )
        if old is not None:
            carried_subs.update(old.subscribers)
            carried_devices.update(old.ws_devices)
            for dev_id, items in old.device_inbox.items():
                carried_inbox.setdefault(dev_id, []).extend(items)
            await self.unregister(old, reason="Replaced by a newer connection")
            with suppress(OSError, RuntimeError, WebSocketDisconnect):
                await old.websocket.close(code=4009)
        session = InstanceSession(
            instance_id=instance_id,
            token_hash=digest,
            websocket=websocket,
            subscribers=carried_subs,
            ws_devices=carried_devices,
            device_inbox=carried_inbox,
            connection_id=uuid.uuid4().hex,
        )
        self.by_id[instance_id] = session
        self.by_token[digest] = session
        await session.broadcast(
            {"type": "event", "event": "agent.online", "instance_id": instance_id}
        )
        return session

    async def unregister(
        self, session: InstanceSession, reason: str = "Local Otty server disconnected"
    ):
        if self.by_id.get(session.instance_id) is session:
            del self.by_id[session.instance_id]
        if self.by_token.get(session.token_hash) is session:
            del self.by_token[session.token_hash]
        session.mcp_enabled = False
        session.mcp_permissions = ()
        if self.registry is not None:
            await self.registry.unsubscribe(session.token_hash, session.connection_id)
        for fut in list(session.pending.values()):
            if not fut.done():
                fut.set_exception(HTTPException(503, reason))
        session.pending.clear()
        if session.subscribers:
            self.waiting_subscribers.setdefault(session.instance_id, set()).update(
                session.subscribers
            )
            self.waiting_ws_devices.setdefault(session.instance_id, {}).update(
                session.ws_devices
            )
            await session.broadcast(
                {
                    "type": "event",
                    "event": "agent.offline",
                    "instance_id": session.instance_id,
                }
            )
        if session.device_inbox:
            target_box = self.waiting_device_inbox.setdefault(session.instance_id, {})
            for dev_id, items in session.device_inbox.items():
                target_box.setdefault(dev_id, []).extend(items)

    def resolve(self, token: str, instance_id: str | None = None) -> InstanceSession:
        if not token:
            raise HTTPException(
                401,
                "Invalid or missing bearer token",
                headers={"WWW-Authenticate": "Bearer"},
            )
        if instance_id is not None:
            session = self.by_id.get(instance_id)
            if session is None:
                raise HTTPException(503, f"Instance {instance_id!r} is offline")
            if not session.matches_token(token):
                raise HTTPException(
                    401,
                    "Invalid bearer token for this instance",
                    headers={"WWW-Authenticate": "Bearer"},
                )
            return session
        session = self.by_token.get(token_digest(token))
        if session is None:
            raise HTTPException(
                401,
                "No online instance matches this bearer token",
                headers={"WWW-Authenticate": "Bearer"},
            )
        return session

    async def forward(
        self,
        session: InstanceSession,
        method: str,
        path: str,
        query: str = "",
        body: Any = None,
        source: str | None = None,
    ) -> tuple[int, Any]:
        req_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        session.pending[req_id] = fut
        # Wait endpoint can block up to 60s; give it headroom.
        timeout = 75.0 if path.endswith("/wait") else 20.0
        frame: dict[str, Any] = {
            "type": "request",
            "id": req_id,
            "method": method.upper(),
            "path": path,
            "query": query,
            "body": body,
        }
        if source:
            # Lets the local server apply its independent MCP permission ceiling.
            frame["source"] = source
        try:
            await session.websocket.send_json(frame)
            reply = await asyncio.wait_for(fut, timeout=timeout)
        except TimeoutError as exc:
            raise HTTPException(
                504, "Timed out waiting for local Otty server response"
            ) from exc
        except WebSocketDisconnect as exc:
            raise HTTPException(503, "Local Otty server disconnected") from exc
        finally:
            session.pending.pop(req_id, None)
        return int(reply.get("status", 502)), reply.get("body")

    async def mcp_api(
        self,
        session: InstanceSession,
        method: str,
        path: str,
        query: str = "",
        body: Any = None,
    ) -> tuple[int, Any]:
        """Forward one MCP tool call, after the instance's own permission ceiling.

        The gateway-side check is defense in depth: the local server re-checks
        every request carrying ``source: "mcp"`` on its own.
        """
        permission = mcp_permission(method, path)
        if (
            not session.mcp_enabled
            or permission is None
            or permission not in session.mcp_permissions
        ):
            return 403, {"detail": "MCP operation denied by local host permissions"}
        return await self.forward(session, method, path, query, body, source="mcp")

    async def handle_mcp_configure(
        self, session: InstanceSession, msg: dict[str, Any]
    ) -> dict[str, Any]:
        """Process an agent's mcp.configure frame; fail closed on anything odd."""
        session.mcp_enabled = False
        session.mcp_permissions = ()
        if self.registry is None:
            return {"type": "mcp.configured", "enabled": False, "groups": {}}
        connection_id = session.connection_id
        try:
            if msg.get("version") != 2 or not isinstance(msg.get("enabled"), bool):
                raise ValueError("Invalid mcp.configure frame")
            permissions = msg.get("permissions")
            if (
                not isinstance(permissions, list)
                or not permissions
                or "read" not in permissions
                or any(p not in PERMISSIONS for p in permissions)
            ):
                raise ValueError("Invalid MCP permissions")
            latest = await self.registry.sync(
                session.token_hash, connection_id, msg.get("groups"), self.mcp_notify
            )
        except (ValueError, TypeError, OSError):
            return {"type": "mcp.configured", "enabled": False, "groups": {}}
        if session.connection_id == connection_id:
            # Never inherit grants across a reconnect.
            session.mcp_enabled = bool(msg["enabled"])
            session.mcp_permissions = tuple(dict.fromkeys(permissions))
        return {
            "type": "mcp.configured",
            "enabled": session.mcp_enabled,
            "groups": latest,
        }

    async def mcp_notify(
        self, instance_hash: str, connection_id: str, updates: dict[str, Any]
    ):
        """Push merged group updates to a subscribed agent tunnel."""
        session = self.by_token.get(instance_hash)
        if session is None or session.connection_id != connection_id:
            return
        with suppress(OSError, RuntimeError, WebSocketDisconnect):
            await session.websocket.send_json(
                {"type": "mcp.groups.updated", "groups": updates}
            )


def _extract_bearer(header_value: str | None) -> str:
    if not header_value:
        return ""
    scheme, _, credentials = header_value.partition(" ")
    if scheme.lower() != "bearer":
        return ""
    return credentials.strip()


def mcp_cors_headers(
    origin: str | None,
    host: str,
    scheme: str,
    allowed: tuple[str, ...],
) -> dict[str, str] | None:
    """MCP has its own strict Origin policy, independent of the PWA CORS list."""
    if origin is None:
        return {}
    if origin == f"{scheme}://{host}" or origin in allowed:
        return {
            "Access-Control-Allow-Origin": origin,
            "Vary": "Origin",
            "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": "Authorization, Content-Type, "
            "MCP-Protocol-Version, MCP-Session-Id",
        }
    return None


class McpOriginGuard:
    """Sits outside CORSMiddleware: a permissive PWA CORS list must never widen
    the MCP Origin check, and MCP preflight is answered here, not by CORS."""

    def __init__(self, app, allowed_origins: tuple[str, ...]):
        self.app = app
        self.allowed_origins = allowed_origins

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope.get("path") == "/mcp":
            headers = Headers(scope=scope)
            origin = headers.get("origin")
            # Behind a TLS-terminating reverse proxy the ASGI scheme is http;
            # trust the forwarded proto for the same-origin comparison.
            scheme = headers.get("x-forwarded-proto") or scope.get("scheme", "http")
            cors = mcp_cors_headers(
                origin, headers.get("host", ""), scheme, self.allowed_origins
            )
            # CORS headers alone do not prevent requests; reject foreign origins.
            if cors is None:
                response = JSONResponse(
                    {"error": "Origin is not allowed"}, status_code=403
                )
                await response(scope, receive, send)
                return
            if scope.get("method") == "OPTIONS":
                response = Response(status_code=204, headers=cors)
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)


_bearer = HTTPBearer(auto_error=False)


def get_token(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
) -> str:
    if credentials is None or not credentials.credentials:
        raise HTTPException(
            401,
            "Invalid or missing bearer token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return credentials.credentials


def create_gateway_app(
    settings: GatewaySettings | None = None,
    asr_settings: AsrSettings | None = None,
    tts_settings: TtsSettings | None = None,
) -> FastAPI:
    settings = settings or GatewaySettings.from_env()
    asr_settings = asr_settings or AsrSettings.from_env()
    tts_settings = tts_settings or TtsSettings.from_env()
    registry = McpRegistry(settings.mcp_store)
    hub = GatewayHub(registry, tts_settings=tts_settings)

    app = FastAPI(
        title="Otty Gateway",
        version="0.3.0",
        description="Public WebSocket + HTTP gateway for remote Otty Server instances.",
    )
    mount_pwa(app)
    app.state.hub = hub
    app.state.registry = registry
    app.state.settings = settings
    if settings.cors_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=list(settings.cors_origins),
            allow_methods=FORWARDED_METHODS,
            allow_headers=["Authorization", "Content-Type", "X-Instance-Id"],
        )
    # Added last so it runs outside (before) CORSMiddleware on every request.
    app.add_middleware(McpOriginGuard, allowed_origins=settings.mcp_allowed_origins)

    @app.get("/gateway/health", tags=["Gateway"])
    async def gateway_health():
        return {"status": "ok", "online_instances": len(hub.by_id)}

    @app.post("/reply/{reply_id}", tags=["Walkie"])
    async def walkie_reply_webhook(reply_id: str, request: Request):
        """Ephemeral callback URL for an AI agent to push a concise reply back to the active walkie-talkie."""
        binding = hub.reply_bindings.get(reply_id)
        if binding is None:
            if reply_id in hub.expired_reply_ids:
                raise HTTPException(
                    410, "Reply link has expired (superseded by a new message or device disconnected)"
                )
            raise HTTPException(404, "Unknown or expired reply link")

        raw = await request.body()
        if not raw or len(raw) > 16384:
            raise HTTPException(400, "Request body must be 1-16384 bytes")
        text = ""
        agent_override = ""
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            text = raw.decode("utf-8", errors="replace").strip()
        else:
            if isinstance(parsed, dict):
                for key in ("text", "message", "content"):
                    val = parsed.get(key)
                    if isinstance(val, str) and val.strip():
                        text = val.strip()
                        break
                if isinstance(parsed.get("agent"), str):
                    agent_override = parsed["agent"].strip()[:64]
            elif isinstance(parsed, str):
                text = parsed.strip()
        if not text:
            raise HTTPException(400, "text is required")
        text = text[:500]

        session = hub.by_id.get(binding.instance_id)
        if session is None or binding.websocket not in session.subscribers:
            hub.revoke_reply_for_ws(binding.websocket)
            raise HTTPException(410, "Walkie-talkie device is disconnected")

        resolved_agent = (
            agent_override or session.resolve_tab_label(binding.tab_id) or "Agent"
        )
        msg_id = f"msg_{uuid.uuid4().hex[:12]}"
        payload: dict[str, Any] = {
            "type": "event",
            "event": "device.reply",
            "id": msg_id,
            "instance_id": session.instance_id,
            "device_id": binding.device_id,
            "tab_id": binding.tab_id,
            "agent": resolved_agent,
            "text": text,
            "ts": int(time.time() * 1000),
        }
        try:
            await binding.websocket.send_json(payload)
        except (OSError, RuntimeError, WebSocketDisconnect) as exc:
            session.subscribers.discard(binding.websocket)
            session.unbind_device(binding.websocket)
            hub.revoke_reply_for_ws(binding.websocket)
            raise HTTPException(410, "Walkie-talkie device disconnected") from exc

        # Ensure ws_devices binds this socket so TTS streams directly back to it.
        if binding.websocket not in session.ws_devices and binding.device_id:
            session.ws_devices[binding.websocket] = binding.device_id
        tts_scheduled = hub.schedule_device_tts(
            session, binding.device_id, msg_id, text
        )
        return {
            "ok": True,
            "delivered": True,
            "tts_scheduled": tts_scheduled,
            "message_id": msg_id,
            "device_id": binding.device_id,
            "tab_id": binding.tab_id,
            "agent": resolved_agent,
        }

    @app.websocket("/ws/agent")
    async def agent_tunnel(websocket: WebSocket):
        reg_key = (
            websocket.headers.get("x-register-key")
            or websocket.query_params.get("register_key")
            or ""
        )
        if not reg_key or not secrets.compare_digest(
            reg_key.encode("utf-8"), settings.register_key.encode("utf-8")
        ):
            await websocket.close(code=4401, reason="Invalid register key")
            return

        token = _extract_bearer(
            websocket.headers.get("authorization")
        ) or websocket.query_params.get("token", "")
        if len(token.strip()) < MIN_SECRET_LENGTH:
            await websocket.close(code=4401, reason="Invalid instance token")
            return

        instance_id = (
            websocket.headers.get("x-instance-id")
            or websocket.query_params.get("instance_id")
            or default_instance_id(token)
        )
        await websocket.accept()
        session = await hub.register(instance_id, token, websocket)
        await websocket.send_json(
            {
                "type": "registered",
                "instance_id": instance_id,
                "subscribers": len(session.subscribers),
            }
        )
        try:
            while True:
                msg = await websocket.receive_json()
                if not isinstance(msg, dict):
                    continue
                kind = msg.get("type")
                if kind == "response":
                    fut = session.pending.get(str(msg.get("id", "")))
                    if fut is not None and not fut.done():
                        fut.set_result(msg)
                elif kind == "event":
                    if msg.get("event") == "tabs.updated" and isinstance(
                        msg.get("tabs"), list
                    ):
                        session.last_tabs = msg["tabs"]
                    await session.broadcast(
                        {**msg, "type": "event", "instance_id": instance_id}
                    )
                elif kind == "ping":
                    await websocket.send_json({"type": "pong"})
                elif kind == "mcp.configure":
                    await websocket.send_json(
                        await hub.handle_mcp_configure(session, msg)
                    )
        except WebSocketDisconnect:
            pass
        finally:
            await hub.unregister(session)

    async def handle_client_ws(websocket: WebSocket, instance_id: str | None = None):
        token = _extract_bearer(
            websocket.headers.get("authorization")
        ) or websocket.query_params.get("token", "")
        try:
            session = hub.resolve(token, instance_id)
        except HTTPException as exc:
            await websocket.close(
                code=4401 if exc.status_code == 401 else 4503, reason=exc.detail
            )
            return

        await websocket.accept()
        session.subscribers.add(websocket)
        device_id = session.bind_device(
            websocket,
            websocket.headers.get("x-device-id")
            or websocket.query_params.get("device_id")
            or "",
        )
        # Tell the local server at least one client is watching so it can push updates.
        with suppress(OSError, RuntimeError, WebSocketDisconnect):
            await session.websocket.send_json(
                {"type": "subscribers", "count": len(session.subscribers)}
            )
        await websocket.send_json(
            {
                "type": "connected",
                "instance_id": session.instance_id,
                "online": True,
                "device_id": device_id or None,
                "tabs": session.last_tabs,
            }
        )
        if device_id:
            await session.flush_device_inbox(websocket, device_id)

        voice_session: dict[str, Any] | None = None

        async def submit_walkie_text(
            req_id: Any,
            target_tab_id: str,
            target_device_id: str,
            transcript: str,
            append_reply_hint: bool,
        ) -> None:
            current = hub.by_id.get(session.instance_id)
            if current is None:
                await websocket.send_json(
                    {
                        "type": "voice.result",
                        "id": req_id,
                        "ok": False,
                        "error": "Instance is offline",
                    }
                )
                return
            if not TAB_ID_RE.fullmatch(target_tab_id):
                await websocket.send_json(
                    {
                        "type": "voice.result",
                        "id": req_id,
                        "ok": False,
                        "error": "Invalid tab_id",
                    }
                )
                return
            reply_id = ""
            reply_url = ""
            if append_reply_hint:
                reply_id = hub.issue_reply_id(
                    session.instance_id,
                    websocket,
                    target_device_id or "walkie",
                    target_tab_id,
                )
                reply_url = build_public_reply_url(
                    websocket, reply_id, settings.public_url
                )
                outbound = format_walkie_message(transcript, reply_url)
            else:
                outbound = transcript
            try:
                status, payload = await hub.forward(
                    current,
                    "POST",
                    f"/api/v1/tabs/{target_tab_id}/messages",
                    "",
                    {"text": outbound, "delivery": "queue"},
                )
            except HTTPException as exc:
                status, payload = exc.status_code, {"detail": exc.detail}
            if status >= 400:
                detail = (
                    payload.get("detail")
                    if isinstance(payload, dict) and isinstance(payload.get("detail"), str)
                    else f"Send failed ({status})"
                )
                await websocket.send_json(
                    {
                        "type": "voice.result",
                        "id": req_id,
                        "ok": False,
                        "tab_id": target_tab_id,
                        "text": transcript,
                        "error": detail,
                    }
                )
                return
            await websocket.send_json(
                {
                    "type": "voice.result",
                    "id": req_id,
                    "ok": True,
                    "tab_id": target_tab_id,
                    "text": transcript,
                    "sent": True,
                    **({"reply_id": reply_id, "reply_url": reply_url} if reply_id else {}),
                }
            )

        try:
            while True:
                frame = await websocket.receive()
                if frame.get("type") == "websocket.disconnect":
                    break
                raw_bytes = frame.get("bytes")
                if raw_bytes is not None:
                    if voice_session is None:
                        continue
                    max_bytes = voice_session["sample_rate"] * 2 * MAX_VOICE_SECONDS
                    if len(voice_session["pcm"]) + len(raw_bytes) > max_bytes:
                        req_id = voice_session["id"]
                        voice_session = None
                        await websocket.send_json(
                            {
                                "type": "voice.result",
                                "id": req_id,
                                "ok": False,
                                "error": f"Recording exceeds {MAX_VOICE_SECONDS}s limit",
                            }
                        )
                    else:
                        voice_session["pcm"].extend(raw_bytes)
                    continue
                raw_text = frame.get("text")
                if not raw_text:
                    continue
                try:
                    msg = json.loads(raw_text)
                except ValueError:
                    continue
                if not isinstance(msg, dict):
                    continue
                kind = msg.get("type")
                if kind == "ping":
                    await websocket.send_json({"type": "pong"})
                elif kind == "device.hello":
                    new_dev = normalize_device_id(msg.get("device_id"))
                    if new_dev:
                        current = hub.by_id.get(session.instance_id) or session
                        device_id = current.bind_device(websocket, new_dev)
                        await websocket.send_json(
                            {"type": "device.ack", "device_id": device_id}
                        )
                        await current.flush_device_inbox(websocket, device_id)
                elif kind == "voice.start":
                    req_id = msg.get("id")
                    target_tab_id = str(msg.get("tab_id") or "").strip()
                    req_dev = normalize_device_id(msg.get("device_id")) or device_id
                    if req_dev and req_dev != device_id:
                        current = hub.by_id.get(session.instance_id) or session
                        device_id = current.bind_device(websocket, req_dev)
                    sr = msg.get("sample_rate", 16000)
                    if not isinstance(sr, int) or isinstance(sr, bool) or not 8000 <= sr <= 48000:
                        sr = 16000
                    voice_session = {
                        "id": req_id,
                        "tab_id": target_tab_id,
                        "device_id": req_dev,
                        "sample_rate": sr,
                        "append_reply_hint": bool(msg.get("append_reply_hint", True)),
                        "pcm": bytearray(),
                    }
                elif kind == "voice.cancel":
                    voice_session = None
                elif kind == "voice.end":
                    vs = voice_session
                    voice_session = None
                    if vs is None:
                        continue
                    pcm = bytes(vs["pcm"])
                    if len(pcm) < MIN_VOICE_PCM_BYTES or len(pcm) % 2 != 0:
                        await websocket.send_json(
                            {
                                "type": "voice.result",
                                "id": vs["id"],
                                "ok": False,
                                "error": "Recording too short",
                            }
                        )
                        continue
                    current = hub.by_id.get(session.instance_id)
                    if current is None:
                        await websocket.send_json(
                            {
                                "type": "voice.result",
                                "id": vs["id"],
                                "ok": False,
                                "error": "Instance is offline",
                            }
                        )
                        continue
                    asr_req = AsrRequest(
                        audio=pcm16_to_wav_b64(pcm, vs["sample_rate"]),
                        format="wav",
                        sample_rate=vs["sample_rate"],
                    )
                    transcript = ""
                    try:
                        asr_res = await transcribe(asr_settings, asr_req)
                        transcript = asr_res.text.strip()
                    except HTTPException as exc:
                        await websocket.send_json(
                            {
                                "type": "voice.result",
                                "id": vs["id"],
                                "ok": False,
                                "error": str(exc.detail),
                            }
                        )
                        continue
                    if not transcript:
                        await websocket.send_json(
                            {
                                "type": "voice.result",
                                "id": vs["id"],
                                "ok": False,
                                "error": "No speech detected",
                            }
                        )
                        continue
                    if vs["tab_id"]:
                        await submit_walkie_text(
                            vs["id"],
                            vs["tab_id"],
                            vs["device_id"],
                            transcript,
                            vs["append_reply_hint"],
                        )
                    else:
                        await websocket.send_json(
                            {
                                "type": "voice.result",
                                "id": vs["id"],
                                "ok": True,
                                "text": transcript,
                                "sent": False,
                            }
                        )
                elif kind == "voice.text":
                    req_id = msg.get("id")
                    target_tab_id = str(msg.get("tab_id") or "").strip()
                    req_dev = normalize_device_id(msg.get("device_id")) or device_id
                    if req_dev and req_dev != device_id:
                        current = hub.by_id.get(session.instance_id) or session
                        device_id = current.bind_device(websocket, req_dev)
                    text = str(msg.get("text") or "").strip()
                    if not text:
                        await websocket.send_json(
                            {
                                "type": "voice.result",
                                "id": req_id,
                                "ok": False,
                                "error": "Empty text",
                            }
                        )
                        continue
                    await submit_walkie_text(
                        req_id,
                        target_tab_id,
                        req_dev,
                        text,
                        bool(msg.get("append_reply_hint", True)),
                    )
                elif kind == "request":
                    req_id = msg.get("id")
                    method = str(msg.get("method", "GET")).upper()
                    path = str(msg.get("path", "/api/v1/tabs"))
                    if not path.startswith("/api/v1/"):
                        path = "/api/v1/" + path.lstrip("/")
                    params = msg.get("params")
                    query = (
                        urlencode(params, doseq=True)
                        if isinstance(params, dict)
                        else str(msg.get("query", ""))
                    )
                    current = hub.by_id.get(session.instance_id)
                    if current is None:
                        await websocket.send_json(
                            {
                                "type": "response",
                                "id": req_id,
                                "status": 503,
                                "body": {"detail": "Instance is offline"},
                            }
                        )
                        continue
                    try:
                        status, payload = await hub.forward(
                            current, method, path, query, msg.get("body")
                        )
                    except HTTPException as exc:
                        status, payload = exc.status_code, {"detail": exc.detail}
                    await websocket.send_json(
                        {
                            "type": "response",
                            "id": req_id,
                            "status": status,
                            "body": payload,
                        }
                    )
        except WebSocketDisconnect:
            pass
        finally:
            hub.revoke_reply_for_ws(websocket)
            current = hub.by_id.get(session.instance_id) or session
            current.subscribers.discard(websocket)
            current.unbind_device(websocket)
            session.subscribers.discard(websocket)
            session.unbind_device(websocket)
            if session.instance_id in hub.waiting_subscribers:
                hub.waiting_subscribers[session.instance_id].discard(websocket)
            if session.instance_id in hub.waiting_ws_devices:
                hub.waiting_ws_devices[session.instance_id].pop(websocket, None)
            with suppress(OSError, RuntimeError, WebSocketDisconnect):
                await current.websocket.send_json(
                    {"type": "subscribers", "count": len(current.subscribers)}
                )

    @app.websocket("/ws/client")
    async def client_ws_by_token(websocket: WebSocket):
        await handle_client_ws(websocket, websocket.query_params.get("instance_id"))

    @app.websocket("/i/{instance_id}/ws")
    async def client_ws_by_instance(websocket: WebSocket, instance_id: str):
        await handle_client_ws(websocket, instance_id)

    async def proxy_http(
        request: Request,
        api_path: str,
        token: str,
        instance_id: str | None,
    ) -> JSONResponse:
        session = hub.resolve(token, instance_id)
        body: Any = None
        raw = await request.body()
        if raw:
            try:
                body = await request.json()
            except ValueError as exc:
                raise HTTPException(400, "Request body must be valid JSON") from exc
        status, payload = await hub.forward(
            session,
            request.method,
            f"/api/v1/{api_path}",
            request.url.query,
            body,
        )
        return JSONResponse(status_code=status, content=payload)

    async def handle_asr(request: Request, token: str, instance_id: str | None):
        # Auth first: the bearer token must belong to an online instance.
        hub.resolve(token, instance_id)
        try:
            body = AsrRequest.model_validate(await request.json())
        except ValueError as exc:
            raise HTTPException(422, f"Invalid ASR request: {exc}") from exc
        result = await transcribe(asr_settings, body)
        return JSONResponse(content=result.model_dump())

    @app.post("/api/v1/asr", tags=["Voice"])
    async def asr_by_token(
        request: Request,
        token: Annotated[str, Depends(get_token)],
        x_instance_id: Annotated[str | None, Header()] = None,
    ):
        """Hold-to-talk voice input: transcribe a short recording to text."""
        return await handle_asr(request, token, x_instance_id)

    @app.post("/i/{instance_id}/api/v1/asr", tags=["Voice"])
    async def asr_by_instance(
        request: Request,
        instance_id: str,
        token: Annotated[str, Depends(get_token)],
    ):
        return await handle_asr(request, token, instance_id)

    async def handle_tts(request: Request, token: str, instance_id: str | None):
        hub.resolve(token, instance_id)
        try:
            body = TtsRequest.model_validate(await request.json())
        except ValueError as exc:
            raise HTTPException(422, f"Invalid TTS request: {exc}") from exc
        result = await synthesize(tts_settings, body)
        return JSONResponse(content=result.model_dump())

    @app.post("/api/v1/tts", tags=["Voice"])
    async def tts_by_token(
        request: Request,
        token: Annotated[str, Depends(get_token)],
        x_instance_id: Annotated[str | None, Header()] = None,
    ):
        """Synthesize short text to 16 kHz mono 16-bit PCM using DashScope Qwen TTS."""
        return await handle_tts(request, token, x_instance_id)

    @app.post("/i/{instance_id}/api/v1/tts", tags=["Voice"])
    async def tts_by_instance(
        request: Request,
        instance_id: str,
        token: Annotated[str, Depends(get_token)],
    ):
        return await handle_tts(request, token, instance_id)

    @app.api_route("/mcp", methods=["GET", "POST", "DELETE", "OPTIONS"], tags=["MCP"])
    async def mcp_endpoint(request: Request) -> Response:
        """Stateless Streamable-HTTP MCP, authenticated by an MCP group key."""
        # The McpOriginGuard already rejected foreign origins and OPTIONS; this
        # is defense in depth plus the CORS echo headers for real requests.
        cors = mcp_cors_headers(
            request.headers.get("origin"),
            request.headers.get("host", ""),
            request.headers.get("x-forwarded-proto") or request.url.scheme,
            settings.mcp_allowed_origins,
        )
        if cors is None:
            return JSONResponse({"error": "Origin is not allowed"}, status_code=403)
        if request.method == "OPTIONS":
            return Response(status_code=204, headers=cors)
        auth_error = JSONResponse(
            {"error": "Invalid or missing MCP group key"},
            status_code=401,
            headers={**cors, "WWW-Authenticate": 'Bearer realm="otty-mcp"'},
        )
        key = _extract_bearer(request.headers.get("authorization"))
        if not re.fullmatch(r"\S{16,512}", key):
            return auth_error
        group = registry.group(digest(key))
        if group is None:
            return auth_error
        if request.method != "POST":
            return JSONResponse(
                {"error": "Stateless MCP supports POST only"},
                status_code=405,
                headers={**cors, "Allow": "POST, OPTIONS"},
            )
        status, payload = await serve_mcp(
            GroupRouter(hub, group),
            {"client_hash": digest(key), "permissions": group["permissions"]},
            registry,
            method=request.method,
            body=await request.body(),
            protocol_version=request.headers.get("mcp-protocol-version"),
        )
        headers = {**cors, "Cache-Control": "no-store"}
        if payload is None:
            return Response(status_code=status, headers=headers)
        return JSONResponse(payload, status_code=status, headers=headers)

    @app.api_route(
        "/api/v1/{api_path:path}",
        methods=FORWARDED_METHODS,
        tags=["Forwarded API"],
    )
    async def forward_by_token(
        request: Request,
        api_path: str,
        token: Annotated[str, Depends(get_token)],
        x_instance_id: Annotated[str | None, Header()] = None,
    ):
        return await proxy_http(request, api_path, token, x_instance_id)

    @app.api_route(
        "/i/{instance_id}/api/v1/{api_path:path}",
        methods=FORWARDED_METHODS,
        tags=["Forwarded API"],
    )
    async def forward_by_instance(
        request: Request,
        instance_id: str,
        api_path: str,
        token: Annotated[str, Depends(get_token)],
    ):
        return await proxy_http(request, api_path, token, instance_id)

    # Also serve the full application under /otty so reverse proxies that
    # strip the prefix (Express `app.use('/otty', proxy)` + cpolar tunnels)
    # still reach every endpoint, and direct access keeps working at both / and /otty.
    app.router.routes.append(Mount("/otty", app=app.router, name="gateway_subpath"))

    return app
