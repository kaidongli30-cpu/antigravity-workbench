@echo off
setlocal
cd /d "%~dp0"
where node.exe >nul 2>nul || (echo Install Node.js 24 or newer, then open this file again. & pause & exit /b 1)
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" || (echo Node.js 24 or newer is required. & pause & exit /b 1)
where agy.exe >nul 2>nul || (echo agy.exe was not found in PATH. & pause & exit /b 1)
if not exist "node_modules\.workbench-ready" (
  call npm.cmd ci --no-fund --no-audit --fetch-retries=0
  if errorlevel 1 (
    echo Retrying the official npm registry directly for this installation.
    call npm.cmd ci --registry=https://registry.npmjs.org --noproxy=registry.npmjs.org --fetch-retries=0 --no-fund --no-audit
    if errorlevel 1 (pause & exit /b 1)
  )
  type nul > "node_modules\.workbench-ready"
)
node server.mjs --open
if errorlevel 1 pause
