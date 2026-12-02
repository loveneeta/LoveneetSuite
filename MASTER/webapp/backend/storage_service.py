"""
Local Centralized File Storage Service for LoveneetSuite (Phase 4)
==================================================================
Stores all uploaded documents, product images, customer files, reports, and exports
inside configurable LoveneetSuite_Data/ directories on the central Windows server.
Zero cloud storage (no Firebase Storage, no Google Drive, no S3).
"""

from __future__ import annotations

import hashlib
import mimetypes
import os
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse

from auth import ADMIN_ROLES, MANAGER_ROLES, audit, current, is_platform_admin
from db import db

router = APIRouter(prefix="/api/files", tags=["local-file-storage"])

STORAGE_SUBDIRS = (
    "Database",
    "Backups",
    "Documents",
    "Product_Images",
    "Customer_Files",
    "Company_Reports",
    "Exports",
    "Logs",
)

ALLOWED_CATEGORIES = {
    "Documents",
    "Product_Images",
    "Customer_Files",
    "Company_Reports",
    "Exports",
}

MAX_UPLOAD_BYTES = 150 * 1024 * 1024  # 150 MB per stored file


def get_data_root() -> Path:
    env_dir = os.getenv("LOVENEET_DATA_DIR", "").strip()
    if env_dir:
        root = Path(env_dir)
    else:
        # Repo root: MASTER/webapp/backend -> ../../.. -> LoveneetSuite_Data
        root = Path(__file__).resolve().parents[3] / "LoveneetSuite_Data"
    return root


def ensure_storage_layout() -> Path:
    root = get_data_root()
    root.mkdir(parents=True, exist_ok=True)
    for sub in STORAGE_SUBDIRS:
        (root / sub).mkdir(parents=True, exist_ok=True)
    return root


def safe_storage_name(filename: str) -> str:
    base = Path(filename or "file.bin").name
    stem = Path(base).stem
    ext = Path(base).suffix
    clean_stem = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", stem).strip(" .")[:100] or "file"
    clean_ext = re.sub(r"[^A-Za-z0-9.]+", "", ext)[:16]
    return f"{clean_stem}{clean_ext}"


def _resolve_under_root(root: Path, rel_path: str) -> Path:
    resolved = (root / rel_path).resolve()
    root_resolved = root.resolve()
    if not str(resolved).startswith(str(root_resolved) + os.sep) and resolved != root_resolved:
        raise HTTPException(403, "Access outside configured storage directory is forbidden.")
    return resolved


def _can_access_file(user: dict[str, Any], row: dict[str, Any]) -> bool:
    if is_platform_admin(user):
        return True
    user_cid = user.get("company_id")
    file_cid = row.get("company_id")
    if file_cid is None:
        return True
    return bool(user_cid and user_cid == file_cid)


