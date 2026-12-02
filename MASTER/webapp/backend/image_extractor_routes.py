"""
FastAPI Router for Image Extractor Pro — LoveneetSuite
======================================================
Provides authenticated endpoints for:
  - Inspecting uploaded or local/UNC Office files (.xlsx, .xlsm, .xltx, .xltm, .xls, .pptx, .pptm, .ppt)
  - Background worker job execution with real-time progress polling & cancellation
  - Thumbnail & full-resolution original image streaming (low memory footprint)
  - Saving extracted original images to local/UNC destination folders or downloadable ZIPs
  - Exporting extraction reports (XLSX & CSV)
  - Persisting user/company extraction history in SQLite
"""

from __future__ import annotations

import atexit
import concurrent.futures
import json
import os
import re
import sqlite3
import subprocess
import sys
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse

from auth import current as auth_current, db as auth_db, is_platform_admin
from image_extractor_engine import (
    DEFAULT_FILENAME_TEMPLATE,
    ExtractionJobState,
    ExtractionSession,
    SUPPORTED_INPUT_EXTS,
    build_report_csv,
    build_report_xlsx,
    execute_session_extraction,
    inspect_office_file,
)


def _get_actor(request: Request) -> dict[str, Any]:
    """Enforce authenticated user identity."""
    return auth_current(request)

router = APIRouter(prefix="/api/image-extractor", tags=["image-extractor"])

_EXECUTOR = concurrent.futures.ThreadPoolExecutor(max_workers=2, thread_name_prefix="imgext")
_SESSIONS: dict[str, dict[str, Any]] = {}  # session_id -> {"session": ExtractionSession, "user_id": str, "company_id": str|None}
_JOBS: dict[str, dict[str, Any]] = {}  # job_id -> {"job": ExtractionJobState, "user_id": str}
_STATE_LOCK = threading.Lock()


def _cleanup_all_sessions():
    with _STATE_LOCK:
        for entry in _SESSIONS.values():
            try:
                entry["session"].cleanup()
            except Exception:
                pass
        _SESSIONS.clear()


atexit.register(_cleanup_all_sessions)


def _safe_filename(name: str) -> str:
    return re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", Path(name).name).strip(" .") or "document.xlsx"


def _ensure_history_table():
    with auth_db() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS image_extraction_history (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                company_id TEXT,
                owner_user_id TEXT,
                source_files_json TEXT NOT NULL,
                destination_folder TEXT NOT NULL DEFAULT '',
                total_files INTEGER NOT NULL DEFAULT 0,
                total_detected INTEGER NOT NULL DEFAULT 0,
                total_extracted INTEGER NOT NULL DEFAULT 0,
                duplicates_skipped INTEGER NOT NULL DEFAULT 0,
                errors_count INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            )
            """
        )


def _record_history(
    user: Any,
    source_files: list[str],
    destination_folder: str,
    total_files: int,
    total_detected: int,
    total_extracted: int,
    duplicates_skipped: int,
    errors_count: int,
    status: str,
    report_rows: list[dict[str, Any]],
    session_id: str = "",
):
    try:
        _ensure_history_table()
        hist_id = uuid.uuid4().hex
        with auth_db() as conn:
            conn.execute(
                """
                INSERT INTO image_extraction_history (
                    id, session_id, company_id, owner_user_id, source_files_json, destination_folder,
                    total_files, total_detected, total_extracted, duplicates_skipped,
                    errors_count, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    hist_id,
                    session_id or hist_id,
                    user.get("company_id"),
                    user["id"],
                    json.dumps(source_files),
                    destination_folder,
                    total_files,
                    total_detected,
                    total_extracted,
                    duplicates_skipped,
                    errors_count,
                    datetime.now(timezone.utc).isoformat(),
                ),
            )
    except Exception:
        pass


def _is_cloud_serverless() -> bool:
    return bool(os.getenv("VERCEL") or os.getenv("DISABLE_LOCAL_FS_ACCESS") == "true")


