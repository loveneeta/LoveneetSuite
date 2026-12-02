"""
Automatic Backup, Verification & Recovery Service for LoveneetSuite (Phase 7)
=============================================================================
- Scheduled daily automated PostgreSQL (pg_dump) or SQLite backups.
- Writes atomically to .tmp and verifies with pg_restore --list before committing.
- Never overwrites the last valid backup if a backup fails.
- Supports secondary backup directory (external drive or LAN share).
- Admin-only restore with mandatory pre-restore safety snapshot.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import sqlite3
import subprocess
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from auth import audit, current, roles
from db import db, get_database_url, get_db_backend, get_sqlite_path
from storage_service import ensure_storage_layout

router = APIRouter(prefix="/api/admin/backups", tags=["backups-recovery"])

_SCHEDULER_STARTED = False
_SCHEDULER_LOCK = threading.Lock()
_STOP_EVENT = threading.Event()
_BACKUP_LOCK = threading.Lock()


def get_backup_dir() -> Path:
    custom = os.getenv("LOVENEET_BACKUP_DIR", "").strip()
    if custom:
        p = Path(custom)
        p.mkdir(parents=True, exist_ok=True)
        return p
    return ensure_storage_layout() / "Backups"


def get_secondary_backup_dir() -> Path | None:
    sec = os.getenv("LOVENEET_BACKUP_SECONDARY_DIR", "").strip()
    if not sec:
        return None
    p = Path(sec)
    try:
        p.mkdir(parents=True, exist_ok=True)
        return p
    except Exception:
        return None


def get_pg_bin_dir() -> Path:
    env_bin = os.getenv("LOVENEET_PG_BIN", "").strip()
    if env_bin:
        return Path(env_bin)
    return Path(r"C:\Program Files\PostgreSQL\18\bin")


def _sha256_file(path_obj: Path) -> str:
    h = hashlib.sha256()
    with path_obj.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def verify_backup_file(backup_path: Path) -> tuple[bool, str]:
    if not backup_path.is_file() or backup_path.stat().st_size <= 0:
        return False, "Backup file does not exist or is empty."
    if backup_path.suffix == ".dump":
        pg_restore = get_pg_bin_dir() / "pg_restore.exe"
        if not pg_restore.exists():
            pg_restore = Path(shutil.which("pg_restore") or "pg_restore")
        res = subprocess.run(
            [str(pg_restore), "--list", str(backup_path)],
            capture_output=True,
            text=True,
            timeout=60,
        )
        if res.returncode != 0 or not res.stdout.strip():
            return False, f"pg_restore verification failed: {res.stderr.strip()}"
        return True, "Verified PostgreSQL custom dump archive."
    if backup_path.suffix in {".db", ".sqlite"}:
        try:
            conn = sqlite3.connect(backup_path)
            chk = conn.execute("PRAGMA integrity_check").fetchone()
            conn.close()
            if chk and chk[0] == "ok":
                return True, "Verified SQLite integrity_check=ok."
            return False, f"SQLite integrity check failed: {chk}"
        except Exception as exc:
            return False, str(exc)
    return False, "Unsupported backup extension."


def create_backup(trigger_type: str = "manual", actor_user_id: str | None = None, notes: str = "") -> dict[str, Any]:
    with _BACKUP_LOCK:
        bdir = get_backup_dir()
        backend = get_db_backend()
        ts = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
        bid = uuid.uuid4().hex
        ext = ".dump" if backend == "postgres" else ".db"
        fname = f"loveneetsuite_backup_{ts}_{bid[:6]}{ext}"
        tmp_path = bdir / f".tmp_{fname}"
        final_path = bdir / fname

        try:
            if backend == "postgres":
                pg_dump = get_pg_bin_dir() / "pg_dump.exe"
                if not pg_dump.exists():
                    pg_dump = Path(shutil.which("pg_dump") or "pg_dump")
                res = subprocess.run(
                    [
                        str(pg_dump),
                        "--dbname", get_database_url(),
                        "--format=custom",
                        "--no-owner",
                        "--no-privileges",
                        "--file", str(tmp_path),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=300,
                )
                if res.returncode != 0:
                    raise RuntimeError(res.stderr.strip() or "pg_dump failed")
            else:
                src = sqlite3.connect(get_sqlite_path())
                dst = sqlite3.connect(tmp_path)
                try:
                    src.backup(dst)
                finally:
                    dst.close()
                    src.close()

            verified, verify_note = verify_backup_file(tmp_path)
            if not verified:
                raise RuntimeError(verify_note)

            sha = _sha256_file(tmp_path)
            size_bytes = tmp_path.stat().st_size
            os.replace(tmp_path, final_path)

            sec_dir = get_secondary_backup_dir()
            if sec_dir:
                try:
                    sec_tmp = sec_dir / f".tmp_{fname}"
                    shutil.copy2(final_path, sec_tmp)
                    os.replace(sec_tmp, sec_dir / fname)
                except Exception:
                    pass

            rec = {
                "id": bid,
                "filename": fname,
                "backup_path": str(final_path),
                "size_bytes": size_bytes,
                "sha256": sha,
                "verified": 1,
                "status": "completed",
                "trigger_type": trigger_type,
                "created_by": actor_user_id,
                "notes": notes or verify_note,
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
            with db() as c:
                c.execute(
                    """
                    INSERT INTO backup_history(id, filename, backup_path, size_bytes, sha256, verified, status, trigger_type, created_by, notes, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        rec["id"], rec["filename"], rec["backup_path"], rec["size_bytes"],
                        rec["sha256"], rec["verified"], rec["status"], rec["trigger_type"],
                        rec["created_by"], rec["notes"], rec["created_at"],
                    ),
                )

            _prune_old_backups(bdir)
            return rec
        except Exception as exc:
            tmp_path.unlink(missing_ok=True)
            with db() as c:
                c.execute(
                    """
                    INSERT INTO backup_history(id, filename, backup_path, size_bytes, sha256, verified, status, trigger_type, created_by, notes, created_at)
                    VALUES (?, ?, ?, 0, '', 0, 'failed', ?, ?, ?, ?)
                    """,
                    (bid, fname, "", trigger_type, actor_user_id, str(exc)[:400], datetime.now(timezone.utc).isoformat()),
                )
            raise


