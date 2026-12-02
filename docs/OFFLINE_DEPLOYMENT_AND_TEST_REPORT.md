# LoveneetSuite – Offline LAN Deployment & Acceptance Test Report

## 1. Architecture Summary

LoveneetSuite now operates as a **100% offline, centralized LAN application**:
- **Central Windows Server**:
  - Hosts the FastAPI backend + pre-built React/Vite frontend (`0.0.0.0:3000`, configurable via `MASTER/webapp/backend/.env`).
  - Runs an isolated PostgreSQL 18 cluster in `LoveneetSuite_Data/Database` on port `5434` (isolated from other system PostgreSQL clusters on `5432` and `5433`).
  - Stores all business documents, product images, customer files, reports, exports, backups, and logs under `LoveneetSuite_Data/` (`LOVENEET_DATA_DIR`).
- **Client Workstations on LAN**:
  - Zero software installation required — open Chrome/Edge to `http://<SERVER-LAN-IP>:3000` (e.g. `http://192.168.1.63:3000`).
  - All workstations share the single central PostgreSQL database and central file storage over LAN.
  - Real-time LAN WebSocket (`/ws/lan-sync`) notifies connected browsers when shared files, users, companies, or settings change.

> `E:\LOVENEET_BUSINESS_SYSTEM` (its port `5433` PostgreSQL cluster and port `8080` Node server) was left completely untouched.

---

## 2. Deployment & Operations Guide

### Configuration (`MASTER/webapp/backend/.env`)
Use `MASTER/webapp/backend/.env.example` as a reference template (secrets are excluded from git):
- `DB_BACKEND=postgres`
- `DATABASE_URL=postgresql://postgres@127.0.0.1:5434/loveneetsuite`
- `LOVENEET_HOST=0.0.0.0`
- `LOVENEET_PORT=3000`
- `LOVENEET_DATA_DIR=C:\...\LoveneetSuite\LoveneetSuite_Data`
- `LOVENEET_BACKUP_SECONDARY_DIR=` *(optional external drive or UNC network share for duplicate backups)*

### Windows Management Scripts (Repository Root)
1. **`START_LOVENEET_SYSTEM.bat`**: Starts PostgreSQL 18 (`LoveneetSuite_Data/Database` on port `5434`), runs idempotent schema migrations, detects the active Windows LAN IPv4 address dynamically, starts the central FastAPI + frontend server on `0.0.0.0:3000` with automatic crash-restart watchdog, and opens the dashboard.
2. **`STOP_LOVENEET_SYSTEM.bat`**: Gracefully stops the server process on port `3000` and runs `pg_ctl stop -m fast` on `LoveneetSuite_Data/Database`.
3. **`CHECK_SERVER_STATUS.bat`**: Verifies PostgreSQL readiness, `/api/health` response, latest verified backup, and displays the LAN URL for client PCs.
4. **`BACKUP_DATABASE.bat`**: Runs `pg_dump --format=custom`, verifies archive readability via `pg_restore --list`, computes SHA-256, records `backup_history`, and atomically commits without overwriting any prior valid backup.
5. **`RESTORE_DATABASE.bat`**: Lists available backups, requires explicit admin confirmation, creates an automatic `pre_restore` safety snapshot first, and restores via `pg_restore --clean --if-exists`.

### Windows Firewall (One-Time on Central Server)
If client PCs on the office Wi-Fi/LAN cannot reach port `3000`, allow inbound TCP port `3000` on the Private/Domain firewall profile:
```bat
netsh advfirewall firewall add rule name="LoveneetSuite LAN Server 3000" dir=in action=allow protocol=TCP localport=3000 profile=private
```

---

## 3. Acceptance Test Results (Observed)

| Check | Scope & Verification | Result |
|---|---|---|
| Full Python Backend Suite (`unittest discover -v tests`) | Auth security, company isolation, Argon2id hashing, lockout after 5 failures -> `423`, admin unlock, RBAC `403`, `/api/files` upload/download across multiple clients, `/api/admin/backups/run` & `restore`, idempotency replay, Image Extractor Pro E2E, static frontend serving | **13/13 Passed** |
| Live PostgreSQL 18 + FastAPI Server (`127.0.0.1:5434`) | Migrated `data/auth.db` preserving existing `super_admin` (`ca0ea198eeff4b17a6c81bcd61aa5e8c`), verified `/api/health` (`ONLINE`, `postgresql`), `pg_dump` backup (`27,552` bytes, verified), `pg_restore` with safety snapshot, post-restore row verification | **Passed** |
| Offline Frontend Bundle (`npm run build`) | Bundled `@fontsource/dm-sans`, `@fontsource/manrope`, `public/tesseract/` (`worker.min.js`, `tesseract-core*.wasm*`, `eng.traineddata.gz`), `public/sw.js`; removed Google Fonts `@import` | **Built cleanly (0 CSS font CDN links)** |
| Frontend Unit Tests | `test_native_image_extractor.mjs` (**3/3 Passed**) and `test_pdf_to_image.mjs` (**5/5 Passed**) | **8/8 Passed** |

---

## 4. Remaining Optional Online Dependencies

All core workflows work 100% offline. The following optional capabilities activate only when explicitly triggered with internet available:
1. **Desktop Auto-Updater (`electron/main.cjs`)**: Startup background GitHub Releases check is disabled by default unless `LOVENEET_ONLINE_UPDATES=true` is set; manual check remains available in Server & Settings.
2. **Optional SMTP Email Reset (`auth.py`)**: Inactive offline unless `SMTP_HOST` / `SMTP_FROM` are configured; primary offline password resets are executed locally by an Administrator in the Admin Console.
3. **External Image URLs inside Excel Sheets (`pptxGenerator.ts`)**: Remote HTTP image links in spreadsheets are skipped cleanly offline while locally embedded/disk images work offline.
