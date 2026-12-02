# Builds the add-in and installs it as an AutoCAD autoload bundle for the current user.
#   powershell -ExecutionPolicy Bypass -File install-bundle.ps1
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
dotnet build "$here\CadMcp.Addin\CadMcp.Addin.csproj" -c Release
$bundle = Join-Path $env:APPDATA "Autodesk\ApplicationPlugins\CadMcp.bundle"
New-Item -ItemType Directory -Force -Path "$bundle\Contents" | Out-Null
Copy-Item "$here\PackageContents.xml" "$bundle\PackageContents.xml" -Force
Copy-Item "$here\CadMcp.Addin\bin\Release\net8.0-windows\CadMcp.Addin.dll" "$bundle\Contents\" -Force
Write-Host "Installed to $bundle. Restart AutoCAD, then run CADMCP_STATUS."
