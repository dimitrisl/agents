# ==============================================================================
# 🩸 Phyrexian Forge - Start Script (Windows PowerShell)
# Launches FastAPI backend on port 8000 and Angular frontend on port 4200.
# ==============================================================================

$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectDir

if (-not (Test-Path "client\node_modules") -or -not (Test-Path ".env")) {
    Write-Host "⚠️ Project is not set up yet. Running .\setup.ps1 first..." -ForegroundColor Yellow
    & "$ProjectDir\setup.ps1"
}

# Automatically install new/changed Poetry or npm packages after git pull / branch switches
if (Get-Command python -ErrorAction SilentlyContinue) {
    & python "$ProjectDir\scripts\sync_deps.py"
    if ($LASTEXITCODE -ne 0) { Exit $LASTEXITCODE }
} elseif (Get-Command py -ErrorAction SilentlyContinue) {
    & py -3 "$ProjectDir\scripts\sync_deps.py"
    if ($LASTEXITCODE -ne 0) { Exit $LASTEXITCODE }
}

Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "🚀 Launching Phyrexian Forge (Windows)..." -ForegroundColor Cyan
Write-Host "   Backend:  http://localhost:8000" -ForegroundColor White
Write-Host "   Frontend: http://localhost:4200" -ForegroundColor White
Write-Host "=====================================================" -ForegroundColor Cyan

# Start FastAPI backend in a separate PowerShell window (-WorkingDirectory avoids string quoting issues)
Start-Process powershell -WorkingDirectory $ProjectDir -ArgumentList "-NoExit", "-Command", "Write-Host '🚀 FastAPI Backend running on http://localhost:8000' -ForegroundColor Green; poetry run uvicorn server.main:app --reload --port 8000"

Start-Sleep -Seconds 2

# Start Angular client in the current window
Set-Location "$ProjectDir\client"
Write-Host "`n💻 Starting Angular Client..." -ForegroundColor Green
npm start
