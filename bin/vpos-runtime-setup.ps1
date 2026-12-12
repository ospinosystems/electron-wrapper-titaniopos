<#
.SYNOPSIS
Configura el entorno local de Megasoft VPOS 3.16.0 durante la instalación de TitanioPos.

.DESCRIPTION
1. Crea las carpetas de salida de VPOS (`C:\voucher\{vouchers,archivosControl,logs,cierres,precierres,reportesMesero}` y `C:\timer`) y aplica permisos de modificación para `BUILTIN\Users` (SID universal `*S-1-5-32-545`).
2. Localiza perfiles de usuario que contengan `titaniopos-electron\vpos-rest` cuyo marcador `.installed-version` no coincida con `-RuntimeMarker`.
3. Detiene el servicio local en `127.0.0.1:8085` mediante `/vpos/terminate` (y, si continúa activo, finaliza únicamente el proceso Java del servicio VPOS).
4. Archiva una copia de respaldo del runtime previo (una sola vez, de forma idempotente) en `-ArchiveDir` o, si no hay permisos de escritura, en `-FallbackArchiveDir`.
5. Sincroniza `vpos-rest` desde `-SourceDir` preservando byte a byte únicamente los archivos de terminal (`conf\<VTID>\<VTID>.ini`, `conf\<VTID>\<VTID>.ini_copia` y `conf\winpos.ini` con tamaño > 0) y registra `.installed-version`.
#>
param(
  [string]$SourceDir = '',
  [string]$AppDataDir = $env:APPDATA,
  [string]$ArchiveDir = 'C:\Program Files (x86)\Common Files\VPosUniversal',
  [string]$FallbackArchiveDir = 'C:\ProgramData\VPosUniversal',
  [string]$RuntimeMarker = 'vpos-3.16.0-r2',
  [string]$VoucherDir = 'C:\voucher',
  [string]$TimerDir = 'C:\timer',
  [string]$StartupDir = ''
)

$ErrorActionPreference = 'Stop'

function Write-SetupLog {
  param([string]$Message)
  Write-Output "[VPOS-SETUP] $Message"
}

function Test-LocalPortOpen {
  param([int]$Port = 8085, [int]$TimeoutMs = 300)
  $client = $null
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $ar = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
    if ($ar.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) {
      $client.EndConnect($ar)
      return $true
    }
    return $false
  } catch {
    return $false
  } finally {
    if ($client) {
      try { $client.Close() } catch {}
      try { $client.Dispose() } catch {}
    }
  }
}

function Get-ListeningPids {
  param([int]$Port = 8085)
  $pids = New-Object System.Collections.Generic.HashSet[int]
  try {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop
    foreach ($c in $conns) {
      if ($c.OwningProcess -gt 0) { [void]$pids.Add([int]$c.OwningProcess) }
    }
    if ($pids.Count -gt 0) { return @($pids) }
  } catch {}

  try {
    $lines = & netstat.exe -ano 2>$null
    foreach ($raw in $lines) {
      $line = ($raw -as [string]).Trim()
      if ($line -notmatch '^TCP\s+') { continue }
      $parts = $line -split '\s+'
      if ($parts.Length -lt 5) { continue }
      if ($parts[1] -match ":$Port$" -and $parts[3] -match '^(LISTENING|ESCUCHANDO)$') {
        $parsed = 0
        if ([int]::TryParse($parts[4], [ref]$parsed) -and $parsed -gt 0) {
          [void]$pids.Add($parsed)
        }
      }
    }
  } catch {}
  return @($pids)
}

