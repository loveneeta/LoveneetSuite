@echo off
setlocal EnableDelayedExpansion
title LoveneetSuite - Database Restore
color 06

set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
set "BACKEND_DIR=%ROOT_DIR%\MASTER\webapp\backend"

echo ===============================================================================
echo                LOVENEETSUITE - DATABASE RECOVERY ^& RESTORE
echo ===============================================================================
echo.

pushd "%BACKEND_DIR%"
".\.venv\Scripts\python.exe" -c "from backup_service import get_backup_dir; import pathlib; bdir = get_backup_dir(); files = sorted([p for p in bdir.iterdir() if p.is_file() and p.name.startswith('loveneetsuite_backup_')], key=lambda p: p.stat().st_mtime, reverse=True); print('\nAvailable verified backups:\n'); [print(f'  [{i+1}] {p.name}  ({p.stat().st_size} bytes)') for i, p in enumerate(files)]; exit(1 if not files else 0)"
if %ERRORLEVEL% neq 0 (
    echo No backups found in Backups directory.
    popd
    pause
    exit /b 1
)

echo.
set /p "BNAME=Enter the exact backup filename to restore (e.g. loveneetsuite_backup_....dump): "
if "%BNAME%"=="" (
    echo Cancelled.
    popd
    pause
    exit /b 1
)

set /p "CONFIRM=Type RESTORE to confirm overwriting current database (safety snapshot created first): "
if /i not "%CONFIRM%"=="RESTORE" (
    echo Cancelled.
    popd
    pause
    exit /b 1
)

".\.venv\Scripts\python.exe" -c "import sys; from backup_service import get_backup_dir, restore_backup; f = get_backup_dir() / sys.argv[1]; out = restore_backup(backup_file_path=str(f)); print('[OK] Restored from:', out['restored_from']); print('     Safety snapshot:', out['safety_snapshot'])" "%BNAME%"
set "RC=%ERRORLEVEL%"
popd

if %RC% neq 0 (
    echo [ERROR] Restore failed. Check PostgreSQL logs.
    pause
    exit /b 1
)

echo.
echo ===============================================================================
echo Database restored cleanly. Restart LoveneetSuite server if currently running.
pause
