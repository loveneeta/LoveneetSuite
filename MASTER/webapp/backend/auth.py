"""
Local Authentication, Argon2id Hashing, Server Sessions, Lockout & RBAC for LoveneetSuite
===========================================================================================
100% offline-capable authentication powered by local PostgreSQL 18 (or SQLite in test mode).
No cloud auth, Firebase, or internet dependency required.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import smtplib
import time
import uuid
import zipfile
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from db import db as _db_ctx, get_db_backend, get_sqlite_path
from migrations import run_migrations

try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parent / ".env")
except Exception:
    pass

try:
    from argon2 import PasswordHasher
    from argon2.exceptions import VerifyMismatchError, InvalidHashError
    _ARGON2 = PasswordHasher(time_cost=3, memory_cost=65536, parallelism=2)
except Exception:
    _ARGON2 = None  # type: ignore


router = APIRouter(prefix="/api/auth", tags=["authentication"])
output_router = APIRouter(tags=["output watermarking"])

COOKIE = "loveneet_session"
CSRF_COOKIE = "loveneet_csrf"
SESSION_SECONDS = int(os.getenv("SESSION_TTL_SECONDS", "43200") or "43200")
MAX_FAILED_ATTEMPTS = int(os.getenv("MAX_FAILED_LOGIN_ATTEMPTS", "5") or "5")
LOCKOUT_MINUTES = int(os.getenv("LOCKOUT_MINUTES", "15") or "15")

ADMIN_ROLES = {"super_admin", "admin"}
MANAGER_ROLES = {"company_admin", "manager"}
EMPLOYEE_ROLES = {"member", "employee"}

TOOLS = [
    "dashboard",
    "image-extractor",
    "pdf-studio",
    "collector",
    "convert",
    "organize",
    "ppt",
    "pdf-excel",
    "excel-ppt",
    "ppt-excel",
] + [
    "pdf:" + x
    for x in [
        "merge", "split", "remove-pages", "extract-pages", "organize-pages",
        "scan-to-pdf", "compress", "repair", "ocr", "image-to-pdf",
        "word-to-pdf", "pptx-to-pdf", "excel-to-pdf", "html-to-pdf",
        "pdf-to-jpg", "pdf-to-word", "pdf-to-pptx", "pdf-to-excel",
        "pdf-to-markdown", "rotate", "watermark", "page-numbers", "crop",
        "edit-pdf", "redact", "forms", "sign", "unlock", "protect",
        "compare", "pdf-to-pdfa", "ai-summarizer", "translate",
    ]
]
LABELS = {x: x.replace("pdf:", "").replace("-", " ").title() for x in TOOLS}


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def path() -> Path:
    return get_sqlite_path()


def db():
    return _db_ctx()


def init_db() -> None:
    if os.getenv("AUTH_COOKIE_SAMESITE", "lax").lower() == "none" and os.getenv("AUTH_COOKIE_SECURE", "false").lower() != "true":
        raise RuntimeError("AUTH_COOKIE_SAMESITE=None requires AUTH_COOKIE_SECURE=true.")
    run_migrations()


def secret() -> bytes:
    s = os.getenv("LOVENEET_AUTH_SECRET", "")
    if s:
        if len(s) < 32:
            raise RuntimeError("LOVENEET_AUTH_SECRET must be at least 32 characters.")
        return s.encode()
    f = path().parent / ".session-secret"
    f.parent.mkdir(parents=True, exist_ok=True)
    if not f.exists():
        t = f.with_suffix(".tmp")
        t.write_bytes(secrets.token_bytes(48))
        try:
            os.chmod(t, 0o600)
        except OSError:
            pass
        try:
            t.replace(f)
        except FileExistsError:
            t.unlink(missing_ok=True)
    return f.read_bytes()


def b64(x: bytes) -> str:
    return base64.urlsafe_b64encode(x).rstrip(b"=").decode()


def csrf_token(u: dict[str, Any]) -> str:
    return hmac.new(secret(), b"csrf:" + str(u["id"]).encode(), hashlib.sha256).hexdigest()[:32]


def hashpw(p: str) -> str:
    if _ARGON2 is not None:
        return _ARGON2.hash(p)
    salt = secrets.token_bytes(16)
    rounds = 600000
    d = hashlib.pbkdf2_hmac("sha256", p.encode(), salt, rounds)
    return "pbkdf2_sha256$" + str(rounds) + "$" + b64(salt) + "$" + b64(d)


def checkpw(p: str, s: str) -> bool:
    if not s:
        return False
    if s.startswith("$argon2"):
        if _ARGON2 is None:
            return False
        try:
            return bool(_ARGON2.verify(s, p))
        except (VerifyMismatchError, InvalidHashError, Exception):
            return False
    try:
        a, n, salt, w = s.split("$", 3)
        d = hashlib.pbkdf2_hmac("sha256", p.encode(), base64.urlsafe_b64decode(salt + "==="), int(n))
        return a == "pbkdf2_sha256" and hmac.compare_digest(b64(d), w)
    except Exception:
        return False


def token(u: dict[str, Any], jti: str | None = None) -> str:
    payload: dict[str, Any] = {
        "sub": u["id"],
        "ver": int(u.get("session_version", 0)),
        "exp": int(time.time()) + SESSION_SECONDS,
    }
    if jti:
        payload["jti"] = jti
    body = b64(json.dumps(payload, separators=(",", ":")).encode())
    return body + "." + b64(hmac.new(secret(), body.encode(), hashlib.sha256).digest())


def decode(t: str) -> dict[str, Any] | None:
    try:
        body, sig = t.split(".", 1)
        good = b64(hmac.new(secret(), body.encode(), hashlib.sha256).digest())
        if not hmac.compare_digest(sig, good):
            return None
        p = json.loads(base64.urlsafe_b64decode(body + "==="))
        return p if p["exp"] >= time.time() else None
    except Exception:
        return None


def _hash_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode()).hexdigest()


def _create_server_session(c: Any, u: dict[str, Any], ip_addr: str = "", user_agent: str = "") -> str:
    sid = uuid.uuid4().hex
    raw_tok = token(u, jti=sid)
    now_str = now()
    exp_ts = float(time.time() + SESSION_SECONDS)
    c.execute(
        """
        INSERT INTO user_sessions(id, user_id, token_hash, ip_address, user_agent, created_at, last_seen_at, expires_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
        """,
        (sid, u["id"], _hash_token(raw_tok), ip_addr[:120], user_agent[:240], now_str, now_str, exp_ts),
    )
    return raw_tok


def _revoke_user_sessions(c: Any, user_id: str, except_token: str | None = None) -> None:
    if except_token:
        c.execute(
            "UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND token_hash <> ?",
            (now(), user_id, _hash_token(except_token)),
        )
    else:
        c.execute(
            "UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
            (now(), user_id),
        )


def user_token(t: str) -> dict[str, Any] | None:
    p = decode(t or "")
    if not p:
        return None
    with db() as c:
        u = c.execute("SELECT * FROM users WHERE id = ? AND status = 'active'", (p["sub"],)).fetchone()
        if not u:
            return None
        if int(p.get("ver", 0)) != int(u["session_version"]):
            return None
        if p.get("jti"):
            sess = c.execute(
                "SELECT * FROM user_sessions WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
                (p["jti"], u["id"]),
            ).fetchone()
            if not sess or float(sess["expires_at"]) < time.time():
                return None
            c.execute("UPDATE user_sessions SET last_seen_at = ? WHERE id = ?", (now(), p["jti"]))
        if u["company_id"]:
            co = c.execute("SELECT status, plan_expires_at FROM companies WHERE id = ?", (u["company_id"],)).fetchone()
            if not co or co["status"] != "active":
                return None
            if co["plan_expires_at"] and datetime.fromisoformat(co["plan_expires_at"]) < datetime.now(timezone.utc):
                return None
        return u


def current(r: Request) -> dict[str, Any]:
    u = getattr(r.state, "auth_user", None)
    if not u:
        raise HTTPException(401, "Please sign in.")
    return u


def _expanded_allowed_roles(allowed: tuple[str, ...]) -> set[str]:
    out = set(allowed)
    if out & ADMIN_ROLES:
        out |= ADMIN_ROLES
    if out & MANAGER_ROLES:
        out |= MANAGER_ROLES
    if out & EMPLOYEE_ROLES:
        out |= EMPLOYEE_ROLES
    return out


def roles(u: dict[str, Any], *allowed: str) -> None:
    if u["role"] not in _expanded_allowed_roles(allowed):
        raise HTTPException(403, "Permission denied.")


def is_platform_admin(u: dict[str, Any] | None) -> bool:
    return bool(u and u.get("role") in ADMIN_ROLES)


def audit(u: dict[str, Any] | None, action: str, cid: str | None = None, detail: dict[str, Any] | None = None) -> None:
    with db() as c:
        c.execute(
            "INSERT INTO audit_logs(actor_user_id, company_id, action, detail, created_at) VALUES(?, ?, ?, ?, ?)",
            (u["id"] if u else None, cid, action, json.dumps(detail or {}), now()),
        )


def _record_login_history(identifier: str, user_id: str | None, r: Request, success: bool, reason: str = "") -> None:
    ip = r.client.host if r.client else "unknown"
    ua = r.headers.get("user-agent", "")[:240]
    with db() as c:
        c.execute(
            "INSERT INTO login_history(identifier, user_id, ip_address, user_agent, success, failure_reason, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
            (identifier[:120], user_id, ip, ua, 1 if success else 0, reason[:240], now()),
        )


def setting(k: str, d: str = "") -> str:
    with db() as c:
        x = c.execute("SELECT value FROM settings WHERE key = ?", (k,)).fetchone()
        return x["value"] if x else d


def access(cid: str | None) -> list[str]:
    if not cid:
        return []
    with db() as c:
        x = c.execute("SELECT tool_access FROM companies WHERE id = ?", (cid,)).fetchone()
        return json.loads(x["tool_access"] or "[]") if x else []


def public(u: dict[str, Any]) -> dict[str, Any]:
    co = None
    if u.get("company_id"):
        with db() as c:
            x = c.execute(
                "SELECT c.*, p.name plan_name FROM companies c LEFT JOIN plans p ON p.id = c.plan_id WHERE c.id = ?",
                (u["company_id"],),
            ).fetchone()
        if x:
            co = dict(x)
            co["tool_access"] = json.loads(co["tool_access"] or "[]")
            co["watermark_enabled"] = bool(co["watermark_enabled"])
    return {
        "id": u["id"],
        "username": u.get("username") or u["email"].split("@")[0],
        "email": u["email"],
        "full_name": u["full_name"],
        "role": u["role"],
        "company_id": u.get("company_id"),
        "company": co,
        "must_change_password": bool(u["must_change_password"]),
    }


def temp_password() -> str:
    return secrets.token_urlsafe(12) + "aA1!"


def setpw(c: Any, uid: str, p: str, must: bool = True) -> None:
    c.execute(
        "UPDATE users SET password_hash = ?, must_change_password = ?, session_version = session_version + 1, failed_login_attempts = 0, locked_until = NULL WHERE id = ?",
        (hashpw(p), int(must), uid),
    )
    _revoke_user_sessions(c, uid)


def _set_auth_cookies(res: Response, u: dict[str, Any], raw_tok: str) -> None:
    secure = os.getenv("AUTH_COOKIE_SECURE", "false").lower() == "true"
    samesite = os.getenv("AUTH_COOKIE_SAMESITE", "lax").lower()
    res.set_cookie(COOKIE, raw_tok, httponly=True, secure=secure, samesite=samesite, max_age=SESSION_SECONDS, path="/")
    res.set_cookie(CSRF_COOKIE, csrf_token(u), httponly=False, secure=secure, samesite=samesite, max_age=SESSION_SECONDS, path="/")


# ---------------------------------------------------------------------------
# Request Models
# ---------------------------------------------------------------------------

class Setup(BaseModel):
    setup_key: str
    email: str = Field(pattern=r"^[^@ ]+@[^@ ]+\.[^@ ]+$")
    username: str | None = None
    full_name: str = Field(min_length=2, max_length=100)
    password: str = Field(min_length=12, max_length=200)


class Login(BaseModel):
    email: str | None = None
    username: str | None = None
    identifier: str | None = None
    password: str = Field(min_length=1, max_length=200)


class LocalUserCreate(BaseModel):
    username: str = Field(min_length=2, max_length=60, pattern=r"^[A-Za-z0-9._-]+$")
    email: str = Field(pattern=r"^[^@ ]+@[^@ ]+\.[^@ ]+$")
    full_name: str = Field(min_length=2, max_length=100)
    role: str = Field(default="employee")  # admin | manager | employee | super_admin | company_admin | member
    company_id: str | None = None
    password: str | None = Field(default=None, min_length=8, max_length=200)


class Company(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    admin_name: str = Field(min_length=2, max_length=100)
    admin_email: str = Field(pattern=r"^[^@ ]+@[^@ ]+\.[^@ ]+$")
    plan_id: str | None = None
    status: str = "active"
    max_users: int = Field(default=6, ge=1, le=500)
    tool_access: list[str] = Field(default_factory=list)


class Plan(BaseModel):
    name: str = Field(min_length=2, max_length=80)
    description: str = ""
    price: float = Field(default=0, ge=0)
    currency: str = "INR"
    duration_days: int = Field(default=30, ge=1, le=3650)
    max_users: int = Field(default=6, ge=1, le=500)
    tool_access: list[str] = Field(default_factory=list)
    active: bool = True


class Wm(BaseModel):
    enabled: bool = True
    text: str = Field(default="{company} · Loveneet Suite", min_length=1, max_length=180)
    position: str = "bottom-right"
    opacity: float = Field(default=0.35, ge=0.05, le=1)


class Labels(BaseModel):
    labels: dict[str, str]


class Password(BaseModel):
    current_password: str
    new_password: str = Field(min_length=8, max_length=200)


class Member(BaseModel):
    full_name: str = Field(min_length=2, max_length=100)
    email: str = Field(pattern=r"^[^@ ]+@[^@ ]+\.[^@ ]+$")
    username: str | None = None
    role: str = "employee"


class Status(BaseModel):
    status: str


class PlanChange(BaseModel):
    plan_id: str
    note: str = Field(default="", max_length=500)


class Reset(BaseModel):
    new_password: str | None = Field(default=None, min_length=8, max_length=200)


# ---------------------------------------------------------------------------
# Auth Endpoints
# ---------------------------------------------------------------------------

@router.get("/status")
def status():
    init_db()
    with db() as c:
        n = c.execute("SELECT COUNT(*) n FROM users WHERE role IN ('super_admin', 'admin')").fetchone()["n"]
    return {
        "setup_required": n == 0,
        "setup_enabled": bool(os.getenv("SUPERADMIN_SETUP_KEY")),
        "password_reset_email_enabled": bool(os.getenv("SMTP_HOST") and os.getenv("SMTP_FROM")),
        "offline_mode": True,
        "auth_backend": get_db_backend(),
    }


@router.post("/setup")
def setup(x: Setup, r: Request, res: Response):
    init_db()
    key = os.getenv("SUPERADMIN_SETUP_KEY", "")
    if not key or not hmac.compare_digest(x.setup_key, key):
        raise HTTPException(403, "Super Admin setup is disabled or key is incorrect.")
    uname = (x.username or x.email.split("@")[0]).strip().lower()
    with db() as c:
        if c.execute("SELECT 1 FROM users WHERE role IN ('super_admin', 'admin')").fetchone():
            raise HTTPException(409, "Super Admin already exists.")
        uid = uuid.uuid4().hex
        c.execute(
            "INSERT INTO users(id, username, email, full_name, password_hash, role, created_at) VALUES(?, ?, ?, ?, ?, 'super_admin', ?)",
            (uid, uname, x.email.lower(), x.full_name, hashpw(x.password), now()),
        )
        u = c.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
        raw_tok = _create_server_session(c, u, r.client.host if r.client else "", r.headers.get("user-agent", ""))
    _set_auth_cookies(res, u, raw_tok)
    audit(u, "super_admin_created")
    return {"user": public(u), "csrf_token": csrf_token(u)}


@router.get("/login")
def login_info():
    return {"detail": "Authentication endpoint. Submit username or email and password via POST."}


@router.post("/login")
def login(x: Login, r: Request, res: Response):
    init_db()
    ident = str(x.identifier or x.username or x.email or "").strip()
    if not ident:
        raise HTTPException(400, "Enter your username or email.")
    ident_low = ident.lower()
    ip = r.client.host if r.client else "unknown"
    ua = r.headers.get("user-agent", "")[:240]

    err_to_raise: tuple[int, str] | None = None
    raw_tok = ""
    u: dict[str, Any] | None = None

    with db() as c:
        u = c.execute(
            "SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(username) = ?",
            (ident_low, ident_low),
        ).fetchone()

        if not u:
            c.execute(
                "INSERT INTO login_history(identifier, user_id, ip_address, user_agent, success, failure_reason, created_at) VALUES(?, NULL, ?, ?, 0, 'unknown_account', ?)",
                (ident, ip, ua, now()),
            )
            err_to_raise = (401, "Username/email or password is incorrect.")

        if err_to_raise is None and u and u.get("locked_until"):
            try:
                lock_dt = datetime.fromisoformat(u["locked_until"])
                if lock_dt > datetime.now(timezone.utc):
                    mins = max(1, int((lock_dt - datetime.now(timezone.utc)).total_seconds() // 60) + 1)
                    c.execute(
                        "INSERT INTO login_history(identifier, user_id, ip_address, user_agent, success, failure_reason, created_at) VALUES(?, ?, ?, ?, 0, 'account_locked', ?)",
                        (ident, u["id"], ip, ua, now()),
                    )
                    err_to_raise = (
                        423,
                        f"Account temporarily locked due to repeated failed attempts. Try again in {mins} minute(s) or contact your administrator.",
                    )
            except Exception:
                pass

        if err_to_raise is None and u and u["status"] != "active":
            c.execute(
                "INSERT INTO login_history(identifier, user_id, ip_address, user_agent, success, failure_reason, created_at) VALUES(?, ?, ?, ?, 0, 'account_suspended', ?)",
                (ident, u["id"], ip, ua, now()),
            )
            err_to_raise = (403, "Account is suspended.")

        if err_to_raise is None and u and not checkpw(x.password, u["password_hash"]):
            fails = int(u.get("failed_login_attempts") or 0) + 1
            locked_until = None
            reason = "invalid_password"
            if fails >= MAX_FAILED_ATTEMPTS:
                locked_until = (datetime.now(timezone.utc) + timedelta(minutes=LOCKOUT_MINUTES)).isoformat()
                reason = "locked_after_max_failures"
            c.execute(
                "UPDATE users SET failed_login_attempts = ?, locked_until = ? WHERE id = ?",
                (fails, locked_until, u["id"]),
            )
            c.execute(
                "INSERT INTO login_history(identifier, user_id, ip_address, user_agent, success, failure_reason, created_at) VALUES(?, ?, ?, ?, 0, ?, ?)",
                (ident, u["id"], ip, ua, reason, now()),
            )
            if locked_until:
                err_to_raise = (
                    423,
                    f"Account locked for {LOCKOUT_MINUTES} minutes after {MAX_FAILED_ATTEMPTS} failed login attempts.",
                )
            else:
                remaining = max(0, MAX_FAILED_ATTEMPTS - fails)
                err_to_raise = (
                    401,
                    f"Username/email or password is incorrect ({remaining} attempt(s) remaining before lockout).",
                )

        if err_to_raise is None and u and u.get("company_id"):
            co = c.execute("SELECT status, plan_expires_at FROM companies WHERE id = ?", (u["company_id"],)).fetchone()
            if not co or co["status"] != "active":
                err_to_raise = (403, "Company account is suspended.")
            elif co["plan_expires_at"] and datetime.fromisoformat(co["plan_expires_at"]) < datetime.now(timezone.utc):
                err_to_raise = (403, "Company subscription has expired. Contact the Administrator.")

        if err_to_raise is None and u:
            # Seamless legacy PBKDF2 -> Argon2id hash upgrade on valid login
            new_hash_sql = ""
            params: list[Any] = [now(), u["id"]]
            if _ARGON2 is not None and not str(u["password_hash"]).startswith("$argon2"):
                new_hash_sql = ", password_hash = ?"
                params = [now(), hashpw(x.password), u["id"]]

            c.execute(
                f"UPDATE users SET last_login = ?, failed_login_attempts = 0, locked_until = NULL{new_hash_sql} WHERE id = ?",
                tuple(params),
            )
            u = c.execute("SELECT * FROM users WHERE id = ?", (u["id"],)).fetchone()
            raw_tok = _create_server_session(c, u, ip, ua)
            c.execute(
                "INSERT INTO login_history(identifier, user_id, ip_address, user_agent, success, failure_reason, created_at) VALUES(?, ?, ?, ?, 1, '', ?)",
                (ident, u["id"], ip, ua, now()),
            )

    if err_to_raise is not None:
        raise HTTPException(err_to_raise[0], err_to_raise[1])

    _set_auth_cookies(res, u, raw_tok)
    return {"user": public(u), "csrf_token": csrf_token(u)}


@router.post("/logout")
def logout(r: Request, res: Response):
    u = getattr(r.state, "auth_user", None)
    if u:
        with db() as c:
            c.execute("UPDATE users SET session_version = session_version + 1 WHERE id = ?", (u["id"],))
            _revoke_user_sessions(c, u["id"])
        audit(u, "logout", u.get("company_id"))
    secure = os.getenv("AUTH_COOKIE_SECURE", "false").lower() == "true"
    samesite = os.getenv("AUTH_COOKIE_SAMESITE", "lax").lower()
    res.delete_cookie(COOKIE, path="/", httponly=True, secure=secure, samesite=samesite)
    res.delete_cookie(CSRF_COOKIE, path="/", httponly=False, secure=secure, samesite=samesite)
    return {"ok": True}


@router.get("/me")
def me(r: Request, res: Response):
    u = current(r)
    tok = csrf_token(u)
    secure = os.getenv("AUTH_COOKIE_SECURE", "false").lower() == "true"
    samesite = os.getenv("AUTH_COOKIE_SAMESITE", "lax").lower()
    res.set_cookie(CSRF_COOKIE, tok, httponly=False, secure=secure, samesite=samesite, max_age=SESSION_SECONDS, path="/")
    return {"user": public(u), "csrf_token": tok}


@router.post("/change-password")
def change(x: Password, r: Request, res: Response):
    u = current(r)
    with db() as c:
        row = c.execute("SELECT password_hash FROM users WHERE id = ?", (u["id"],)).fetchone()
        if not row or not checkpw(x.current_password, row["password_hash"]):
            raise HTTPException(400, "Current password is incorrect.")
        setpw(c, u["id"], x.new_password, False)
        updated = c.execute("SELECT * FROM users WHERE id = ?", (u["id"],)).fetchone()
        raw_tok = _create_server_session(c, updated, r.client.host if r.client else "", r.headers.get("user-agent", ""))
    _set_auth_cookies(res, updated, raw_tok)
    audit(u, "password_changed", u.get("company_id"))
    return {"ok": True, "csrf_token": csrf_token(updated)}


@router.post("/forgot-password")
def forgot(x: dict):
    ident = str(x.get("email") or x.get("username") or "").strip().lower()
    if not ident:
        raise HTTPException(400, "Enter your email or username.")
    host = os.getenv("SMTP_HOST")
    sender = os.getenv("SMTP_FROM")
    base = os.getenv("PUBLIC_APP_URL", "").rstrip("/")
    if not host or not sender or not base:
        return {
            "ok": True,
            "message": "Offline mode active: password resets are performed locally by your System Administrator in User Management.",
        }
    with db() as c:
        u = c.execute("SELECT * FROM users WHERE (LOWER(email) = ? OR LOWER(username) = ?) AND status = 'active'", (ident, ident)).fetchone()
    if not u:
        return {"ok": True, "message": "If the account exists, reset instructions will be sent."}
    tok = secrets.token_urlsafe(32)
    with db() as c:
        c.execute(
            "INSERT INTO password_resets(id, user_id, token_hash, expires_at, used) VALUES(?, ?, ?, ?, 0)",
            (uuid.uuid4().hex, u["id"], _hash_token(tok), time.time() + 1800),
        )
    m = EmailMessage()
    m["Subject"] = "Loveneet Suite password reset"
    m["From"] = sender
    m["To"] = u["email"]
    m.set_content(f"Reset your password within 30 minutes: {base}/?reset={tok}")
    try:
        with smtplib.SMTP(host, int(os.getenv("SMTP_PORT", "587")), timeout=15) as s:
            if os.getenv("SMTP_STARTTLS", "true").lower() == "true":
                s.starttls()
            if os.getenv("SMTP_USER"):
                s.login(os.getenv("SMTP_USER"), os.getenv("SMTP_PASSWORD", ""))
            s.send_message(m)
    except Exception:
        return {"ok": True, "message": "SMTP unavailable offline. Ask your Administrator for a local password reset."}
    return {"ok": True, "message": "If the account exists, reset instructions will be sent."}


@router.post("/reset-password")
def reset(x: dict):
    tok = str(x.get("token", ""))
    pw = str(x.get("new_password", ""))
    if len(pw) < 8:
        raise HTTPException(400, "Password must be at least 8 characters.")
    with db() as c:
        row = c.execute(
            "SELECT * FROM password_resets WHERE token_hash = ? AND used = 0 AND expires_at > ?",
            (_hash_token(tok), time.time()),
        ).fetchone()
        if not row:
            raise HTTPException(400, "Reset link is invalid or expired.")
        setpw(c, row["user_id"], pw, False)
        c.execute("UPDATE password_resets SET used = 1 WHERE id = ?", (row["id"],))
    return {"ok": True}


@router.get("/tools")
def tools(r: Request):
    u = current(r)
    labels = json.loads(setting("tool_labels", json.dumps(LABELS)))
    if is_platform_admin(u) or not u.get("company_id"):
        allowed = TOOLS
    else:
        allowed = [t for t in access(u["company_id"])]
    has_pdf = any(t.startswith("pdf:") for t in allowed)
    return {
        "tools": [
            {
                "id": t,
                "name": labels.get(t, LABELS[t]),
                "allowed": is_platform_admin(u)
                or not u.get("company_id")
                or t in allowed
                or (t == "pdf-studio" and has_pdf)
                or (t.startswith("pdf:") and "pdf-studio" in allowed),
            }
            for t in TOOLS
        ]
    }


def company_obj(x: dict[str, Any]) -> dict[str, Any]:
    d = dict(x)
    d["tool_access"] = json.loads(d.get("tool_access") or "[]")
    d["watermark_enabled"] = bool(d.get("watermark_enabled", 1))
    return d


def plan_obj(x: dict[str, Any]) -> dict[str, Any]:
    d = dict(x)
    d["tool_access"] = json.loads(d.get("tool_access") or "[]")
    d["active"] = bool(d.get("active", 1))
    return d


def wm_global() -> dict[str, Any]:
    return {
        "enabled": setting("watermark_enabled", "true") == "true",
        "text": setting("watermark_text", "{company} · Loveneet Suite"),
        "position": setting("watermark_position", "bottom-right"),
        "opacity": float(setting("watermark_opacity", ".35")),
    }


@router.get("/admin/overview")
def overview(r: Request):
    u = current(r)
    roles(u, "super_admin")
    with db() as c:
        counts = {
            k: c.execute(q).fetchone()["n"]
            for k, q in {
                "companies": "SELECT COUNT(*) n FROM companies",
                "active_companies": "SELECT COUNT(*) n FROM companies WHERE status = 'active'",
                "users": "SELECT COUNT(*) n FROM users",
                "active_sessions": "SELECT COUNT(*) n FROM user_sessions WHERE revoked_at IS NULL AND expires_at > ?",
                "plans": "SELECT COUNT(*) n FROM plans",
            }.items()
            if False
        }
        counts = {
            "companies": c.execute("SELECT COUNT(*) n FROM companies").fetchone()["n"],
            "active_companies": c.execute("SELECT COUNT(*) n FROM companies WHERE status = 'active'").fetchone()["n"],
            "users": c.execute("SELECT COUNT(*) n FROM users").fetchone()["n"],
            "active_sessions": c.execute("SELECT COUNT(*) n FROM user_sessions WHERE revoked_at IS NULL AND expires_at > ?", (time.time(),)).fetchone()["n"],
            "plans": c.execute("SELECT COUNT(*) n FROM plans").fetchone()["n"],
        }
        cos = c.execute(
            "SELECT c.*, p.name plan_name, (SELECT COUNT(*) FROM users WHERE company_id = c.id) user_count FROM companies c LEFT JOIN plans p ON p.id = c.plan_id ORDER BY c.created_at DESC"
        ).fetchall()
        plans = c.execute("SELECT * FROM plans ORDER BY created_at DESC").fetchall()
        logs = c.execute("SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100").fetchall()
        login_hist = c.execute("SELECT * FROM login_history ORDER BY id DESC LIMIT 100").fetchall()
        requests = c.execute(
            "SELECT r.*, c.name company_name, p.name plan_name, u.full_name requester_name FROM plan_change_requests r JOIN companies c ON c.id = r.company_id JOIN plans p ON p.id = r.requested_plan_id JOIN users u ON u.id = r.requested_by ORDER BY r.created_at DESC LIMIT 100"
        ).fetchall()
    return {
        "counts": counts,
        "companies": [company_obj(x) for x in cos],
        "plans": [plan_obj(x) for x in plans],
        "logs": [dict(x) for x in logs],
        "login_history": [dict(x) for x in login_hist],
        "plan_requests": [dict(x) for x in requests],
        "tools": TOOLS,
        "labels": json.loads(setting("tool_labels", json.dumps(LABELS))),
        "watermark": wm_global(),
    }


@router.get("/admin/login-history")
def get_login_history(r: Request):
    u = current(r)
    roles(u, "super_admin")
    with db() as c:
        rows = c.execute("SELECT * FROM login_history ORDER BY id DESC LIMIT 200").fetchall()
    return {"login_history": [dict(x) for x in rows]}


@router.post("/admin/users")
def create_local_user(x: LocalUserCreate, r: Request):
    u = current(r)
    roles(u, "super_admin")
    role_map = {"admin": "admin", "super_admin": "super_admin", "manager": "manager", "company_admin": "company_admin", "employee": "employee", "member": "member"}
    role_val = role_map.get(x.role.lower())
    if not role_val:
        raise HTTPException(400, "Invalid role. Choose admin, manager, or employee.")
    pw = x.password or temp_password()
    must_change = 0 if x.password else 1
    with db() as c:
        if c.execute("SELECT 1 FROM users WHERE LOWER(email) = ? OR LOWER(username) = ?", (x.email.lower(), x.username.lower())).fetchone():
            raise HTTPException(409, "Username or email already exists.")
        uid = uuid.uuid4().hex
        c.execute(
            "INSERT INTO users(id, company_id, username, email, full_name, password_hash, role, status, must_change_password, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)",
            (uid, x.company_id or None, x.username.lower(), x.email.lower(), x.full_name, hashpw(pw), role_val, must_change, now()),
        )
    audit(u, "local_user_created", x.company_id, {"username": x.username.lower(), "role": role_val})
    return {"user_id": uid, "username": x.username.lower(), "email": x.email.lower(), "role": role_val, "temporary_password": None if x.password else pw}


@router.post("/admin/users/{uid}/unlock")
def unlock_user(uid: str, r: Request):
    u = current(r)
    roles(u, "super_admin", "company_admin")
    with db() as c:
        target = c.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
        if not target:
            raise HTTPException(404, "User not found.")
        if u["role"] in MANAGER_ROLES and target.get("company_id") != u.get("company_id"):
            raise HTTPException(403, "Cannot unlock users outside your company.")
        c.execute("UPDATE users SET failed_login_attempts = 0, locked_until = NULL, status = 'active' WHERE id = ?", (uid,))
    audit(u, "user_unlocked", target.get("company_id"), {"target": uid})
    return {"ok": True}


@router.post("/admin/companies")
def create_company(x: Company, r: Request):
    u = current(r)
    roles(u, "super_admin")
    if x.status not in {"active", "suspended"} or any(t not in TOOLS for t in x.tool_access):
        raise HTTPException(400, "Invalid company status or tool access.")
    cid = uuid.uuid4().hex
    slug = "-".join(x.name.lower().split())[:80] + "-" + cid[:6]
    pw = temp_password()
    uname = x.admin_email.split("@")[0].lower()
    with db() as c:
        if c.execute("SELECT 1 FROM users WHERE LOWER(email) = ?", (x.admin_email.lower(),)).fetchone():
            raise HTTPException(409, "Email already registered.")
        planrow = c.execute("SELECT * FROM plans WHERE id = ? AND active = 1", (x.plan_id,)).fetchone() if x.plan_id else None
        if x.plan_id and not planrow:
            raise HTTPException(400, "Plan is not active.")
        max_users = planrow["max_users"] if planrow else x.max_users
        tools_list = x.tool_access or (json.loads(planrow["tool_access"]) if planrow else [])
        expiry = (datetime.now(timezone.utc) + timedelta(days=planrow["duration_days"])).isoformat() if planrow else None
        c.execute(
            "INSERT INTO companies(id, name, slug, status, plan_id, max_users, tool_access, plan_started_at, plan_expires_at, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (cid, x.name, slug, x.status, x.plan_id, max_users, json.dumps(tools_list), now() if planrow else None, expiry, now()),
        )
        uid = uuid.uuid4().hex
        c.execute(
            "INSERT INTO users(id, company_id, username, email, full_name, password_hash, role, status, must_change_password, created_at) VALUES(?, ?, ?, ?, ?, ?, 'company_admin', 'active', 1, ?)",
            (uid, cid, uname, x.admin_email.lower(), x.admin_name, hashpw(pw), now()),
        )
    audit(u, "company_created", cid, {"name": x.name, "admin_email": x.admin_email})
    return {"company_id": cid, "company_name": x.name, "admin_email": x.admin_email, "temporary_password": pw}


@router.patch("/admin/companies/{cid}")
def update_company(cid: str, x: dict, r: Request):
    u = current(r)
    roles(u, "super_admin")
    allowed = {"name", "status", "plan_id", "max_users", "tool_access", "plan_started_at", "plan_expires_at"}
    v = {k: z for k, z in x.items() if k in allowed}
    if not v:
        raise HTTPException(400, "No valid changes supplied.")
    if "status" in v and v["status"] not in {"active", "suspended"}:
        raise HTTPException(400, "Invalid status.")
    if "tool_access" in v and any(t not in TOOLS for t in v["tool_access"]):
        raise HTTPException(400, "Unknown tool.")
    if "max_users" in v and not 1 <= int(v["max_users"]) <= 500:
        raise HTTPException(400, "Invalid user limit.")
    if "plan_id" in v and v["plan_id"]:
        with db() as c:
            p = c.execute("SELECT max_users, tool_access, duration_days FROM plans WHERE id = ?", (v["plan_id"],)).fetchone()
        if not p:
            raise HTTPException(400, "Plan not found.")
        v["max_users"] = p["max_users"]
        v["tool_access"] = json.loads(p["tool_access"])
        v["plan_started_at"] = now()
        v["plan_expires_at"] = (datetime.now(timezone.utc) + timedelta(days=p["duration_days"])).isoformat()
    elif "plan_id" in v and v["plan_id"] is None:
        v["plan_started_at"] = None
        v["plan_expires_at"] = None
    with db() as c:
        if not c.execute("SELECT 1 FROM companies WHERE id = ?", (cid,)).fetchone():
            raise HTTPException(404, "Company not found.")
        sets = []
        vals = []
        for k, z in v.items():
            sets.append(k + " = ?")
            vals.append(json.dumps(z) if k == "tool_access" else z)
        c.execute("UPDATE companies SET " + ", ".join(sets) + ", version = version + 1 WHERE id = ?", (*vals, cid))
    audit(u, "company_updated", cid, v)
    return {"ok": True}


@router.post("/admin/plans")
def create_plan(x: Plan, r: Request):
    u = current(r)
    roles(u, "super_admin")
    if any(t not in TOOLS for t in x.tool_access):
        raise HTTPException(400, "Unknown tool in plan.")
    pid = uuid.uuid4().hex
    with db() as c:
        if c.execute("SELECT 1 FROM plans WHERE LOWER(name) = ?", (x.name.lower(),)).fetchone():
            raise HTTPException(409, "Plan name already exists.")
        c.execute(
            "INSERT INTO plans(id, name, description, price, currency, duration_days, max_users, tool_access, active, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (pid, x.name, x.description, x.price, x.currency, x.duration_days, x.max_users, json.dumps(x.tool_access), int(x.active), now()),
        )
    audit(u, "plan_created", None, {"name": x.name})
    return {"id": pid}


@router.patch("/admin/plans/{pid}")
def update_plan(pid: str, x: Plan, r: Request):
    u = current(r)
    roles(u, "super_admin")
    if any(t not in TOOLS for t in x.tool_access):
        raise HTTPException(400, "Unknown tool.")
    with db() as c:
        cur = c.execute(
            "UPDATE plans SET name = ?, description = ?, price = ?, currency = ?, duration_days = ?, max_users = ?, tool_access = ?, active = ?, version = version + 1 WHERE id = ?",
            (x.name, x.description, x.price, x.currency, x.duration_days, x.max_users, json.dumps(x.tool_access), int(x.active), pid),
        )
        if not cur.rowcount:
            raise HTTPException(404, "Plan not found.")
    audit(u, "plan_updated", None, {"id": pid})
    return {"ok": True}


@router.put("/admin/tool-labels")
def labels(x: Labels, r: Request):
    u = current(r)
    roles(u, "super_admin")
    if any(k not in TOOLS or not v.strip() or len(v) > 80 for k, v in x.labels.items()):
        raise HTTPException(400, "Invalid tool ID or label.")
    v = json.loads(setting("tool_labels", json.dumps(LABELS)))
    v.update({k: z.strip() for k, z in x.labels.items()})
    with db() as c:
        if c.is_pg:
            c.execute("INSERT INTO settings(key, value) VALUES('tool_labels', ?) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value", (json.dumps(v),))
        else:
            c.execute("INSERT OR REPLACE INTO settings VALUES('tool_labels', ?)", (json.dumps(v),))
    audit(u, "tool_labels_updated", None, {"count": len(x.labels)})
    return {"ok": True}


@router.put("/admin/watermark")
def watermark(x: Wm, r: Request):
    u = current(r)
    roles(u, "super_admin")
    if x.position not in {"bottom-right", "bottom-left", "top-right", "top-left", "center"}:
        raise HTTPException(400, "Invalid watermark position.")
    vals = {
        "watermark_enabled": str(x.enabled).lower(),
        "watermark_text": x.text,
        "watermark_position": x.position,
        "watermark_opacity": str(x.opacity),
    }
    with db() as c:
        for k, v in vals.items():
            if c.is_pg:
                c.execute("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value", (k, v))
            else:
                c.execute("INSERT OR REPLACE INTO settings VALUES(?, ?)", (k, v))
    audit(u, "watermark_settings_changed", None, vals)
    return {"ok": True}


@router.get("/admin/users")
def all_users(r: Request):
    u = current(r)
    roles(u, "super_admin")
    with db() as c:
        rows = c.execute(
            "SELECT id, company_id, username, email, full_name, role, status, failed_login_attempts, locked_until, last_login, created_at FROM users ORDER BY created_at DESC"
        ).fetchall()
    return {"users": [dict(x) for x in rows]}


@router.get("/company/overview")
def company_overview(r: Request):
    u = current(r)
    roles(u, "company_admin", "member")
    with db() as c:
        co = c.execute(
            "SELECT c.*, p.name plan_name FROM companies c LEFT JOIN plans p ON p.id = c.plan_id WHERE c.id = ?",
            (u["company_id"],),
        ).fetchone() if u.get("company_id") else None
        if u["role"] in MANAGER_ROLES and u.get("company_id"):
            members = c.execute(
                "SELECT id, username, email, full_name, role, status, failed_login_attempts, locked_until, last_login, created_at FROM users WHERE company_id = ? ORDER BY created_at",
                (u["company_id"],),
            ).fetchall()
            logs = c.execute(
                "SELECT action, detail, created_at FROM audit_logs WHERE company_id = ? ORDER BY id DESC LIMIT 50",
                (u["company_id"],),
            ).fetchall()
        else:
            members = c.execute(
                "SELECT id, username, email, full_name, role, status, last_login, created_at FROM users WHERE id = ?",
                (u["id"],),
            ).fetchall()
            logs = []
        plans = c.execute("SELECT id, name, description, price, currency, duration_days, max_users FROM plans WHERE active = 1 ORDER BY price").fetchall()
        reqs = (
            c.execute(
                "SELECT r.*, p.name plan_name FROM plan_change_requests r JOIN plans p ON p.id = r.requested_plan_id WHERE r.company_id = ? ORDER BY r.created_at DESC LIMIT 10",
                (u["company_id"],),
            ).fetchall()
            if u.get("company_id")
            else []
        )
    return {
        "company": company_obj(co) if co else None,
        "members": [dict(x) for x in members],
        "logs": [dict(x) for x in logs],
        "plans": [dict(x) for x in plans],
        "plan_requests": [dict(x) for x in reqs],
    }


@router.get("/company/plans")
def company_plans(r: Request):
    u = current(r)
    roles(u, "company_admin", "member")
    with db() as c:
        rows = c.execute("SELECT id, name, description, price, currency, duration_days, max_users FROM plans WHERE active = 1 ORDER BY price").fetchall()
    return {"plans": [dict(x) for x in rows]}


@router.post("/company/plan-change")
def request_plan_change(x: PlanChange, r: Request):
    u = current(r)
    roles(u, "company_admin")
    with db() as c:
        plan = c.execute("SELECT id FROM plans WHERE id = ? AND active = 1", (x.plan_id,)).fetchone()
        if not plan:
            raise HTTPException(404, "Selected plan is not available.")
        current_plan = c.execute("SELECT plan_id FROM companies WHERE id = ?", (u["company_id"],)).fetchone()
        if current_plan and current_plan["plan_id"] == x.plan_id:
            raise HTTPException(400, "Your company is already on this plan.")
        pending = c.execute("SELECT 1 FROM plan_change_requests WHERE company_id = ? AND status = 'pending'", (u["company_id"],)).fetchone()
        if pending:
            raise HTTPException(409, "Your company already has a pending plan request.")
        rid = uuid.uuid4().hex
        c.execute(
            "INSERT INTO plan_change_requests(id, company_id, requested_plan_id, requested_by, note, status, created_at) VALUES(?, ?, ?, ?, ?, 'pending', ?)",
            (rid, u["company_id"], x.plan_id, u["id"], x.note, now()),
        )
    audit(u, "plan_change_requested", u["company_id"], {"plan_id": x.plan_id, "request_id": rid})
    return {"ok": True, "request_id": rid, "message": "Plan change request sent to the Super Admin for approval."}


@router.patch("/admin/plan-requests/{rid}")
def review_plan_request(rid: str, x: Status, r: Request):
    u = current(r)
    roles(u, "super_admin")
    if x.status not in {"approved", "rejected"}:
        raise HTTPException(400, "Choose approved or rejected.")
    with db() as c:
        req = c.execute("SELECT * FROM plan_change_requests WHERE id = ? AND status = 'pending'", (rid,)).fetchone()
        if not req:
            raise HTTPException(404, "Pending plan request not found.")
        if x.status == "approved":
            plan = c.execute("SELECT * FROM plans WHERE id = ? AND active = 1", (req["requested_plan_id"],)).fetchone()
            if not plan:
                raise HTTPException(400, "Requested plan is no longer active.")
            n = c.execute("SELECT COUNT(*) n FROM users WHERE company_id = ?", (req["company_id"],)).fetchone()["n"]
            if n > plan["max_users"]:
                raise HTTPException(409, f"Company has {n} accounts; requested plan permits {plan['max_users']}.")
            expiry = (datetime.now(timezone.utc) + timedelta(days=plan["duration_days"])).isoformat()
            c.execute(
                "UPDATE companies SET plan_id = ?, max_users = ?, tool_access = ?, plan_started_at = ?, plan_expires_at = ?, version = version + 1 WHERE id = ?",
                (plan["id"], plan["max_users"], plan["tool_access"], now(), expiry, req["company_id"]),
            )
        c.execute("UPDATE plan_change_requests SET status = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?", (x.status, u["id"], now(), rid))
    audit(u, "plan_change_" + x.status, req["company_id"], {"request_id": rid, "plan_id": req["requested_plan_id"]})
    return {"ok": True}


@router.patch("/company/profile")
def profile(x: dict, r: Request):
    u = current(r)
    roles(u, "company_admin")
    name = str(x.get("name", "")).strip()
    if not 2 <= len(name) <= 120:
        raise HTTPException(400, "Company name must be 2–120 characters.")
    with db() as c:
        c.execute("UPDATE companies SET name = ?, version = version + 1 WHERE id = ?", (name, u["company_id"]))
    audit(u, "company_profile_changed", u["company_id"], {"name": name})
    return {"ok": True}


@router.post("/company/users")
def create_member(x: Member, r: Request):
    u = current(r)
    roles(u, "company_admin")
    pw = temp_password()
    cid = u["company_id"]
    uname = (x.username or x.email.split("@")[0]).strip().lower()
    role_val = "employee" if x.role.lower() == "employee" else "member"
    with db() as c:
        co = c.execute("SELECT max_users FROM companies WHERE id = ?", (cid,)).fetchone()
        n = c.execute("SELECT COUNT(*) n FROM users WHERE company_id = ?", (cid,)).fetchone()["n"]
        if n >= co["max_users"]:
            raise HTTPException(403, f"Plan limit is {co['max_users']} total accounts, including the company administrator.")
        if c.execute("SELECT 1 FROM users WHERE LOWER(email) = ?", (x.email.lower(),)).fetchone():
            raise HTTPException(409, "Email already registered.")
        uid = uuid.uuid4().hex
        c.execute(
            "INSERT INTO users(id, company_id, username, email, full_name, password_hash, role, status, must_change_password, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, 'active', 1, ?)",
            (uid, cid, uname, x.email.lower(), x.full_name, hashpw(pw), role_val, now()),
        )
    audit(u, "member_created", cid, {"email": x.email})
    return {"user_id": uid, "email": x.email, "temporary_password": pw}


@router.patch("/company/users/{uid}")
def member_status(uid: str, x: Status, r: Request):
    u = current(r)
    roles(u, "company_admin")
    if x.status not in {"active", "suspended"}:
        raise HTTPException(400, "Invalid status.")
    with db() as c:
        cur = c.execute("UPDATE users SET status = ? WHERE id = ? AND company_id = ? AND role IN ('member', 'employee')", (x.status, uid, u["company_id"]))
        if not cur.rowcount:
            raise HTTPException(404, "Team member not found.")
        if x.status == "suspended":
            _revoke_user_sessions(c, uid)
    audit(u, "member_status_changed", u["company_id"], {"user_id": uid, "status": x.status})
    return {"ok": True}


@router.post("/admin/users/{uid}/reset-password")
def reset_by_admin(uid: str, r: Request):
    u = current(r)
    roles(u, "super_admin", "company_admin")
    pw = temp_password()
    with db() as c:
        target = c.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
        if not target:
            raise HTTPException(404, "User not found.")
        if u["role"] in MANAGER_ROLES and (target["company_id"] != u["company_id"] or target["role"] not in EMPLOYEE_ROLES):
            raise HTTPException(403, "You may reset only your own company team members.")
        setpw(c, uid, pw, True)
    audit(u, "password_reset", target["company_id"], {"target": uid})
    return {"temporary_password": pw}


# ---------------------------------------------------------------------------
# Output Watermarking
# ---------------------------------------------------------------------------

def wm_config(cid: str | None) -> dict[str, Any]:
    g = wm_global()
    if cid:
        with db() as c:
            x = c.execute(
                "SELECT name, watermark_enabled, watermark_text, watermark_position, watermark_opacity FROM companies WHERE id = ?",
                (cid,),
            ).fetchone()
        if x:
            return {"enabled": g["enabled"] and bool(x["watermark_enabled"]), "text": g["text"], "position": g["position"], "opacity": g["opacity"], "company": x["name"]}
    return {**g, "company": "Loveneet Suite"}


def wm_bytes(data: bytes, filename: str, cfg: dict[str, Any], company: str, user: str) -> bytes:
    if not cfg["enabled"] or not data:
        return data
    ext = Path(filename).suffix.lower()
    label = cfg["text"].replace("{company}", company).replace("{user}", user).replace("{date}", datetime.now().strftime("%Y-%m-%d"))[:180]
    if ext == ".pdf":
        import fitz
        doc = fitz.open(stream=data, filetype="pdf")
        for p in doc:
            r = p.rect
            pos = cfg["position"]
            point = {
                "top-left": (28, 30),
                "top-right": (max(28, r.width - 220), 30),
                "center": (max(28, r.width / 2 - 100), r.height / 2),
                "bottom-left": (28, r.height - 24),
            }.get(pos, (max(28, r.width - 220), r.height - 24))
            p.insert_text(point, label, fontsize=9, fontname="helv", color=(0.4, 0.4, 0.4), overlay=True)
        return doc.tobytes(garbage=4, deflate=True)
    if ext in {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"}:
        from PIL import Image, ImageDraw, ImageFont
        im = Image.open(io.BytesIO(data)).convert("RGBA")
        d = ImageDraw.Draw(im)
        f = ImageFont.load_default()
        box = d.textbbox((0, 0), label, font=f)
        w = box[2] - box[0]
        h = box[3] - box[1]
        pos = cfg["position"]
        xy = {
            "top-left": (12, 12),
            "top-right": (max(12, im.width - w - 12), 12),
            "center": ((im.width - w) // 2, (im.height - h) // 2),
            "bottom-left": (12, max(12, im.height - h - 12)),
        }.get(pos, (max(12, im.width - w - 12), max(12, im.height - h - 12)))
        alpha = int(255 * cfg["opacity"])
        d.text(xy, label, font=f, fill=(40, 40, 40, alpha), stroke_width=1, stroke_fill=(255, 255, 255, int(150 * cfg["opacity"])))
        out = io.BytesIO()
        fmt = {".jpg": "JPEG", ".jpeg": "JPEG", ".png": "PNG", ".webp": "WEBP", ".bmp": "BMP", ".tif": "TIFF", ".tiff": "TIFF"}[ext]
        im.convert("RGB" if fmt in {"JPEG", "BMP"} else "RGBA").save(out, format=fmt)
        return out.getvalue()
    if ext == ".docx":
        from docx import Document
        doc = Document(io.BytesIO(data))
        for section in doc.sections:
            section.header.add_paragraph(label)
            section.footer.add_paragraph(label)
        out = io.BytesIO()
        doc.save(out)
        return out.getvalue()
    if ext == ".pptx":
        from pptx import Presentation
        from pptx.dml.color import RGBColor
        from pptx.util import Inches, Pt
        prs = Presentation(io.BytesIO(data))
        for slide in prs.slides:
            box = slide.shapes.add_textbox(Inches(0.2), prs.slide_height - Inches(0.35), prs.slide_width - Inches(0.4), Inches(0.25))
            p = box.text_frame.paragraphs[0]
            p.text = label
            p.font.size = Pt(9)
            p.font.color.rgb = RGBColor(125, 125, 125)
        out = io.BytesIO()
        prs.save(out)
        return out.getvalue()
    if ext in {".xlsx", ".xlsm"}:
        from openpyxl import load_workbook
        from openpyxl.styles import Font
        book = load_workbook(io.BytesIO(data), keep_vba=ext == ".xlsm")
        for sheet in book.worksheets:
            sheet.oddHeader.center.text = label
            sheet.oddFooter.right.text = "Loveneet Suite"
        sheet = book.create_sheet("Document Watermark")
        sheet["A1"] = label
        sheet["A1"].font = Font(size=18, bold=True, color="777777")
        out = io.BytesIO()
        book.save(out)
        return out.getvalue()
    if ext == ".json":
        value = json.loads(data.decode("utf-8"))
        if isinstance(value, dict):
            value["_watermark"] = label
        else:
            value = {"_watermark": label, "data": value}
        return json.dumps(value, ensure_ascii=False, indent=2).encode("utf-8")
    if ext == ".csv":
        text = data.decode("utf-8", errors="replace")
        separator = "" if not text or text.endswith(("\n", "\r")) else "\n"
        return (text + separator + "# Watermark: " + label + "\n").encode("utf-8")
    if ext in {".txt", ".md"}:
        return (label + "\n" + data.decode("utf-8", errors="replace")).encode()
    raise ValueError("Mandatory watermarking is not supported for this file type.")


def watermark_download(data: bytes, filename: str, u: dict[str, Any]) -> bytes:
    cfg = wm_config(u.get("company_id"))
    if not cfg["enabled"]:
        return data
    company = cfg["company"]
    name = u["full_name"]
    if filename.lower().endswith(".zip"):
        src = zipfile.ZipFile(io.BytesIO(data))
        out = io.BytesIO()
        items = src.infolist()
        if len(items) > 10000 or sum(x.file_size for x in items) > 400 * 1024 * 1024:
            raise ValueError("ZIP contents exceed watermark processing limits.")
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
            for item in items:
                if not item.is_dir():
                    if item.file_size > 100 * 1024 * 1024:
                        raise ValueError("An individual ZIP entry exceeds watermark processing limits.")
                    z.writestr(item.filename, wm_bytes(src.read(item.filename), item.filename, cfg, company, name))
        return out.getvalue()
    return wm_bytes(data, filename, cfg, company, name)


# ---------------------------------------------------------------------------
# Security & Watermark ASGI Middlewares
# ---------------------------------------------------------------------------

class AuthMiddleware:
    def __init__(self, app: Any):
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any):
        path_str = scope.get("path", "")
        public_paths = {
            "/api/health",
            "/api/auth/status",
            "/api/auth/setup",
            "/api/auth/login",
            "/api/auth/forgot-password",
            "/api/auth/reset-password",
        }
        if scope["type"] != "http" or not path_str.startswith("/api/") or path_str in public_paths:
            return await self.app(scope, receive, send)

        headers = {k.decode().lower(): v.decode() for k, v in scope.get("headers", [])}
        t = None
        for p in headers.get("cookie", "").split(";"):
            k, sep, v = p.strip().partition("=")
            if sep and k == COOKIE:
                t = v
        u = user_token(t)
        if not u:
            body = b'{"detail":"Authentication required or session expired. Please sign in."}'
            await send({
                "type": "http.response.start",
                "status": 401,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
            })
            await send({"type": "http.response.body", "body": body})
            return

        scope.setdefault("state", {})["auth_user"] = u

        if scope.get("method") in {"POST", "PUT", "PATCH", "DELETE"} and os.getenv("ALLOW_ALL_CORS", "false").lower() != "true":
            client_csrf = headers.get("x-csrf-token", "")
            valid_csrf = bool(client_csrf and hmac.compare_digest(client_csrf, csrf_token(u)))
            if not valid_csrf:
                origin = headers.get("origin")
                if origin:
                    proto = headers.get("x-forwarded-proto", scope.get("scheme", "http")).split(",")[0].strip()
                    host = headers.get("host", "")
                    trusted = {x.strip().rstrip("/") for x in os.getenv("CORS_ORIGINS", "").split(",") if x.strip()}
                    trusted.update({
                        "http://localhost:5173", "http://127.0.0.1:5173",
                        "http://localhost:5174", "http://127.0.0.1:5174",
                        "http://localhost:4173", "http://127.0.0.1:4173",
                        "http://localhost:3000", "http://127.0.0.1:3000",
                    })
                    if host:
                        trusted.add(proto + "://" + host)
                    if origin.rstrip("/") not in trusted:
                        body = b'{"detail":"Request origin is not trusted."}'
                        await send({
                            "type": "http.response.start",
                            "status": 403,
                            "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
                        })
                        await send({"type": "http.response.body", "body": body})
                        return
                elif headers.get("sec-fetch-site") == "cross-site":
                    body = b'{"detail":"Cross-site request rejected."}'
                    await send({
                        "type": "http.response.start",
                        "status": 403,
                        "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
                    })
                    await send({"type": "http.response.body", "body": body})
                    return

        if u["must_change_password"] and path_str not in {"/api/auth/me", "/api/auth/change-password", "/api/auth/logout"}:
            body = b'{"detail":"A password change is required before accessing the workspace."}'
            await send({
                "type": "http.response.start",
                "status": 403,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
            })
            await send({"type": "http.response.body", "body": body})
            return

        if not is_platform_admin(u) and u.get("company_id"):
            tool = None
            if path_str.startswith("/api/pdf-tools/"):
                tool = "pdf:" + path_str.rsplit("/", 1)[-1]
            elif path_str.startswith("/api/collector/"):
                tool = "collector"
            elif path_str.startswith("/api/ppt-template/") or path_str == "/api/excel-to-ppt":
                tool = "excel-ppt"
            elif path_str.startswith("/api/ppt-excel/"):
                tool = "ppt-excel"
            elif path_str.startswith("/api/image-extractor/"):
                tool = "image-extractor"
            else:
                tool = {"/api/convert": "convert", "/api/organize": "organize", "/api/ppt-export": "ppt"}.get(path_str)
            if tool:
                allowed = access(u["company_id"])
                if tool not in allowed and not (tool.startswith("pdf:") and "pdf-studio" in allowed):
                    body = b'{"detail":"This tool is not included in your company plan."}'
                    await send({
                        "type": "http.response.start",
                        "status": 403,
                        "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
                    })
                    await send({"type": "http.response.body", "body": body})
                    return

        await self.app(scope, receive, send)


class WatermarkMiddleware:
    def __init__(self, app: Any):
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any):
        path_str = scope.get("path", "")
        if (
            scope["type"] != "http"
            or not path_str.startswith("/api/")
            or path_str.startswith("/api/auth/")
            or path_str.startswith("/api/image-extractor/")
            or path_str.startswith("/api/files/")
            or path_str.startswith("/api/admin/backups/")
            or path_str == "/api/output/watermark"
        ):
            return await self.app(scope, receive, send)

        u = scope.get("state", {}).get("auth_user")
        if not u:
            return await self.app(scope, receive, send)

        start = None
        parts: list[bytes] = []
        total = 0
        overflow = False

        async def capture(msg: Any):
            nonlocal start, total, overflow
            if msg["type"] == "http.response.start":
                start = msg
                return
            if msg["type"] != "http.response.body":
                return await send(msg)
            if overflow:
                return
            chunk = msg.get("body", b"")
            total += len(chunk)
            if total > 400 * 1024 * 1024:
                overflow = True
                err = b'{"detail":"Output exceeds watermark processing size. Reduce batch size."}'
                await send({
                    "type": "http.response.start",
                    "status": 413,
                    "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(err)).encode())],
                })
                await send({"type": "http.response.body", "body": err})
                return
            parts.append(chunk)
            if msg.get("more_body", False):
                return
            headers = {k.decode().lower(): v.decode() for k, v in (start or {}).get("headers", [])}
            disp = headers.get("content-disposition", "")
            if disp and headers.get("x-watermark-applied") != "1" and (start or {}).get("status", 200) < 400:
                m = re.search(r'filename="?([^";]+)', disp, re.I)
                filename = m.group(1) if m else "output.bin"
                try:
                    data = await run_in_threadpool(watermark_download, b"".join(parts), filename, u)
                except Exception:
                    err = b'{"detail":"Mandatory watermark failed. Download blocked."}'
                    await send({
                        "type": "http.response.start",
                        "status": 500,
                        "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(err)).encode())],
                    })
                    await send({"type": "http.response.body", "body": err})
                    return
                hs = [(k, v) for k, v in start["headers"] if k.lower() not in {b"content-length", b"transfer-encoding"}]
                hs.append((b"content-length", str(len(data)).encode()))
                await send({**start, "headers": hs})
                await send({"type": "http.response.body", "body": data})
            else:
                if start:
                    await send(start)
                await send({"type": "http.response.body", "body": b"".join(parts)})

        await self.app(scope, receive, capture)


@output_router.post("/api/output/watermark")
async def watermark_client_output(request: Request, file: UploadFile = File(...)):
    u = current(request)
    filename = Path(file.filename or "output.bin").name
    data = await file.read(400 * 1024 * 1024 + 1)
    if len(data) > 400 * 1024 * 1024:
        raise HTTPException(413, "Output is too large for watermark processing.")
    try:
        processed = await run_in_threadpool(watermark_download, data, filename, u)
    except Exception:
        raise HTTPException(500, "Mandatory watermark failed. Output was not released.")
    from mimetypes import guess_type
    return StreamingResponse(
        io.BytesIO(processed),
        media_type=guess_type(filename)[0] or "application/octet-stream",
        headers={"Content-Disposition": f'attachment; filename="{filename}"', "X-Watermark-Applied": "1"},
    )
