# Tickera en modo NORMAL (en cola). El modo directo se RETIRÓ en 1.0.263.
#
# Historia: 1.0.256-1.0.262 ponían la tickera en "Imprimir directamente en la
# impresora" para que Windows no guardara tickets en disco y no los reenviara
# en pila tras un apagón. En tienda, en directo, cada ticket que la impresora no
# recibe al instante falla en la caja: trabas de cola (2026-10-27) y, donde no
# hay tickera (Villa de Cura, solo fiscal, 2026-10-28/29), un aviso en cada
# venta. La pila se evita ahora de otra forma: printer-queue-watchdog.ps1 borra
# cada minuto los tickets con más de 3 minutos en cola, así no queda nada
# guardado que reenviar al encender.
#
# Este script (mismo nombre: lo llaman el instalador y la tarea SYSTEM de
# soporte remoto) y el vigilante de cada minuto devuelven al modo normal toda
# tickera configurada que siga en directo, sin mirar printerDirectMode. Con la
# cola trabada, printui se cuelga al cambiar el atributo: por eso primero se
# vacía (reinicio del spooler + spool\PRINTERS); en directo esos trabajos están
# colgados de todos modos. Idempotente, exit 0 siempre.
# Resultado en C:\ProgramData\TitanioPOS\printer-direct.json.
#
# Uso manual (PowerShell como administrador):
#   powershell -NoProfile -ExecutionPolicy Bypass -File printer-direct-mode.ps1 [-PrinterName "XP-58"] [-DryRun]
param(
  [string[]]$PrinterName = @(),
  # Compatibilidad con llamadas viejas (instalador). Ya no cambian nada.
  [switch]$CleanSpool,
  [switch]$Revert,
  [switch]$DryRun
)

$ErrorActionPreference = 'Continue'
$ATTR_DIRECT = 0x0002
$PRINTUI_TIMEOUT_MS = 20000
$PrintersKey = 'HKLM:\SYSTEM\CurrentControlSet\Control\Print\Printers'
$ResultFile = 'C:\ProgramData\TitanioPOS\printer-direct.json'

function Get-Attrs([string]$name) {
  try { return [int](Get-ItemProperty -LiteralPath (Join-Path $PrintersKey $name) -ErrorAction Stop).Attributes } catch {}
  try {
    $esc = $name -replace "'", "\'"
    $w = Get-CimInstance -ClassName Win32_Printer -Filter "Name='$esc'" -ErrorAction Stop | Select-Object -First 1
    if ($w -and $null -ne $w.Attributes) { return [int]$w.Attributes }
  } catch {}
  return $null
}

function Find-TicketPrinters {
  $names = @()
  $files = @()
  try { $files += Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'TitanioPOS-Settings\titaniopos-settings.json' } catch {}
  $files += Get-ChildItem -Path 'C:\Users\*\Documents\TitanioPOS-Settings\titaniopos-settings.json' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }
  $files += Get-ChildItem -Path 'C:\Users\*\OneDrive\Documents\TitanioPOS-Settings\titaniopos-settings.json' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }
  foreach ($f in ($files | Select-Object -Unique)) {
    if (-not (Test-Path -LiteralPath $f)) { continue }
    try {
      $n = ([string]((Get-Content -LiteralPath $f -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop).thermalPrinter.printerName)).Trim()
      if ($n -and ($names -notcontains $n)) { $names += $n }
    } catch {}
  }
  return $names
}

function Restart-SpoolerClean {
  $info = @{ forcedKill = $false; removedFiles = 0; running = $false; error = $null }
  try {
    try { Stop-Service -Name Spooler -Force -ErrorAction Stop } catch {}
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline -and (Get-Service -Name Spooler).Status -ne 'Stopped') { Start-Sleep -Milliseconds 500 }
    if ((Get-Service -Name Spooler).Status -ne 'Stopped') {
      $info.forcedKill = $true
      Stop-Process -Name spoolsv -Force -ErrorAction SilentlyContinue
      $deadline = (Get-Date).AddSeconds(10)
      while ((Get-Date) -lt $deadline -and (Get-Service -Name Spooler).Status -ne 'Stopped') { Start-Sleep -Milliseconds 500 }
    }
    if ((Get-Service -Name Spooler).Status -eq 'Stopped') {
      foreach ($f in @(Get-ChildItem -Path (Join-Path $env:SystemRoot 'System32\spool\PRINTERS') -Force -File -ErrorAction SilentlyContinue)) {
        try { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction Stop; $info.removedFiles++ } catch {}
      }
    } else { $info.error = 'el spooler no se detuvo' }
  } catch { $info.error = $_.Exception.Message }
  finally {
    for ($i = 0; $i -lt 4; $i++) {
      try { Start-Service -Name Spooler -ErrorAction Stop } catch {}
      $deadline = (Get-Date).AddSeconds(15)
      while ((Get-Date) -lt $deadline -and (Get-Service -Name Spooler).Status -ne 'Running') { Start-Sleep -Milliseconds 500 }
      if ((Get-Service -Name Spooler).Status -eq 'Running') { break }
      Start-Sleep -Seconds 2
    }
    $info.running = ((Get-Service -Name Spooler -ErrorAction SilentlyContinue).Status -eq 'Running')
  }
  return $info
}

