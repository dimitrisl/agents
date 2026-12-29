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

$LanIp = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" -and $_.PrefixOrigin -ne "WellKnown" } |
    Select-Object -First 1 -ExpandProperty IPAddress)

Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "🚀 Launching Phyrexian Forge (Windows)..." -ForegroundColor Cyan
Write-Host "   Backend:  http://127.0.0.1:8000 (proxied via Angular)" -ForegroundColor White
Write-Host "   Local:    http://localhost:4200" -ForegroundColor White
if ($LanIp) {
    Write-Host "   Network:  http://${LanIp}:4200" -ForegroundColor Green
}
Write-Host "=====================================================" -ForegroundColor Cyan

# Start FastAPI backend in a separate PowerShell window (-WorkingDirectory avoids string quoting issues)
Start-Process powershell -WorkingDirectory $ProjectDir -ArgumentList "-NoExit", "-Command", "Write-Host '🚀 FastAPI Backend running on http://127.0.0.1:8000' -ForegroundColor Green; poetry run uvicorn server.main:app --reload --port 8000"

Start-Sleep -Seconds 2

# Start Angular client in the current window (bound to all interfaces for LAN access)
Set-Location "$ProjectDir\client"
Write-Host "`n💻 Starting Angular Client..." -ForegroundColor Green
npm start -- --host 0.0.0.0
