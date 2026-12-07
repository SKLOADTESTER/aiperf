#!/usr/bin/env bash
# 오프라인 번들 압축 해제 후, 이 폴더(번들 루트)에서 실행: ./start.sh
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PYTHON="$ROOT/runtime/bin/python3"
NODE="$ROOT/node/bin/node"
MLFLOW_DATA="$ROOT/mlflow_data"

export HF_HOME="$ROOT/hf_cache"
export HF_HUB_OFFLINE=1
export TRANSFORMERS_OFFLINE=1
# 로케일이 UTF-8이 아닌 최소 설치 환경(C/POSIX 로케일 등)에서는 Python이 파일을 open()할 때
# 기본 인코딩이 UTF-8이 아닐 수 있어, --input-file로 준 한글 등 비ASCII 데이터셋을 읽다가
# UnicodeDecodeError로 죽을 수 있다. PYTHONUTF8=1(PEP 540)로 강제해서 이 문제를 없앤다.
export PYTHONUTF8=1
# PYTHONUTF8은 파일 열기 기본 인코딩만 바꾸고 콘솔 stdout/stderr 인코딩은 안 바꾼다.
# mlflow가 실행 완료 후 이모지 포함 링크를 콘솔에 찍을 때 UnicodeEncodeError로 죽는 걸
# 막기 위해 명시적으로도 강제한다 (Linux에선 보통 이미 UTF-8이라 실질적 영향은 적지만,
# Windows 스크립트와 동일하게 맞춰 둔다).
export PYTHONIOENCODING=utf-8
# mlflow가 내부적으로 쓰는 starlette.middleware.wsgi가 폐기 예정이라 워커마다 경고를 찍는다.
# StarletteDeprecationWarning은 표준 DeprecationWarning이 아니라 UserWarning의 하위 클래스라
# 정확한 클래스 경로로 지정해야 걸러진다. 실제 동작에는 영향 없는 노이즈라 콘솔에서만 조용히
# 무시한다 (mlflow 자체 WARNING 로그는 그대로 둔다).
export PYTHONWARNINGS="ignore::starlette.exceptions.StarletteDeprecationWarning"

mkdir -p "$MLFLOW_DATA" "$ROOT/results" "$ROOT/control-panel/data"

# 번들 경로에 맞춰 제어판 실행 설정을 매번 새로 기록 (사용자가 폴더를 옮겨도 항상 맞게 동작).
# 단, 사용자가 설정 탭에서 추가한 "모델 -> 토크나이저 매핑" 같은 값까지 지우면 안 되므로,
# 기존 파일이 있으면 그 값을 읽어서 같이 들고 간다 (경로 관련 필드만 새로 덮어씀).
"$PYTHON" - "$ROOT/control-panel/data/runtime-settings.json" "$PYTHON" "$ROOT/results" <<'PYEOF'
import json, sys
path, python_path, artifact_root = sys.argv[1], sys.argv[2], sys.argv[3]
tokenizer_map = {}
try:
    with open(path, "r", encoding="utf-8") as f:
        existing = json.load(f)
    tokenizer_map = existing.get("tokenizerMap") or {}
except Exception:
    pass
settings = {
    "runner": {"mode": "local", "pythonPath": python_path},
    "mlflowUrl": "http://localhost:5000",
    "artifactRoot": artifact_root,
}
if tokenizer_map:
    settings["tokenizerMap"] = tokenizer_map
with open(path, "w", encoding="utf-8") as f:
    json.dump(settings, f, indent=2, ensure_ascii=False)
PYEOF

echo "MLflow 서버 시작 중... (http://localhost:5000)"
"$PYTHON" -m mlflow server \
  --host 0.0.0.0 --port 5000 \
  --backend-store-uri "sqlite:///$MLFLOW_DATA/mlflow.db" \
  --default-artifact-root "$MLFLOW_DATA/artifacts" \
  > "$ROOT/mlflow_data/mlflow.log" 2>&1 &
MLFLOW_PID=$!

cleanup() {
  echo "종료 중..."
  kill "$MLFLOW_PID" 2>/dev/null || true
  kill "$PANEL_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

sleep 3

echo "제어판 서버 시작 중... (http://localhost:4500)"
CONTROL_PANEL_PORT=4500 "$NODE" "$ROOT/control-panel/server.js" &
PANEL_PID=$!

sleep 1
if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "http://localhost:4500" >/dev/null 2>&1 || true
fi

echo ""
echo "실행 완료. 브라우저가 자동으로 열리지 않으면 http://localhost:4500 으로 접속하세요."
echo "종료하려면 Ctrl+C를 누르세요."
wait "$PANEL_PID"
