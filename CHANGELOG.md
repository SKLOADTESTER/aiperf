# 변경 기록

이 프로젝트는 [유의적 버전(SemVer)](https://semver.org/lang/ko/)을 따릅니다. 버전은 제어판과 오프라인 번들의 버전이며, 함께 들어가는 aiperf의 버전과는 별개입니다. 각 릴리스에 포함된 aiperf 버전은 아래에 적습니다.

## [Unreleased]

### Changed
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
