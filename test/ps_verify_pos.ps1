# Verify host.jsx reversal-mode (pos) levels math inside the REAL Photoshop.
# ASCII-only on purpose: powershell.exe 5.1 reads .ps1 as ANSI without a BOM,
# so non-ASCII comments would break parsing. Only touches the patch file we create.
#
# Usage:
#   python make_ps_patch.py out/pscheck
#   powershell -ExecutionPolicy Bypass -File ps_verify_pos.ps1
# Then open the exported *_pos.tif and compare with out/pscheck/ps_patch_expected.png.
param(
    [string]$Patch = "",
    [string]$HostJsx = ""
)
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
if (-not $Patch)   { $Patch   = Join-Path $here 'out\pscheck\ps_patch.png' }
if (-not $HostJsx) { $HostJsx = Join-Path $root 'cep\filmMaskPanel\host\host.jsx' }
$HostJsx = $HostJsx -replace '\\', '/'

if (-not (Test-Path $Patch)) { throw "Patch not found: $Patch (run: python make_ps_patch.py out/pscheck)" }

$ps = New-Object -ComObject Photoshop.Application
Write-Host "attached Photoshop $($ps.Version)"

$before = @()
foreach ($d in $ps.Documents) { $before += $d.FullName }
Write-Host "documents before: $($before.Count)"

$doc = $null
try {
    $doc = $ps.Open($Patch)
    Write-Host "opened: $($doc.Name) $($doc.Width)x$($doc.Height)"

    $params = 'mode=pos;r=200;g=190;b=180;k0=12;k1=10;k2=8;black=0;high=0;gamma=1;g0=1;g1=1;g2=1'
    $js = '(function(){ $.evalFile(File("' + $HostJsx + '")); return $.global.FM.apply("' + $params + '"); })()'
    $res = $ps.DoJavaScript($js, $null, 3)
    Write-Host "FM.apply -> $res"

    $res2 = $ps.DoJavaScript('(function(){ return $.global.FM.exportFile("tif"); })()', $null, 3)
    Write-Host "FM.exportFile -> $res2"
}
finally {
    if ($doc) { try { $doc.Close(2) } catch { } }
    $after = @()
    foreach ($d in $ps.Documents) { $after += $d.FullName }
    Write-Host "documents after: $($after.Count) (before $($before.Count))"
    if ($after.Count -ne $before.Count) { Write-Host "WARNING: document count changed" }
}
