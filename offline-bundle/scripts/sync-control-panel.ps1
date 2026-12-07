# control-panel 코드만 바뀌었을 때 쓰는 빠른 업데이트 스크립트.
# runtime/(python)과 node/는 이미 dist/에 있다고 가정하고 건드리지 않는다 -
# 그 부분까지 새로 받아야 하면 build-windows.ps1을 처음부터 다시 돌려야 한다.
$ErrorActionPreference = "Stop"
$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } elseif ($MyInvocation.MyCommand.Path) { Split-Path -Parent $MyInvocation.MyCommand.Path } else { (Get-Location).Path }
$Root = Split-Path -Parent $ScriptDir
$Dist = Join-Path $Root "dist"

if (-not (Test-Path (Join-Path $Dist "runtime\python.exe"))) {
  throw "$Dist 에 기존 빌드(runtime/node)가 없습니다. build-windows.ps1을 먼저 실행하세요."
}

Write-Host "[1/2] control-panel 코드 동기화"
# Remove-Item 직후 Copy-Item을 바로 실행하면, Windows에서 디렉터리 삭제가 파일시스템에
# 완전히 반영되기 전에 복사가 시작돼 대상 폴더가 아직 "존재하는" 것으로 보여 그 안에
# 중첩되는 경쟁 상태가 있었다 (dist\control-panel\control-panel). robocopy /MIR은
# 삭제+복사를 원자적으로 처리해서 이 문제를 피한다.
$controlPanelDist = Join-Path $Dist "control-panel"
$controlPanelSrc = Join-Path $Root "..\control-panel"
# runtime-settings.json은 코드가 아니라 "지금 이 dist가 실제로 켜져 있는 방식"을 담은
# 실행 상태다. 동기화 중에도 control-panel이 계속 떠 있을 수 있는데(start.ps1으로 이미
# 실행 중인 세션), /MIR이 이 파일까지 소스 쪽 버전(개발용 기본값)으로 덮어써버리면 떠
# 있는 세션이 갑자기 docker 모드로 바뀌는 등 설정이 조용히 날아간다. /XF로 항상 제외한다
# - start.ps1이 실행할 때마다 이 파일을 알아서 새로 쓰므로(기존 값 보존하면서) 여기서
# 안 건드려도 다음 실행 때 항상 올바르게 맞춰진다.
robocopy $controlPanelSrc $controlPanelDist /MIR /XF "runtime-settings.json" "schedules.json" "credentials.json" "access-token.txt" "*.tmp" "*.log" /XD "a2a-attachments" "artifacts" /NFL /NDL /NJH /NJS | Out-Null
if ($LASTEXITCODE -ge 8) { throw "control-panel 동기화 실패 (robocopy 종료 코드 $LASTEXITCODE)" }
Copy-Item -Force (Join-Path $Root "scripts\start-windows.ps1") (Join-Path $Dist "start.ps1")
Copy-Item -Force (Join-Path $Root "scripts\stop-windows.ps1") (Join-Path $Dist "stop.ps1")
# 버전 기준은 저장소 루트 VERSION 파일 - 코드만 갱신해도 번들 안 VERSION과 zip 이름을 맞춘다.
# (BUNDLE_INFO.txt의 aiperf/mlflow 버전은 runtime을 다시 만들 때만 바뀌므로 build-windows.ps1이 쓴다.)
$VersionFile = Join-Path (Split-Path -Parent $Root) "VERSION"
$AppVersion = ([System.IO.File]::ReadAllText($VersionFile)).Trim()
Copy-Item -Force $VersionFile (Join-Path $Dist "VERSION")
$bundleInfo = Join-Path $Dist "BUNDLE_INFO.txt"
if (Test-Path $bundleInfo) {
  $infoLines = [System.IO.File]::ReadAllLines($bundleInfo) | ForEach-Object { if ($_ -like "bundle_version=*") { "bundle_version=$AppVersion" } else { $_ } }
  [System.IO.File]::WriteAllLines($bundleInfo, $infoLines)
}

Write-Host "[2/2] 스키마 검사 및 재압축"
# 이 dist는 실제로 쓰던 배포본일 수 있다 - results/logs/mlflow_data/설정/레코딩은 그대로 두고 ZIP에서만 뺀다.
& (Join-Path $Dist "node\node.exe") (Join-Path $Dist "control-panel\tools\check-cli-schema.js") (Join-Path $Dist "runtime\python.exe")
if ($LASTEXITCODE -ne 0) { throw "번들 aiperf CLI와 UI 옵션 스키마가 맞지 않아 재압축을 중단합니다 (위 메시지 참고)." }
. (Join-Path $ScriptDir "bundle-common.ps1")
$zipPath = Join-Path $Root "ares-offline-bundle-windows-v$AppVersion.zip"
New-BundleZip -Dist $Dist -ZipPath $zipPath -ScriptDir $ScriptDir
Write-Host "완료: $zipPath"
