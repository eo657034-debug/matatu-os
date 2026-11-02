$ErrorActionPreference = "Stop"

$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$services = @(
  @{ Name = "API"; Package = "@matatu/api"; Url = "http://127.0.0.1:8080" },
  @{ Name = "Creator"; Package = "@matatu/creator"; Url = "http://127.0.0.1:3000" },
  @{ Name = "SACCO Admin"; Package = "@matatu/admin"; Url = "http://127.0.0.1:3001" },
  @{ Name = "Driver"; Package = "@matatu/driver"; Url = "http://127.0.0.1:3002" },
  @{ Name = "Passenger"; Package = "@matatu/passenger"; Url = "http://127.0.0.1:3003" }
)

function Test-Service($url) {
  try {
    $null = Invoke-WebRequest -Uri $url -TimeoutSec 2 -UseBasicParsing
    return $true
  }
  catch {
    return $false
  }
}

$missingServices = @($services | Where-Object { -not (Test-Service $_.Url) })
if ($missingServices.Count -gt 0) {
  $command = "corepack pnpm dev:all"
  Start-Process -FilePath $env:ComSpec -ArgumentList @("/c", $command) -WorkingDirectory $root -WindowStyle Minimized

  $deadline = (Get-Date).AddSeconds(90)
  do {
    Start-Sleep -Seconds 2
    $missingServices = @($services | Where-Object { -not (Test-Service $_.Url) })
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

foreach ($service in ($services | Where-Object { $_.Package -ne "@matatu/api" })) {
  Start-Process -FilePath $edge -ArgumentList @("--app=$($service.Url)")
  Write-Output "Opened $($service.Name): $($service.Url)"
}
