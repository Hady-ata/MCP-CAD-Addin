# Builds the add-in and installs it as an AutoCAD autoload bundle for the current user.
#   powershell -ExecutionPolicy Bypass -File install-bundle.ps1          (from the addin folder)
#   powershell -ExecutionPolicy Bypass -File addin\install-bundle.ps1    (from the repo root)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

# AutoCAD keeps the loaded DLL locked, so it can't be replaced while AutoCAD runs
# (this includes an acad.exe left behind after a crash).
$acad = Get-Process -Name acad -ErrorAction SilentlyContinue
if ($acad) {
    Write-Host "AutoCAD is running (acad.exe PID $($acad.Id -join ', ')) and has the add-in DLL locked." -ForegroundColor Yellow
    Write-Host "Close AutoCAD, or end leftover acad.exe processes in Task Manager, then run this script again." -ForegroundColor Yellow
    Write-Host "To force it:  Get-Process acad | Stop-Process   (unsaved drawings will be lost)"
    exit 1
}

dotnet build "$here\CadMcp.Addin\CadMcp.Addin.csproj" -c Release
if ($LASTEXITCODE -ne 0) { throw "Build failed." }

$bundle = Join-Path $env:APPDATA "Autodesk\ApplicationPlugins\CadMcp.bundle"
New-Item -ItemType Directory -Force -Path "$bundle\Contents" | Out-Null
Copy-Item "$here\PackageContents.xml" "$bundle\PackageContents.xml" -Force
Copy-Item "$here\CadMcp.Addin\bin\Release\net8.0-windows\CadMcp.Addin.dll" "$bundle\Contents\" -Force
Write-Host "Installed to $bundle." -ForegroundColor Green
Write-Host "Start AutoCAD and run CADMCP_STATUS - it should print the log path ($env:LOCALAPPDATA\CadMcp\addin.log)."
