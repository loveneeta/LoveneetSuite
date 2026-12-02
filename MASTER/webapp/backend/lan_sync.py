"""
LAN Real-Time Synchronization Hub, Idempotency & Health Module (Phase 6)
========================================================================
Provides:
- Authenticated LAN WebSocket hub (/ws/lan-sync) broadcasting state updates
  to all connected office browsers.
- Idempotency key storage & replay to protect against duplicate submissions
  during LAN drops/retries.
- /api/health endpoint reporting database connectivity, local LAN IP,
  storage directories, backup state, and connected LAN client count.
"""

from __future__ import annotations

import asyncio
import json
import os
import socket
import time
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from auth import COOKIE, user_token
from backup_service import get_backup_dir, get_latest_backup_summary
from db import check_db_health, db
from storage_service import get_data_root

router = APIRouter(tags=["lan-sync-health"])


def detect_lan_ip() -> str:
    env_ip = os.getenv("LOVENEET_LAN_IP", "").strip()
    if env_ip:
        return env_ip
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        # Connects UDP socket to RFC1918 peer without requiring internet packet delivery
        s.connect(("192.168.255.254", 1))
        ip = s.getsockname()[0]
        if ip and not ip.startswith("127."):
            return ip
    except Exception:
        pass
    finally:
        s.close()
    try:
        hostname = socket.gethostname()
        for addr in socket.gethostbyname_ex(hostname)[2]:
            if not addr.startswith("127.") and ":" not in addr:
                return addr
    except Exception:
        pass
    return "127.0.0.1"


class LanSyncHub:
    def __init__(self) -> None:
        self._connections: set[WebSocket] = set()
        self._lock = asyncio.Lock()

    @property
    def client_count(self) -> int:
        return len(self._connections)

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        async with self._lock:
            self._connections.add(ws)

    async def disconnect(self, ws: WebSocket) -> None:
        async with self._lock:
            self._connections.discard(ws)

    async def broadcast(self, event: dict[str, Any]) -> None:
        payload = json.dumps({**event, "ts": datetime.now(timezone.utc).isoformat()})
        dead: list[WebSocket] = []
        async with self._lock:
            targets = list(self._connections)
        for ws in targets:
            try:
                await ws.send_text(payload)
            except Exception:
                dead.append(ws)
        if dead:
            async with self._lock:
                for ws in dead:
                    self._connections.discard(ws)


lan_hub = LanSyncHub()


def check_idempotency(key: str | None, method: str, path_str: str, user_id: str | None) -> tuple[int, dict[str, Any]] | None:
    if not key:
        return None
    with db() as c:
        row = c.execute(
            "SELECT status_code, response_json, expires_at FROM idempotency_keys WHERE key = ? AND method = ? AND path = ?",
            (key[:128], method, path_str),
        ).fetchone()
    if not row or float(row["expires_at"]) < time.time():
        return None
    try:
        return int(row["status_code"]), json.loads(row["response_json"] or "{}")
    except Exception:
        return None


def save_idempotency(key: str | None, method: str, path_str: str, user_id: str | None, status_code: int, payload: dict[str, Any]) -> None:
    if not key:
        return
    now_ts = time.time()
    with db() as c:
        if c.is_pg:
            c.execute(
                """
                INSERT INTO idempotency_keys(key, method, path, user_id, status_code, response_json, created_at, expires_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (key) DO NOTHING
                """,
                (key[:128], method, path_str, user_id, status_code, json.dumps(payload), now_ts, now_ts + 86400),
            )
        else:
            c.execute(
                """
                INSERT OR IGNORE INTO idempotency_keys(key, method, path, user_id, status_code, response_json, created_at, expires_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (key[:128], method, path_str, user_id, status_code, json.dumps(payload), now_ts, now_ts + 86400),
            )


@router.get("/api/health")
def health_check():
    db_status = check_db_health()
    lan_ip = detect_lan_ip()
    port = int(os.getenv("LOVENEET_PORT", "3000") or "3000")
    return {
        "ok": db_status["connected"],
        "status": "ONLINE" if db_status["connected"] else "DATABASE_UNAVAILABLE",
        "service": "loveneetsuite-central-server",
        "offline_mode": True,
        "database_connected": db_status["connected"],
        "database_backend": db_status["backend"],
        "db_latency_ms": db_status["latency_ms"],
        "database_error": db_status["error"],
        "server_ip": lan_ip,
        "port": port,
        "lan_url": f"http://{lan_ip}:{port}",
        "data_dir": str(get_data_root()),
        "backup_dir": str(get_backup_dir()),
        "last_backup": get_latest_backup_summary(),
        "active_ws_clients": lan_hub.client_count,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


@router.websocket("/ws/lan-sync")
async def lan_sync_websocket(websocket: WebSocket):
    raw_tok = websocket.cookies.get(COOKIE, "")
    user = user_token(raw_tok)
    if not user:
        await websocket.close(code=4401)
        return
    await lan_hub.connect(websocket)
    try:
        await websocket.send_text(
            json.dumps({
                "type": "connected",
                "user": user["full_name"],
                "clients": lan_hub.client_count,
                "ts": datetime.now(timezone.utc).isoformat(),
            })
        )
        while True:
            msg = await websocket.receive_text()
            if msg == "ping":
                await websocket.send_text(json.dumps({"type": "pong", "ts": datetime.now(timezone.utc).isoformat()}))
    except WebSocketDisconnect:
        pass
    finally:
        await lan_hub.disconnect(websocket)
