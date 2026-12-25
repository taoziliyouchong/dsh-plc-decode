# hmismart-db.ps1 - dump tables from a .hmismart project (SQL Server MDF).
#
# Two paths:
#   A) WinCC already has the project open: WinCC attaches the file to
#      (localdb)\WINCCFLEX2022 as S_<project>_<hash> and holds an exclusive
#      file lock. Read that attached database in place - no copy, no attach.
#   B) Otherwise: copy the file to a temp folder, attach the copy with
#      FOR ATTACH_REBUILD_LOG, dump, detach, delete the temp copy.
#
# The source file is never modified.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File hmismart-db.ps1 -Source <proj.hmismart> -Out <dir> [-Instance WINCCFLEX2022]
#
# ASCII only on purpose: Windows PowerShell 5.1 reads scripts as ANSI unless they carry a
# UTF-8 BOM, so non-ASCII text in this file would break on some hosts.
param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Out,
    [string]$Instance = "WINCCFLEX2022",
    [int]$TimeoutSec = 900
)
$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $Source)) { throw "source not found: $Source" }
$src = (Resolve-Path -LiteralPath $Source).Path
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$Out = (Resolve-Path -LiteralPath $Out).Path

$fi = Get-Item -LiteralPath $src
$pageOK = ($fi.Length % 8192 -eq 0)
$baseName = [IO.Path]::GetFileNameWithoutExtension($src)

$tmp = $null
$mdf = $null
$dbName = "HMIDEC_" + [guid]::NewGuid().ToString("N").Substring(0, 8)
$owned = $false
$conn = $null
$cs = ""
$attachedDb = $null

