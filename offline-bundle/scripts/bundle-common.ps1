# 배포 아카이브 공통 함수 - build-windows.ps1 / sync-control-panel.ps1이 dot-source 한다.
# dist 폴더에는 사용자가 실제로 쓰던 결과/로그/설정이 섞여 있을 수 있으므로(특히 sync는 운영 중인 dist를 압축),
# ZipFile.CreateFromDirectory로 폴더째 압축하지 않고 bundle-exclude.txt로 걸러 파일 단위로 넣은 뒤,
# 완성된 ZIP의 엔트리 목록을 다시 검사해 민감 파일이 하나라도 있으면 ZIP을 지우고 실패시킨다.
function Get-BundleExcludePatterns {
  param([string]$ScriptDir)
  $file = Join-Path $ScriptDir "bundle-exclude.txt"
  if (-not (Test-Path $file)) { throw "bundle-exclude.txt를 찾을 수 없습니다: $file" }
  return @([System.IO.File]::ReadAllLines($file) | Where-Object { $_.Trim() -and -not $_.TrimStart().StartsWith("#") } | ForEach-Object { $_.Trim() })
}

function Test-BundleSensitive {
  param([string]$RelPath, [string[]]$Patterns)
  $p = $RelPath.Replace([char]92, [char]47)
  foreach ($re in $Patterns) {
    if ([regex]::IsMatch($p, $re, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)) { return $re }
  }
  return $null
}

function New-BundleZip {
  param([string]$Dist, [string]$ZipPath, [string]$ScriptDir)
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $patterns = Get-BundleExcludePatterns -ScriptDir $ScriptDir
  $distFull = (Resolve-Path $Dist).Path.TrimEnd('\')
  Remove-Item $ZipPath -ErrorAction SilentlyContinue
  $included = 0; $excluded = 0
  $zip = [System.IO.Compression.ZipFile]::Open($ZipPath, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($f in Get-ChildItem -LiteralPath $distFull -Recurse -File -Force) {
      $rel = $f.FullName.Substring($distFull.Length + 1).Replace([char]92, [char]47)
      if (Test-BundleSensitive -RelPath $rel -Patterns $patterns) { $excluded++; continue }
      [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $f.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
      $included++
    }
  } finally { $zip.Dispose() }
  Write-Host "  압축: 포함 $included 개, 제외(결과/로그/설정/인증) $excluded 개"
  $count = Assert-BundleZipClean -ZipPath $ZipPath -ScriptDir $ScriptDir
  if ($count -ne $included) { Remove-Item $ZipPath -Force; throw "압축 중 일부 파일 누락 (대상=$included, zip=$count)" }
}

# 완성된 ZIP 검사: 민감 경로가 있으면 throw. 엔트리 수를 돌려준다.
# 방금 만든 ZIP(New-BundleZip)만 지운다 - 이미 있는 ZIP을 점검할 때는 -KeepOnFail로 파일을 건드리지 않는다.
function Assert-BundleZipClean {
  param([string]$ZipPath, [string]$ScriptDir, [switch]$KeepOnFail)
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $patterns = Get-BundleExcludePatterns -ScriptDir $ScriptDir
  $z = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
  $bad = @(); $n = 0
  try {
    foreach ($e in $z.Entries) {
      $n++
      if ($e.FullName.EndsWith('/')) { continue }
      $hit = Test-BundleSensitive -RelPath $e.FullName -Patterns $patterns
      if ($hit) { $bad += "$($e.FullName)  [$hit]" }
    }
  } finally { $z.Dispose() }
  if ($bad.Count) {
    if ($KeepOnFail) { throw ("ZIP에 배포 제외 대상 파일이 있습니다:`n  " + ($bad -join "`n  ")) }
    Remove-Item $ZipPath -Force
    throw ("배포 ZIP에 민감 파일이 포함되어 ZIP을 삭제했습니다:`n  " + ($bad -join "`n  "))
  }
  return $n
}