def _prune_old_backups(bdir: Path) -> None:
    retention_days = max(1, int(os.getenv("BACKUP_RETENTION_DAYS", "30") or "30"))
    cutoff = time.time() - (retention_days * 86400)
    files = sorted(
        [p for p in bdir.iterdir() if p.is_file() and p.suffix in {".dump", ".db"} and p.name.startswith("loveneetsuite_backup_")],
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    # Always retain at least the 5 newest verified backups regardless of age
    for p in files[5:]:
        if p.stat().st_mtime < cutoff:
            try:
                p.unlink()
            except OSError:
                pass


def restore_backup(backup_id: str | None = None, backup_file_path: str | None = None, actor_user_id: str | None = None) -> dict[str, Any]:
    target: Path | None = None
    expected_sha = ""
    if backup_id:
        with db() as c:
            row = c.execute("SELECT * FROM backup_history WHERE id = ?", (backup_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Backup record not found.")
        target = Path(row["backup_path"])
        expected_sha = row.get("sha256") or ""
    elif backup_file_path:
        bdir = get_backup_dir().resolve()
        cand = Path(backup_file_path).resolve()
        if not str(cand).startswith(str(bdir)):
            raise HTTPException(403, "Restore path must reside inside configured Backups directory.")
        target = cand

    if not target or not target.is_file():
        raise HTTPException(404, "Backup file not found on disk.")

    verified, note = verify_backup_file(target)
    if not verified:
        raise HTTPException(400, f"Cannot restore corrupt backup: {note}")
    if expected_sha and _sha256_file(target) != expected_sha:
        raise HTTPException(400, "Backup SHA-256 verification failed. Restore aborted.")

    # Always capture safety snapshot before overwriting database
    safety = create_backup(trigger_type="pre_restore", actor_user_id=actor_user_id, notes=f"Pre-restore snapshot before {target.name}")

    backend = get_db_backend()
    if backend == "postgres":
        pg_restore = get_pg_bin_dir() / "pg_restore.exe"
        if not pg_restore.exists():
            pg_restore = Path(shutil.which("pg_restore") or "pg_restore")
        # Close idle pooled connections before restoring tables
        from db import _PG_POOL
        _PG_POOL.close_all()
        res = subprocess.run(
            [
                str(pg_restore),
                "--dbname", get_database_url(),
                "--clean",
                "--if-exists",
                "--no-owner",
                "--no-privileges",
                str(target),
            ],
            capture_output=True,
            text=True,
            timeout=300,
        )
        if res.returncode != 0:
            raise RuntimeError(res.stderr.strip() or "pg_restore failed")
    else:
        dst = sqlite3.connect(get_sqlite_path())
        src = sqlite3.connect(target)
        try:
            src.backup(dst)
        finally:
            src.close()
            dst.close()

    return {"restored_from": str(target), "safety_snapshot": safety["filename"], "verified": True}


def get_latest_backup_summary() -> dict[str, Any] | None:
    try:
        with db() as c:
            row = c.execute(
                "SELECT id, filename, size_bytes, verified, status, trigger_type, created_at FROM backup_history WHERE status = 'completed' ORDER BY created_at DESC LIMIT 1"
            ).fetchone()
        return dict(row) if row else None
    except Exception:
        return None


def start_daily_backup_scheduler() -> None:
    global _SCHEDULER_STARTED
    with _SCHEDULER_LOCK:
        if _SCHEDULER_STARTED:
            return
        _SCHEDULER_STARTED = True

    def _loop():
        last_run_day = ""
        while not _STOP_EVENT.is_set():
            try:
                hour = int(os.getenv("BACKUP_SCHEDULE_HOUR", "23") or "23")
                minute = int(os.getenv("BACKUP_SCHEDULE_MINUTE", "30") or "30")
                now_local = datetime.now()
                day_key = now_local.strftime("%Y-%m-%d")
                if (now_local.hour > hour or (now_local.hour == hour and now_local.minute >= minute)) and last_run_day != day_key:
                    last_run_day = day_key
                    create_backup(trigger_type="scheduled", notes="Scheduled daily automatic backup")
            except Exception:
                pass
            _STOP_EVENT.wait(60)

    t = threading.Thread(target=_loop, name="LoveneetDailyBackup", daemon=True)
    t.start()


def stop_daily_backup_scheduler() -> None:
    _STOP_EVENT.set()


class BackupConfigUpdate(BaseModel):
    backup_dir: str = ""
    secondary_dir: str = ""
    retention_days: int = 30


class RestoreRequest(BaseModel):
    backup_id: str | None = None
    backup_filename: str | None = None


@router.get("")
def list_backups(request: Request):
    u = current(request)
    roles(u, "super_admin")
    bdir = get_backup_dir()
    sec = get_secondary_backup_dir()
    with db() as c:
        rows = c.execute("SELECT * FROM backup_history ORDER BY created_at DESC LIMIT 100").fetchall()
    return {
        "backup_dir": str(bdir),
        "secondary_dir": str(sec) if sec else "",
        "free_gb": round(shutil.disk_usage(bdir).free / (1024 ** 3), 2),
        "backups": [dict(r) for r in rows],
    }


@router.post("/run")
def run_manual_backup(request: Request):
    u = current(request)
    roles(u, "super_admin")
    rec = create_backup(trigger_type="manual", actor_user_id=u["id"], notes="Manual administrator backup")
    audit(u, "backup_created", None, {"backup_id": rec["id"], "filename": rec["filename"]})
    return {"backup": rec}


@router.post("/restore")
def restore_from_backup(x: RestoreRequest, request: Request):
    u = current(request)
    roles(u, "super_admin")
    fpath = str(get_backup_dir() / x.backup_filename) if x.backup_filename else None
    out = restore_backup(backup_id=x.backup_id, backup_file_path=fpath, actor_user_id=u["id"])
    audit(u, "backup_restored", None, out)
    return {"ok": True, **out}
