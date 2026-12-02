@echo off
setlocal enabledelayedexpansion
title Loveneet Suite - Build Windows EXE & Push to GitHub

echo ============================================================
echo   Loveneet Suite v2.0.0 - Windows Installer Build ^& Release
echo ============================================================
echo.

cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js 22+ is required. Install from https://nodejs.org/
    pause
    exit /b 1
)

echo [1/4] Installing frontend and Electron build dependencies...
pushd "MASTER\webapp\frontend"
call npm install
if errorlevel 1 (
    echo [ERROR] npm install failed.
    popd
    pause
    exit /b 1
)

echo.
echo [2/4] Building web bundle and Windows installer (LoveneetSuite-Setup.exe)...
call npm run desktop:dist
if errorlevel 1 (
    echo [ERROR] Windows EXE build failed.
    popd
    pause
    exit /b 1
)
popd

echo.
echo [3/4] Checking generated Windows installer...
if exist "MASTER\dist-electron\LoveneetSuite-Setup.exe" (
    echo [OK] Created: MASTER\dist-electron\LoveneetSuite-Setup.exe
) else (
    echo [WARN] Installer not found in MASTER\dist-electron\. Check build output above.
)

echo.
echo [4/4] Pushing changes and release tag v2.0.0 to GitHub...
where git >nul 2>nul
if errorlevel 1 (
    echo [WARN] Git is not installed. Upload MASTER\dist-electron\LoveneetSuite-Setup.exe manually via the app's Windows App ^& Updates modal or GitHub Releases.
    pause
    exit /b 0
)

git status >nul 2>nul
if errorlevel 1 (
    echo [WARN] This folder is not a Git repository yet. Save/sync with GitHub first, then re-run this script.
    pause
    exit /b 0
)

git add -A
git commit -m "Release v2.0.0: Offline PDF Studio & In-App Windows Updater"
git tag -f v2.0.0
git push origin main
git push origin v2.0.0 --force

echo.
echo ============================================================
echo   Done! GitHub Actions will publish LoveneetSuite-Setup.exe
echo   to https://github.com/loveneeta/LoveneetSuite/releases
echo ============================================================
pause