function Write-Tsv([string]$fileName, [string]$sql) {
    $cmd = $conn.CreateCommand(); $cmd.CommandTimeout = $TimeoutSec
    $cmd.CommandText = $sql
    $rd = $cmd.ExecuteReader()
    $lines = New-Object System.Collections.Generic.List[string]
    try {
        $hdr = @(); for ($i = 0; $i -lt $rd.FieldCount; $i++) { $hdr += $rd.GetName($i) }
        $lines.Add(($hdr -join "`t"))
        while ($rd.Read()) {
            $row = @()
            for ($i = 0; $i -lt $rd.FieldCount; $i++) {
                $v = $rd.GetValue($i)
                if ($v -is [byte[]]) { $v = "0x" + [BitConverter]::ToString($v).Replace("-", "").ToLower() }
                elseif ($v -is [datetime]) { $v = $v.ToString("yyyy-MM-dd HH:mm:ss") }
                if ($null -eq $v) { $v = "" }
                $row += (([string]$v) -replace "[`t`r`n]", " ")
            }
            $lines.Add($row -join "`t")
        }
    } finally { $rd.Close() }
    $pp = Join-Path $Out $fileName
    [IO.File]::WriteAllLines($pp, $lines, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host ("  {0}: {1} rows" -f $fileName, ($lines.Count - 1))
}

# Look for a database WinCC attached for this project: S_<file base name>_<hash>.
function Find-AttachedDb([string]$baseName) {
    $cmd = $conn.CreateCommand(); $cmd.CommandTimeout = 60
    $cmd.CommandText = "SELECT name FROM sys.databases"
    $rd = $cmd.ExecuteReader()
    $hit = $null
    try {
        while ($rd.Read()) {
            $nm = [string]$rd.GetValue(0)
            if ($nm.StartsWith("S_" + $baseName, [StringComparison]::OrdinalIgnoreCase)) { $hit = $nm; break }
        }
    } finally { $rd.Close() }
    return $hit
}

try {
    $cs = "Server=(localdb)\$Instance;Integrated Security=true;Connection Timeout=120"
    try { $conn = New-Object System.Data.SqlClient.SqlConnection $cs; $conn.Open() }
    catch {
        $cs = "Server=(localdb)\MSSQLLocalDB;Integrated Security=true;Connection Timeout=120"
        $conn = New-Object System.Data.SqlClient.SqlConnection $cs; $conn.Open()
    }

    $attachedDb = Find-AttachedDb $baseName
    if ($attachedDb) {
        # Path A: read the database WinCC already attached. Skip the file copy:
        # WinCC holds an exclusive lock, copying the source would fail.
        $conn.ChangeDatabase($attachedDb)
        $cmd = $conn.CreateCommand(); $cmd.CommandTimeout = 60
        $cmd.CommandText = "SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED"
        [void]$cmd.ExecuteNonQuery()
        # Version guard: the attached db must belong to the same file we were asked to read.
        # Two project folders can share the same base name (e.g. "proj" and "proj - copy");
        # reading the wrong one silently produces a report for another version.
        try {
            $q = $conn.CreateCommand(); $q.CommandTimeout = 60
            $q.CommandText = "SELECT physical_name FROM sys.database_files WHERE type = 0"
            $phys = [string]$q.ExecuteScalar()
            if ($phys -and ($phys -ne $src)) {
                Write-Host ("WARN attached database belongs to another file:")
                Write-Host ("     db   : " + $phys)
                Write-Host ("     asked: " + $src)
            }
        } catch { }
        Write-Host ("using attached database: " + $attachedDb)
    } else {
        # Path B: private copy + attach.
        $tmp = Join-Path ([IO.Path]::GetTempPath()) ("hmimdf_" + [guid]::NewGuid().ToString("N").Substring(0, 8))
        New-Item -ItemType Directory -Force -Path $tmp | Out-Null
        $mdf = Join-Path $tmp "project.mdf"
        $fsIn = [IO.File]::Open($src, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
        $fsOut = [IO.File]::Create($mdf)
        try { $fsIn.CopyTo($fsOut, 1048576) } finally { $fsOut.Close(); $fsIn.Close() }
        Set-ItemProperty -LiteralPath $mdf -Name IsReadOnly -Value $false -ErrorAction SilentlyContinue

        $cmd = $conn.CreateCommand(); $cmd.CommandTimeout = $TimeoutSec
        $cmd.CommandText = "CREATE DATABASE [$dbName] ON (FILENAME=N'$mdf') FOR ATTACH_REBUILD_LOG"
        [void]$cmd.ExecuteNonQuery()
        $conn.ChangeDatabase($dbName)
        $owned = $true
        Write-Host ("attached private copy: " + $dbName)
    }

    Write-Tsv "10-screen.tsv" @"
SELECT b.ObjName AS screen,
       p.ObjName AS folder,
       s.Number   AS screen_number,
       s.ScreenDeviceType AS device_type,
       (SELECT COUNT(1) FROM HmiBasicTable i
         WHERE i.ParentId = b.ObjId AND i.Deleted = 0) AS item_count
FROM HmiBasicTable b
LEFT JOIN HmiBasicTable p ON p.ObjId = b.ParentId
LEFT JOIN HmiScreenTable s ON s.Id = b.ObjId
WHERE b.ObjTypeCode = 1687591545 AND b.Deleted = 0
ORDER BY ISNULL(s.Number, 9999), b.ObjName
"@

    Write-Tsv "11-item.tsv" @"
SELECT s.ObjName AS screen,
       it.ObjName AS item,
       si.HmiSubType AS subtype,
       si.LocationX AS x, si.LocationY AS y,
       si.SizeX AS width, si.SizeY AS height
FROM HmiBasicTable it
JOIN HmiBasicTable s ON s.ObjId = it.ParentId
LEFT JOIN HmiScreenItemTable si ON si.Id = it.ObjId
WHERE s.ObjTypeCode = 1687591545 AND it.Deleted = 0
ORDER BY s.ObjName, si.LocationY, si.LocationX
"@

    Write-Tsv "12-text.tsv" @"
SELECT s.ObjName AS screen,
       p.ObjName AS folder,
       it.ObjName AS item,
       x.Language0 AS zh,
       x.Language1 AS en,
       x.IsHiddenText AS hidden,
       x.IsSystemMessageText AS system_message,
       x.TextType AS text_type,
       si.LocationX AS x, si.LocationY AS y
FROM HmiBasicTable t
JOIN HmiTextTable x ON x.Id = t.ObjId
JOIN HmiBasicTable it ON it.ObjId = t.ParentId
JOIN HmiBasicTable s  ON s.ObjId  = it.ParentId
LEFT JOIN HmiBasicTable p ON p.ObjId = s.ParentId
LEFT JOIN HmiScreenItemTable si ON si.Id = it.ObjId
WHERE s.ObjTypeCode = 1687591545 AND t.Deleted = 0
  AND (x.Language0 IS NOT NULL AND LTRIM(RTRIM(x.Language0)) <> '')
ORDER BY s.ObjName, si.LocationY, si.LocationX
"@

    Write-Tsv "13-tag.tsv" @"
SELECT b.ObjName AS tag,
       a.Address AS address,
       a.PlcId AS plc,
       a.DataType AS data_type
FROM HmiBasicTable b
LEFT JOIN HmiTagTable t ON t.TagId = b.ObjId
LEFT JOIN HmiAddressTable a ON a.Id = t.AddressId
WHERE b.ObjTypeCode = 1179361025 AND b.Deleted = 0
ORDER BY b.ObjName
"@

    Write-Tsv "16-tagaddr.tsv" @"
SELECT b.ObjName AS tag,
       a.Address AS address,
       a.DataType AS data_type,
       cy.CycleTime AS cycle_ms,
       co.Station AS station,
       co.Driver AS driver
FROM HmiBasicTable b
LEFT JOIN HmiTagTable t ON t.TagId = b.ObjId
LEFT JOIN HmiAddressTable a ON a.Id = t.AddressId
LEFT JOIN HmiCycleTable cy ON cy.CycleId = t.AcquisitionCycleId
LEFT JOIN HmiConnectionTable co ON co.Id = t.ConnectionId
WHERE b.ObjTypeCode = 1179361025 AND b.Deleted = 0
ORDER BY a.Address, b.ObjName
"@

    Write-Tsv "14-type.tsv" @"
SELECT ObjTypeCode AS type_code, COUNT(1) AS row_count
FROM HmiBasicTable
WHERE Deleted = 0
GROUP BY ObjTypeCode
ORDER BY COUNT(1) DESC
"@

    # Binding / script / alarm / job raw inputs. Node turns them into 17..20-*.tsv and deletes these temp files.
    # Core two (dynamic properties + object tree) are needed by element-tag binding; the rest are optional so an
    # older .hmismart schema without one of them still decodes the base artifacts.
    try { Write-Tsv "17-dyn.tsv" @"
SELECT Id, HmiSubType, DynamicType, ScriptHmiObjectId,
       CONVERT(varchar(max), CAST(ByteBlob AS varbinary(max)), 2) AS hex_blob
FROM HmiDynamicTable
"@ } catch { Write-Host ("skip 17-dyn: " + $_.Exception.Message) }

    try { Write-Tsv "18-basic.tsv" @"
SELECT ObjId, ObjName, ParentId, ObjTypeCode
FROM HmiBasicTable
WHERE Deleted = 0
"@ } catch { Write-Host ("skip 18-basic: " + $_.Exception.Message) }

    try { Write-Tsv "19-func.tsv" @"
SELECT Id, FunctionId, Position, FunctionType
FROM HmiFunctionListEntryTable
"@ } catch { Write-Host ("skip 19-func: " + $_.Exception.Message) }

    try { Write-Tsv "20-param.tsv" @"
SELECT Id, HmiObjectValueType, HmiObjectValueId, Position
FROM HmiParameterInstanceTable
"@ } catch { Write-Host ("skip 20-param: " + $_.Exception.Message) }

    try { Write-Tsv "21-bitmsg.tsv" @"
SELECT m.Id, m.TriggerBitNumber, m.TriggerTagId, m.MessageClassId, m.MessageGroupId, m.MessageNumber,
       m.DefaultTextId, CAST(t.Language0 AS nvarchar(max)) AS DefaultText,
       m.AcknowledgementReadBitNumber, m.AcknowledgementReadTagId,
       m.AcknowledgementWriteBitNumber, m.AcknowledgementWriteTagId
FROM HmiBitMessageTable m
LEFT JOIN HmiTextTable t ON t.Id = m.DefaultTextId
"@ } catch { Write-Host ("skip 21-bitmsg: " + $_.Exception.Message) }

    try { Write-Tsv "22-analogmsg.tsv" @"
SELECT m.Id, m.TriggerTagId, m.LimitType, m.LimitId, m.Delay, m.MessageClassId, m.MessageNumber,
       m.DefaultTextId, CAST(t.Language0 AS nvarchar(max)) AS DefaultText
FROM HmiAnalogMessageTable m
LEFT JOIN HmiTextTable t ON t.Id = m.DefaultTextId
"@ } catch { Write-Host ("skip 22-analogmsg: " + $_.Exception.Message) }

    try { Write-Tsv "23-jobs.tsv" @"
SELECT JobId, Comment, CycleType, CycleId, Mode, Weekday, ScheduleTime, TimerType, TimerId
FROM HmiJobTable
"@ } catch { Write-Host ("skip 23-jobs: " + $_.Exception.Message) }

    try { Write-Tsv "24-tagjobs.tsv" @"
SELECT t.TagId, b.ObjName, t.JobNumber
FROM HmiTagTable t
LEFT JOIN HmiBasicTable b ON b.ObjId = t.TagId
WHERE t.JobNumber IS NOT NULL AND t.JobNumber <> 0
"@ } catch { Write-Host ("skip 24-tagjobs: " + $_.Exception.Message) }

} catch {
    Write-Error ("attach/query failed: " + $_.Exception.Message)
    throw
} finally {
    if ($owned -and $cs) {
        try {
            $c2 = New-Object System.Data.SqlClient.SqlConnection $cs; $c2.Open()
            $cc = $c2.CreateCommand(); $cc.CommandTimeout = 300
            $cc.CommandText = "IF DB_ID(N'$dbName') IS NOT NULL BEGIN ALTER DATABASE [$dbName] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [$dbName]; END"
            [void]$cc.ExecuteNonQuery(); $c2.Close()
        } catch { Write-Warning ("drop database failed: " + $_.Exception.Message) }
    }
    if ($conn -and $conn.State -ne "Closed") { $conn.Close() }
    if ($tmp -and (Test-Path -LiteralPath $tmp)) { try { Remove-Item -LiteralPath $tmp -Recurse -Force } catch {} }
}

$mode = "copy"
if ($attachedDb) { $mode = "attached" }
Write-Host ("DONE pages8192={0} mode={1}" -f $pageOK, $mode)
