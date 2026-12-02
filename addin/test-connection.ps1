# Checks that the CadMcp add-in inside AutoCAD is reachable, the same way cad-mcp-server connects:
# reads %LOCALAPPDATA%\CadMcp\session.json, opens the named pipe, authenticates with the token,
# and lists the open drawings. Read-only: it changes nothing in AutoCAD.
#   powershell -ExecutionPolicy Bypass -File test-connection.ps1
$ErrorActionPreference = "Stop"
$sessionFile = Join-Path $env:LOCALAPPDATA "CadMcp\session.json"
$logFile = Join-Path $env:LOCALAPPDATA "CadMcp\addin.log"

function Fail($msg) {
    Write-Host "NOT CONNECTED: $msg" -ForegroundColor Red
    if (Test-Path $logFile) { Write-Host "`nLast lines of $logFile :"; Get-Content $logFile -Tail 15 }
    exit 1
}

if (-not (Get-Process -Name acad -ErrorAction SilentlyContinue)) { Fail "AutoCAD (acad.exe) is not running." }
if (-not (Test-Path $sessionFile)) { Fail "No session file - the add-in did not start (run CADMCP_STATUS in AutoCAD)." }
$session = Get-Content $sessionFile -Raw | ConvertFrom-Json
$pipeName = $session.pipe -replace '^\\\\\.\\pipe\\', ''

$pipe = New-Object System.IO.Pipes.NamedPipeClientStream(".", $pipeName, [System.IO.Pipes.PipeDirection]::InOut)
try { $pipe.Connect(5000) } catch { Fail "Cannot open pipe $($session.pipe): $($_.Exception.Message)" }

function Send-Rpc($id, $method, $params) {
    $json = @{ jsonrpc = "2.0"; id = $id; method = $method; params = $params } | ConvertTo-Json -Compress -Depth 5
    $body = [System.Text.Encoding]::UTF8.GetBytes($json)
    $pipe.Write([BitConverter]::GetBytes([int]$body.Length), 0, 4)
    $pipe.Write($body, 0, $body.Length)
    $pipe.Flush()
    $hdr = New-Object byte[] 4; $n = 0
    while ($n -lt 4) { $r = $pipe.Read($hdr, $n, 4 - $n); if ($r -le 0) { Fail "Pipe closed by AutoCAD." }; $n += $r }
    $len = [BitConverter]::ToInt32($hdr, 0)
    $buf = New-Object byte[] $len; $n = 0
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($n -lt $len) { $r = $pipe.Read($buf, $n, $len - $n); if ($r -le 0) { Fail "Pipe closed by AutoCAD." }; $n += $r }
    return [System.Text.Encoding]::UTF8.GetString($buf) | ConvertFrom-Json
}

$hello = Send-Rpc 1 "session.hello" @{ token = $session.token; client = "test-connection.ps1"; protocol = 1 }
if ($hello.error) { Fail "Add-in rejected the session: $($hello.error.message)" }
Write-Host "Pipe OK - AutoCAD $($hello.result.acadVersion), add-in $($hello.result.addinVersion)" -ForegroundColor Green

Write-Host "Asking AutoCAD for open drawings (waits until AutoCAD is idle - finish any active command)..."
$list = Send-Rpc 2 "drawing.list" @{}
if ($list.error) { Fail "drawing.list failed: $($list.error.message)" }
$docs = @($list.result.documents)
Write-Host "CONNECTED - $($docs.Count) open drawing(s):" -ForegroundColor Green
foreach ($d in $docs) { Write-Host ("  acad:{0}  {1}{2}" -f $d.docId, $d.name, $(if ($d.active) { "  [active]" } else { "" })) }
$pipe.Dispose()
Write-Host "`nNext: in Claude Desktop ask 'What drawings are open in AutoCAD?' (cad_list_drawings)."
