@echo off
setlocal EnableDelayedExpansion
title Stop LoveneetSuite Central Server
color 0C

set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
set "BACKEND_DIR=%ROOT_DIR%\MASTER\webapp\backend"
set "ENV_FILE=%BACKEND_DIR%\.env"

set "LOVENEET_PORT=3000"
set "LOVENEET_PG_BIN=C:\Program Files\PostgreSQL\18\bin"
set "LOVENEET_DATA_DIR=%ROOT_DIR%\LoveneetSuite_Data"

if exist "%ENV_FILE%" (
    for /f "usebackq tokens=1,* delims==" %%A in ("%ENV_FILE%") do (
        set "K=%%~A"
        if not "!K!"=="" if not "!K:~0,1!"=="#" (
            if /i "!K!"=="LOVENEET_PORT" set "LOVENEET_PORT=%%~B"
            if /i "!K!"=="LOVENEET_PG_BIN" set "LOVENEET_PG_BIN=%%~B"
            if /i "!K!"=="LOVENEET_DATA_DIR" set "LOVENEET_DATA_DIR=%%~B"
        )
    )
)

set "PG_DATA=%LOVENEET_DATA_DIR%\Database"

echo ===============================================================================
echo                STOPPING LOVENEETSUITE CENTRAL LAN SERVER
echo ===============================================================================
echo.

echo [1/2] Stopping LoveneetSuite Web/API Server on port %LOVENEET_PORT%...
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":%LOVENEET_PORT% " ^| findstr LISTENING') do (
    taskkill /F /PID %%a >nul 2>&1
    echo       Stopped server PID %%a.
)

echo [2/2] Stopping LoveneetSuite PostgreSQL cluster (%PG_DATA%)...
"%LOVENEET_PG_BIN%\pg_ctl.exe" stop -D "%PG_DATA%" -m fast >nul 2>&1
echo       PostgreSQL stopped cleanly.

echo.
echo ===============================================================================
echo               LOVENEETSUITE SHUT DOWN CLEANLY.
echo ===============================================================================
timeout /t 3
