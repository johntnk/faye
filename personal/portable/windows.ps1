param([ValidateSet('Setup', 'Start')][string]$Mode = 'Start')
$ErrorActionPreference = 'Stop'
try {
    $nodeCommand = Get-Command node -ErrorAction Stop
    $nodeVersion = & $nodeCommand.Source --version
    if ($LASTEXITCODE -ne 0 -or [int]($nodeVersion.TrimStart('v').Split('.')[0]) -lt 24) {
        throw 'Install Node.js 24 or newer, then run Setup again.'
    }
    $packageRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
    $manifest = Get-Content -LiteralPath (Join-Path $packageRoot 'package.json') -Raw | ConvertFrom-Json
    if ($manifest.name -ne 'personal-agent-windows-discovery') {
        throw 'Run Setup.cmd or Start.cmd from the extracted Windows discovery package.'
    }
    Push-Location -LiteralPath $packageRoot
    try {
        if ($Mode -eq 'Setup') {
            $npmCommand = Get-Command npm.cmd -ErrorAction Stop
            & $npmCommand.Source ci --omit=dev --include=optional --ignore-scripts --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
            & $nodeCommand.Source (Join-Path $packageRoot 'personal\control\providers\runtime.mjs')
            if ($LASTEXITCODE -ne 0) { throw 'Native executor dependencies are incomplete.' }
            & $nodeCommand.Source (Join-Path $PSScriptRoot 'configure.mjs') --enable-execution
            if ($LASTEXITCODE -ne 0) { throw 'Configuration could not be created.' }
            Write-Host 'Setup finished. Run Start.cmd to discover this computer and open the workbench.'
        } else {
            & $nodeCommand.Source (Join-Path $PSScriptRoot 'launch.mjs') --open
            if ($LASTEXITCODE -ne 0) { throw 'Workbench failed to start. Check the error above; no existing process was stopped.' }
        }
    } finally { Pop-Location }
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
