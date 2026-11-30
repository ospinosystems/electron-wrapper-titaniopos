# Vigilante de la tickera. Lo corre la tarea SYSTEM "TitanioPOS Tickera" cada
# minuto (la registra rustdesk-apply-config.ps1; existe desde 1.0.262 y apunta
# a este archivo, así que al actualizar la caja corre la versión nueva sola).
#
# Desde 1.0.263 (modo directo RETIRADO, ver printer-direct-mode.ps1):
#  1. Si alguna tickera configurada sigue en modo directo, la devuelve al modo
#     normal (vacía la cola trabada primero). Sin directo, no hace nada.
#  2. Borra de la cola de la tickera los tickets con más de 3 minutos. Un
#     ticket que no salió en 3 minutos ya no sirve (el cliente se fue), y es
#     justo lo que Windows guarda en disco y reenvía en pila al volver la luz
#     (VLP1, Calabozo 2). Con la cola limpia cada minuto, tras un apagón solo
#     puede salir lo de los últimos 3 minutos. Donde no hay tickera física
#     (Villa de Cura), la cola tampoco crece.
# Las dos comprobaciones son lecturas baratas; solo actúa si encuentra algo.
# Cuando borra, lo deja en C:\ProgramData\TitanioPOS\printer-watchdog.json.
$ErrorActionPreference = 'Continue'
$ATTR_DIRECT = 0x0002
$STALE_MINUTES = 3
$PrintersKey = 'HKLM:\SYSTEM\CurrentControlSet\Control\Print\Printers'
$ResultFile = 'C:\ProgramData\TitanioPOS\printer-watchdog.json'

function Find-TicketPrinters {
  $names = @()
  $files = @()
  $files += Get-ChildItem -Path 'C:\Users\*\Documents\TitanioPOS-Settings\titaniopos-settings.json' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }
  $files += Get-ChildItem -Path 'C:\Users\*\OneDrive\Documents\TitanioPOS-Settings\titaniopos-settings.json' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }
  foreach ($f in ($files | Select-Object -Unique)) {
    try {
      $n = ([string]((Get-Content -LiteralPath $f -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop).thermalPrinter.printerName)).Trim()
      if ($n -and ($names -notcontains $n)) { $names += $n }
    } catch {}
  }
  return $names
}

$printers = @(Find-TicketPrinters)

# 1) ¿Queda alguna tickera en directo?
$stillDirect = $false
foreach ($n in $printers) {
  try {
    $a = [int](Get-ItemProperty -LiteralPath (Join-Path $PrintersKey $n) -ErrorAction Stop).Attributes
    if ($a -band $ATTR_DIRECT) { $stillDirect = $true }
  } catch {}
}
if ($stillDirect) {
  $pdm = Join-Path $PSScriptRoot 'printer-direct-mode.ps1'
  if (Test-Path $pdm) { & $pdm 2>&1 | ForEach-Object { Write-Output "WATCHDOG $_" } }
}

# 2) Tickets viejos fuera de la cola.
$cutoff = (Get-Date).AddMinutes(-$STALE_MINUTES)
$removed = @()
foreach ($n in $printers) {
  $jobs = @(Get-PrintJob -PrinterName $n -ErrorAction SilentlyContinue | Where-Object { $_.SubmittedTime -and $_.SubmittedTime -lt $cutoff })
  foreach ($j in $jobs) {
    try {
      Remove-PrintJob -InputObject $j -ErrorAction Stop
      $removed += @{ printer = $n; id = $j.Id; document = $j.DocumentName; submitted = $j.SubmittedTime.ToString('o'); status = [string]$j.JobStatus }
    } catch {}
  }
}
if ($removed.Count -gt 0) {
  Write-Output "WATCHDOG $($removed.Count) ticket(s) viejos borrados de la cola"
  try {
    New-Item -ItemType Directory -Force -Path (Split-Path $ResultFile) | Out-Null
    @{ at = (Get-Date -Format o); removed = $removed } | ConvertTo-Json -Depth 4 | Set-Content -Path $ResultFile -Encoding utf8
  } catch {}
}
exit 0
