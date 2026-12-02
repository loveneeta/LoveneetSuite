"""
Database Connectivity & Connection Pool Adapter for LoveneetSuite
==================================================================
Supports local PostgreSQL 18 (centralized multi-user LAN mode, default)
and SQLite WAL (isolated unit tests / lightweight single-process fallback).
"""

from __future__ import annotations

import os
import queue
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any

_EXPLICIT_SQLITE_ENV = bool(os.environ.get("LOVENEET_AUTH_DB") and not os.environ.get("DATABASE_URL") and not os.environ.get("DB_BACKEND"))

try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parent / ".env")
except Exception:
    pass

try:
    import psycopg
    from psycopg.rows import dict_row
except ImportError:
    psycopg = None  # type: ignore
    dict_row = None  # type: ignore


BACKEND_DIR = Path(__file__).resolve().parent
DEFAULT_SQLITE_PATH = BACKEND_DIR / "data" / "auth.db"


def get_db_backend() -> str:
    if _EXPLICIT_SQLITE_ENV:
        return "sqlite"
    explicit = os.getenv("DB_BACKEND", "").strip().lower()
    if explicit in {"postgres", "postgresql"}:
        return "postgres"
    if explicit == "sqlite":
        return "sqlite"
    # If isolated LOVENEET_AUTH_DB is set without DATABASE_URL (e.g. legacy tests), honor SQLite
    if os.getenv("LOVENEET_AUTH_DB") and not os.getenv("DATABASE_URL"):
        return "sqlite"
    if os.getenv("DATABASE_URL", "").startswith(("postgres://", "postgresql://")):
        return "postgres"
    return "sqlite"


def get_database_url() -> str:
    if os.getenv("DATABASE_URL"):
        return os.getenv("DATABASE_URL", "")
    pg_host = os.getenv("LOVENEET_PG_HOST", "127.0.0.1")
    pg_port = os.getenv("LOVENEET_PG_PORT", "5434")
    pg_user = os.getenv("LOVENEET_PG_USER", "postgres")
    pg_db = os.getenv("LOVENEET_PG_DB", "loveneetsuite")
    pg_pass = os.getenv("LOVENEET_PG_PASSWORD", "")
    if pg_pass:
        return f"postgresql://{pg_user}:{pg_pass}@{pg_host}:{pg_port}/{pg_db}"
    return f"postgresql://{pg_user}@{pg_host}:{pg_port}/{pg_db}"


def get_sqlite_path() -> Path:
    p = Path(os.getenv("LOVENEET_AUTH_DB") or DEFAULT_SQLITE_PATH)
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


class _FlexRow(dict):
    """Dict row that also supports integer positional indexing like sqlite3.Row."""

    def __getitem__(self, key: Any) -> Any:
        if isinstance(key, int):
            return list(self.values())[key]
        return super().__getitem__(key)


def _wrap_row(row: Any) -> Any:
    if row is None:
        return None
    return _FlexRow(row)


class _CompatCursor:
    """Normalizes cursor results across psycopg and sqlite3."""

    def __init__(self, cur: Any, is_pg: bool):
        self._cur = cur
        self._is_pg = is_pg

    @property
    def rowcount(self) -> int:
        return self._cur.rowcount

    @property
    def lastrowid(self) -> int | None:
        return getattr(self._cur, "lastrowid", None)

    def fetchone(self) -> Any:
        return _wrap_row(self._cur.fetchone())

    def fetchall(self) -> list[Any]:
        return [_wrap_row(r) for r in self._cur.fetchall()]

    def __iter__(self):
        return iter(self.fetchall())


def _translate_sql(sql: str, is_pg: bool) -> str:
    if not is_pg:
        return sql
    # Convert ? positional parameters to %s safely (outside quoted strings)
    out: list[str] = []
    in_single = False
    i = 0
    while i < len(sql):
        ch = sql[i]
        if ch == "'":
            if in_single and i + 1 < len(sql) and sql[i + 1] == "'":
                out.append("''")
                i += 2
                continue
            in_single = not in_single
            out.append(ch)
        elif ch == "?" and not in_single:
            out.append("%s")
        elif ch == "%" and not in_single:
            out.append("%%")
        else:
            out.append(ch)
        i += 1
    return "".join(out)


