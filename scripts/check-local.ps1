# Run from a checkout with dependencies installed. No push, deployment or Actions dispatch.
[CmdletBinding()]
param([switch]$Full, [switch]$Plan)
$ErrorActionPreference = 'Stop'
$checks = @('test:private-recruitment')
if ($Full) { $checks += 'build' }
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $pkg = Get-Content -Raw -Encoding UTF8 package.json | ConvertFrom-Json
    foreach ($check in $checks) {
        if ($check.EndsWith('.mjs')) {
            if (!(Test-Path -LiteralPath $check)) { throw "Missing test: $check" }
            Write-Host "node $check"
            if (!$Plan) { & node $check }
        } else {
            if (!$pkg.scripts.$check) { throw "Missing npm script: $check" }
            Write-Host "npm run $check"
            if (!$Plan) { & npm.cmd run $check }
        }
        if (!$Plan -and $LASTEXITCODE -ne 0) { throw "Check failed: $check ($LASTEXITCODE)" }
    }
} finally { Pop-Location }