def _validate_local_fs_allowed(request: Request):
    """Ensure local filesystem operations are restricted to loopback local desktop requests (never cloud)."""
    u = _get_actor(request)
    if _is_cloud_serverless():
        raise HTTPException(
            400,
            "Direct server disk paths are disabled in cloud deployment. Use drag-and-drop upload or the Desktop app.",
        )
    client_host = request.client.host if request.client else ""
    if client_host not in ("127.0.0.1", "::1", "localhost", "testclient", ""):
        raise HTTPException(
            403,
            "Direct server disk paths are only permitted from localhost desktop sessions.",
        )
    return u


def _get_owned_session(session_id: str, user: Any) -> ExtractionSession:
    with _STATE_LOCK:
        entry = _SESSIONS.get(session_id)
    if not entry:
        raise HTTPException(404, "Extraction session not found or expired.")
    if user["role"] != "super_admin" and entry["user_id"] != user["id"]:
        raise HTTPException(403, "You do not have permission to access this extraction session.")
    return entry["session"]


def _get_owned_job(job_id: str, user: Any) -> ExtractionJobState:
    with _STATE_LOCK:
        entry = _JOBS.get(job_id)
    if not entry:
        raise HTTPException(404, "Job not found.")
    if user["role"] != "super_admin" and entry["user_id"] != user["id"]:
        raise HTTPException(403, "You do not have permission to access this job.")
    return entry["job"]


def _run_inspect_worker(
    job: ExtractionJobState,
    session: ExtractionSession,
    file_entries: list[tuple[Path, str]],
):
    job.status = "running"
    job.total_files = len(file_entries)
    try:
        for idx, (fpath, display_name) in enumerate(file_entries, start=1):
            if job.cancel_event.is_set():
                job.status = "cancelled"
                job.message = "Inspection cancelled by user."
                job.finished_at = datetime.now(timezone.utc).isoformat()
                return

            job.current_file = display_name
            job.percent = int(((idx - 1) / max(1, len(file_entries))) * 100)

            errs = inspect_office_file(fpath, display_name, session, job.cancel_event)
            for er in errs:
                job.errors.append(er)
            job.errors_count = len(job.errors)
            job.files_processed = idx
            job.total_detected = len(session.images)
            job.percent = int((idx / max(1, len(file_entries))) * 100)

        if job.cancel_event.is_set():
            job.status = "cancelled"
            job.message = "Inspection cancelled by user."
        else:
            job.status = "completed"
            job.percent = 100
            job.message = f"Detected {len(session.images)} image(s) across {len(file_entries)} file(s)."
    except Exception as exc:
        job.status = "error"
        job.errors.append({"file": job.current_file or "batch", "error": str(exc)})
        job.errors_count = len(job.errors)
        job.message = str(exc)
    finally:
        job.finished_at = datetime.now(timezone.utc).isoformat()


def _run_extract_worker(
    job: ExtractionJobState,
    session: ExtractionSession,
    dest_folder: Path | None,
    settings: dict[str, Any],
    user_snapshot: dict[str, Any],
):
    job.status = "running"
    job.total_files = len({img.source_file for img in session.images})
    job.total_detected = len(session.images)
    try:
        result = execute_session_extraction(
            session,
            dest_folder=dest_folder,
            settings=settings,
            job=job,
        )
        if job.cancel_event.is_set():
            job.status = "cancelled"
            job.message = "Extraction cancelled by user."
        else:
            job.status = "completed"
            job.files_processed = job.total_files
            job.percent = 100
            job.message = (
                f"Extracted {result['extracted']} image(s). "
                f"Skipped {result['skipped']} ({result['duplicates_skipped']} duplicate(s))."
            )
            _record_history(
                user_snapshot,
                sorted({img.source_file for img in session.images}),
                str(dest_folder) if dest_folder else "ZIP Download",
                job.total_files,
                job.total_detected,
                result["extracted"],
                result["duplicates_skipped"],
                result["errors"],
                "completed",
                result["report_rows"],
            )
    except Exception as exc:
        job.status = "error"
        job.errors.append({"file": job.current_file or "extract", "error": str(exc)})
        job.errors_count = len(job.errors)
        job.message = str(exc)
    finally:
        job.finished_at = datetime.now(timezone.utc).isoformat()