function Stop-LocalVposService {
  param([int]$Port = 8085)

  if (-not (Test-LocalPortOpen -Port $Port -TimeoutMs 300)) {
    return
  }

  Write-SetupLog "Deteniendo servicio local VPOS en :$Port..."
  try {
    $req = [System.Net.WebRequest]::Create("http://127.0.0.1:$Port/vpos/terminate")
    $req.Method = 'GET'
    $req.Timeout = 2000
    $resp = $req.GetResponse()
    try { $resp.Close() } catch {}
  } catch {}

  for ($i = 0; $i -lt 10; $i++) {
    if (-not (Test-LocalPortOpen -Port $Port -TimeoutMs 250)) {
      Write-SetupLog "Servicio VPOS detenido mediante /vpos/terminate."
      return
    }
    Start-Sleep -Milliseconds 250
  }

  # Si continúa activo en el puerto, detener únicamente procesos Java de VPOS.
  $targetPids = New-Object System.Collections.Generic.HashSet[int]
  try {
    $vposProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
      $_.Name -match '^javaw?\.exe$' -and $_.CommandLine -match 'VposWebService|vposrestservice|vpos-rest'
    }
    foreach ($p in $vposProcs) {
      if ($p.ProcessId -gt 0) { [void]$targetPids.Add([int]$p.ProcessId) }
    }
  } catch {}

  try {
    $listenPids = Get-ListeningPids -Port $Port
    if ($listenPids.Count -gt 0) {
      $infos = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $listenPids -contains [int]$_.ProcessId
      }
      foreach ($info in $infos) {
        if ($info.Name -match '^javaw?\.exe$' -or $info.CommandLine -match 'VposWebService|vposrestservice|vpos-rest') {
          [void]$targetPids.Add([int]$info.ProcessId)
        }
      }
    }
  } catch {}

  foreach ($procId in $targetPids) {
    try {
      Stop-Process -Id $procId -Force -ErrorAction Stop
      Write-SetupLog "Proceso VPOS finalizado (PID $procId)."
    } catch {}
  }

  for ($i = 0; $i -lt 12; $i++) {
    if (-not (Test-LocalPortOpen -Port $Port -TimeoutMs 250)) { break }
    Start-Sleep -Milliseconds 250
  }
}

function Test-WritableDirectory {
  param([string]$DirPath)
  if ([string]::IsNullOrWhiteSpace($DirPath)) { return $false }
  try {
    if (-not (Test-Path -LiteralPath $DirPath)) {
      New-Item -ItemType Directory -Path $DirPath -Force | Out-Null
    }
    $probe = Join-Path $DirPath (".vpos-probe-{0}.tmp" -f ([guid]::NewGuid().ToString('N')))
    [System.IO.File]::WriteAllText($probe, 'ok')
    Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
    return $true
  } catch {
    return $false
  }
}

function Ensure-OutputDirectories {
  param([string]$VoucherRoot, [string]$TimerRoot)

  $voucherSubdirs = @('vouchers', 'archivosControl', 'logs', 'cierres', 'precierres', 'reportesMesero')
  try {
    if (-not (Test-Path -LiteralPath $VoucherRoot)) {
      New-Item -ItemType Directory -Path $VoucherRoot -Force | Out-Null
    }
    foreach ($sub in $voucherSubdirs) {
      $full = Join-Path $VoucherRoot $sub
      if (-not (Test-Path -LiteralPath $full)) {
        New-Item -ItemType Directory -Path $full -Force | Out-Null
      }
    }
  } catch {
    Write-SetupLog "Aviso creando carpetas en ${VoucherRoot}: $($_.Exception.Message)"
  }

  try {
    if (-not (Test-Path -LiteralPath $TimerRoot)) {
      New-Item -ItemType Directory -Path $TimerRoot -Force | Out-Null
    }
  } catch {
    Write-SetupLog "Aviso creando carpeta ${TimerRoot}: $($_.Exception.Message)"
  }

  foreach ($dir in @($VoucherRoot, $TimerRoot)) {
    try {
      if (Test-Path -LiteralPath $dir) {
        & icacls.exe $dir /grant '*S-1-5-32-545:(OI)(CI)M' /T /Q 2>$null | Out-Null
      }
    } catch {}
  }
}

