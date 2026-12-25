# SPDX-License-Identifier: Apache-2.0
param([switch]$PublishPath)

$ErrorActionPreference = 'Stop'
$launcher = (Get-Command git.exe -CommandType Application | Select-Object -First 1).Source
$gitExecPath = & $launcher --exec-path
if ($LASTEXITCODE -ne 0) { throw 'Unable to query the installed Git launcher.' }
$nativeGit = Join-Path $gitExecPath '../../bin/git.exe' -Resolve
$launcherVersion = & $launcher --version
if ($LASTEXITCODE -ne 0) { throw 'Unable to query the installed Git launcher.' }
$nativeVersion = & $nativeGit --version
if ($LASTEXITCODE -ne 0 -or $nativeVersion -ne $launcherVersion) {
    throw 'The native Git entry point does not match the installed Git launcher.'
}
$nativeDirectory = Split-Path -Parent $nativeGit
$env:Path = "$nativeDirectory;$env:Path"
if ($PublishPath) {
    if (-not $env:GITHUB_PATH) { throw 'The runner path file is unavailable.' }
    Add-Content -LiteralPath $env:GITHUB_PATH -Value $nativeDirectory -Encoding utf8
}
Write-Output "Running with native $nativeVersion"