@router.post("/sessions/inspect-upload")
async def inspect_uploaded_files(
    request: Request,
    files: list[UploadFile] = File(...),
):
    """Upload single or multiple Excel/PowerPoint files and start background inspection."""
    u = _get_actor(request)
    if not files:
        raise HTTPException(400, "Select at least one Excel or PowerPoint file.")

    session = ExtractionSession()
    saved_entries: list[tuple[Path, str]] = []
    skipped_unsupported: list[dict[str, str]] = []

    for up in files:
        orig_name = _safe_filename(up.filename or "document")
        ext = Path(orig_name).suffix.lower()
        if ext not in SUPPORTED_INPUT_EXTS:
            skipped_unsupported.append({"file": orig_name, "error": f"Unsupported extension '{ext}'"})
            continue
        dest = session.inputs_dir / f"{len(saved_entries):03d}_{orig_name}"
        content = await up.read()
        dest.write_bytes(content)
        saved_entries.append((dest, orig_name))

    if not saved_entries:
        session.cleanup()
        raise HTTPException(
            400,
            "No supported Excel (.xlsx/.xlsm/.xltx/.xltm/.xls) or PowerPoint (.pptx/.pptm/.ppt) files were uploaded.",
        )

    job = ExtractionJobState(
        job_id=uuid.uuid4().hex[:16],
        session_id=session.session_id,
        kind="inspect",
        total_files=len(saved_entries),
        errors=skipped_unsupported,
        errors_count=len(skipped_unsupported),
        message="Starting inspection...",
    )
    with _STATE_LOCK:
        _SESSIONS[session.session_id] = {
            "session": session,
            "user_id": u["id"],
            "company_id": u["company_id"],
        }
        _JOBS[job.job_id] = {"job": job, "user_id": u["id"]}

    _EXECUTOR.submit(_run_inspect_worker, job, session, saved_entries)
    return {"ok": True, "session_id": session.session_id, "job": job.to_dict()}


@router.post("/sessions/inspect-local")
async def inspect_local_paths(request: Request, payload: dict[str, Any]):
    """
    Inspect local files or scan a local/UNC folder for Excel & PowerPoint files (Desktop/Local mode).
    Requires authentication and is blocked in cloud deployment mode.
    """
    u = _validate_local_fs_allowed(request)
    file_paths = payload.get("file_paths") or []
    folder_path = (payload.get("folder_path") or "").strip()
    include_subfolders = bool(payload.get("include_subfolders", True))

    resolved_entries: list[tuple[Path, str]] = []
    errors: list[dict[str, str]] = []

    for raw_p in file_paths:
        p = Path(str(raw_p).strip())
        if not p.is_file():
            errors.append({"file": str(raw_p), "error": "File does not exist"})
            continue
        if p.suffix.lower() not in SUPPORTED_INPUT_EXTS:
            errors.append({"file": p.name, "error": f"Unsupported format '{p.suffix}'"})
            continue
        resolved_entries.append((p, p.name))

    if folder_path:
        fdir = Path(folder_path)
        if not fdir.exists() or not fdir.is_dir():
            raise HTTPException(400, f"Source folder does not exist: {folder_path}")
        iterator = fdir.rglob("*") if include_subfolders else fdir.iterdir()
        for item in iterator:
            try:
                if item.is_file() and item.suffix.lower() in SUPPORTED_INPUT_EXTS:
                    if not item.name.startswith("~$"):  # Ignore Office lock files
                        resolved_entries.append((item, item.name))
            except Exception:
                continue

    if not resolved_entries:
        raise HTTPException(400, "No supported Excel or PowerPoint documents found in the selection.")

    session = ExtractionSession()
    job = ExtractionJobState(
        job_id=uuid.uuid4().hex[:16],
        session_id=session.session_id,
        kind="inspect",
        total_files=len(resolved_entries),
        errors=errors,
        errors_count=len(errors),
        message="Starting local batch inspection...",
    )
    with _STATE_LOCK:
        _SESSIONS[session.session_id] = {
            "session": session,
            "user_id": u["id"],
            "company_id": u["company_id"],
        }
        _JOBS[job.job_id] = {"job": job, "user_id": u["id"]}

    _EXECUTOR.submit(_run_inspect_worker, job, session, resolved_entries)
    return {"ok": True, "session_id": session.session_id, "job": job.to_dict()}


