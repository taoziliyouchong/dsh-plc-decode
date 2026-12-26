param(
  [Parameter(Mandatory = $true)][ValidateSet('scan', 'apply')][string]$Action,
  [Parameter(Mandatory = $true)][string]$ListFile,
  [string]$RootDir = '',
  [string]$BackupDir = '',
  [Parameter(Mandatory = $true)][string]$OutFile,
  [string]$WinccRoot = '',
  [string]$ToolExe = '',
  [int]$TimeoutSec = 900
)
$ErrorActionPreference = 'Stop'
if (-not $ToolExe) { $ToolExe = Join-Path $PSScriptRoot 'bin\wincc-autoresize.exe' }
if (-not (Test-Path -LiteralPath $ToolExe)) { Write-Host "helper not found: $ToolExe"; exit 2 }
if (-not $WinccRoot) {
  if ($env:WINCC_FLEX_SMART_ROOT) { $WinccRoot = $env:WINCC_FLEX_SMART_ROOT }
  else {
    foreach ($root in @([Environment]::GetFolderPath('ProgramFiles'), [Environment]::GetFolderPath('ProgramFilesX86'))) {
      if (-not $root) { continue }
      $cand = Join-Path $root 'Siemens\SIMATIC WinCC flexible\WinCC flexible SMART V5'
      if (Test-Path -LiteralPath (Join-Path $cand 'Common.Utils.Serialization.dll')) { $WinccRoot = $cand; break }
    }
  }
}
if (-not $WinccRoot -or -not (Test-Path -LiteralPath (Join-Path $WinccRoot 'Common.Utils.Serialization.dll'))) {
  Write-Host 'WinCC flexible SMART installation not found (set -WinccRoot or WINCC_FLEX_SMART_ROOT)'
  exit 2
}
$files = [System.IO.File]::ReadAllLines($ListFile, [System.Text.Encoding]::UTF8) | Where-Object { $_.Trim() } | ForEach-Object { $_.Trim() }
if ($Action -eq 'apply' -and -not $BackupDir) { Write-Host 'apply needs -BackupDir'; exit 2 }
if ($BackupDir) { New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null }
$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ('dsh-hmi-autoresize-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null

function Copy-Shared([string]$src, [string]$dst) {
  $in = [System.IO.File]::Open($src, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
  $out = [System.IO.File]::Create($dst)
  try { $in.CopyTo($out, 1048576) } finally { $out.Close(); $in.Close() }
}
function Sha256([byte[]]$b) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash($b))).Replace('-', '').ToLower() } finally { $sha.Dispose() }
}
function Open-Db([string]$mdf) {
  $conn = $null
  foreach ($inst in @('WINCCFLEX2022', 'MSSQLLocalDB')) {
    try {
      $c = New-Object System.Data.SqlClient.SqlConnection("Server=(localdb)\$inst;Integrated Security=true;Connection Timeout=120")
      $c.Open(); $conn = $c; break
    } catch { if ($c) { $c.Close() } }
  }
  if (-not $conn) { throw 'LocalDB connection failed' }
  $conn.ChangeDatabase('master')
  $db = 'HMIAR_' + [guid]::NewGuid().ToString('N').Substring(0, 10)
  $cmd = $conn.CreateCommand(); $cmd.CommandTimeout = 600
  $cmd.CommandText = "CREATE DATABASE [$db] ON (FILENAME=N'$mdf') FOR ATTACH_REBUILD_LOG"
  [void]$cmd.ExecuteNonQuery()
  $conn.ChangeDatabase($db)
  return @{ Conn = $conn; Db = $db }
}
function Close-Db($ctx, [bool]$drop) {
  $conn = $ctx.Conn; $db = $ctx.Db
  try {
    $conn.ChangeDatabase('master')
    $cmd = $conn.CreateCommand(); $cmd.CommandTimeout = 600
    $cmd.CommandText = "ALTER DATABASE [$db] SET SINGLE_USER WITH ROLLBACK IMMEDIATE"
    [void]$cmd.ExecuteNonQuery()
    if ($drop) { $cmd.CommandText = "DROP DATABASE [$db]" }
    else { $cmd.CommandText = "EXEC sp_detach_db N'$db', 'true'" }
    [void]$cmd.ExecuteNonQuery()
  } finally { $conn.Close() }
}
function Read-Items($conn, [string]$outFile) {
  $cmd = $conn.CreateCommand(); $cmd.CommandTimeout = 1800
  $cmd.CommandText = @"
SELECT i.Id, i.HmiSubType, b.ObjName, CAST(i.ByteBlob AS varbinary(max)) AS blob
FROM HmiScreenItemTable i
JOIN HmiBasicTable b ON b.ObjId = i.Id
JOIN HmiBasicTable s ON s.ObjId = b.ParentId
WHERE s.ObjTypeCode = 1687591545 AND b.Deleted = 0
"@
  $rd = $cmd.ExecuteReader()
  $sb = New-Object System.Text.StringBuilder
  $n = 0
  try {
    while ($rd.Read()) {
      $id = $rd.GetValue(0).ToString()
      $sub = if ($rd.IsDBNull(1)) { '' } else { $rd.GetValue(1).ToString() }
      $nm = if ($rd.IsDBNull(2)) { '' } else { $rd.GetValue(2).ToString() }
      $nm = ($nm -replace "[`t`r`n]", ' ')
      $b64 = ''
      if (-not $rd.IsDBNull(3)) { $b64 = [Convert]::ToBase64String([byte[]]$rd.GetValue(3)) }
      [void]$sb.AppendLine("$id`t$sub`t$nm`t$b64")
      $n++
    }
  } finally { $rd.Close() }
  [System.IO.File]::WriteAllText($outFile, $sb.ToString(), (New-Object System.Text.UTF8Encoding($false)))
  return $n
}
function Run-Helper([string]$inFile, [string]$outJsonl) {
  $out = & $ToolExe $inFile $outJsonl $WinccRoot 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { throw ("helper failed: " + (($out -replace "\s+", ' ').Trim())) }
}
function Read-JsonLines([string]$p) {
  $res = @()
  foreach ($ln in [System.IO.File]::ReadAllLines($p, [System.Text.Encoding]::UTF8)) { if ($ln.Trim()) { $res += ($ln | ConvertFrom-Json) } }
  return $res
}

