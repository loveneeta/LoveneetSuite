# LoveneetSuite – Offline LAN Migration Audit & Plan (Phase 1)

**Target Codebase:** `LoveneetSuite` (`MASTER/webapp/backend` + `MASTER/webapp/frontend` + root Windows management scripts)  
**Explicit Isolation:** `E:\LOVENEET_BUSINESS_SYSTEM` is a separate ERP system and is **left untouched** (PostgreSQL cluster on port `5433`, HTTP on port `8080` remain isolated).

---

## 1. Existing Architecture Inventory

### Backend (`MASTER/webapp/backend`)
- **Framework:** FastAPI + Uvicorn (`main.py`, `auth.py`, `pdf_tools.py`, `image_extractor_routes.py`, `image_extractor_engine.py`)
- **Database Found:** SQLite (`MASTER/webapp/backend/data/auth.db`, 1 `super_admin` user `admin@loveneetsuite.com`, 5 `settings` rows, 4 `audit_logs` rows)
- **Tools / Modules:**
  - Dashboard (`dashboard`)
  - Image Extractor Pro (`image-extractor` – OOXML & OLE2 media extraction, reports, history)
  - PDF Studio (`pdf-studio` – 25+ local PyMuPDF/LibreOffice/openpyxl/python-pptx tools)
  - File Collector (`collector` – scan/collect/compress local/UNC folders)
  - Image Converter (`convert` – batch Pillow/HEIF resize & format conversion)
  - Image Organizer (`organize` – Excel-driven image sorting & renaming)
  - PPTX Generator / Excel to PPT (`excel-ppt`, `ppt`)
  - PPT to Excel Images (`ppt-excel`)
  - PO PDF to Excel (`pdf-excel`)
  - Super Admin & Company User Management (`AdminConsole`, `CompanyConsole`, role & tool access control, watermarking, audit logs)

### Frontend (`MASTER/webapp/frontend`)
- **Framework:** React 19 + TypeScript + Vite 6 + Electron 45
- **Local Pre-Migration Issues Identified:**
  1. Login UI & API enforcement were disabled in an earlier change; multi-user LAN operation requires local auth, RBAC, session tracking, lockout, login history, and server-side enforcement.
  2. External CDN Google Fonts (`@import url('https://fonts.googleapis.com/...')`) in `src/style.css`.
  3. `tesseract.js` OCR calls (`Tesseract.recognize(..., "eng")`) default to jsDelivr CDN for worker, core WASM, and `eng.traineddata.gz`.
  4. Cloud hosting assumptions (`vercel.json`, `frontend/api/*.py`, `VERCEL` flags, GitHub autoUpdater error messaging, static `127.0.0.1:8000` Electron API URL).
  5. No centralized LAN PostgreSQL database, no scheduled/verified database backup/restore, no LAN real-time WebSocket sync, no network failure distinction (`Internet offline` vs `LAN server unreachable` vs `DB unavailable` vs `Session expired`), no offline Service Worker asset cache.

---

## 2. Dependency Classification

### A. Critical Cloud / Network Dependencies (Replaced / Re-architected)
| Dependency | Location | Replacement Strategy |
|---|---|---|
| Google Fonts HTTPS `@import` | `MASTER/webapp/frontend/src/style.css` | Bundle `@fontsource/dm-sans` and `@fontsource/manrope` locally |
| Tesseract.js CDN worker/core/traineddata | `src/main.tsx`, `src/PptExcelTool.tsx` | Bundle worker, WASM core, and `eng.traineddata.gz` in `public/tesseract/` |
| Vercel deployment assumptions | `vercel.json`, `frontend/api/`, `VERCEL` env checks | Replace default serving with LAN FastAPI + static `dist/` on `0.0.0.0:${PORT}` (default `3000`); keep `api/` only as legacy artifact |
| Single-writer SQLite `auth.db` | `MASTER/webapp/backend/auth.py` | Migrate to local PostgreSQL 18 cluster in `LoveneetSuite_Data/Database` on port `5434` (configurable) with connection pooling, FK constraints, migrations, and full preservation of existing records |
| Removed / bypassed auth gates | `backend/main.py`, `frontend/src/main.tsx`, `AuthPortal.tsx` | Re-enable and harden local Argon2id/PBKDF2 auth, server sessions, lockout, login history, RBAC (`super_admin`/`admin`, `company_admin`/`manager`, `member`/`employee`) |
| Hardcoded Electron `127.0.0.1:8000` URL | `AuthPortal.tsx`, `ImageExtractorTool.tsx`, `PdfStudioTool.tsx`, `main.tsx` | Configurable LAN server URL (`serverConfig.ts`) + centralized API routing |

