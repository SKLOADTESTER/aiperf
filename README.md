# Ares for aiperf

**Ares**는 [aiperf](https://github.com/ai-dynamo/aiperf)(LLM 추론 서버 벤치마크 CLI)를 웹 화면에서 쓰게 해 주는 제어판과, 인터넷이 없는 Windows 환경용 오프라인 번들 빌드 스크립트입니다.

> **원본 프로젝트**: 벤치마크 엔진인 aiperf는 [ai-dynamo/aiperf](https://github.com/ai-dynamo/aiperf)에서 개발하는 오픈소스 프로젝트이고, Apache License 2.0으로 배포됩니다. Ares는 aiperf의 포크나 공식 배포판이 아닙니다. aiperf 위에서 동작하는 별도 제어판이며, 이름에 들어간 aiperf는 함께 쓰는 엔진을 가리킵니다. aiperf 소스는 포함하지 않고, 빌드할 때 PyPI의 공식 패키지를 설치해 씁니다. 자세한 내용은 아래 [원본 및 라이선스](#원본-및-라이선스)를 보세요.

LLM 벤치마크에 익숙하지 않은 엔지니어도 설정 → 실행 → 결과 분석까지 할 수 있게 만드는 것이 목표입니다.

**현재 버전**: v1.1.0 ([변경 기록](CHANGELOG.md)) · **지원 aiperf**: **0.14.0** (MLflow 3.18.0, Python 3.11). 옵션 화면은 aiperf 0.14.0의 `aiperf profile --help`로 만든 스키마(옵션 281개)를 씁니다.

## 주요 기능

- **테스트 종류 선택**: 홈 화면에서 성능테스트, 부하테스트(스윕), 비교테스트(서버 A/B), 직전수행 재테스트 중 하나를 고릅니다.
- **4단계 설정 마법사**: 서버 주소, 부하, 보낼 데이터, 확인 순서로 진행합니다. 실행 전 점검과 1회 사전 테스트를 하고, 기존 명령어나 YAML을 붙여넣을 수 있습니다. aiperf 옵션 281개를 모두 설정할 수 있습니다.
- **레코딩으로 설정 만들기**: 크롬/엣지를 CDP로 연결해 로그인·채팅 과정을 녹화하거나 cURL과 SSE 응답을 붙여넣으면, 템플릿 엔드포인트 설정을 자동으로 만듭니다.
- **A2A 에이전트 테스트**: SendMessage→GetTask 폴링 방식의 에이전트를 프록시로 감싸서, aiperf가 일반 요청·응답처럼 다룰 수 있게 합니다.
- **Think Time · 램프업**: 파일 데이터셋에서도 Think Time과 램프업을 적용합니다.
- **실시간 실행 화면**: PTY와 xterm.js로 aiperf CLI 대시보드를 브라우저에 그대로 보여 줍니다. 중단해도 그때까지의 결과는 저장됩니다.
- **결과 분석**: MLflow에 기록하고 시계열 지표를 보여 줍니다. 실행 결과를 비교하고, 스윕 결과에서 한계 지점(knee)을 찾습니다.
- **분산 부하 발생**: SSH로 원격 Windows 부하발생기에 번들을 배포하고 함께 실행합니다. 결과는 노드별 원본 기록을 합쳐 백분위를 다시 계산합니다.
- **프리셋 · 스케줄 · 결과 정리**

## 폴더 구조

```
control-panel/        Node.js 제어판 (server.js + public/ 정적 UI)
  data/               옵션 스키마, 한국어 문자열, Python 의존성 잠금 파일
offline-bundle/
  scripts/            오프라인 번들 빌드·실행 스크립트 (Windows / Linux)
docker/               개발용 docker compose (Ollama + MLflow + aiperf)
docs/design/          UI 디자인 핸드오프 (목업 HTML, 스크린샷, 설계 문서)
```

## 오프라인 번들 만들기 (인터넷 되는 Windows PC)

```powershell
cd offline-bundle\scripts
powershell -ExecutionPolicy Bypass -File build-windows.ps1
```

`offline-bundle/dist/`에 다음 항목이 모입니다.

- 휴대용 Python과 aiperf·MLflow 의존성
- 휴대용 Node.js
- 토크나이저 캐시
- 제어판

빌드가 끝나면 이를 압축한 `ares-offline-bundle-windows-v<버전>.zip`이 생성됩니다. 번들 안의 `BUNDLE_INFO.txt`에 포함된 aiperf, MLflow, Python, Node.js 버전과 빌드 커밋이, `THIRD_PARTY_LICENSES.txt`에 포함된 패키지의 라이선스 목록이 기록됩니다. 제어판 코드만 바뀌었을 때는 `sync-control-panel.ps1`로 빠르게 갱신할 수 있습니다.

## 실행 (오프라인 PC)

1. zip 압축을 풉니다.
2. 압축을 푼 폴더에서 아래 명령을 실행합니다.
   ```powershell
   powershell -ExecutionPolicy Bypass -File start.ps1
   ```
3. 브라우저에서 제어판 http://localhost:4500 에 접속합니다. MLflow는 http://localhost:5000 입니다.
   제어판과 MLflow는 기본으로 이 PC에서만 접속됩니다. 다른 PC에서 쓰려면 `CONTROL_PANEL_HOST=0.0.0.0`(필요하면 `MLFLOW_HOST=0.0.0.0`)으로 실행하고, 실행 화면에 나오는 접속 토큰 주소로 들어갑니다. 토큰은 `CONTROL_PANEL_TOKEN`(관리자)과 `CONTROL_PANEL_VIEW_TOKEN`(조회 전용)으로 정할 수 있습니다.

보안 오류로 실행되지 않으면 번들 폴더에서 `Get-ChildItem -Recurse | Unblock-File`을 실행한 뒤 다시 시도하세요.

## 버전 관리

- **버전 체계**: [유의적 버전(SemVer)](https://semver.org/lang/ko/) `MAJOR.MINOR.PATCH`를 씁니다. 제어판과 오프라인 번들의 버전이고, 함께 들어가는 aiperf 버전과는 별개입니다.
  - PATCH: 제어판 버그 수정
  - MINOR: 기능 추가, 하위 호환되는 aiperf 버전 올림 (예: 1.1.0 = aiperf 0.14 대응)
  - MAJOR: 기존 프리셋, 스케줄, 설정 파일이 그대로 동작하지 않는 변경
- **버전의 기준**: 저장소 루트의 `VERSION` 파일 하나입니다. 빌드 스크립트, 번들 이름, 제어판 화면의 버전 표시가 모두 이 파일을 읽습니다. `control-panel/package.json`의 version도 같은 값으로 맞춥니다.
- **릴리스 절차**
  1. `VERSION`과 `control-panel/package.json`의 버전을 올리고, `CHANGELOG.md`에 변경 내용과 포함 구성 요소 버전을 적습니다.
  2. main에 합친 뒤 `git tag -a v<버전> -m "v<버전>"`으로 태그를 만들고 push합니다.
  3. 인터넷이 되는 Windows PC에서 `build-windows.ps1`로 번들을 빌드합니다.
  4. GitHub Releases에 같은 태그로 릴리스를 만들고, `ares-offline-bundle-windows-v<버전>.zip`과 그 SHA-256 체크섬 파일을 첨부합니다.

## aiperf 버전을 올릴 때

1. 새 버전을 설치한 Python에서 `aiperf profile --help`를 넓은 터미널(`COLUMNS=250`)로 저장합니다.
2. `node control-panel/tools/parse-help.js <help.txt> control-panel/data/options-schema.json`으로 스키마를 다시 만들고, `node control-panel/tools/enrich-examples.js`로 예시를 채웁니다.
3. 새 옵션의 한국어 설명을 `control-panel/data/i18n-ko.json`에 추가합니다.
4. 새 버전으로 `pip freeze`한 결과로 `requirements-lock.txt`를 갱신합니다. 플랫폼 전용 패키지에는 환경 마커를 붙입니다.
5. `public/option-rules.js`의 옵션 점검 규칙이 원본의 검증 코드와 맞는지 확인합니다.

## 개발 실행

```bash
cd control-panel
npm install
node server.js   # http://localhost:4500
```

aiperf가 설치된 Python이 필요합니다. 경로는 제어판의 **실행 환경 설정**에서 지정합니다.

## 저장소에 넣지 않는 것

`control-panel/data/`의 `runtime-settings.json`, `schedules.json`, `recorded-configs/`는 PC마다 만들어지는 실행 상태입니다. 그중 레코딩 파일에는 쿠키나 토큰이 들어갈 수 있으므로 커밋하지 마세요(`.gitignore`에 등록되어 있습니다). 스케줄 파일 형식은 `schedules.example.json`을 참고하세요.

## 원본 및 라이선스

이 저장소의 코드는 원본 aiperf와 같은 [Apache License 2.0](LICENSE)으로 배포합니다. 저작권과 포함된 서드파티 코드에 대한 고지는 [NOTICE](NOTICE)에 있습니다.

| 구성 요소 | 출처 | 라이선스 | 이 저장소에서의 형태 |
|---|---|---|---|
| aiperf | https://github.com/ai-dynamo/aiperf | Apache-2.0 | 포함하지 않음. 빌드 시 PyPI에서 0.14.0 설치 (`control-panel/data/requirements-lock.txt`) |
| MLflow | https://github.com/mlflow/mlflow | Apache-2.0 | 포함하지 않음. 빌드 시 PyPI에서 설치 |
| xterm.js | https://github.com/xtermjs/xterm.js | MIT | `control-panel/public/vendor/xterm/`에 포함 (라이선스 전문: 같은 폴더의 `LICENSE`) |
| node-pty prebuilt | https://github.com/homebridge/node-pty-prebuilt-multiarch | MIT | 포함하지 않음. `npm install`로 설치 |

aiperf의 명령줄 옵션, 지표 이름, 동작 방식에 대한 권리는 원본 프로젝트에 있습니다. 이 제어판의 버그나 요청은 이 저장소에 남겨 주세요. aiperf 자체의 문제는 [원본 저장소의 이슈](https://github.com/ai-dynamo/aiperf/issues)에 남겨 주세요.

오프라인 번들(`ares-offline-bundle-windows-v<버전>.zip`)에는 aiperf, MLflow와 그 의존성 패키지의 배포본이 들어 있습니다. 번들을 다시 배포할 때는 각 패키지의 라이선스 고지를 함께 전달해야 합니다. 포함된 패키지의 라이선스 목록은 번들 안의 `THIRD_PARTY_LICENSES.txt`에 있습니다.
