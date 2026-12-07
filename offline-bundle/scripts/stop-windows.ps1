# 오프라인 번들의 mlflow / control-panel 서버를 정지시킨다.
# start.ps1 창에서 Ctrl+C를 누르지 않고 그냥 닫아버린 경우, 정리 로직이 안 돌아
# mlflow.exe(정확히는 runtime\python.exe)와 node.exe가 백그라운드에 남을 수 있다.
# 이 스크립트는 그럴 때 확실하게 정리하기 위한 것으로, 이미 꺼져 있어도 안전하게 다시 실행 가능하다.
#   powershell -ExecutionPolicy Bypass -File stop.ps1
$Root = $PSScriptRoot
$RootPattern = [regex]::Escape($Root)

$procs = Get-CimInstance Win32_Process | Where-Object {
  $_.CommandLine -and ($_.CommandLine -match $RootPattern) -and
  ($_.Name -eq "python.exe" -or $_.Name -eq "node.exe")
}

if (-not $procs) {
  Write-Host "실행 중인 mlflow / control-panel 프로세스를 찾지 못했습니다 (이미 꺼져 있음)."
} else {
  foreach ($p in $procs) {
    $label = if ($p.Name -eq "node.exe") { "control-panel" } else { "mlflow" }
    Write-Host "정지: $label ($($p.Name), PID $($p.ProcessId))"
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  }
  Write-Host "완료."
}

Start-Sleep -Seconds 2
