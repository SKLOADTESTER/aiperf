# 오프라인 번들 압축 해제 후, 이 폴더(번들 루트)에서 실행:
#   powershell -ExecutionPolicy Bypass -File start.ps1
$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot
$Python = Join-Path $Root "runtime\python.exe"
$Node = Join-Path $Root "node\node.exe"
$MlflowDataDir = Join-Path $Root "mlflow_data"

$env:PYTHONPATH = Join-Path $Root "runtime\Lib\site-packages"
$env:HF_HOME = Join-Path $Root "hf_cache"
$env:HF_HUB_OFFLINE = "1"
$env:TRANSFORMERS_OFFLINE = "1"
$env:HF_HUB_DISABLE_TELEMETRY = "1"
# mlflow는 기본적으로 사용량 텔레메트리를 원격 설정 URL에서 GET하고 이벤트를 POST로
# 전송한다(mlflow/telemetry/client.py) - 인터넷이 없는 환경에서는 매번 실패만 하고
# (사내망이면 SSL 프록시 인증서 오류로 로그만 지저분해짐) 아무 이득이 없으므로 끈다.
# DO_NOT_TRACK은 mlflow 텔레메트리도 같이 존중하는 범용 관례라 겸사겸사 같이 끔.
$env:MLFLOW_DISABLE_TELEMETRY = "1"
$env:DO_NOT_TRACK = "1"
# 한글 Windows는 파일을 open()할 때 기본 인코딩이 UTF-8이 아니라 시스템 코드페이지(cp949)라,
# --input-file로 준 UTF-8 데이터셋(한글 프롬프트 등)을 읽다가
# "'cp949' codec can't decode byte ... illegal multibyte sequence"로 죽는다.
# PYTHONUTF8=1(PEP 540)로 Python 전체를 UTF-8 모드로 강제해서 이 문제를 없앤다.
$env:PYTHONUTF8 = "1"
# PYTHONUTF8은 파일 열기 등 "기본 인코딩"만 UTF-8로 바꾸고, 이미 cp949로 열린
# 콘솔 stdout/stderr 자체의 인코딩까지는 안 바꾼다. mlflow가 실행 완료 후 콘솔에
# "🏃 View run..." 같은 이모지 포함 링크를 찍을 때 그 출력 스트림이 cp949라
# UnicodeEncodeError로 죽는 걸 막으려면 PYTHONIOENCODING으로 stdout/stderr
# 인코딩 자체를 명시적으로 UTF-8로 강제해야 한다.
$env:PYTHONIOENCODING = "utf-8"
# mlflow가 내부적으로 쓰는 starlette.middleware.wsgi가 폐기 예정이라 워커마다 경고를 찍는다.
# StarletteDeprecationWarning은 표준 DeprecationWarning이 아니라 UserWarning의 하위 클래스라
# 정확한 클래스 경로로 지정해야 걸러진다. 실제 동작에는 영향 없는 노이즈라 콘솔에서만 조용히
# 무시한다 (mlflow 자체 WARNING 로그는 그대로 둔다).
$env:PYTHONWARNINGS = "ignore::starlette.exceptions.StarletteDeprecationWarning"

New-Item -ItemType Directory -Force -Path $MlflowDataDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Root "results") | Out-Null

