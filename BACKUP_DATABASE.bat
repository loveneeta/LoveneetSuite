@echo off
setlocal
title LoveneetSuite - Database Backup
color 0A

set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
set "BACKEND_DIR=%ROOT_DIR%\MASTER\webapp\backend"

echo ===============================================================================
echo                LOVENEETSUITE - VERIFIED DATABASE BACKUP
echo ===============================================================================
echo.

pushd "%BACKEND_DIR%"
".\.venv\Scripts\python.exe" -c "from migrations import run_migrations; from backup_service import create_backup; run_migrations(); b = create_backup(trigger_type='manual_bat', notes='Created via BACKUP_DATABASE.bat'); print('[OK] Backup created & verified:'); print('     File:  ', b['backup_path']); print('     Size:  ', b['size_bytes'], 'bytes'); print('     SHA256:', b['sha256'])"
set "RC=%ERRORLEVEL%"
popd

if %RC% neq 0 (
    echo.
    echo [ERROR] Backup failed. Existing valid backups were NOT overwritten.
    pause
    exit /b 1
)

echo.
echo ===============================================================================
pause
