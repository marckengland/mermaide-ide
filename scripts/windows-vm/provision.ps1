<#
.SYNOPSIS
  Provisions a fresh Windows 11 arm64 VM for `npm run check:windows` (docs/windows-vm.md).

.DESCRIPTION
  Run once, in an elevated Windows PowerShell inside the VM. Running it again is safe: each step
  checks its state first.

  - OpenSSH Server: installed, running, automatic, PowerShell as its shell, port 22 open on the
    Private firewall profile only (the VM's network is set to Private)
  - the public key: in C:\ProgramData\ssh\administrators_authorized_keys for an admin account,
    or the account's own ~\.ssh\authorized_keys otherwise, with the ACLs sshd requires
  - Git for Windows 2.55.0.5 arm64 (winget, exact version)
  - Node 24.21.0 arm64, like .nvmrc: winget has no 24.21.0 build, so it's the nodejs.org MSI,
    checked against its pinned SHA-256
  - git: core.autocrlf false and core.longpaths true (system), and Windows long paths on
  - no sleep on AC power, so the VM stays reachable

  No Visual Studio Build Tools or Python: better-sqlite3 13.0.3, node-pty 1.1.0,
  @parcel/watcher 2.6.0, @vscode/ripgrep 1.18.0, and tree-sitter-bash 0.25.1 all ship
  win32-arm64 prebuilds, so `npm ci` compiles nothing.

.PARAMETER PublicKey
  The OpenSSH public key line (e.g. the contents of ~/.ssh/mermaide_win.pub on the Mac).

.PARAMETER PublicKeyFile
  A file holding the public key line, instead of -PublicKey.

.PARAMETER User
  The account check:windows signs in as (default: the current one).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\provision.ps1 -PublicKeyFile .\mermaide_win.pub
#>
# SPDX-License-Identifier: Apache-2.0
[CmdletBinding(DefaultParameterSetName = 'Key')]
param(
  [Parameter(ParameterSetName = 'Key', Mandatory = $true)][string]$PublicKey,
  [Parameter(ParameterSetName = 'File', Mandatory = $true)][string]$PublicKeyFile,
  [string]$User = $env:USERNAME
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$GitVersion = '2.55.0.5'            # winget Git.Git; `git --version` says 2.55.0.windows.5
$NodeVersion = '24.21.0'            # .nvmrc
$NodeMsiSha256 = '22ca85110f26015696a3fa9216bc372ae65203d170622eaf7d211e2dd5bb49e3' # SHASUMS256.txt, node-v24.21.0-arm64.msi
$WindowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function Step([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }

function Update-SessionPath {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = (@($machine, $userPath) | Where-Object { $_ }) -join ';'
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this in an elevated PowerShell (Run as administrator).'
}
if ($env:PROCESSOR_ARCHITECTURE -ne 'ARM64') {
  throw "This is for Windows on arm64; this machine is $env:PROCESSOR_ARCHITECTURE."
}

if ($PSCmdlet.ParameterSetName -eq 'File') { $PublicKey = Get-Content -LiteralPath $PublicKeyFile -Raw }
$PublicKey = $PublicKey.Trim()
if ($PublicKey -notmatch '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/=]+( .*)?$' -or $PublicKey -match '[\r\n]') {
  throw 'The public key should be one OpenSSH public key line (the contents of ~/.ssh/mermaide_win.pub), not a private key.'
}

# --- OpenSSH Server ---------------------------------------------------------------------------
Step 'OpenSSH Server'
$capability = Get-WindowsCapability -Online -Name 'OpenSSH.Server*' | Select-Object -First 1
if (-not $capability) { throw 'This Windows has no OpenSSH.Server capability.' }
if ($capability.State -ne 'Installed') {
  Write-Host "Installing $($capability.Name) (this can take a few minutes)"
  Add-WindowsCapability -Online -Name $capability.Name | Out-Null
}
Set-Service -Name sshd -StartupType Automatic
Start-Service -Name sshd
# sshd writes its default config and host keys on first start.

# PowerShell as sshd's shell, so check:windows's commands run in PowerShell.
if (-not (Test-Path 'HKLM:\SOFTWARE\OpenSSH')) { New-Item -Path 'HKLM:\SOFTWARE\OpenSSH' -Force | Out-Null }
New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -Value $WindowsPowerShell -PropertyType String -Force | Out-Null

# --- Firewall: port 22 on the Private profile only --------------------------------------------
Step 'Firewall: SSH on the Private profile only'
# UTM's Shared Network is a NAT on the Mac, so the VM's network is marked Private.
Get-NetConnectionProfile | Where-Object { $_.NetworkCategory -eq 'Public' } | ForEach-Object {
  Write-Host "Marking network '$($_.Name)' ($($_.InterfaceAlias)) Private"
  Set-NetConnectionProfile -InterfaceIndex $_.InterfaceIndex -NetworkCategory Private
}
$ruleName = 'OpenSSH-Server-In-TCP'
if (Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue) {
  Set-NetFirewallRule -Name $ruleName -Enabled True -Direction Inbound -Action Allow -Profile Private
  Get-NetFirewallRule -Name $ruleName | Set-NetFirewallPortFilter -Protocol TCP -LocalPort 22
} else {
  New-NetFirewallRule -Name $ruleName -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow -Profile Private | Out-Null
}

# --- The public key ---------------------------------------------------------------------------
Step "The public key, for $User"
$admins = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
$system = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
$userSid = (New-Object Security.Principal.NTAccount($User)).Translate([Security.Principal.SecurityIdentifier])
$isAdmin = [bool](Get-LocalGroupMember -SID $admins.Value | Where-Object { $_.SID -eq $userSid })

function Set-KeyAcl([string]$Path, [string[]]$Grantees, [string]$Owner) {
  # Nothing inherited, and only these can touch the file: sshd refuses a key file others can write.
  $grants = @($Grantees | ForEach-Object { '/grant:r'; "*$($_):F" })
  & icacls.exe $Path /inheritance:r @grants | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls couldn't set the ACL of $Path." }
  if ($Owner) {
    & icacls.exe $Path /setowner "*$Owner" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls couldn't set the owner of $Path." }
  }
}

function Add-KeyLine([string]$Path, [string]$Line) {
  $existing = @()
  if (Test-Path -LiteralPath $Path) { $existing = @(Get-Content -LiteralPath $Path | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }
  if ($existing -contains $Line) { Write-Host "The key is already in $Path"; return }
  # UTF-8 without a BOM, one key per line.
  [IO.File]::WriteAllLines($Path, [string[]]($existing + $Line), (New-Object Text.UTF8Encoding $false))
  Write-Host "Added the key to $Path"
}

if ($isAdmin) {
  # sshd_config's `Match Group administrators` reads admins' keys from here only.
  $keyFile = Join-Path $env:ProgramData 'ssh\administrators_authorized_keys'
  Add-KeyLine $keyFile $PublicKey
  Set-KeyAcl $keyFile @($admins.Value, $system.Value) $null
} else {
  $profileDir = (Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $userSid.Value }).LocalPath
  if (-not $profileDir) { throw "$User has no profile folder yet: sign in as $User once, then run this again." }
  $sshDir = Join-Path $profileDir '.ssh'
  New-Item -ItemType Directory -Force -Path $sshDir | Out-Null
  $keyFile = Join-Path $sshDir 'authorized_keys'
  Add-KeyLine $keyFile $PublicKey
  Set-KeyAcl $keyFile @($userSid.Value, $admins.Value, $system.Value) $userSid.Value
}

# --- Git for Windows --------------------------------------------------------------------------
Step "Git for Windows $GitVersion (arm64)"
Update-SessionPath
$gitWanted = 'git version ' + ($GitVersion -replace '^(\d+\.\d+\.\d+)\.(\d+)$', '$1.windows.$2')
$gitHave = $null
if (Get-Command git.exe -ErrorAction SilentlyContinue) { $gitHave = (& git.exe --version) }
if ($gitHave -eq $gitWanted) {
  Write-Host "$gitHave is installed"
} else {
  $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
  if (-not $winget) {
    # A fresh install can have App Installer staged but not registered for this account yet.
    Add-AppxPackage -RegisterByFamilyName -MainPackage Microsoft.DesktopAppInstaller_8wekyb3d8bbwe
    $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
    if (-not $winget) { throw 'winget is missing: update "App Installer" from the Microsoft Store, then run this again.' }
  }
  & winget.exe install --exact --id Git.Git --version $GitVersion --architecture arm64 --scope machine --source winget --silent --disable-interactivity --accept-source-agreements --accept-package-agreements
  if ($LASTEXITCODE -ne 0) { throw "winget couldn't install Git.Git $GitVersion (exit $LASTEXITCODE)." }
  Update-SessionPath
  $gitHave = (& git.exe --version)
  if ($gitHave -ne $gitWanted) { throw "After the install, git says '$gitHave', not '$gitWanted'." }
}

# --- Node ---------------------------------------------------------------------------------------
Step "Node $NodeVersion (arm64)"
$nodeHave = $null
if (Get-Command node.exe -ErrorAction SilentlyContinue) { $nodeHave = (& node.exe -p "process.version + ' ' + process.arch") }
if ($nodeHave -eq "v$NodeVersion arm64") {
  Write-Host "Node $nodeHave is installed"
} else {
  $msi = Join-Path $env:TEMP "node-v$NodeVersion-arm64.msi"
  Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v$NodeVersion/node-v$NodeVersion-arm64.msi" -OutFile $msi
  $hash = (Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($hash -ne $NodeMsiSha256) { Remove-Item -LiteralPath $msi -Force; throw "node-v$NodeVersion-arm64.msi has SHA-256 $hash, not $NodeMsiSha256." }
  $install = Start-Process -FilePath msiexec.exe -ArgumentList @('/i', "`"$msi`"", '/qn', '/norestart') -Wait -PassThru
  Remove-Item -LiteralPath $msi -Force
  if ($install.ExitCode -notin 0, 3010) { throw "The Node installer exited with $($install.ExitCode)." }
  Update-SessionPath
  $nodeHave = (& node.exe -p "process.version + ' ' + process.arch")
  if ($nodeHave -ne "v$NodeVersion arm64") { throw "After the install, node says '$nodeHave', not 'v$NodeVersion arm64'." }
}

# --- git config and long paths ------------------------------------------------------------------
Step 'git config (system) and Windows long paths'
& git.exe config --system core.autocrlf false
if ($LASTEXITCODE -ne 0) { throw 'git config core.autocrlf failed.' }
& git.exe config --system core.longpaths true
if ($LASTEXITCODE -ne 0) { throw 'git config core.longpaths failed.' }
New-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem' -Name LongPathsEnabled -Value 1 -PropertyType DWord -Force | Out-Null

# --- Power --------------------------------------------------------------------------------------
Step 'No sleep on AC power'
& powercfg.exe /change standby-timeout-ac 0
& powercfg.exe /change hibernate-timeout-ac 0

# Restarted, so new SSH sessions surely get the new shell and PATH (Git, Node).
Step 'Restarting sshd'
Restart-Service -Name sshd

# --- Done ---------------------------------------------------------------------------------------
$addresses = @(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -ExpandProperty IPAddress)
Write-Host ''
Write-Host "Provisioned: $gitHave, Node $nodeHave, sshd $((Get-Service sshd).Status), key for $User ($(if ($isAdmin) { 'admin' } else { 'not admin' }))." -ForegroundColor Green
if ($addresses.Count -eq 0) {
  Write-Warning 'No IPv4 address found. Check the VM network (UTM: Shared Network).'
} else {
  Write-Host "VM IP: $($addresses -join ', ')"
  Write-Host 'On the Mac:'
  Write-Host "  export MERMAIDE_WIN_HOST=$User@$($addresses[0])"
}