@router.get("/jobs/{job_id}")
async def get_job_status(job_id: str, request: Request):
    u = _get_actor(request)
    job = _get_owned_job(job_id, u)
    data = job.to_dict()
    if job.kind == "inspect" and job.status in ("completed", "cancelled"):
        session = _get_owned_session(job.session_id, u)
        data["images"] = [img.to_public_dict() for img in session.images]
        data["summary"] = _build_session_summary(session)
    return data


@router.post("/jobs/{job_id}/cancel")
async def cancel_job(job_id: str, request: Request):
    u = _get_actor(request)
    job = _get_owned_job(job_id, u)
    job.cancel_event.set()
    return {"ok": True, "job_id": job_id, "message": "Cancellation requested."}


def _build_session_summary(session: ExtractionSession) -> dict[str, Any]:
    imgs = session.images
    by_quality = {"High": 0, "Medium": 0, "Low": 0}
    by_format: dict[str, int] = {}
    by_source: dict[str, int] = {}
    dup_count = 0
    total_bytes = 0
    for im in imgs:
        by_quality[im.quality] = by_quality.get(im.quality, 0) + 1
        by_format[im.format] = by_format.get(im.format, 0) + 1
        by_source[im.source_file] = by_source.get(im.source_file, 0) + 1
        if im.is_duplicate:
            dup_count += 1
        total_bytes += im.file_size
    return {
        "total_images": len(imgs),
        "unique_images": len(imgs) - dup_count,
        "duplicates": dup_count,
        "total_bytes": total_bytes,
        "by_quality": by_quality,
        "by_format": by_format,
        "by_source": by_source,
    }


@router.get("/sessions/{session_id}/images")
async def list_session_images(session_id: str, request: Request):
    u = _get_actor(request)
    session = _get_owned_session(session_id, u)
    return {
        "session_id": session_id,
        "images": [img.to_public_dict() for img in session.images],
        "summary": _build_session_summary(session),
    }


@router.get("/sessions/{session_id}/thumbnail/{image_id}")
async def get_image_thumbnail(session_id: str, image_id: str, request: Request):
    """Stream cached lightweight thumbnail without triggering download watermark."""
    u = _get_actor(request)
    session = _get_owned_session(session_id, u)
    img = session.images_by_id.get(image_id)
    if not img:
        raise HTTPException(404, "Image not found")
    if img.thumb_disk_path and os.path.isfile(img.thumb_disk_path):
        return FileResponse(img.thumb_disk_path, media_type="image/webp")
    if img.media_disk_path and os.path.isfile(img.media_disk_path):
        mime = _mime_for_ext(img.ext)
        return FileResponse(img.media_disk_path, media_type=mime)
    raise HTTPException(404, "Thumbnail unavailable")


@router.get("/sessions/{session_id}/original/{image_id}")
async def get_original_image(session_id: str, image_id: str, request: Request):
    """Stream exact original media binary for full-resolution preview or client disk saving."""
    u = _get_actor(request)
    session = _get_owned_session(session_id, u)
    img = session.images_by_id.get(image_id)
    if not img or not img.media_disk_path or not os.path.isfile(img.media_disk_path):
        raise HTTPException(404, "Original image not found")
    return FileResponse(img.media_disk_path, media_type=_mime_for_ext(img.ext))


def _mime_for_ext(ext: str) -> str:
    return {
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".webp": "image/webp",
        ".gif": "image/gif",
        ".bmp": "image/bmp",
        ".tif": "image/tiff",
        ".tiff": "image/tiff",
        ".svg": "image/svg+xml",
        ".emf": "image/emf",
        ".wmf": "image/wmf",
        ".ico": "image/x-icon",
    }.get(ext.lower(), "application/octet-stream")


