# 인터넷이 되는 Windows 머신에서 실행 -> ares-offline-bundle-windows-v<버전>.zip 생성
# 사용법: powershell -ExecutionPolicy Bypass -File build-windows.ps1
param(
  [string]$PythonVersion = "3.11.9",
  # 빌드 출력 폴더. 비우면 offline-bundle/dist. 이 폴더는 빌드 시작 때 지워지므로, 실제로 쓰고 있는 dist가 있으면
  # 다른 폴더를 지정한다. ZIP은 이 폴더의 상위 폴더에 만든다.
  [string]$OutDir = "",
  [string[]]$Tokenizers = @(
    "ibm-granite/granite-4.0-350m",
    "unsloth/Llama-3.2-3B-Instruct",
    "unsloth/Meta-Llama-3.1-8B-Instruct",
    "unsloth/llama-3-8b-Instruct",
    "Qwen/Qwen2.5-7B-Instruct",
    "Qwen/Qwen3-8B",
    "mistralai/Mistral-7B-Instruct-v0.3",
    "unsloth/gemma-2-9b-it",
    "unsloth/gemma-3-4b-it",
    "microsoft/Phi-3-mini-4k-instruct",
    "microsoft/phi-4",
    "deepseek-ai/DeepSeek-R1-Distill-Qwen-7B",
    "unsloth/codellama-7b",
    "Xenova/gpt-4o"
  )
)

$ErrorActionPreference = "Stop"

# Windows PowerShell 5.1은 네이티브 exe가 stderr에 한 줄이라도 쓰면(경고여도)
# $ErrorActionPreference=Stop 하에서 이를 종료성 오류로 취급해 버린다(pip의 흔한
# "already exists, use --upgrade" 경고조차 스크립트를 죽임). 그래서 native 프로세스는
# 이 헬퍼로 감싸서 stderr를 일반 텍스트로 흘려보내고, 실제 종료 코드만으로 성패를 판단한다.
function Invoke-Native {
  param([string]$Exe, [string[]]$CmdArgs)
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $Exe @CmdArgs 2>&1 | ForEach-Object { Write-Host "$_" }
  } finally {
    $ErrorActionPreference = $prevPref
  }
  if ($LASTEXITCODE -ne 0) { throw "$Exe $($CmdArgs -join ' ') failed with exit code $LASTEXITCODE" }
}

