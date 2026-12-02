@echo off
setlocal EnableDelayedExpansion
title LoveneetSuite - Central Server Status Check
color 0E

set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
set "BACKEND_DIR=%ROOT_DIR%\MASTER\webapp\backend"
set "ENV_FILE=%BACKEND_DIR%\.env"

set "LOVENEET_PORT=3000"
set "LOVENEET_PG_PORT=5434"
set "LOVENEET_PG_BIN=C:\Program Files\PostgreSQL\18\bin"
set "LOVENEET_DATA_DIR=%ROOT_DIR%\LoveneetSuite_Data"

if exist "%ENV_FILE%" (
    for /f "usebackq tokens=1,* delims==" %%A in ("%ENV_FILE%") do (
        set "K=%%~A"
        if not "!K!"=="" if not "!K:~0,1!"=="#" (
            if /i "!K!"=="LOVENEET_PORT" set "LOVENEET_PORT=%%~B"
            if /i "!K!"=="LOVENEET_PG_PORT" set "LOVENEET_PG_PORT=%%~B"
            if /i "!K!"=="LOVENEET_PG_BIN" set "LOVENEET_PG_BIN=%%~B"
            if /i "!K!"=="LOVENEET_DATA_DIR" set "LOVENEET_DATA_DIR=%%~B"
        )
    )
)

set "PG_DATA=%LOVENEET_DATA_DIR%\Database"

echo ===============================================================================
echo                LOVENEETSUITE - SERVER ^& DATABASE HEALTH STATUS
echo ===============================================================================
echo.

echo [1] POSTGRESQL DATABASE STATUS (Port %LOVENEET_PG_PORT%):
"%LOVENEET_PG_BIN%\pg_isready.exe" -h 127.0.0.1 -p %LOVENEET_PG_PORT%
"%LOVENEET_PG_BIN%\pg_ctl.exe" status -D "%PG_DATA%"
echo.

echo [2] CENTRAL LAN SERVER STATUS (Port %LOVENEET_PORT%):
netstat -ano | findstr ":%LOVENEET_PORT% " | findstr LISTENING
if %ERRORLEVEL% equ 0 (
    echo     [OK] Server listening on port %LOVENEET_PORT%.
    powershell -NoProfile -Command "try { $r = Invoke-RestMethod 'http://127.0.0.1:%LOVENEET_PORT%/api/health' -TimeoutSec 3; Write-Output ('    Health Status: ' + $r.status + ' | DB: ' + $r.database_backend + ' | LAN URL: ' + $r.lan_url) } catch { Write-Output '    [WARN] Health endpoint unreachable.' }"
) else (
    echo     [STOPPED] Server is not listening on port %LOVENEET_PORT%.
)
echo.

echo [3] LATEST BACKUP ^& STORAGE CHECK:
powershell -NoProfile -Command "$b = '%LOVENEET_DATA_DIR%\Backups'; $latest = Get-ChildItem $b -Filter 'loveneetsuite_backup_*' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1; if ($latest) { Write-Output ('    Latest Backup: ' + $latest.Name + ' (' + [math]::Round($latest.Length/1KB,1) + ' KB) at ' + $latest.LastWriteTime) } else { Write-Output '    Latest Backup: None created yet' }"
echo.

echo [4] LAN ACCESS URL FOR CLIENT WORKSTATIONS:
for /f "usebackq delims=" %%I in (`powershell -NoProfile -Command "$ip = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' -and $_.InterfaceOperationalStatus -eq 'Up' } | Select-Object -First 1 -ExpandProperty IPAddress); if (-not $ip) { $ip = '127.0.0.1' }; Write-Output $ip"`) do echo     http://%%I:%LOVENEET_PORT%
echo ===============================================================================
pause
