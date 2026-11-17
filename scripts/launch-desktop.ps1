param(
  [ValidateSet("all", "creator", "admin", "crew", "passenger")]
  [string]$App = "all"
)

$ErrorActionPreference = "Stop"

$logDir = if ($env:MATATU_EDGE_PROFILE) { $env:MATATU_EDGE_PROFILE } else { Join-Path $env:LOCALAPPDATA "MatatuOS-Edge" }

trap {
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  Add-Content -Path (Join-Path $logDir "launcher.log") -Value ("[{0}] {1}" -f (Get-Date -Format s), $_.Exception.Message)
  Add-Type -AssemblyName PresentationFramework
  [System.Windows.MessageBox]::Show($_.Exception.Message, "Matatu OS", "OK", "Error") | Out-Null
  exit 1
}

$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$services = @(
  @{ Name = "API"; Package = "@matatu/api"; Url = "http://127.0.0.1:8080"; Probe = "http://127.0.0.1:8080"; Key = "api" },
  @{ Name = "Creator"; Package = "@matatu/creator"; Url = "http://localhost:3000"; Probe = "http://127.0.0.1:3000"; Hash = "overview"; Key = "creator" },
  @{ Name = "SACCO Admin"; Package = "@matatu/admin"; Url = "http://localhost:3001"; Probe = "http://127.0.0.1:3001"; Hash = "overview"; Key = "admin" },
  @{ Name = "Crew"; Package = "@matatu/driver"; Url = "http://localhost:3002"; Probe = "http://127.0.0.1:3002"; Hash = "duty"; Key = "crew" },
  @{ Name = "Matatu GO"; Package = "@matatu/passenger"; Url = "http://localhost:3003"; Probe = "http://127.0.0.1:3003"; Hash = "search"; Key = "passenger" }
)

$appsToOpen = if ($App -eq "all") {
  @($services | Where-Object { $_.Key -ne "api" })
} else {
  @($services | Where-Object { $_.Key -eq $App })
}

if ($appsToOpen.Count -eq 0) {
  throw "Unknown app '$App'. Use all, creator, admin, crew or passenger."
}

$profileDir = $logDir

function Test-Service($url) {
  try {
    $null = Invoke-WebRequest -Uri $url -TimeoutSec 4 -UseBasicParsing
    return $true
  }
  catch {
    return $false
  }
}

$required = @($services | Where-Object { $_.Key -eq "api" }) + $appsToOpen

$missingServices = @($required | Where-Object { -not (Test-Service $_.Probe) })
if ($missingServices.Count -gt 0) {
  $command = "corepack pnpm dev:all"
  Start-Process -FilePath $env:ComSpec -ArgumentList @("/c", $command) -WorkingDirectory $root -WindowStyle Minimized

  $deadline = (Get-Date).AddSeconds(90)
  do {
    Start-Sleep -Seconds 2
    $missingServices = @($required | Where-Object { -not (Test-Service $_.Probe) })
  } while ($missingServices.Count -gt 0 -and (Get-Date) -lt $deadline)
}

if ($missingServices.Count -gt 0) {
  $names = ($missingServices | ForEach-Object { $_.Name }) -join ", "
  throw "These local services did not become ready: $names. Check PostgreSQL, .env, and the minimized service console."
}

$edge = (Get-Command msedge.exe -ErrorAction SilentlyContinue).Source
if (-not $edge) {
  $edgeCandidates = @(
    (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\msedge.exe"),
    (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe")
  )
  $edge = $edgeCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}

if (-not $edge) {
  throw "Microsoft Edge was not found. Install Edge or open the four local URLs in a browser that supports PWAs."
}

New-Item -ItemType Directory -Force -Path $profileDir | Out-Null

foreach ($service in $appsToOpen) {
  Start-Process -FilePath $edge -ArgumentList @(
    "--app=$($service.Url)/#$($service.Hash)",
    "--user-data-dir=$profileDir",
    "--profile-directory=Default",
    "--window-size=1360,900",
    "--no-first-run"
  )
  Write-Output "Opened $($service.Name): $($service.Url)"
}
