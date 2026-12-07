# 변경 기록

이 프로젝트는 [유의적 버전(SemVer)](https://semver.org/lang/ko/)을 따릅니다. 버전은 제어판과 오프라인 번들의 버전이며, 함께 들어가는 aiperf의 버전과는 별개입니다. 각 릴리스에 포함된 aiperf 버전은 아래에 적습니다.

## [1.2.0] - 2026-12-08

포함 구성 요소: aiperf 0.14.0, MLflow 3.18.0, Python 3.11.9, Node.js 20.18.1

### 보안
- 제어판은 기본으로 이 PC(127.0.0.1)에서만 접속됩니다. 다른 PC에서 쓰려면 `CONTROL_PANEL_HOST=0.0.0.0`으로 실행해야 하고, 이때는 접속 토큰이 필요합니다. 관리자 토큰은 `CONTROL_PANEL_TOKEN`, 조회 전용 토큰은 `CONTROL_PANEL_VIEW_TOKEN`으로 정합니다. 관리자 토큰을 정하지 않으면 `control-panel/data/access-token.txt`에 만들어집니다. 원격에서는 실행 파일 경로 같은 설정 변경이 막힙니다.
- 다른 사이트에서 보낸 요청(CSRF)과 DNS 리바인딩을 막습니다.
- 결과 조회·재실행·삭제가 결과 폴더 밖(`..`, 이름이 비슷한 형제 폴더, 심볼릭 링크·정션)을 읽지 못합니다. CSV는 선택한 실행 폴더의 것만 읽습니다.
- A2A 요청 스크립트를 별도 프로세스에서 실행합니다. 제한 시간을 넘기면 그 프로세스를 실제로 종료하므로 무한 루프 스크립트가 제어판을 멈추지 않습니다. 스크립트는 첨부 파일 폴더(`control-panel/data/a2a-attachments`, 설정의 `a2aAttachmentDir`) 안의 파일만 읽을 수 있습니다.
- API 키와 인증 헤더(Authorization, Cookie 등)를 화면, API 응답, 실행 로그, `run_config.json`에서 가립니다. 재실행할 때는 `control-panel/data/credentials.json`에 저장된 값을 참조로 불러옵니다.
- 오류 배너의 로그를 HTML이 아닌 텍스트로 표시합니다.
- 배포 ZIP에서 운영 설정, 인증 정보, 레코딩, 결과, 로그, MLflow 기록을 제외합니다(`offline-bundle/scripts/bundle-exclude.txt`). 압축이 끝난 뒤 다시 검사해서 하나라도 있으면 빌드가 실패합니다.
- MLflow도 기본으로 127.0.0.1에서만 열립니다. 다른 PC에서 보려면 `MLFLOW_HOST`를 지정합니다.

### 수정
- 출력 토큰 처리량을 aiperf 0.14와 같이 출력 시퀀스 길이(출력+추론 토큰)로 계산합니다. 분산 취합, 중단된 실행, 시간 구간 재계산에 모두 적용됩니다.
- 분산 실행에서 실패하거나 결과가 없는 노드가 있으면 부분 결과로 표시하고 빠진 노드를 알려줍니다. 사용자 지정 export prefix도 인식합니다.
- 같은 설정을 같은 초에 여러 번 실행해도 결과 폴더가 겹치지 않습니다.
- 문법 검증이 추론 요청을 보내지 않습니다. 검증 시간 초과는 통과가 아니라 실패로 표시합니다.
- 쉼표가 들어간 헤더 값(예: `Accept: text/html, application/json`)을 하나의 값으로 보냅니다. aiperf가 쉼표에서 값을 나누기 때문에 JSON 형태로 넘깁니다.
- 중단하면 aiperf 워커까지 프로세스 트리 전체를 종료하고 실제로 끝났는지 확인합니다. 분산 실행 시작이 실패하면 이미 시작한 노드를 정리합니다.
- 요청 기록이 15만 건 이상이어도 집계와 그래프가 멈추지 않습니다. 끝난 실행 보관 수, 실시간 전송 대기열, 요청 본문 크기에 한도를 둡니다.
- Linux `start.sh`로 다시 시작해도 부하발생기, A2A 에이전트, 저장된 엔드포인트 설정이 유지됩니다. Windows `start.ps1`도 모든 설정 키를 유지합니다.
- 도커 실행용 이미지(`docker/aiperf.Dockerfile`)에 aiperf 0.14.0을 설치하고, 결과 폴더 마운트 경로를 제어판 기본 결과 폴더에 맞췄습니다.

### 추가
- 빌드할 때 번들 aiperf의 버전과 `--help` 옵션 목록이 제어판 옵션 스키마와 같은지 검사합니다(`control-panel/tools/check-cli-schema.js`). 다르면 빌드가 실패합니다.
- `build-windows.ps1 -OutDir <폴더>`로 기존 `dist`를 건드리지 않고 다른 폴더에 빌드할 수 있습니다.

### 변경
- 제품 이름을 **Ares**로 정했습니다. 원본 aiperf와 구분하기 위해서입니다. 저장소 이름은 `ares-for-aiperf`로 바꿨고(예전 주소는 자동으로 연결됩니다), 제어판 화면, `start.ps1` 실행 화면, 번들 파일 이름(`ares-offline-bundle-windows-v<버전>.zip`)에 새 이름이 적용됩니다.

### Added
- 저장소 라이선스를 원본 aiperf와 같은 Apache License 2.0으로 정하고 `LICENSE`, `NOTICE`를 추가했습니다.
- 포함된 xterm.js의 MIT 라이선스 전문을 `control-panel/public/vendor/xterm/LICENSE`에 추가했습니다.

## [1.1.0] - 2026-12-07

포함 구성 요소: aiperf 0.14.0, MLflow 3.18.0, Python 3.11.9, Node.js 20.18.1

### 추가
- aiperf 0.14.0 지원. 옵션 화면이 281개 옵션(30개 증가)을 다루고, 새 옵션과 선택지에 한국어 설명이 붙습니다. 예: AWS SageMaker / SigV4, `--per-chunk-usage`, `--system-prompt(-file)`, `--random-range-ratio`, KV 캐시 초기화, 서버 프로파일러 훅.
- 결과 화면의 구간 재계산 표에 E2E Normalized Interactivity(P75/P90)를 추가했습니다. 계산 방식은 aiperf와 같습니다.
- 실행 전 옵션 점검 규칙을 추가했습니다: `--per-chunk-usage`에 필요한 옵션, 시스템 프롬프트 옵션 충돌, SigV4 리전 필수, `--random-range-ratio`의 ISL/OSL 필수, 잘린 대화 종료와 `ignore_eos`의 충돌.
- 설정 파일(`--config`)과 `--input-file`을 함께 쓰면 나는 오류에 한국어 원인·해결 안내를 추가했습니다.
- 버전 관리: 저장소 루트의 `VERSION` 파일 하나를 버전 기준으로 씁니다. 제어판 사이드바에 버전이 표시되고(`/api/version`), 번들에 `VERSION`, `BUNDLE_INFO.txt`, `THIRD_PARTY_LICENSES.txt`, `CHANGELOG.md`가 들어갑니다. 번들 파일 이름에 버전이 붙습니다.

### 변경
- aiperf 0.13 이상에서는 레코딩 설정 파일의 램프업 변환(`config-ramp.js`)을 건너뜁니다. 원본이 `--config`와 함께 준 `--concurrency-ramp-duration`을 직접 적용하기 때문입니다(ai-dynamo/aiperf#1280).
- `requirements-lock.txt`를 aiperf 0.14.0과 MLflow 3.18.0 기준으로 갱신했습니다. 플랫폼 전용 패키지는 환경 마커로 구분합니다.

### 수정
- `--auto-plot`, `--end-conversation-on-truncation`처럼 `--no-` 짝이 있고 기본값이 없는 플래그가 값을 받는 옵션으로 잘못 처리되던 문제를 고쳤습니다.

### 제거
- `crick` 의존성을 뺐습니다. aiperf 0.14부터 선택 의존성입니다.

## [1.0.0] - 2026-09-23

포함 구성 요소: aiperf 0.12.0, MLflow 3.15.1, Python 3.11.9, Node.js 20.18.1

- 첫 공개 버전입니다. 4단계 설정 마법사, 레코딩으로 설정 만들기, A2A 에이전트 테스트, 실시간 실행 화면, MLflow 결과 분석, 분산 부하 발생, 프리셋과 스케줄, 오프라인 번들 빌드 스크립트를 포함합니다.

[1.1.0]: https://github.com/SKLOADTESTER/ares-for-aiperf/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/SKLOADTESTER/ares-for-aiperf/releases/tag/v1.0.0