function Invoke-PrintUi([string]$name, [string]$attributes) {
  $p = Start-Process -FilePath 'rundll32.exe' -ArgumentList ('printui.dll,PrintUIEntry /Xs /q /n "{0}" attributes {1}' -f $name, $attributes) -PassThru -WindowStyle Hidden -ErrorAction Stop
  if (-not $p.WaitForExit($PRINTUI_TIMEOUT_MS)) {
    try { $p.Kill() } catch {}
    throw "printui no respondio en $([int]($PRINTUI_TIMEOUT_MS / 1000)) s"
  }
}

# ── Principal ────────────────────────────────────────────────────────────────
$targets = @($PrinterName | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' } | Select-Object -Unique)
if ($targets.Count -eq 0) { $targets = @(Find-TicketPrinters) }

$result = @{ at = (Get-Date -Format o); mode = 'normal'; dryRun = [bool]$DryRun; printers = @(); spool = $null }
$toFix = @()
foreach ($t in $targets) {
  if ($t -match '"') { continue }
  $a = Get-Attrs $t
  if ($null -eq $a) { $result.printers += @{ name = $t; ok = $false; error = 'no instalada en este equipo' }; continue }
  if (($a -band $ATTR_DIRECT) -eq 0) { $result.printers += @{ name = $t; ok = $true; via = 'already'; attrs = ('0x{0:X}' -f $a) }; continue }
  $toFix += @{ name = $t; before = $a }
}

if ($toFix.Count -gt 0 -and -not $DryRun) {
  # Con trabajos en la cola, el cambio de atributo se cuelga: vaciarla primero.
  $queued = 0
  foreach ($f in $toFix) { $queued += @(Get-PrintJob -PrinterName $f.name -ErrorAction SilentlyContinue).Count }
  if ($queued -gt 0) { $result.spool = Restart-SpoolerClean }

  foreach ($f in $toFix) {
    $entry = @{ name = $f.name; before = ('0x{0:X}' -f $f.before); after = $null; ok = $false; via = $null; error = $null }
    try { Invoke-PrintUi $f.name '-direct'; $entry.via = 'printui' } catch { $entry.error = "printui: $($_.Exception.Message)" }
    $now = Get-Attrs $f.name
    if ($null -ne $now -and ($now -band $ATTR_DIRECT)) {
      try {
        $esc = $f.name -replace "'", "\'"
        $w = Get-CimInstance -ClassName Win32_Printer -Filter "Name='$esc'" -ErrorAction Stop
        if ($w) { Set-CimInstance -InputObject $w -Property @{ Direct = $false } -ErrorAction Stop; $entry.via = 'wmi'; $now = Get-Attrs $f.name }
      } catch { $entry.error = (@($entry.error, "wmi: $($_.Exception.Message)") | Where-Object { $_ }) -join '; ' }
    }
    if ($null -ne $now) { $entry.after = '0x{0:X}' -f $now }
    $entry.ok = ($null -ne $now) -and (($now -band $ATTR_DIRECT) -eq 0)
    $result.printers += $entry
    Write-Output ("{0} {1}: {2} -> {3} (modo normal)" -f $(if ($entry.ok) { 'OK' } else { 'WARN' }), $f.name, $entry.before, $entry.after)
  }
} elseif ($toFix.Count -gt 0) {
  foreach ($f in $toFix) { $result.printers += @{ name = $f.name; dryRun = $true; before = ('0x{0:X}' -f $f.before) }; Write-Output ("DRY {0}: en directo, se pasaria a normal" -f $f.name) }
}

# Solo se reescribe el JSON cuando hubo algo que hacer (el vigilante llama cada minuto).
if ($toFix.Count -gt 0) {
  try {
    New-Item -ItemType Directory -Force -Path (Split-Path $ResultFile) | Out-Null
    $result | ConvertTo-Json -Depth 5 | Set-Content -Path $ResultFile -Encoding utf8
  } catch {}
}
Write-Output 'DONE'
exit 0
