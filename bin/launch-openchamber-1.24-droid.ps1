<#
.SYNOPSIS
  Launch OpenChamber 1.24.2 with complete config and Electron userData isolation
  from OpenChamber 2.x, wired to openchamber-droid-connector.

.EXAMPLE
  # Launch OpenChamber 1.24.2 Desktop executable (isolated Electron userData + data dir):
  .\launch-openchamber-1.24-droid.ps1 -ExePath "D:\Apps\OpenChamber-1.24.2\OpenChamber.exe"

.EXAMPLE
  # Or set OPENCHAMBER_124_EXE once in your environment and run without args:
  $env:OPENCHAMBER_124_EXE = "D:\Apps\OpenChamber-1.24.2\OpenChamber.exe"
  .\launch-openchamber-1.24-droid.ps1
#>
param(
  [string]$ExePath = "",
  [string]$DataDir = (Join-Path $env:USERPROFILE ".config\openchamber-1.24-droid"),
  [int]$Port = 57124,
  [string]$RelayUrl = "",
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

if (-not $ExePath) {
  foreach ($candidate in @(
    $env:OPENCHAMBER_124_EXE,
    [Environment]::GetEnvironmentVariable("OPENCHAMBER_124_EXE", "User"),
    [Environment]::GetEnvironmentVariable("OPENCHAMBER_124_EXE", "Machine")
  )) {
    if ($candidate -and $candidate.Trim() -ne "") {
      $ExePath = $candidate
      break
    }
  }
}

if ($ExePath) {
  $ExePath = $ExePath.Trim().Trim('"', "'")
  if (Test-Path -LiteralPath $ExePath -PathType Container) {
    $nestedExe = Join-Path $ExePath "OpenChamber.exe"
    if (Test-Path -LiteralPath $nestedExe -PathType Leaf) {
      $ExePath = $nestedExe
    }
  }
}

$connectorBin = Join-Path $PSScriptRoot "opencode-droid.cmd"
$electronUserData = Join-Path $DataDir "electron-userdata"

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
New-Item -ItemType Directory -Force -Path $electronUserData | Out-Null

$env:OPENCHAMBER_DATA_DIR = $DataDir
$env:OPENCODE_BINARY = $connectorBin
$env:OPENCHAMBER_PORT = "$Port"
if ($RelayUrl -and $RelayUrl.Trim() -ne "") {
  $env:OPENCHAMBER_RELAY_URL = $RelayUrl.Trim()
}

if ($ExePath -and (Test-Path -LiteralPath $ExePath -PathType Leaf)) {
  $resourcesDir = Join-Path (Split-Path -Parent $ExePath) "resources"
  $asarPath = Join-Path $resourcesDir "app.asar"
  $patchedAsar = Join-Path $resourcesDir "app.asar.patched"
  $backupAsar = Join-Path $resourcesDir "app.asar.orig"
  if ((-not $DryRun) -and (Test-Path -LiteralPath $patchedAsar -PathType Leaf)) {
    try {
      if (Test-Path -LiteralPath $asarPath -PathType Leaf) {
        if (-not (Test-Path -LiteralPath $backupAsar -PathType Leaf)) {
          Move-Item -LiteralPath $asarPath -Destination $backupAsar -Force
        } else {
          Remove-Item -LiteralPath $asarPath -Force
        }
      }
      Move-Item -LiteralPath $patchedAsar -Destination $asarPath -Force
      Write-Host "  Applied staged app.asar.patched (original backed up at app.asar.orig)"
    } catch {
      Write-Warning "Could not apply staged app.asar.patched (close all OpenChamber 1.24.2 windows first): $_"
    }
  }

  Write-Host "Launching OpenChamber 1.24.2 (isolated):"
  Write-Host "  Exe:                  $ExePath"
  Write-Host "  OPENCHAMBER_DATA_DIR: $DataDir"
  Write-Host "  Electron userData:    $electronUserData"
  Write-Host "  OPENCODE_BINARY:      $connectorBin"
  if ($DryRun) {
    Write-Host "  (DryRun: executable verified, skipping launch)"
    exit 0
  }
  Start-Process -FilePath $ExePath -ArgumentList @("--user-data-dir=$electronUserData")
  exit 0
}

Write-Host "Isolated environment prepared (OpenChamber 2.x at ~\.config\openchamber is untouched):"
Write-Host "  OPENCHAMBER_DATA_DIR = $DataDir"
Write-Host "  OPENCODE_BINARY      = $connectorBin"
Write-Host "  Electron userData    = $electronUserData"
Write-Host ""
Write-Host "Pass -ExePath <path-to-OpenChamber-1.24.2.exe> (or set OPENCHAMBER_124_EXE) to launch Desktop."
exit 1