class _CompatConnection:
    """Unified transactional connection interface for PostgreSQL & SQLite."""

    def __init__(self, raw_conn: Any, is_pg: bool):
        self._conn = raw_conn
        self.is_pg = is_pg

    def execute(self, sql: str, params: tuple[Any, ...] | list[Any] | None = None) -> _CompatCursor:
        tsql = _translate_sql(sql, self.is_pg)
        if params is None:
            cur = self._conn.execute(tsql)
        else:
            cur = self._conn.execute(tsql, tuple(params))
        return _CompatCursor(cur, self.is_pg)

    def executescript(self, script: str) -> None:
        if not self.is_pg:
            self._conn.executescript(script)
            return
        for stmt in script.split(";"):
            clean = stmt.strip()
            if clean:
                self._conn.execute(clean)

    def commit(self) -> None:
        self._conn.commit()

    def rollback(self) -> None:
        self._conn.rollback()


class _PgPool:
    def __init__(self, max_size: int = 20):
        self._url = ""
        self._pool: queue.LifoQueue[Any] = queue.LifoQueue(maxsize=max_size)
        self._lock = threading.Lock()

    def _ensure_url(self, url: str) -> None:
        if self._url != url:
            with self._lock:
                if self._url != url:
                    self.close_all()
                    self._url = url

    def acquire(self) -> Any:
        if psycopg is None:
            raise RuntimeError("psycopg is not installed in the backend Python environment.")
        url = get_database_url()
        self._ensure_url(url)
        while True:
            try:
                conn = self._pool.get_nowait()
            except queue.Empty:
                break
            try:
                if not conn.closed:
                    conn.execute("SELECT 1")
                    return conn
            except Exception:
                try:
                    conn.close()
                except Exception:
                    pass
        return psycopg.connect(url, row_factory=dict_row, autocommit=False, connect_timeout=5)

    def release(self, conn: Any) -> None:
        try:
            if conn.closed:
                return
            try:
                conn.rollback()
            except Exception:
                conn.close()
                return
            self._pool.put_nowait(conn)
        except queue.Full:
            try:
                conn.close()
            except Exception:
                pass

    def close_all(self) -> None:
        while True:
            try:
                c = self._pool.get_nowait()
                try:
                    c.close()
                except Exception:
                    pass
            except queue.Empty:
                break


_PG_POOL = _PgPool(max_size=24)


@contextmanager
def db():
    """Yield a transactional database connection (auto-commit / auto-rollback)."""
    backend = get_db_backend()
    if backend == "postgres":
        raw = _PG_POOL.acquire()
        compat = _CompatConnection(raw, is_pg=True)
        try:
            yield compat
            raw.commit()
        except Exception:
            try:
                raw.rollback()
            except Exception:
                pass
            raise
        finally:
            _PG_POOL.release(raw)
    else:
        raw = sqlite3.connect(get_sqlite_path(), timeout=20)
        raw.row_factory = sqlite3.Row
        raw.execute("PRAGMA foreign_keys=ON")
        raw.execute("PRAGMA journal_mode=WAL")
        compat = _CompatConnection(raw, is_pg=False)
        try:
            yield compat
            raw.commit()
        except Exception:
            raw.rollback()
            raise
        finally:
            raw.close()


def check_db_health() -> dict[str, Any]:
    backend = get_db_backend()
    t0 = time.perf_counter()
    try:
        with db() as conn:
            conn.execute("SELECT 1").fetchone()
        return {
            "connected": True,
            "backend": "postgresql" if backend == "postgres" else "sqlite",
            "latency_ms": round((time.perf_counter() - t0) * 1000, 2),
            "error": None,
        }
    except Exception as exc:
        return {
            "connected": False,
            "backend": "postgresql" if backend == "postgres" else "sqlite",
            "latency_ms": round((time.perf_counter() - t0) * 1000, 2),
            "error": str(exc),
        }
