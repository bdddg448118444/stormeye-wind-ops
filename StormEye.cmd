@echo off
REM Double-click launcher for the local StormEye build.
REM Installs/builds only when something is missing, then serves on loopback.
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required: https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Installing dependencies...
  call npm ci
  if errorlevel 1 (
    echo npm ci failed.
    pause
    exit /b 1
  )
)

if not exist "dist\index.html" (
  echo Building static bundle...
  call npm run build
  if errorlevel 1 (
    echo Build failed.
    pause
    exit /b 1
  )
)

node scripts\serve-local.mjs %*