@router.post("/sessions/{session_id}/extract")
async def start_extraction(session_id: str, request: Request, payload: dict[str, Any]):
    """Run background extraction into a local/UNC destination folder and/or downloadable ZIP."""
    u = _get_actor(request)
    session = _get_owned_session(session_id, u)
    if not session.images:
        raise HTTPException(400, "No detected images in this session.")

    dest_raw = (payload.get("destination_folder") or "").strip()
    save_to_disk = bool(payload.get("save_to_disk", bool(dest_raw)))
    dest_path: Path | None = None

    if save_to_disk:
        _validate_local_fs_allowed(request)
        if not dest_raw:
            raise HTTPException(400, "Please specify a destination folder path.")
        dest_path = Path(dest_raw)
        try:
            dest_path.mkdir(parents=True, exist_ok=True)
        except Exception as exc:
            raise HTTPException(400, f"Cannot create or access destination folder '{dest_raw}': {exc}")

    settings = {
        "selection_mode": payload.get("selection_mode", "all"),
        "selected_ids": payload.get("selected_ids") or [],
        "min_width": int(payload.get("min_width") or 0),
        "min_height": int(payload.get("min_height") or 0),
        "skip_duplicates": bool(payload.get("skip_duplicates", True)),
        "include_layout_master": bool(payload.get("include_layout_master", True)),
        "filename_template": str(payload.get("filename_template") or DEFAULT_FILENAME_TEMPLATE),
        "create_extracted_root": bool(payload.get("create_extracted_root", True)),
        "organize_by_source_type": bool(payload.get("organize_by_source_type", True)),
        "organize_by_source_file": bool(payload.get("organize_by_source_file", True)),
        "organize_by_location": bool(payload.get("organize_by_location", True)),
        "overwrite_existing": bool(payload.get("overwrite_existing", False)),
        "build_zip": bool(payload.get("build_zip", dest_path is None)),
    }

    job = ExtractionJobState(
        job_id=uuid.uuid4().hex[:16],
        session_id=session_id,
        kind="extract",
        total_files=len({i.source_file for i in session.images}),
        total_detected=len(session.images),
        output_folder=str(dest_path) if dest_path else "",
        message="Extracting images in background worker...",
    )
    with _STATE_LOCK:
        _JOBS[job.job_id] = {"job": job, "user_id": u["id"]}

    user_snapshot = {
        "id": u["id"],
        "company_id": u["company_id"],
        "role": u["role"],
        "full_name": u["full_name"],
    }
    _EXECUTOR.submit(_run_extract_worker, job, session, dest_path, settings, user_snapshot)
    return {"ok": True, "job": job.to_dict()}


@router.get("/sessions/{session_id}/download-zip")
async def download_extracted_zip(session_id: str, request: Request):
    u = _get_actor(request)
    session = _get_owned_session(session_id, u)
    if not session.last_zip_path or not os.path.isfile(session.last_zip_path):
        raise HTTPException(404, "No extracted ZIP archive is available for this session. Run extraction first.")
    data = Path(session.last_zip_path).read_bytes()
    return Response(
        content=data,
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="Image_Extractor_Pro_Export.zip"'},
    )


@router.post("/sessions/{session_id}/report")
async def export_extraction_report(session_id: str, request: Request, payload: dict[str, Any]):
    u = _get_actor(request)
    session = _get_owned_session(session_id, u)
    fmt = (payload.get("format") or "xlsx").lower()
    rows = payload.get("report_rows") or session.last_report_rows
    if not rows:
        # Build a preview report from detected images if extraction hasn't run yet
        rows = [
            {
                "image_name": img.original_filename,
                "source_file": img.source_file,
                "source_type": img.source_type,
                "sheet_or_slide": img.sheet_or_slide_name,
                "width": img.width,
                "height": img.height,
                "format": img.format,
                "file_size": img.file_size,
                "quality": img.quality,
                "export_path": "",
                "status": "Detected",
                "reason": img.duplicate_status,
            }
            for img in session.images
        ]

    if fmt == "csv":
        data = build_report_csv(rows)
        return Response(
            content=data,
            media_type="text/csv",
            headers={"Content-Disposition": 'attachment; filename="Image_Extraction_Report.csv"'},
        )
    data = build_report_xlsx(rows)
    return Response(
        content=data,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": 'attachment; filename="Image_Extraction_Report.xlsx"'},
    )


