[CmdletBinding()]
param(
    [ValidateRange(1024,65535)][int]$Port = 8080,
    [switch]$Check,
    [switch]$Offline,
    [switch]$Interactive,
    [switch]$NoBrowser
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$old = @{}
Push-Location -LiteralPath $root
try {
    # Isolate the development server from any inherited deployment configuration.
    foreach ($item in (Get-ChildItem Env: | Where-Object { $_.Name -like "PIXORA_*" -or $_.Name -eq "RUST_LOG" })) {
        $old[$item.Name] = $item.Value
        [Environment]::SetEnvironmentVariable($item.Name,$null,"Process")
    }
    $data = Join-Path $root "tmp/dev-$Port"
    $env:PIXORA_DATA_DIR = $data
    $env:PIXORA_DB_DRIVER = "sqlite"
    $env:PIXORA_DB_DSN = Join-Path $data "pixora.db"
    $env:PIXORA_BIND = "127.0.0.1:$Port"
    $env:PIXORA_BASE_URL = "http://127.0.0.1:$Port"
    $env:PIXORA_SECURE_COOKIES = "false"
    $env:PIXORA_WEB_DIR = Join-Path $root "web/dist"
    $env:RUST_LOG = "info,pixora=debug"
    foreach ($tool in "node.exe","npm.cmd","cargo.exe") {
        if (!(Get-Command $tool -ErrorAction SilentlyContinue)) {
            throw "Missing $tool. Install Node.js and Rust, then reopen this launcher."
        }
    }
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,$Port)
    try { $listener.Start() }
    catch { throw "Port $Port unavailable. Try start-debug.cmd -Port $($Port + 1)" }
    finally { $listener.Stop() }
    $flags = @()
    if ($Offline) { $flags += "--offline" }
    if (-not (Test-Path "web/node_modules/esbuild/package.json") -or -not (Test-Path "web/node_modules/typescript/package.json")) {
        & npm.cmd --prefix web ci @flags
        if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
    }
    & node web/build.mjs
    if ($LASTEXITCODE -ne 0) { throw "Web build failed" }
    & cargo build --locked -p pixora-server @flags
    if ($LASTEXITCODE -ne 0) { throw "Rust build failed" }
    $target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $root "target" }
    $exe = (Resolve-Path -LiteralPath (Join-Path $target "debug/pixora.exe")).ProviderPath
    if ($Interactive -and !$Check) {
        $server = $watcher = $null
        try {
            New-Item -ItemType Directory -Force -Path $data | Out-Null
            $server = Start-Process -FilePath $exe -NoNewWindow -PassThru
            $ready = $false
            for ($n = 0; $n -lt 100; $n++) {
                Start-Sleep -Milliseconds 300
                if ($server.HasExited) { throw "Pixora stopped during startup." }
                & $exe --health-probe 2>$null
                if ($LASTEXITCODE -eq 0 -and !$server.HasExited) { $ready = $true; break }
            }
            if (!$ready) { throw "Pixora startup timed out." }
            $watcher = Start-Process -FilePath node.exe -ArgumentList "web/build.mjs","--watch" -NoNewWindow -PassThru
            $url = $env:PIXORA_BASE_URL
            $token = Join-Path $data "install.token"
            if (Test-Path -LiteralPath $token) {
                # The web router detects first-time installation automatically.
                Write-Host "First run only - installation token file: $token"
            }
            Write-Host "Pixora ready: $url" -ForegroundColor Green
            Write-Host "Data: $data"
            Write-Host "Refresh after frontend edits. Restart after Rust edits. Ctrl+C to stop."
            if (!$NoBrowser) {
                try { Start-Process $url } catch { Write-Warning "Open $url in your browser." }
            }
            while (!$server.WaitForExit(500)) {
                if ($watcher.HasExited) { throw "Frontend watcher stopped." }
            }
            if ($server.ExitCode -ne 0) { throw "Pixora exited with code $($server.ExitCode)" }
        } finally {
            foreach ($child in $watcher,$server) {
                if ($child -and !$child.HasExited) {
                    Stop-Process -InputObject $child -ErrorAction SilentlyContinue
                    $child.WaitForExit()
                }
            }
        }
    } elseif (!$Check) {
        Write-Host "Open $env:PIXORA_BASE_URL/#/install on first run. Token file: $data/install.token"
        Write-Host "For frontend watch mode, run npm.cmd --prefix web run dev in a second terminal."
        & $exe
        if ($LASTEXITCODE -ne 0) { throw "Pixora exited with code $LASTEXITCODE" }
    } else {
        New-Item -ItemType Directory -Path $data -Force | Out-Null
        $proc = Start-Process -FilePath $exe -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $data "check.log") -RedirectStandardError (Join-Path $data "check.err.log")
        try {
            for ($n = 0; $n -lt 60; $n++) {
                Start-Sleep -Milliseconds 300
                if ($proc.HasExited) { throw "Server stopped. See $data/check.err.log" }
                & $exe --health-probe
                if ($LASTEXITCODE -eq 0 -and !$proc.HasExited) {
                    Write-Host "OK $env:PIXORA_BASE_URL/healthz"
                    return
                }
            }
            throw "Startup timeout"
        } finally {
            if (!$proc.HasExited) { Stop-Process -InputObject $proc; $proc.WaitForExit() }
        }
    }
} finally {
    foreach ($item in (Get-ChildItem Env: | Where-Object { $_.Name -like "PIXORA_*" -or $_.Name -eq "RUST_LOG" })) {
        [Environment]::SetEnvironmentVariable($item.Name,$null,"Process")
    }
    foreach ($key in $old.Keys) { [Environment]::SetEnvironmentVariable($key,$old[$key],"Process") }
    Pop-Location
}
