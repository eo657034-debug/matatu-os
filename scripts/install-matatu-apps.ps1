param(
  [switch]$Desktop
)

$ErrorActionPreference = "Stop"

$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$launcher = Join-Path $PSScriptRoot "launch-desktop.ps1"
$iconDir = Join-Path $env:LOCALAPPDATA "MatatuOS-Edge\app-icons"
$startDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Matatu OS"
$desktopDir = [Environment]::GetFolderPath("Desktop")

$apps = @(
  @{ Name = "Matatu OS Creator"; Key = "creator"; Icon = "apps\creator\public\icons\icon-192.png"; File = "Matatu OS Creator.lnk" },
  @{ Name = "Matatu OS SACCO Admin"; Key = "admin"; Icon = "apps\admin\public\icons\icon-192.png"; File = "Matatu OS SACCO Admin.lnk" },
  @{ Name = "Matatu OS Crew"; Key = "crew"; Icon = "apps\driver\public\icons\icon-192.png"; File = "Matatu OS Crew.lnk" },
  @{ Name = "Matatu GO"; Key = "passenger"; Icon = "apps\passenger\public\icons\icon-192.png"; File = "Matatu GO.lnk" }
)

function Convert-PngToIco {
  param([string]$PngPath, [string]$IcoPath)

  $png = [System.IO.File]::ReadAllBytes($PngPath)
  $width = ([int]$png[16] -shl 24) -bor ([int]$png[17] -shl 16) -bor ([int]$png[18] -shl 8) -bor [int]$png[19]
  $height = ([int]$png[20] -shl 24) -bor ([int]$png[21] -shl 16) -bor ([int]$png[22] -shl 8) -bor [int]$png[23]
  $dim = if ($width -ge 256 -or $height -ge 256) { 0 } else { $width }

  $stream = New-Object System.IO.MemoryStream
  $writer = New-Object System.IO.BinaryWriter($stream)
  $writer.Write([UInt16]0)
  $writer.Write([UInt16]1)
  $writer.Write([UInt16]1)
  $writer.Write([Byte]$dim)
  $writer.Write([Byte]$dim)
  $writer.Write([Byte]0)
  $writer.Write([Byte]0)
  $writer.Write([UInt16]1)
  $writer.Write([UInt16]32)
  $writer.Write([UInt32]$png.Length)
  $writer.Write([UInt32]22)
  $writer.Write($png)
  $writer.Flush()
  [System.IO.File]::WriteAllBytes($IcoPath, $stream.ToArray())
  $writer.Dispose()
  $stream.Dispose()
}

New-Item -ItemType Directory -Force -Path $iconDir, $startDir | Out-Null

$shell = New-Object -ComObject WScript.Shell
$powershell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"

function New-AppShortcut {
  param([string]$Path, [string]$Name, [string]$AppKey, [string]$IconPath, [string]$Description)

  $shortcut = $shell.CreateShortcut($Path)
  $shortcut.TargetPath = $powershell
  $shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launcher`" -App $AppKey"
  $shortcut.WorkingDirectory = $root
  $shortcut.Description = $Description
  if ($IconPath) { $shortcut.IconLocation = "$IconPath,0" }
  $shortcut.WindowStyle = 7
  $shortcut.Save()
  Write-Output "Shortcut: $Path"
}

foreach ($app in $apps) {
  $ico = Join-Path $iconDir "$($app.Key).ico"
  Convert-PngToIco -PngPath (Join-Path $root $app.Icon) -IcoPath $ico
  New-AppShortcut -Path (Join-Path $startDir $app.File) -Name $app.Name -AppKey $app.Key -IconPath $ico -Description "Open $($app.Name) in its own window (Matatu OS profile)"
  if ($Desktop) {
    New-AppShortcut -Path (Join-Path $desktopDir $app.File) -Name $app.Name -AppKey $app.Key -IconPath $ico -Description "Open $($app.Name) in its own window (Matatu OS profile)"
  }
}

$allIco = Join-Path $iconDir "all.ico"
Convert-PngToIco -PngPath (Join-Path $root $apps[0].Icon) -IcoPath $allIco
New-AppShortcut -Path (Join-Path $startDir "Matatu OS (all apps).lnk") -Name "Matatu OS (all apps)" -AppKey "all" -IconPath $allIco -Description "Start the local Matatu OS stack and open all four apps"

Write-Output "Installed $($apps.Count + 1) entries in $startDir"