# $PSScriptRoot가 실행 방식에 따라 간헐적으로 비어있는 경우가 있어, 여러 소스로 폴백한다.
$ScriptDir = $PSScriptRoot
if ([string]::IsNullOrEmpty($ScriptDir) -and $MyInvocation.MyCommand.Path) {
  $ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
if ([string]::IsNullOrEmpty($ScriptDir)) {
  $ScriptDir = (Get-Location).Path
}
if ([string]::IsNullOrEmpty($ScriptDir)) {
  throw "스크립트 디렉토리를 확인할 수 없습니다 (PSScriptRoot/MyInvocation/Get-Location 모두 실패)"
}
Write-Host "  스크립트 디렉토리: $ScriptDir"
$Root = Split-Path -Parent $ScriptDir             # offline-bundle/
$Dist = if ($OutDir) { [System.IO.Path]::GetFullPath($OutDir) } else { Join-Path $Root "dist" }  # 최종 번들 루트(기본 offline-bundle/dist)
$ZipDir = Split-Path -Parent $Dist
$RuntimeDir = Join-Path $Dist "runtime"
$SitePackages = Join-Path $RuntimeDir "Lib\site-packages"
$HfCache = Join-Path $Dist "hf_cache"

# 버전의 유일한 기준은 저장소 루트의 VERSION 파일(SemVer)이다 - 번들 이름, 번들 안 VERSION/BUNDLE_INFO.txt,
# 제어판 화면의 버전 표시가 전부 여기서 나온다. 버전을 올릴 땐 VERSION과 CHANGELOG.md만 고친다.
$RepoRoot = Split-Path -Parent $Root
$VersionFile = Join-Path $RepoRoot "VERSION"
if (-not (Test-Path $VersionFile)) { throw "VERSION 파일을 찾을 수 없습니다: $VersionFile" }
$AppVersion = ([System.IO.File]::ReadAllText($VersionFile)).Trim()
if ($AppVersion -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') { throw "VERSION 값이 SemVer 형식이 아닙니다: '$AppVersion'" }
Write-Host "  번들 버전: v$AppVersion"

# requirements-lock.txt 읽기/필터링은 다운로드 시작 전, $Root 계산 직후에 바로 끝내둔다
# (환경에 따라 이후 단계에서 변수 상태가 불안정해지는 경우가 있어 미리 값을 확정해 둠).
$reqFile = Join-Path $Root "..\control-panel\data\requirements-lock.txt"
if (-not (Test-Path $reqFile)) { throw "requirements-lock.txt를 찾을 수 없습니다: $reqFile (Root=$Root)" }
$excludePrefixes = @("uvloop==", "gunicorn==")
$keptLines = New-Object System.Collections.Generic.List[string]
foreach ($line in [System.IO.File]::ReadAllLines($reqFile)) {
  $isExcluded = $false
  foreach ($prefix in $excludePrefixes) {
    if ($line.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) { $isExcluded = $true }
  }
  if ($isExcluded) {
    Write-Host "  (Windows 빌드에서 제외: $line)"
  } else {
    $keptLines.Add($line)
  }
}
Write-Host "  requirements-lock.txt: $($keptLines.Count)줄 유지 (전체 $((( [System.IO.File]::ReadAllLines($reqFile) )).Count)줄 중)"

Write-Host "[1/7] 번들 디렉토리 준비: $Dist"
Remove-Item -Recurse -Force $Dist -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $RuntimeDir, $SitePackages, $HfCache, (Join-Path $Dist "mlflow_data") | Out-Null
$winReqFile = Join-Path $Dist "requirements-windows.txt"
[System.IO.File]::WriteAllLines($winReqFile, $keptLines)

Write-Host "[2/7] 임베더블 Python $PythonVersion 다운로드"
$pyZipUrl = "https://www.python.org/ftp/python/$PythonVersion/python-$PythonVersion-embed-amd64.zip"
$pyZipPath = Join-Path $Dist "python-embed.zip"
Invoke-WebRequest -Uri $pyZipUrl -OutFile $pyZipPath -UseBasicParsing
if (-not (Test-Path $pyZipPath) -or (Get-Item $pyZipPath).Length -lt 1000) {
  throw "Python embeddable zip download failed or is too small: $pyZipPath"
}
Expand-Archive -Path $pyZipPath -DestinationPath $RuntimeDir -Force
Remove-Item $pyZipPath

# 임베더블 배포판은 기본적으로 site-packages를 무시하므로 ._pth 파일을 수정해 활성화.
# 파일명은 "python{major}{minor}._pth" 로 고정된 규칙이라 버전에서 직접 계산한다
# (Get-ChildItem -Filter "*._pth" 는 Win32 8.3 wildcard 매칭 이슈로 이 확장자를 못 찾는 경우가 있어 사용하지 않음).
$verParts = $PythonVersion.Split(".")
$pthFile = Join-Path $RuntimeDir "python$($verParts[0])$($verParts[1])._pth"
if (-not (Test-Path $pthFile)) { throw "$pthFile not found - extraction likely failed" }
(Get-Content $pthFile) -replace '^#import site$', 'import site' | Set-Content $pthFile
Add-Content $pthFile "`nLib\site-packages"

Write-Host "[3/7] pip 부트스트랩 (get-pip.py)"
$getPipPath = Join-Path $Dist "get-pip.py"
Invoke-WebRequest -Uri "https://bootstrap.pypa.io/get-pip.py" -OutFile $getPipPath
Invoke-Native (Join-Path $RuntimeDir "python.exe") @($getPipPath, "--target", $SitePackages, "--no-warn-script-location")
Remove-Item $getPipPath

Write-Host "[4/7] requirements-lock.txt 설치 (aiperf + mlflow 전체 의존성, 1GB+ 다운로드 - 시간 소요)"
Invoke-Native (Join-Path $RuntimeDir "python.exe") @("-m", "pip", "install", "--target", $SitePackages, "-r", $winReqFile, "--no-warn-script-location")

Write-Host "[5/7] 토크나이저 캐시 사전 다운로드 (오프라인 실행 시 HuggingFace Hub 접근 불필요하게)"
$env:PYTHONPATH = $SitePackages
$env:HF_HOME = $HfCache
foreach ($repo in $Tokenizers) {
  Write-Host "  - $repo"
  # 주의 - 두 가지를 꼭 지켜야 오프라인 실행 시(local_files_only=True) 정상적으로 열린다:
  #  1. cache_dir을 명시하면 안 된다. huggingface_hub의 기본 캐시 위치는 $HF_HOME이 아니라
  #     "$HF_HOME/hub"인데, aiperf의 토크나이저 로딩 코드(_resolve_local_snapshot)는
  #     cache_dir 없이 snapshot_download를 호출해서 이 기본 경로를 그대로 쓴다. 여기서
  #     cache_dir=$HfCache로 직접 지정해버리면 "hub" 한 단계가 빠진 다른 경로에 받아져서
  #     실행 시점엔 "캐시에 없음"으로 보인다 - $env:HF_HOME만 맞춰두고 나머지는
  #     huggingface_hub의 기본 경로 계산에 맡긴다.
  #  2. allow_patterns로 가중치 파일(model.safetensors 등)은 일부러 안 받는데,
  #     snapshot_download는 그와 별개로 "레포 전체 파일 목록"을 trees/<hash>.json에
  #     캐시해둔다. 나중에 aiperf가 패턴 제한 없이 local_files_only=True로 열 때 이 목록과
  #     실제 받은 파일을 비교해서 "안 받은 파일 있음 = 불완전한 캐시"로 보고 거부해버린다.
  #     이 목록 캐시를 지우면("모르면 있는 파일 그대로 신뢰"하는 경로를 타게 해서) 우리가
  #     의도적으로 일부만 받은 것도 정상적으로 열린다.
  $snippet = @"
from huggingface_hub import snapshot_download
import os, shutil
path = snapshot_download(repo_id='$repo', allow_patterns=['*.json','*.txt','*.model'])
repo_dir = os.path.dirname(os.path.dirname(path))  # snapshots/<hash> -> repo dir
trees_dir = os.path.join(repo_dir, 'trees')
if os.path.isdir(trees_dir):
    shutil.rmtree(trees_dir)
"@
  Invoke-Native (Join-Path $RuntimeDir "python.exe") @("-c", $snippet)
}

# 주의: control-panel/node_modules 안의 @homebridge/node-pty-prebuilt-multiarch(원본 대시보드
# 기능용 PTY)는 이 Node 버전으로 미리 설치해둔 사전빌드 바이너리를 그대로 robocopy로 복사해서
# 쓴다 - 여기 nodeVersion을 바꾸면 ABI가 안 맞아 로드에 실패할 수 있으니, 바꿀 경우
# control-panel 폴더에서 이 버전의 node.exe/npm으로 `npm install`을 다시 실행해서
# node_modules를 갱신해야 한다.
Write-Host "[6/7] 휴대용 Node.js 다운로드 (control-panel 실행용, Node 설치 불필요)"
$nodeVersion = "20.18.1"
$nodeZipUrl = "https://nodejs.org/dist/v$nodeVersion/node-v$nodeVersion-win-x64.zip"
$nodeZipPath = Join-Path $Dist "node.zip"
Invoke-WebRequest -Uri $nodeZipUrl -OutFile $nodeZipPath
Expand-Archive -Path $nodeZipPath -DestinationPath (Join-Path $Dist "node-tmp") -Force
Move-Item (Join-Path $Dist "node-tmp\node-v$nodeVersion-win-x64") (Join-Path $Dist "node")
Remove-Item -Recurse -Force (Join-Path $Dist "node-tmp"), $nodeZipPath

Write-Host "[7/7] control-panel / datasets 복사, 실행 스크립트 포함, 압축"
# sync-control-panel.ps1과 동일하게 robocopy /MIR로 복사한다 (Remove-Item 직후 Copy-Item을
# 쓰면 삭제 반영 전에 복사가 시작돼 폴더가 중첩되는 경쟁 상태가 있었다).
# runtime-settings.json은 코드가 아니라 실행 상태라 sync-control-panel.ps1과 같은 이유로 제외한다.
robocopy (Join-Path $Root "..\control-panel") (Join-Path $Dist "control-panel") /MIR /XF "runtime-settings.json" "schedules.json" "credentials.json" "access-token.txt" "*.tmp" "*.log" /XD "a2a-attachments" "artifacts" /NFL /NDL /NJH /NJS | Out-Null
if ($LASTEXITCODE -ge 8) { throw "control-panel 복사 실패 (robocopy 종료 코드 $LASTEXITCODE)" }
if (Test-Path (Join-Path $Root "datasets")) {
  Copy-Item -Recurse -Force (Join-Path $Root "datasets") (Join-Path $Dist "datasets")
}
Copy-Item -Force (Join-Path $Root "scripts\start-windows.ps1") (Join-Path $Dist "start.ps1")
Copy-Item -Force (Join-Path $Root "scripts\stop-windows.ps1") (Join-Path $Dist "stop.ps1")
# 사용자 안내문(예: "시작시 보안오류 발생할 경우.txt")과 버전/변경 기록을 번들 루트에 같이 넣는다.
Get-ChildItem -Path $Root -Filter "*.txt" -File | Where-Object { $_.Name -ne "build.log" } | ForEach-Object {
  Copy-Item -Force $_.FullName (Join-Path $Dist $_.Name)
}
Copy-Item -Force $VersionFile (Join-Path $Dist "VERSION")
foreach ($doc in @("CHANGELOG.md", "README.md")) {
  $docPath = Join-Path $RepoRoot $doc
  if (Test-Path $docPath) { Copy-Item -Force $docPath (Join-Path $Dist $doc) }
}

# BUNDLE_INFO.txt: 이 번들에 실제로 들어간 구성 요소 버전(문의 대응·재현용). 제어판 /api/version이 읽는다.
# THIRD_PARTY_LICENSES.txt: 번들에 포함된 Python 패키지/Node.js 모듈의 라이선스 목록(재배포 고지).
$env:PYTHONPATH = $SitePackages
$infoSnippet = @"
import importlib.metadata as m, json, os, platform, sys, datetime
dist_dir, app_version, node_version, commit = sys.argv[1:5]
def ver(n):
    try: return m.version(n)
    except Exception: return 'unknown'
lines = [
  'bundle_version=' + app_version,
  'aiperf=' + ver('aiperf'),
  'mlflow=' + ver('mlflow'),
  'python=' + platform.python_version(),
  'node=' + node_version,
  'platform=windows-x64',
  'git_commit=' + commit,
  'built_at=' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
]
open(os.path.join(dist_dir, 'BUNDLE_INFO.txt'), 'w', encoding='utf-8', newline='\n').write('\n'.join(lines) + '\n')

def lic(d):
    md = d.metadata
    expr = md.get('License-Expression')
    if expr: return expr
    cls = [c.split('::')[-1].strip() for c in (md.get_all('Classifier') or []) if c.startswith('License ::')]
    if cls: return '; '.join(cls)
    raw = (md.get('License') or '').strip().splitlines()
    return raw[0][:80] if raw else 'UNKNOWN'
rows = sorted({(d.metadata['Name'], d.version, lic(d)) for d in m.distributions()}, key=lambda r: r[0].lower())
out = ['Ares for aiperf offline bundle v' + app_version + ' - third-party components', '',
       'Each component is distributed under its own license; full license texts are in the',
       'package folders under runtime/Lib/site-packages (*.dist-info) and control-panel/node_modules.', '',
       '[Runtimes]',
       'Python ' + platform.python_version() + '  (PSF-2.0)  https://www.python.org',
       'Node.js ' + node_version + '  (MIT)  https://nodejs.org', '',
       '[Python packages]']
out += ['%s %s  (%s)' % r for r in rows]
out += ['', '[Node.js modules (control-panel/node_modules)]']
nm = os.path.join(dist_dir, 'control-panel', 'node_modules')
pkgs = []
def is_package_dir(root):
    parent = os.path.dirname(root)
    if os.path.basename(parent) == 'node_modules':
        return True
    return os.path.basename(parent).startswith('@') and os.path.basename(os.path.dirname(parent)) == 'node_modules'
for root, dirs, files in os.walk(nm):
    if 'package.json' in files and is_package_dir(root):
        try:
            pj = json.load(open(os.path.join(root, 'package.json'), encoding='utf-8'))
            pkgs.append((pj.get('name', os.path.basename(root)), pj.get('version', '?'), pj.get('license') if isinstance(pj.get('license'), str) else 'see package'))
        except Exception:
            pass
out += ['%s %s  (%s)' % p for p in sorted(set(pkgs))]
out += ['', '[Bundled web assets]', 'xterm.js (MIT)  control-panel/public/vendor/xterm']
open(os.path.join(dist_dir, 'THIRD_PARTY_LICENSES.txt'), 'w', encoding='utf-8', newline='\n').write('\n'.join(out) + '\n')
print('BUNDLE_INFO.txt / THIRD_PARTY_LICENSES.txt written:', len(rows), 'python packages,', len(set(pkgs)), 'node modules')
"@
$gitCommit = "unknown"
try { $gitCommit = (& git -C $RepoRoot rev-parse --short HEAD 2>$null) } catch {}
if ([string]::IsNullOrEmpty($gitCommit)) { $gitCommit = "unknown" }
Invoke-Native (Join-Path $RuntimeDir "python.exe") @("-c", $infoSnippet, $Dist, $AppVersion, $nodeVersion, $gitCommit)

# 번들 aiperf CLI가 UI 옵션 스키마/requirements-lock과 맞는지 확인 - 어긋나면 배포본을 만들지 않는다.
Invoke-Native (Join-Path $Dist "node\node.exe") @((Join-Path $Dist "control-panel\tools\check-cli-schema.js"), (Join-Path $RuntimeDir "python.exe"))

$zipPath = Join-Path $ZipDir "ares-offline-bundle-windows-v$AppVersion.zip"
Remove-Item $zipPath -ErrorAction SilentlyContinue
# Compress-Archive는 1GB+/파일 수 많은 트리에서 종종 "Stream was not readable" 오류로
# 일부 파일을 건너뛰고도 성공한 것처럼 끝내는 경우가 있어, .NET ZipFile API를 직접 사용한다.
# 결과/로그/운영 설정/인증 정보는 bundle-exclude.txt로 거르고, 완성된 ZIP을 다시 검사한다(bundle-common.ps1).
. (Join-Path $ScriptDir "bundle-common.ps1")
New-BundleZip -Dist $Dist -ZipPath $zipPath -ScriptDir $ScriptDir
Write-Host "완료: $zipPath"