@router.post("/folders/create")
async def create_destination_folder(request: Request, payload: dict[str, Any]):
    """Authenticated helper to create a new destination folder (including UNC paths)."""
    _validate_local_fs_allowed(request)
    parent_path = (payload.get("parent_path") or "").strip()
    folder_name = (payload.get("folder_name") or "").strip()
    full_path = (payload.get("full_path") or "").strip()

    if full_path:
        target = Path(full_path)
    elif parent_path and folder_name:
        clean_name = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", folder_name).strip(" .")
        if not clean_name:
            raise HTTPException(400, "Invalid folder name.")
        target = Path(parent_path) / clean_name
    else:
        raise HTTPException(400, "Provide destination path or parent folder + folder name.")

    try:
        target.mkdir(parents=True, exist_ok=True)
        return {"ok": True, "path": str(target)}
    except Exception as exc:
        raise HTTPException(400, f"Could not create folder: {exc}")


@router.post("/folders/open")
async def open_destination_folder(request: Request, payload: dict[str, Any]):
    _validate_local_fs_allowed(request)
    folder = (payload.get("folder") or "").strip()
    if not folder:
        raise HTTPException(400, "Folder path is required.")
    p = Path(folder)
    if not p.exists() or not p.is_dir():
        raise HTTPException(404, f"Folder does not exist: {folder}")
    try:
        if os.name == "nt":
            os.startfile(str(p))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(p)])
        else:
            subprocess.Popen(["xdg-open", str(p)])
        return {"ok": True}
    except Exception as exc:
        raise HTTPException(500, f"Could not open folder: {exc}")


@router.get("/history")
async def get_extraction_history(request: Request):
    u = _get_actor(request)
    _ensure_history_table()
    with auth_db() as conn:
        if is_platform_admin(u):
            rows = conn.execute(
                "SELECT * FROM image_extraction_history ORDER BY created_at DESC LIMIT 100"
            ).fetchall()
        elif u.get("company_id"):
            rows = conn.execute(
                "SELECT * FROM image_extraction_history WHERE company_id = ? OR owner_user_id = ? ORDER BY created_at DESC LIMIT 100",
                (u["company_id"], u["id"]),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM image_extraction_history WHERE owner_user_id = ? ORDER BY created_at DESC LIMIT 100",
                (u["id"],),
            ).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        try:
            d["source_files"] = json.loads(d.pop("source_files_json", "[]"))
        except Exception:
            d["source_files"] = []
        d["report_rows"] = []
        out.append(d)
    return {"history": out}


@router.post("/history")
async def save_client_extraction_history(request: Request, payload: dict[str, Any]):
    """Record history entry when browser/Electron direct-disk write completes."""
    u = _get_actor(request)
    _record_history(
        u,
        payload.get("source_files") or [],
        str(payload.get("destination_folder") or ""),
        int(payload.get("total_files") or 0),
        int(payload.get("total_detected") or 0),
        int(payload.get("total_extracted") or 0),
        int(payload.get("duplicates_skipped") or 0),
        int(payload.get("errors_count") or 0),
        str(payload.get("status") or "completed"),
        payload.get("report_rows") or [],
    )
    return {"ok": True}


@router.delete("/sessions/{session_id}")
async def cleanup_session(session_id: str, request: Request):
    u = _get_actor(request)
    session = _get_owned_session(session_id, u)
    with _STATE_LOCK:
        _SESSIONS.pop(session_id, None)
    session.cleanup()
    return {"ok": True}
