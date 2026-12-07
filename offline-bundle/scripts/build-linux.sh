#!/usr/bin/env bash
# 인터넷이 되는 Linux(x86_64) 머신에서 실행 -> aiperf-offline-bundle-linux.tar.gz 생성
# 사용법: bash build-linux.sh
set -euo pipefail

PYTHON_STANDALONE_TAG="20240814"
PYTHON_STANDALONE_VERSION="3.11.9"
NODE_VERSION="20.18.1"
TOKENIZERS=("ibm-granite/granite-4.0-350m")

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST="$ROOT/dist"
RUNTIME="$DIST/runtime"
HF_CACHE="$DIST/hf_cache"

echo "[1/7] 번들 디렉토리 준비: $DIST"
rm -rf "$DIST"
mkdir -p "$RUNTIME" "$HF_CACHE" "$DIST/mlflow_data"

echo "[2/7] 독립 실행형 Python $PYTHON_STANDALONE_VERSION (python-build-standalone) 다운로드"
PY_URL="https://github.com/indygreg/python-build-standalone/releases/download/${PYTHON_STANDALONE_TAG}/cpython-${PYTHON_STANDALONE_VERSION}+${PYTHON_STANDALONE_TAG}-x86_64-unknown-linux-gnu-install_only.tar.gz"
curl -fL "$PY_URL" -o "$DIST/python-standalone.tar.gz"
tar xzf "$DIST/python-standalone.tar.gz" -C "$DIST"
rm -rf "$RUNTIME"
mv "$DIST/python" "$RUNTIME"
rm "$DIST/python-standalone.tar.gz"

PYBIN="$RUNTIME/bin/python3"

echo "[3/7] requirements-lock.txt 설치 (aiperf + mlflow 전체 의존성, 1GB+ 다운로드 - 시간 소요)"
"$PYBIN" -m pip install --upgrade pip --quiet
"$PYBIN" -m pip install -r "$ROOT/../control-panel/data/requirements-lock.txt"

echo "[4/7] 토크나이저 캐시 사전 다운로드 (오프라인 실행 시 HuggingFace Hub 접근 불필요하게)"
export HF_HOME="$HF_CACHE"
for repo in "${TOKENIZERS[@]}"; do
  echo "  - $repo"
  "$PYBIN" -c "from huggingface_hub import snapshot_download; snapshot_download(repo_id='$repo', cache_dir='$HF_CACHE', allow_patterns=['*.json','*.txt','*.model'])"
done

echo "[5/7] 휴대용 Node.js 다운로드 (control-panel 실행용, Node 설치 불필요)"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz"
curl -fL "$NODE_URL" -o "$DIST/node.tar.xz"
tar xJf "$DIST/node.tar.xz" -C "$DIST"
mv "$DIST/node-v${NODE_VERSION}-linux-x64" "$DIST/node"
rm "$DIST/node.tar.xz"

echo "[6/7] control-panel / datasets 복사, 실행 스크립트 포함"
cp -r "$ROOT/../control-panel" "$DIST/control-panel"
rm -rf "$DIST/control-panel/node_modules"
[ -d "$ROOT/datasets" ] && cp -r "$ROOT/datasets" "$DIST/datasets"
cp "$ROOT/scripts/start-linux.sh" "$DIST/start.sh"
chmod +x "$DIST/start.sh"

echo "[7/7] 압축"
TARBALL="$ROOT/aiperf-offline-bundle-linux.tar.gz"
rm -f "$TARBALL"
tar czf "$TARBALL" -C "$DIST" .
echo "완료: $TARBALL"