$lines = @("idx`tfile`tcontrols`tchanged`tfit`tauto`tstatus`terror")
$idx = 0
$failCount = 0
foreach ($src in $files) {
  $idx++
  $rowErr = ''
  $status = 'ok'
  $controls = 0; $changed = 0; $fit = 0; $auto = 0
  $tmpMdf = Join-Path $tmpDir ("w$idx.mdf")
  $ctx = $null
  try {
    if (-not (Test-Path -LiteralPath $src)) { throw 'file not found' }
    $src = (Resolve-Path -LiteralPath $src).Path
    if ($Action -eq 'apply') {
      $rel = [System.IO.Path]::GetFileName($src)
      if ($RootDir) {
        $rp = (Resolve-Path -LiteralPath $RootDir).Path.TrimEnd('\') + '\'
        if ($src.StartsWith($rp, [System.StringComparison]::OrdinalIgnoreCase)) { $rel = $src.Substring($rp.Length) }
      }
      $bak = Join-Path $BackupDir $rel
      New-Item -ItemType Directory -Force -Path (Split-Path $bak -Parent) | Out-Null
      if (-not (Test-Path -LiteralPath $bak)) { Copy-Shared $src $bak }
      [void](Sha256 ([System.IO.File]::ReadAllBytes($bak)))
    }
    Copy-Shared $src $tmpMdf
    Set-ItemProperty -LiteralPath $tmpMdf -Name IsReadOnly -Value $false -ErrorAction SilentlyContinue
    $ctx = Open-Db $tmpMdf
    $conn = $ctx.Conn
    $in1 = Join-Path $tmpDir ("i$idx.tsv"); $out1 = Join-Path $tmpDir ("o$idx.jsonl")
    $n = Read-Items $conn $in1
    $controls = $n
    Run-Helper $in1 $out1
    $res1 = Read-JsonLines $out1
    $errRows = @($res1 | Where-Object { $_.error })
    if ($errRows.Count -gt 0) { throw ("edit errors: " + $errRows[0].error) }
    $changedRows = @($res1 | Where-Object { $_.changed })
    $changed = $changedRows.Count
    $fit = @($changedRows | Where-Object { $_.fitChanged }).Count
    $auto = @($changedRows | Where-Object { $_.autoChanged }).Count
    if ($Action -eq 'apply') {
      if ($changedRows.Count -gt 0) {
        $tx = $conn.BeginTransaction()
        try {
          $up = $conn.CreateCommand(); $up.Transaction = $tx; $up.CommandTimeout = 1800
          $up.CommandText = "UPDATE HmiScreenItemTable SET ByteBlob = @b WHERE Id = @id"
          $pb = $up.Parameters.Add('@b', [System.Data.SqlDbType]::VarBinary, -1)
          $pi = $up.Parameters.Add('@id', [System.Data.SqlDbType]::UniqueIdentifier)
          foreach ($r in $changedRows) {
            $pb.Value = [Convert]::FromBase64String($r.blob); $pi.Value = [guid]$r.id
            if ($up.ExecuteNonQuery() -ne 1) { throw "update affected not 1 row: $($r.id)" }
          }
          $tx.Commit()
        } catch { $tx.Rollback(); throw }
      }
      $in2 = Join-Path $tmpDir ("i2_$idx.tsv"); $out2 = Join-Path $tmpDir ("o2_$idx.jsonl")
      $n2 = Read-Items $conn $in2
      Run-Helper $in2 $out2
      $res2 = Read-JsonLines $out2
      if ($n2 -ne $n) { throw "item count changed $n -> $n2" }
      if (@($res2 | Where-Object { $_.changed }).Count -gt 0) { throw 'verify: items still need change' }
      if (@($res2 | Where-Object { $_.error }).Count -gt 0) { throw ('verify errors: ' + (@($res2 | Where-Object { $_.error })[0].error)) }
      Close-Db $ctx $false; $ctx = $null
      Copy-Shared $tmpMdf $src
    } else {
      Close-Db $ctx $false; $ctx = $null
    }
  } catch {
    $status = 'fail'; $failCount++; $rowErr = (($_.Exception.Message) -replace "[`t`r`n]", ' ')
    if ($ctx) { try { Close-Db $ctx $true } catch { }; $ctx = $null }
  } finally {
    foreach ($p in @($tmpMdf, ($tmpMdf -replace '\.mdf$', '_log.ldf'), (Join-Path $tmpDir ("i$idx.tsv")), (Join-Path $tmpDir ("o$idx.jsonl")), (Join-Path $tmpDir ("i2_$idx.tsv")), (Join-Path $tmpDir ("o2_$idx.jsonl")))) {
      if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
    }
  }
  $lines += ("{0}`t{1}`t{2}`t{3}`t{4}`t{5}`t{6}`t{7}" -f $idx, $src, $controls, $changed, $fit, $auto, $status, $rowErr)
  Write-Host ("[{0}/{1}] {2} controls={3} changed={4} fit={5} auto={6} {7}" -f $idx, $files.Count, $status, $controls, $changed, $fit, $auto, (Split-Path $src -Leaf))
}
if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }
[System.IO.File]::WriteAllLines($OutFile, $lines, (New-Object System.Text.UTF8Encoding($false)))
if ($failCount -gt 0) { exit 1 }