# 번들 경로에 맞춰 제어판 실행 설정을 매번 새로 기록 (사용자가 폴더를 옮겨도 항상 맞게 동작).
# 단, 사용자가 홈 화면/설정 탭에서 추가한 값들(모델->토크나이저 매핑, 저장된 엔드포인트,
# 부하발생기 목록)까지 지우면 안 되므로, 기존 파일이 있으면 그 값을 읽어서 같이 들고 간다
# (경로 관련 필드만 새로 덮어씀). 예전엔 tokenizerMap만 보존하고 savedEndpoints/remoteNodes는
# 빠져 있어서, start.ps1으로 재시작할 때마다 사용자가 등록해둔 엔드포인트/부하발생기가
# 전부 사라지는 실제 버그가 있었다(사용자 보고로 확인) - 나머지도 같이 보존한다.
$settingsPath = Join-Path $Root "control-panel\data\runtime-settings.json"
$existingTokenizerMap = $null
$existingSavedEndpoints = $null
$existingRemoteNodes = $null
$existingA2aAgents = $null
if (Test-Path $settingsPath) {
  try {
    $existing = Get-Content $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($existing.tokenizerMap) { $existingTokenizerMap = $existing.tokenizerMap }
    if ($existing.savedEndpoints) { $existingSavedEndpoints = $existing.savedEndpoints }
    if ($existing.remoteNodes) { $existingRemoteNodes = $existing.remoteNodes }
    if ($existing.a2aAgents) { $existingA2aAgents = $existing.a2aAgents }
  } catch {}
}
$settingsObj = @{
  runner = @{ mode = "local"; pythonPath = $Python }
  mlflowUrl = "http://localhost:5000"
  artifactRoot = (Join-Path $Root "results")
}
if ($existingTokenizerMap) { $settingsObj.tokenizerMap = $existingTokenizerMap }
if ($existingSavedEndpoints) { $settingsObj.savedEndpoints = $existingSavedEndpoints }
if ($existingRemoteNodes) { $settingsObj.remoteNodes = $existingRemoteNodes }
if ($existingA2aAgents) { $settingsObj.a2aAgents = $existingA2aAgents }
$settings = $settingsObj | ConvertTo-Json -Depth 5
New-Item -ItemType Directory -Force -Path (Join-Path $Root "control-panel\data") | Out-Null
# Set-Content -Encoding utf8는 Windows PowerShell 5.1에서 항상 BOM을 붙이는데,
# control-panel(Node.js)의 JSON.parse는 BOM을 못 걷어내고 파싱 자체를 실패시켜서
# 저장된 값이 통째로 무시되고 기본값으로 조용히 되돌아가는 버그가 있었다.
# BOM 없는 UTF-8로 직접 써서 이 문제를 원천적으로 피한다.
[System.IO.File]::WriteAllText($settingsPath, $settings, (New-Object System.Text.UTF8Encoding($false)))

# Start-Process -WindowStyle Hidden으로 띄운 프로세스는 stdout/stderr가 그냥 버려진다 -
# 자식 프로세스가 시작 직후 죽어도(포트 충돌, 네이티브 모듈 로드 실패 등) 원인이 전혀 안
# 보이고, 한참 뒤 Wait-Process에서야 "그 PID가 없다"는 뜬금없는 에러로만 드러난다. 로그
# 파일로 리다이렉트해두고, 시작 직후 살아있는지 바로 확인해서 죽었으면 그 로그를 즉시
# 보여준다 - Wait-Process까지 가지 않고 여기서 바로 원인을 알 수 있게.
$LogDir = Join-Path $Root "logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$MlflowOutLog = Join-Path $LogDir "mlflow.out.log"
$MlflowErrLog = Join-Path $LogDir "mlflow.err.log"
$PanelOutLog = Join-Path $LogDir "control-panel.out.log"
$PanelErrLog = Join-Path $LogDir "control-panel.err.log"

function Assert-ProcessAlive {
  param($Proc, [string]$Label, [string]$OutLog, [string]$ErrLog)
  Start-Sleep -Seconds 2
  if ($Proc.HasExited) {
    Write-Host ""
    Write-Host "[오류] $Label 프로세스가 시작 직후 종료됐습니다 (종료 코드 $($Proc.ExitCode))." -ForegroundColor Red
    Write-Host "---- $ErrLog ----"
    if (Test-Path $ErrLog) { Get-Content $ErrLog -Raw | Write-Host } else { Write-Host "(에러 로그 없음)" }
    Write-Host "---- $OutLog ----"
    if (Test-Path $OutLog) { Get-Content $OutLog -Raw | Write-Host } else { Write-Host "(출력 로그 없음)" }
    Write-Host ""
    Write-Host "흔한 원인: 이미 포트가 다른 프로세스에 쓰이고 있음(stop.ps1로 정리 후 재시도), 번들 복사가 불완전함(node_modules 등 일부 파일 누락)."
    exit 1
  }
}