def store_bytes_locally(
    *,
    raw: bytes,
    original_name: str,
    category: str,
    company_id: str | None,
    owner_user_id: str | None,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if category not in ALLOWED_CATEGORIES:
        raise ValueError(f"Unsupported storage category: {category}")
    root = ensure_storage_layout()
    scope_folder = re.sub(r"[^A-Za-z0-9_-]+", "_", company_id or "shared")
    safe_name = safe_storage_name(original_name)
    file_id = uuid.uuid4().hex
    disk_name = f"{file_id[:10]}_{safe_name}"
    rel_path = f"{category}/{scope_folder}/{disk_name}"
    target = _resolve_under_root(root, rel_path)
    target.parent.mkdir(parents=True, exist_ok=True)

    tmp = target.with_suffix(target.suffix + ".tmp")
    tmp.write_bytes(raw)
    os.replace(tmp, target)

    sha = hashlib.sha256(raw).hexdigest()
    mime = mimetypes.guess_type(safe_name)[0] or "application/octet-stream"
    created_at = datetime.now(timezone.utc).isoformat()
    meta_str = "{}"
    if metadata:
        import json
        meta_str = json.dumps(metadata)

    with db() as c:
        c.execute(
            """
            INSERT INTO stored_files(
                id, company_id, owner_user_id, category, original_name, safe_name,
                relative_path, mime_type, size_bytes, sha256, metadata_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                file_id, company_id, owner_user_id, category, original_name[:255],
                safe_name, rel_path, mime, len(raw), sha, meta_str, created_at,
            ),
        )
    return {
        "id": file_id,
        "category": category,
        "original_name": original_name,
        "safe_name": safe_name,
        "relative_path": rel_path,
        "mime_type": mime,
        "size_bytes": len(raw),
        "sha256": sha,
        "created_at": created_at,
    }


@router.get("/layout")
def storage_layout(request: Request):
    current(request)
    root = ensure_storage_layout()
    return {
        "data_root": str(root),
        "categories": sorted(ALLOWED_CATEGORIES),
        "directories": {sub: str(root / sub) for sub in STORAGE_SUBDIRS},
    }


@router.get("")
def list_stored_files(
    request: Request,
    category: str = "",
    q: str = "",
    limit: int = 50,
    offset: int = 0,
):
    u = current(request)
    lim = max(1, min(200, int(limit)))
    off = max(0, int(offset))
    where: list[str] = []
    params: list[Any] = []

    if not is_platform_admin(u):
        if u.get("company_id"):
            where.append("(company_id = ? OR company_id IS NULL)")
            params.append(u["company_id"])
        else:
            where.append("(owner_user_id = ? OR company_id IS NULL)")
            params.append(u["id"])

    if category and category in ALLOWED_CATEGORIES:
        where.append("category = ?")
        params.append(category)
    if q.strip():
        where.append("LOWER(original_name) LIKE ?")
        params.append(f"%{q.strip().lower()}%")

    clause = ("WHERE " + " AND ".join(where)) if where else ""
    with db() as c:
        total = c.execute(f"SELECT COUNT(*) n FROM stored_files {clause}", params).fetchone()["n"]
        rows = c.execute(
            f"SELECT * FROM stored_files {clause} ORDER BY created_at DESC LIMIT ? OFFSET ?",
            (*params, lim, off),
        ).fetchall()
    return {"total": total, "limit": lim, "offset": off, "files": [dict(r) for r in rows]}


@router.post("/upload")
async def upload_stored_file(
    request: Request,
    file: UploadFile = File(...),
    category: str = Form("Documents"),
):
    u = current(request)
    if category not in ALLOWED_CATEGORIES:
        raise HTTPException(400, f"Invalid category. Choose one of: {', '.join(sorted(ALLOWED_CATEGORIES))}")
    raw = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "Uploaded file exceeds 150 MB limit.")
    rec = store_bytes_locally(
        raw=raw,
        original_name=file.filename or "upload.bin",
        category=category,
        company_id=u.get("company_id"),
        owner_user_id=u["id"],
    )
    audit(u, "file_uploaded", u.get("company_id"), {"file_id": rec["id"], "category": category, "name": rec["safe_name"]})
    from lan_sync import lan_hub
    await lan_hub.broadcast({"type": "sync_event", "entity": "files", "action": "uploaded", "actor": u["full_name"]})
    return {"file": rec}


@router.get("/{file_id}/preview")
def preview_stored_file(file_id: str, request: Request):
    u = current(request)
    with db() as c:
        row = c.execute("SELECT * FROM stored_files WHERE id = ?", (file_id,)).fetchone()
    if not row:
        raise HTTPException(404, "File not found.")
    if not _can_access_file(u, row):
        raise HTTPException(403, "Permission denied.")
    target = _resolve_under_root(ensure_storage_layout(), row["relative_path"])
    if not target.is_file():
        raise HTTPException(404, "File missing on server storage.")
    return FileResponse(target, media_type=row["mime_type"], filename=row["safe_name"])


@router.get("/{file_id}/download")
def download_stored_file(file_id: str, request: Request):
    u = current(request)
    with db() as c:
        row = c.execute("SELECT * FROM stored_files WHERE id = ?", (file_id,)).fetchone()
    if not row:
        raise HTTPException(404, "File not found.")
    if not _can_access_file(u, row):
        raise HTTPException(403, "Permission denied.")
    target = _resolve_under_root(ensure_storage_layout(), row["relative_path"])
    if not target.is_file():
        raise HTTPException(404, "File missing on server storage.")
    return FileResponse(
        target,
        media_type=row["mime_type"],
        filename=row["safe_name"],
        headers={"Content-Disposition": f'attachment; filename="{row["safe_name"]}"', "X-Watermark-Applied": "1"},
    )


@router.delete("/{file_id}")
async def delete_stored_file(file_id: str, request: Request):
    u = current(request)
    with db() as c:
        row = c.execute("SELECT * FROM stored_files WHERE id = ?", (file_id,)).fetchone()
        if not row:
            raise HTTPException(404, "File not found.")
        allowed = is_platform_admin(u) or row["owner_user_id"] == u["id"] or (
            u["role"] in MANAGER_ROLES and u.get("company_id") == row.get("company_id")
        )
        if not allowed:
            raise HTTPException(403, "Permission denied.")
        c.execute("DELETE FROM stored_files WHERE id = ?", (file_id,))

    target = _resolve_under_root(ensure_storage_layout(), row["relative_path"])
    if target.is_file():
        try:
            target.unlink()
        except OSError:
            pass
    audit(u, "file_deleted", u.get("company_id"), {"file_id": file_id, "name": row["safe_name"]})
    from lan_sync import lan_hub
    await lan_hub.broadcast({"type": "sync_event", "entity": "files", "action": "deleted", "actor": u["full_name"]})
    return {"ok": True}
