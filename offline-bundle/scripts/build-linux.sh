#!/usr/bin/env bash
# 인터넷이 되는 Linux(x86_64) 머신에서 실행 -> ares-offline-bundle-linux.tar.gz 생성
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
# 개발 PC의 운영 설정/인증 정보/레코딩/결과는 번들에 넣지 않는다 (압축 단계에서도 한 번 더 거르고 검사함).
rm -f "$DIST/control-panel/data/runtime-settings.json" "$DIST/control-panel/data/schedules.json" \
      "$DIST/control-panel/data/credentials.json" "$DIST/control-panel/data/access-token.txt" \
      "$DIST/control-panel/data/"*.tmp
find "$DIST/control-panel/data/recorded-configs" -mindepth 1 ! -name .gitkeep -exec rm -rf {} + 2>/dev/null || true
rm -rf "$DIST/control-panel/data/a2a-attachments" "$DIST/control-panel/artifacts"
[ -d "$ROOT/datasets" ] && cp -r "$ROOT/datasets" "$DIST/datasets"
cp "$ROOT/scripts/start-linux.sh" "$DIST/start.sh"
chmod +x "$DIST/start.sh"

echo "[7/7] 스키마 검사 및 압축"
# 번들 aiperf CLI가 UI 옵션 스키마/requirements-lock과 맞는지 확인 - 어긋나면 배포본을 만들지 않는다.
"$DIST/node/bin/node" "$DIST/control-panel/tools/check-cli-schema.js" "$DIST/runtime/bin/python3"
TARBALL="$ROOT/ares-offline-bundle-linux.tar.gz"
rm -f "$TARBALL"
EXCLUDE_FILE="$ROOT/scripts/bundle-exclude.txt"
PATTERNS="$(grep -v '^[[:space:]]*#' "$EXCLUDE_FILE" | grep -v '^[[:space:]]*$')"
# 결과/로그/운영 설정/인증 정보는 bundle-exclude.txt로 걸러서 파일 목록을 만든 뒤 그 목록만 압축한다.
LIST="$(mktemp)"
(cd "$DIST" && find . -type f | sed 's|^\./||' | grep -viE -f <(printf '%s\n' "$PATTERNS") || true) > "$LIST"
tar czf "$TARBALL" -C "$DIST" -T "$LIST"
rm -f "$LIST"
# 완성된 아카이브를 다시 검사해 민감 경로가 하나라도 있으면 지우고 실패시킨다.
BAD="$(tar tzf "$TARBALL" | sed 's|^\./||' | grep -iE -f <(printf '%s\n' "$PATTERNS") || true)"
if [ -n "$BAD" ]; then
  rm -f "$TARBALL"
  echo "배포 아카이브에 민감 파일이 포함되어 삭제했습니다:" >&2
  echo "$BAD" >&2
  exit 1
fi
echo "완료: $TARBALL"
