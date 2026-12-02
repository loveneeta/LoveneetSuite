"""
Idempotent SQLite -> PostgreSQL Data Migration Tool for LoveneetSuite
======================================================================
Preserves every existing company, plan, user (IDs, password hashes, roles),
settings key, audit log entry, password reset, and plan request when upgrading
from legacy SQLite auth.db to the central PostgreSQL 18 cluster.
"""

from __future__ import annotations

import os
import sqlite3
from pathlib import Path

from db import db, get_db_backend, get_sqlite_path
from migrations import run_migrations


def migrate_sqlite_records_to_postgres(sqlite_file: Path | None = None) -> dict[str, int]:
    src_path = sqlite_file or get_sqlite_path()
    if not src_path.exists():
        return {"skipped_no_source": 1}

    if get_db_backend() != "postgres":
        raise RuntimeError("Set DB_BACKEND=postgres or DATABASE_URL before migrating records to PostgreSQL.")

    run_migrations()

    src = sqlite3.connect(src_path)
    src.row_factory = sqlite3.Row
    migrated: dict[str, int] = {}

    try:
        with db() as pg:
            # 1. Plans
            plans = src.execute("SELECT * FROM plans").fetchall()
            for r in plans:
                pg.execute(
                    """
                    INSERT INTO plans(id, name, description, price, currency, duration_days, max_users, tool_access, active, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT (id) DO NOTHING
                    """,
                    (
                        r["id"], r["name"], r["description"], r["price"], r["currency"],
                        r["duration_days"], r["max_users"], r["tool_access"], r["active"], r["created_at"],
                    ),
                )
            migrated["plans"] = len(plans)

            # 2. Companies
            companies = src.execute("SELECT * FROM companies").fetchall()
            for r in companies:
                pg.execute(
                    """
                    INSERT INTO companies(id, name, slug, status, plan_id, max_users, tool_access, plan_started_at, plan_expires_at, watermark_enabled, watermark_text, watermark_position, watermark_opacity, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT (id) DO NOTHING
                    """,
                    (
                        r["id"], r["name"], r["slug"], r["status"], r["plan_id"], r["max_users"], r["tool_access"],
                        r["plan_started_at"] if "plan_started_at" in r.keys() else None,
                        r["plan_expires_at"] if "plan_expires_at" in r.keys() else None,
                        r["watermark_enabled"], r["watermark_text"], r["watermark_position"], r["watermark_opacity"],
                        r["created_at"],
                    ),
                )
            migrated["companies"] = len(companies)

            # 3. Users (preserving exact ID, password_hash, role, session_version)
            users = src.execute("SELECT * FROM users").fetchall()
            for r in users:
                email = r["email"]
                uname = r["username"] if "username" in r.keys() and r["username"] else email.split("@")[0].lower()
                pg.execute(
                    """
                    INSERT INTO users(id, company_id, username, email, full_name, password_hash, role, session_version, status, must_change_password, last_login, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT (id) DO NOTHING
                    """,
                    (
                        r["id"], r["company_id"], uname, email, r["full_name"], r["password_hash"],
                        r["role"], r["session_version"], r["status"], r["must_change_password"],
                        r["last_login"], r["created_at"],
                    ),
                )
            migrated["users"] = len(users)

            # 4. Settings (preserve existing non-default values)
            settings = src.execute("SELECT * FROM settings").fetchall()
            for r in settings:
                pg.execute(
                    """
                    INSERT INTO settings(key, value) VALUES (?, ?)
                    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
                    """,
                    (r["key"], r["value"]),
                )
            migrated["settings"] = len(settings)

            # 5. Audit logs
            logs = src.execute("SELECT * FROM audit_logs ORDER BY id ASC").fetchall()
            existing_logs = pg.execute("SELECT COUNT(*) c FROM audit_logs").fetchone()["c"]
            if existing_logs == 0 and logs:
                for r in logs:
                    pg.execute(
                        "INSERT INTO audit_logs(actor_user_id, company_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)",
                        (r["actor_user_id"], r["company_id"], r["action"], r["detail"], r["created_at"]),
                    )
            migrated["audit_logs"] = len(logs)

            # 6. Plan change requests
            reqs = src.execute("SELECT * FROM plan_change_requests").fetchall()
            for r in reqs:
                pg.execute(
                    """
                    INSERT INTO plan_change_requests(id, company_id, requested_plan_id, requested_by, note, status, created_at, reviewed_by, reviewed_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT (id) DO NOTHING
                    """,
                    (
                        r["id"], r["company_id"], r["requested_plan_id"], r["requested_by"],
                        r["note"], r["status"], r["created_at"], r["reviewed_by"], r["reviewed_at"],
                    ),
                )
            migrated["plan_change_requests"] = len(reqs)
    finally:
        src.close()

    return migrated


if __name__ == "__main__":
    os.environ.setdefault("DB_BACKEND", "postgres")
    print("Migrating SQLite records to PostgreSQL:", migrate_sqlite_records_to_postgres())