function Get-RuntimeProfiles {
  param(
    [string]$PrimaryAppData,
    [string]$StartupOverride,
    [bool]$IncludeAllUsers
  )

  $seen = New-Object System.Collections.Generic.HashSet[string]
  $results = New-Object System.Collections.ArrayList

  $addCandidate = {
    param([string]$AppDataBase, [string]$ProfileTag, [string]$CustomStartup)
    if ([string]::IsNullOrWhiteSpace($AppDataBase)) { return }
    $electronDir = Join-Path $AppDataBase 'titaniopos-electron'
    $runtimeDir = Join-Path $electronDir 'vpos-rest'
    if (-not (Test-Path -LiteralPath $runtimeDir -PathType Container)) { return }
    $norm = ([System.IO.Path]::GetFullPath($runtimeDir)).TrimEnd('\').ToLowerInvariant()
    if (-not $seen.Add($norm)) { return }
    $startup = if (-not [string]::IsNullOrWhiteSpace($CustomStartup)) {
      $CustomStartup
    } else {
      Join-Path $AppDataBase 'Microsoft\Windows\Start Menu\Programs\Startup'
    }
    [void]$results.Add([PSCustomObject]@{
      ProfileTag  = $ProfileTag
      ElectronDir = $electronDir
      RuntimeDir  = $runtimeDir
      StartupDir  = $startup
    })
  }

  $primaryTag = 'default'
  try {
    $parent1 = Split-Path -Path $PrimaryAppData -Parent
    $parent2 = Split-Path -Path $parent1 -Parent
    $leaf = Split-Path -Path $parent2 -Leaf
    if (-not [string]::IsNullOrWhiteSpace($leaf)) { $primaryTag = $leaf }
  } catch {}
  & $addCandidate $PrimaryAppData $primaryTag $StartupOverride

  if ($IncludeAllUsers -and (Test-Path -LiteralPath 'C:\Users' -PathType Container)) {
    $userDirs = Get-ChildItem -LiteralPath 'C:\Users' -Directory -ErrorAction SilentlyContinue
    foreach ($u in $userDirs) {
      $roaming = Join-Path $u.FullName 'AppData\Roaming'
      & $addCandidate $roaming $u.Name ''
    }
  }

  return $results.ToArray()
}

function Resolve-ArchiveRoot {
  param([string]$PrimaryArchive, [string]$FallbackArchive)
  if (Test-WritableDirectory -DirPath $PrimaryArchive) {
    return $PrimaryArchive
  }
  if (Test-WritableDirectory -DirPath $FallbackArchive) {
    return $FallbackArchive
  }
  return ''
}

function Copy-DirectoryContents {
  param([string]$FromDir, [string]$ToDir)
  if (-not (Test-Path -LiteralPath $ToDir)) {
    New-Item -ItemType Directory -Path $ToDir -Force | Out-Null
  }
  Get-ChildItem -LiteralPath $FromDir -Force | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $ToDir -Recurse -Force
  }
}

