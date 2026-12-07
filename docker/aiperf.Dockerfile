# AIPerf 실행용 컨테이너 - 제어판(control-panel)의 "도커 실행" 모드가 docker compose exec로 쓴다.
# 번들과 같은 의존성 고정 목록(requirements-lock.txt, aiperf 0.14.0)으로 설치해서 UI 옵션 스키마와 버전을 맞춘다.
FROM python:3.11-slim

# procps: 중단 시 제어판이 'pkill -f <marker>'로 컨테이너 안 aiperf 프로세스를 끝내는 데 필요
RUN apt-get update \
 && apt-get install -y --no-install-recommends procps \
 && rm -rf /var/lib/apt/lists/*

COPY control-panel/data/requirements-lock.txt /tmp/requirements-lock.txt
RUN pip install --no-cache-dir -r /tmp/requirements-lock.txt \
 && python -c "import importlib.metadata as m; v=m.version('aiperf'); assert v=='0.14.0', v; print('aiperf', v)"

WORKDIR /workspace