$versionPath = Join-Path $Root "VERSION"
if (Test-Path $versionPath) {
  $bundleVersion = (Get-Content $versionPath -Raw -Encoding UTF8).Trim()
  Write-Host "Ares (aiperf 기반) 오프라인 번들 v$bundleVersion (구성 요소 버전: BUNDLE_INFO.txt)"
}
Write-Host "MLflow 서버 시작 중... (http://localhost:5000)"
# PowerShell 5.1의 Start-Process -ArgumentList는 배열 원소를 공백으로만 이어붙이고
# 따옴표를 씌워주지 않는다. 번들 경로에 공백(예: "05. 개발")이 있으면 인자가 잘려서
# 전달되므로, 경로가 들어가는 인자는 각 원소 안에서 직접 큰따옴표로 감싸준다.
$sqliteUri = "sqlite:///$($MlflowDataDir -replace '\\','/')/mlflow.db"
# "e:/..." 처럼 file:// 스킴 없이 드라이브 문자로 시작하는 경로를 그대로 넘기면,
# MLflow(내부적으로 urllib.parse.urlparse 사용)가 콜론 앞의 "e"를 URI 스킴으로
# 오인해서 등록된 스킴 목록(''/file/s3/...)에 없다며 아티팩트 저장소를 못 찾는다
# (MlflowException: "Could not find a registered artifact repository for: e:/...").
# 메트릭 로깅은 이 경로를 안 타서 멀쩡해 보이지만, mlflow.log_artifact()로 올리는
# CSV/JSON/로그 파일과 mlflow_export.json은 전부 조용히 업로드 실패한다 - 실제로
# 재현해서 확인함. file:/// 스킴을 명시하면 Windows 드라이브 경로도 정상 처리된다.
$artifactUri = "file:///$($MlflowDataDir -replace '\\','/')/artifacts"
$mlflowProc = Start-Process -FilePath $Python -ArgumentList @(
  "-m", "mlflow", "server",
  "--host", "0.0.0.0", "--port", "5000",
  "--backend-store-uri", "`"$sqliteUri`"",
  "--default-artifact-root", "`"$artifactUri`""
) -PassThru -WindowStyle Hidden -RedirectStandardOutput $MlflowOutLog -RedirectStandardError $MlflowErrLog

Assert-ProcessAlive -Proc $mlflowProc -Label "MLflow" -OutLog $MlflowOutLog -ErrLog $MlflowErrLog
Start-Sleep -Seconds 1

Write-Host "제어판 서버 시작 중... (http://localhost:4500)"
$env:CONTROL_PANEL_PORT = "4500"
$serverJs = Join-Path $Root "control-panel\server.js"
$panelProc = Start-Process -FilePath $Node -ArgumentList "`"$serverJs`"" -PassThru -WindowStyle Hidden -RedirectStandardOutput $PanelOutLog -RedirectStandardError $PanelErrLog

Assert-ProcessAlive -Proc $panelProc -Label "제어판(control-panel)" -OutLog $PanelOutLog -ErrLog $PanelErrLog
Start-Process "http://localhost:4500"

Write-Host ""
Write-Host "실행 완료. 브라우저가 자동으로 열리지 않으면 http://localhost:4500 으로 접속하세요."
Write-Host "종료하려면 이 창에서 Ctrl+C를 누르세요 (mlflow / 제어판 프로세스가 함께 종료됩니다)."

try {
  Wait-Process -Id $panelProc.Id
} finally {
  Write-Host "종료 중..."
  Stop-Process -Id $mlflowProc.Id -Force -ErrorAction SilentlyContinue
  Stop-Process -Id $panelProc.Id -Force -ErrorAction SilentlyContinue
}