function Sync-ProfileRuntime {
  param(
    [PSCustomObject]$Profile,
    [string]$DistroSourceDir,
    [string]$TargetMarker,
    [string]$ArchiveRoot,
    [bool]$MultipleProfiles
  )

  $runtimeDir = $Profile.RuntimeDir
  $electronDir = $Profile.ElectronDir

  # 1. Archivo de respaldo único e idempotente del runtime previo.
  if (-not [string]::IsNullOrWhiteSpace($ArchiveRoot)) {
    try {
      $archiveDest = if ($MultipleProfiles) {
        Join-Path (Join-Path $ArchiveRoot $Profile.ProfileTag) 'vpos-rest'
      } else {
        Join-Path $ArchiveRoot 'vpos-rest'
      }
      if (-not (Test-Path -LiteralPath $archiveDest)) {
        Copy-DirectoryContents -FromDir $runtimeDir -ToDir $archiveDest
        Write-SetupLog "Respaldo de runtime archivado en $archiveDest"
      }
    } catch {
      Write-SetupLog "Aviso archivando respaldo de runtime: $($_.Exception.Message)"
    }
  }

  # 2. Preservar únicamente los archivos de terminal propios del VPOS.
  $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("vpos-sync-{0}" -f ([guid]::NewGuid().ToString('N')))
  $stagingDir = Join-Path $electronDir 'vpos-rest.staging'
  $swapOk = $false
  New-Item -ItemType Directory -Path $tempDir -Force | Out-Null
  $preservedRelative = @()

  try {
    $runtimeConf = Join-Path $runtimeDir 'conf'
    $sourceConf = Join-Path $DistroSourceDir 'conf'

    if (Test-Path -LiteralPath $runtimeConf -PathType Container) {
      $subDirs = Get-ChildItem -LiteralPath $runtimeConf -Directory -ErrorAction SilentlyContinue
      foreach ($dir in $subDirs) {
        $inSource = Test-Path -LiteralPath (Join-Path $sourceConf $dir.Name)
        if ($inSource) { continue }
        $vtid = $dir.Name
        $allowedNames = @("$vtid.ini".ToLowerInvariant(), "$vtid.ini_copia".ToLowerInvariant())
        $files = Get-ChildItem -LiteralPath $dir.FullName -File -ErrorAction SilentlyContinue
        foreach ($f in $files) {
          if ($allowedNames -contains $f.Name.ToLowerInvariant()) {
            $rel = Join-Path $vtid $f.Name
            $dest = Join-Path $tempDir $rel
            $destParent = Split-Path -Path $dest -Parent
            if (-not (Test-Path -LiteralPath $destParent)) {
              New-Item -ItemType Directory -Path $destParent -Force | Out-Null
            }
            Copy-Item -LiteralPath $f.FullName -Destination $dest -Force
            $preservedRelative += $rel
          }
        }
      }

      $winposSrc = Join-Path $runtimeConf 'winpos.ini'
      if (Test-Path -LiteralPath $winposSrc -PathType Leaf) {
        $winposInfo = Get-Item -LiteralPath $winposSrc -ErrorAction SilentlyContinue
        if ($winposInfo -and $winposInfo.Length -gt 0) {
          Copy-Item -LiteralPath $winposSrc -Destination (Join-Path $tempDir 'winpos.ini') -Force
          $preservedRelative += 'winpos.ini'
        }
      }
    }

    # 3. Preparar directorio de staging con la distribución empaquetada sin tocar $runtimeDir todavía.
    if (Test-Path -LiteralPath $stagingDir) {
      Remove-Item -LiteralPath $stagingDir -Recurse -Force
    }
    Copy-DirectoryContents -FromDir $DistroSourceDir -ToDir $stagingDir

    # 4. Restaurar archivos de terminal preservados byte a byte dentro de staging.
    foreach ($rel in $preservedRelative) {
      $src = Join-Path $tempDir $rel
      $dst = Join-Path (Join-Path $stagingDir 'conf') $rel
      $dstParent = Split-Path -Path $dst -Parent
      if (-not (Test-Path -LiteralPath $dstParent)) {
        New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
      }
      Copy-Item -LiteralPath $src -Destination $dst -Force
    }

    # 5. Registrar marcador de versión sincronizada dentro de staging y verificar integridad.
    $markerFile = Join-Path $stagingDir '.installed-version'
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($markerFile, $TargetMarker, $utf8NoBom)

    if (-not (Test-Path -LiteralPath (Join-Path $stagingDir 'lib_rest\vposrestservice.jar') -PathType Leaf) -or
        -not (Test-Path -LiteralPath $markerFile -PathType Leaf)) {
      throw "Staging incompleto en $stagingDir"
    }
    foreach ($rel in $preservedRelative) {
      $stagedFile = Join-Path (Join-Path $stagingDir 'conf') $rel
      if (-not (Test-Path -LiteralPath $stagedFile -PathType Leaf)) {
        throw "Archivo de terminal ausente en staging: $rel"
      }
    }

    # 6. Intercambiar staging completo hacia $runtimeDir en el mismo volumen.
    if (Test-Path -LiteralPath $runtimeDir) {
      Remove-Item -LiteralPath $runtimeDir -Recurse -Force
    }
    Move-Item -LiteralPath $stagingDir -Destination $runtimeDir -Force
    $swapOk = $true

    # 7. Retirar carpetas auxiliares fuera de la distribución junto a vpos-rest.
    foreach ($auxName in @('vpos-rest.state-snapshots', 'vpos-rest.state-bak')) {
      $auxPath = Join-Path $electronDir $auxName
      if (Test-Path -LiteralPath $auxPath) {
        try { Remove-Item -LiteralPath $auxPath -Recurse -Force -ErrorAction SilentlyContinue } catch {}
      }
    }

    # 8. Asegurar arranque gestionado por TitanioPos (retirar VposREST.vbs del Startup).
    if (-not [string]::IsNullOrWhiteSpace($Profile.StartupDir)) {
      $vbsPath = Join-Path $Profile.StartupDir 'VposREST.vbs'
      if (Test-Path -LiteralPath $vbsPath -PathType Leaf) {
        try {
          $content = Get-Content -LiteralPath $vbsPath -Raw -ErrorAction SilentlyContinue
          if ($content -match 'vposrest|vpos') {
            Remove-Item -LiteralPath $vbsPath -Force -ErrorAction SilentlyContinue
          }
        } catch {}
      }
    }

    Write-SetupLog "Runtime VPOS sincronizado en $runtimeDir ($TargetMarker)."
  } finally {
    if ($swapOk -and (Test-Path -LiteralPath $tempDir)) {
      try { Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}
    }
    if (Test-Path -LiteralPath $stagingDir) {
      try { Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}
    }
  }
}