### B. Static Resources Bundled Locally
- `@fontsource/dm-sans` & `@fontsource/manrope` font weights (`.woff2` bundled into Vite build)
- `lucide-react` icons (already bundled via Vite)
- `tesseract.js` (`worker.min.js`, `tesseract-core-simd*.wasm.js`, `tesseract-core*.wasm.js`, `eng.traineddata.gz`) served from `/tesseract/`
- `pdfjs-dist` worker (`pdf.worker.min.mjs` already bundled by Vite)
- Offline Service Worker (`public/sw.js`) for static bundle/font/wasm caching without caching `/api/*`

### C. Optional External Integrations (Offline-Safe, Non-Blocking)
- Electron `autoUpdater` (`github.com/loveneeta/LoveneetSuite/releases/latest`) — suppressed on startup when offline; manual trigger available when internet is connected
- Optional SMTP email reset (`SMTP_HOST` in `auth.py`) — bypassed gracefully offline; administrator password reset works 100% locally
- External image URL fetching during Excel-to-PPT generation (`pptxGenerator.ts`) — optional; skips with clear offline notice without breaking local file generation

---

## 3. Incremental Migration Checklist

- [x] **Phase 1**: Audit codebase, classify dependencies, create `LoveneetSuite_Data/` hierarchy & pre-migration backup snapshot
- [x] **Phase 2**: Initialize isolated PostgreSQL 18 cluster (`LoveneetSuite_Data/Database`, port `5434`), create schema & migrations, preserve/migrate all `data/auth.db` records, implement pooled DB layer (`db.py`)
- [x] **Phase 3**: Re-enable & upgrade local auth (Argon2id + legacy PBKDF2 auto-upgrade, username/email login, server-side `user_sessions`, expiry, lockout, `login_history`, RBAC, admin reset, password change)
- [x] **Phase 4**: Centralize local file storage under `LoveneetSuite_Data/` (`Documents`, `Product_Images`, `Customer_Files`, `Company_Reports`, `Exports`, `Logs`) with `stored_files` DB metadata and auth-guarded previews/downloads
- [x] **Phase 5**: Remove Google Fonts & Tesseract CDN dependencies, bundle fonts & OCR traineddata locally, add offline Service Worker (`sw.js`), support configurable LAN server URL
- [x] **Phase 6**: Configure centralized LAN FastAPI server (`0.0.0.0:3000`) serving static `dist/` + API + `/ws/lan-sync` WebSocket real-time broadcast + idempotency key safeguard + LAN/Server/DB connection status banner & draft preservation
- [x] **Phase 7**: Implement scheduled/manual PostgreSQL backup (`pg_dump` + verification), restore workflow (`pg_restore` admin-only), backup history API/UI, and Windows scripts (`START_LOVENEET_SYSTEM.bat`, `STOP_LOVENEET_SYSTEM.bat`, `CHECK_SERVER_STATUS.bat`, `BACKUP_DATABASE.bat`, `RESTORE_DATABASE.bat`)
- [x] **Phase 8**: Run full offline integration & multi-user LAN acceptance test suite and produce `docs/OFFLINE_DEPLOYMENT_AND_TEST_REPORT.md`
