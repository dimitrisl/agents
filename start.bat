@echo off
setlocal
cd /d "%~dp0"

echo =====================================================
echo 🩸 Starting Phyrexian Forge...
echo =====================================================

if not exist "client\node_modules\" (
    echo ⚠️ Dependencies missing. Running setup first...
    call "%~dp0setup.bat"
) else if not exist ".env" (
    echo ⚠️ Environment file missing. Running setup first...
    call "%~dp0setup.bat"
)

where python >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    python "%~dp0scripts\sync_deps.py"
    if %ERRORLEVEL% NEQ 0 exit /b %ERRORLEVEL%
) else (
    where py >nul 2>nul
    if %ERRORLEVEL% EQU 0 (
        py -3 "%~dp0scripts\sync_deps.py"
        if %ERRORLEVEL% NEQ 0 exit /b %ERRORLEVEL%
    )
)

start "Phyrexian Forge - FastAPI Backend" cmd /k "cd /d "%~dp0" && poetry run uvicorn server.main:app --reload --port 8000"
timeout /t 2 /nobreak >nul

echo Starting Angular Client on http://localhost:4200 (LAN: port 4200)...
cd "%~dp0client"
npm start -- --host 0.0.0.0