try {
  # Paso A: carpetas de salida VPOS y permisos.
  Ensure-OutputDirectories -VoucherRoot $VoucherDir -TimerRoot $TimerDir

  # Paso B: detectar perfiles con titaniopos-electron\vpos-rest.
  $isTestOverride = $PSBoundParameters.ContainsKey('StartupDir')
  if (-not $isTestOverride -and -not [string]::IsNullOrWhiteSpace($AppDataDir)) {
    try {
      $tempRoot = ([System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())).TrimEnd('\').ToLowerInvariant()
      $appDataNorm = ([System.IO.Path]::GetFullPath($AppDataDir)).TrimEnd('\').ToLowerInvariant()
      if ($appDataNorm.StartsWith($tempRoot)) { $isTestOverride = $true }
    } catch {}
  }

  $profiles = @(Get-RuntimeProfiles -PrimaryAppData $AppDataDir -StartupOverride $StartupDir -IncludeAllUsers (-not $isTestOverride))
  if ($profiles.Count -eq 0) {
    Write-SetupLog "Sin runtime previo detectado; se inicializará en el primer arranque."
    exit 0
  }

  # Evaluar qué perfiles requieren sincronización contra $RuntimeMarker.
  $pending = @()
  foreach ($prof in $profiles) {
    $markerPath = Join-Path $prof.RuntimeDir '.installed-version'
    $jarPath = Join-Path $prof.RuntimeDir 'lib_rest\vposrestservice.jar'
    $currentMarker = ''
    if (Test-Path -LiteralPath $markerPath -PathType Leaf) {
      try { $currentMarker = (Get-Content -LiteralPath $markerPath -Raw -ErrorAction SilentlyContinue).Trim() } catch {}
    }
    $isUpToDate = ($currentMarker -eq $RuntimeMarker) -and (Test-Path -LiteralPath $jarPath -PathType Leaf)
    if (-not $isUpToDate) {
      $pending += $prof
    }
  }

  if ($pending.Count -eq 0) {
    Write-SetupLog "Runtime VPOS ya se encuentra en $RuntimeMarker."
    exit 0
  }

  if ([string]::IsNullOrWhiteSpace($SourceDir) -or -not (Test-Path -LiteralPath $SourceDir -PathType Container)) {
    Write-SetupLog "Distribución origen no disponible ($SourceDir); se omite sincronización."
    exit 0
  }

  # Paso C: detener servicio si está activo, archivar respaldo y sincronizar perfiles pendientes.
  Stop-LocalVposService -Port 8085
  $archiveRoot = Resolve-ArchiveRoot -PrimaryArchive $ArchiveDir -FallbackArchive $FallbackArchiveDir
  $multi = ($profiles.Count -gt 1)

  foreach ($prof in $pending) {
    try {
      Sync-ProfileRuntime -Profile $prof -DistroSourceDir $SourceDir -TargetMarker $RuntimeMarker -ArchiveRoot $archiveRoot -MultipleProfiles $multi
    } catch {
      Write-SetupLog "Aviso sincronizando $($prof.RuntimeDir): $($_.Exception.Message)"
    }
  }
} catch {
  Write-SetupLog "Aviso general: $($_.Exception.Message)"
}

exit 0
