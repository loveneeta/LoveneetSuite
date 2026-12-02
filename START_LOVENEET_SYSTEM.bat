@echo off
setlocal EnableDelayedExpansion
title LoveneetSuite - Central LAN Server Console
color 0B

set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
set "BACKEND_DIR=%ROOT_DIR%\MASTER\webapp\backend"
set "ENV_FILE=%BACKEND_DIR%\.env"

:: Configurable defaults (overridden cleanly by MASTER\webapp\backend\.env)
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
set "LOG_DIR=%LOVENEET_DATA_DIR%\Logs"
if not exist "%PG_DATA%" mkdir "%PG_DATA%"
if not exist "%LOG_DIR%" mkdir "%LOG_DIR%"

echo ===============================================================================
echo            LOVENEETSUITE - OFFLINE CENTRAL LAN SERVER STARTUP
echo ===============================================================================
echo.

:: [1/4] Initialize & Start PostgreSQL Cluster
echo [1/4] Checking Local PostgreSQL Database (Port %LOVENEET_PG_PORT%)...
if not exist "%PG_DATA%\PG_VERSION" (
    echo       Initializing fresh database cluster in %PG_DATA%...
    "%LOVENEET_PG_BIN%\initdb.exe" -D "%PG_DATA%" -U postgres -A trust -E UTF8 --locale=C >> "%LOG_DIR%\postgres_init.log" 2>&1
    echo port = %LOVENEET_PG_PORT%>> "%PG_DATA%\postgresql.conf"
    echo listen_addresses = '127.0.0.1'>> "%PG_DATA%\postgresql.conf"
    echo max_connections = 100>> "%PG_DATA%\postgresql.conf"
)

"%LOVENEET_PG_BIN%\pg_isready.exe" -h 127.0.0.1 -p %LOVENEET_PG_PORT% >nul 2>&1
if %ERRORLEVEL% equ 0 (
    echo       [OK] PostgreSQL is already running on port %LOVENEET_PG_PORT%.
) else (
    echo       Starting PostgreSQL cluster...
    "%LOVENEET_PG_BIN%\pg_ctl.exe" start -D "%PG_DATA%" -l "%LOG_DIR%\postgres.log" -w >nul 2>&1
    "%LOVENEET_PG_BIN%\pg_isready.exe" -h 127.0.0.1 -p %LOVENEET_PG_PORT% >nul 2>&1
    if %ERRORLEVEL% equ 0 (
        echo       [OK] PostgreSQL started on 127.0.0.1:%LOVENEET_PG_PORT%.
    ) else (
        echo       [ERROR] Failed to start PostgreSQL. Check %LOG_DIR%\postgres.log
        pause
        exit /b 1
    )
)

"%LOVENEET_PG_BIN%\psql.exe" -h 127.0.0.1 -p %LOVENEET_PG_PORT% -U postgres -d postgres -tc "SELECT 1 FROM pg_database WHERE datname='loveneetsuite'" | findstr /C:"1" >nul
if %ERRORLEVEL% neq 0 (
    "%LOVENEET_PG_BIN%\createdb.exe" -h 127.0.0.1 -p %LOVENEET_PG_PORT% -U postgres loveneetsuite
)

:: [2/4] Run Database Migrations & Verification
echo [2/4] Verifying Schema Migrations...
pushd "%BACKEND_DIR%"
".\.venv\Scripts\python.exe" -c "from migrations import run_migrations; print('Migrations synced:', run_migrations())"
if %ERRORLEVEL% neq 0 (
    echo       [ERROR] Database migration check failed.
    popd
    pause
    exit /b 1
)
popd

:: [3/4] Detect Current Office LAN IP dynamically
echo [3/4] Detecting LAN IPv4 Address...
set "LAN_IP=127.0.0.1"
for /f "usebackq delims=" %%I in (`powershell -NoProfile -Command "$ip = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' -and $_.InterfaceOperationalStatus -eq 'Up' } | Select-Object -First 1 -ExpandProperty IPAddress); if (-not $ip) { $ip = '127.0.0.1' }; Write-Output $ip"`) do set "LAN_IP=%%I"
echo       [OK] LAN Access URL: http://%LAN_IP%:%LOVENEET_PORT%
echo.

:: [4/4] Start FastAPI + Static Frontend Server (Auto-Restart Watchdog)
echo [4/4] Starting Central LAN Web ^& API Server on Port %LOVENEET_PORT%...
echo ===============================================================================
echo   Local Server Browser:     http://localhost:%LOVENEET_PORT%
echo   Office Client Browsers:   http://%LAN_IP%:%LOVENEET_PORT%
echo   Storage Root:             %LOVENEET_DATA_DIR%
echo.
echo   * Works 100%% offline without internet.
echo   * Keep this window open while office workstations are connected.
echo   * To stop cleanly, run STOP_LOVENEET_SYSTEM.bat or press Ctrl+C.
echo ===============================================================================

start "" "http://localhost:%LOVENEET_PORT%"

:SERVER_LOOP
pushd "%BACKEND_DIR%"
".\.venv\Scripts\python.exe" -m uvicorn main:app --host 0.0.0.0 --port %LOVENEET_PORT% --log-level info
set "EXIT_CODE=%ERRORLEVEL%"
popd
echo [%date% %time%] Server exited with code %EXIT_CODE%. Restarting in 3 seconds... >> "%LOG_DIR%\server_watchdog.log"
if "%EXIT_CODE%"=="0" goto :EOF
echo Server exited unexpectedly (code %EXIT_CODE%). Restarting in 3s...
timeout /t 3 /nobreak >nul
goto :SERVER_LOOP
