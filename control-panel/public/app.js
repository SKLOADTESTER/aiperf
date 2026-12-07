(() => {
  // 배열 최소/최대 - Math.min(...arr)/Math.max(...arr)는 인자 개수 한도 때문에 요청 기록이 십수만 건이면
  // RangeError(Maximum call stack size exceeded)로 화면이 통째로 멈춘다. 반복문으로 구한다(빈 배열은 Math와 같게 ±Infinity).
  function arrMin(arr) { let m = Infinity; for (let i = 0; i < arr.length; i++) if (arr[i] < m) m = arr[i]; return m; }
  function arrMax(arr) { let m = -Infinity; for (let i = 0; i < arr.length; i++) if (arr[i] > m) m = arr[i]; return m; }
  // cdp-recorder.js의 NOISY_TYPES와 동일 - 실시간 녹화 목록에서 이미지/폰트/스크립트 등
  // 분석 대상이 될 일이 없는 정적 리소스는 숨겨서 실제 API 호출을 찾기 쉽게 한다.
  const LIVE_REC_NOISY_TYPES = new Set(["Image", "Stylesheet", "Font", "Script", "Media", "Manifest", "Ping", "CSPViolationReport", "Preflight"]);

  // 위저드가 실제로 편집/전송하는 config["url"]은 A2A 프록시처럼 우리 자신의 로컬 주소
  // (예: http://localhost:4500)일 수 있다 - aiperf 입장에선 정확한 값이지만(실제로 그
  // 주소로 요청을 보냄), "무슨 서버를 테스트하는가"를 사람이 읽는 요약 문장/헤더/점검
  // 목록에는 진짜 최종 대상(A2A 에이전트의 실제 엔드포인트)을 보여줘야 뜻이 통한다(사용자
  // 요청 - "이 에이전트로 마법사 열기"로 시작했는데 계속 localhost로만 보인다고 확인).
  // "이 에이전트로 마법사 열기"가 presetConfig에 심어두는 config["_a2a-real-target-url"]가
  // 있으면 그걸 우선한다. disp(레코딩 --config 기반 실행의 감지된 표시값)가 있으면 그게
  // 최우선 - 이미 실제 서버에서 감지된 값이라 더 신뢰도가 높다.
  function effectiveDisplayUrl(config, disp) {
    if (disp && disp.url) return disp.url;
    // 실제 --url(로컬 프록시 주소)을 진짜 대상인 것처럼 그냥 바꿔치기하면 "aiperf가 실제로
    // 어디로 요청을 보내는가"라는 정보가 사라진다 - 사용자 요청으로 "프록시를 거친다"는
    // 사실 자체를 문구에 명시한다(대상 주소를 숨기지 않으면서도 오해가 없게).
    const realTarget = config["_a2a-real-target-url"];
    if (realTarget) return `A2A 프록시 경유 → ${realTarget.replace(/^https?:\/\//, "")}`;
    return config["url"] || "";
  }

  // 캡처 목록에서 실제 채팅 API일 가능성이 높은 요청(스트리밍 SSE, 또는 GET이 아닌 요청)을
  // 위로 올려서, 로그인/설정 조회 같은 부수적인 GET 요청들 사이에 묻히지 않게 한다.
  function liveRecPriority(e) {
    if (e.mimeType && e.mimeType.includes("event-stream")) return 0;
    if (e.method && e.method !== "GET") return 1;
    return 2;
  }

  // 정렬된(우선순위순) 목록에서 "이게 실제 채팅 API일 것"이라고 하나만 콕 집어 표시할 때
  // 쓸 requestId를 고른다 - 분석 가능한(hasBody) 것 중 우선순위가 가장 높은 첫 항목.
  function liveRecBestGuessId(sortedVisibleEntries) {
    const found = sortedVisibleEntries.find((e) => e.hasBody);
    return found ? found.requestId : null;
  }

  // "① 대상 모델" 입력란 아래에 붙는 안내 문구 - 아래 "서버 연결 설정" 탭이 뭔지에 따라
  // 이 필드가 필수인지(직접 입력 - 실제 요청 바디에 모델명이 그대로 들어감) 선택사항인지
  // (레코딩 - 사내 에이전트 뒤 실제 모델을 몰라도 됨, recUseBtn 핸들러 주석 참고)가 달라서
  // 매번 다시 알려준다. 탭 전환은 패널 전체를 다시 그리지 않고 display만 바꾸므로, 이 문구도
  // 탭 클릭 핸들러에서 따로 갱신해야 한다(아래 ".w3-conn-tab" 클릭 리스너 참고).
  function modelHintFor(connTab) {
    if (connTab === "record") {
      return "몰라도 괜찮습니다 — 사내 에이전트 뒤에서 실제로 어떤 모델을 쓰는지 모르면 비워두세요. 비워두면 임시 이름으로 저장되고, 입출력 토큰 수 지표는 근사치로 계산됩니다.";
    }
    if (connTab === "a2a") {
      // A2A는 실제 요청 바디에 모델명이 안 들어간다(SendMessage 바디 모양 자체가 고정 -
      // a2a-proxy.js sendMessageAndPoll 참고) - 그래도 이 필드는 마법사 다른 단계(토큰 수
      // 추정 등)가 참조하는 필수 입력이라 완전히 없애지는 않고, 아무 이름이나 적당히
      // 채우면 되는 형식적인 값이라는 것만 알려준다.
      return "실제 요청에는 안 쓰입니다 — A2A 에이전트가 알아서 처리합니다. 다른 단계에서 참조하는 필수 항목이라 아무 이름이나 적당히 채워주세요.";
    }
    return "서버로 보내는 요청에 그대로 들어갑니다 — 위 ①에서 연결을 확인하면 감지된 모델 중에서 고를 수 있고, 직접 입력해도 됩니다.";
  }

  const state = {
    schema: [],
    i18n: { categoryNotes: {}, options: {} },
    config: {}, // key (primary flag w/o --) -> value
    optionIndex: new Map(), // key -> option
    currentRunId: null,
    es: null,
    // "테스트 수행 결과" 상세에서 선택된 실행의 요청 단위 원시 기록 전체(서버
    // /api/results/timeseries) - 시간 구간 슬라이더를 움직일 때마다 새로 요청하지 않고
    // 이 전체 기록 안에서 클라이언트가 직접 잘라서(resultTsFilter) 통계/그래프를 다시 계산한다.
    resultRaw: null, // { rangeStartMs, rangeEndMs, records:[{startMs,endMs,metrics}], units, recordCount }
    resultTsFilter: null, // { startMs, endMs } - 지금 선택된 구간
    rerunFromDir: null, // 홈 화면 "오늘 배포로 느려졌나?" 카드가 세팅 - btn-run 클릭 핸들러 참고
    regressionBaseline: null, // 재실행 완료 후 직전 실행과 비교하려고 잠깐 들고 있는 값
    compareQueue: null, // 홈 화면 "어느 서버 구성을 골라야 하나?" - {urlA,urlB,model,concurrency,duration,phase,resultA}
    uiMode: "core", // "core" | "wizard"
    wizardStep: 0,
    wizardMaxReached: 0,
    // 최종 단계("최종 명령어")에서 사용자가 명령어 텍스트를 직접 고쳤을 때 그 원문을
    // 담아둔다 - null이면 자동 생성된 명령어를 그대로 쓴다는 뜻. 실제 실행/1회 테스트도
    // 이 값이 있으면 그걸 그대로 서버에 보내 실행한다(updateCommandPreview/버튼 핸들러 참고).
    commandOverride: null,
    commandAutoText: "", // 매번 새로 계산되는 자동 생성 명령어 - "초기화" 시 이 값으로 되돌린다.
    // "레코딩으로 설정 만들기" 패널의 입력/분석 결과 - renderWizard()가 매번 패널 HTML을
    // 통째로 새로 그리기 때문에(state.config처럼) 여기 담아둬야 단계 이동/재렌더 후에도
    // 사용자가 붙여넣은 cURL/SSE와 분석 결과가 사라지지 않는다.
    recording: {
      curl: "",
      sse: "",
      analysis: null, // 마지막 /api/analyze-recording 응답 전체
      selectedPath: null, // 사용자가 고른 response_field 후보 경로 (기본은 topCandidate)
      bodyTemplateText: "", // 편집 가능한 본문 템플릿 textarea의 현재 값
      appliedDisplay: null, // "이 설정 사용하기" 시점의 서버 주소/헤더/API 키 스냅샷 - 아래 서버
      // 주소/인증 입력란에 "채워진 걸로" 보여주기 위한 표시 전용 값. state.config에는 안 넣는다
      // (넣으면 buildArgs가 --config와 --url/--header를 동시에 내보내 우선순위가 모호해짐 -
      // command-builder.js buildArgs 참고). 즉 이 입력란들은 여기서만 값을 받고 disabled로
      // 잠가서, "실제로 쓰이는 값이 이거다"를 보여주기만 하고 편집은 못 하게 한다.
      uiTab: null, // "manual" | "record" | "a2a" - 서버 연결 설정의 탭 선택 상태(null이면 상황에 따라 자동 결정)
    },
    // A2A(Agent-to-Agent) 에이전트 - "서버 연결 설정"의 3번째 탭에 완전히 인라인으로
    // 흡수돼 있다(예전엔 "설정 → A2A 에이전트"라는 별도 화면에 등록해두고 "이 에이전트로
    // 마법사 열기" 버튼으로 우회해야 했는데, 사용자가 "일반 구성 흐름과 분리돼 있는 게
    // 이상하다"고 지적 - 레코딩 탭과 동일하게 마법사 안에서 그때그때 입력하고, 재사용은
    // 프리셋으로만 하는 구조로 통합). draft는 이 탭의 입력 필드들을 그대로 반영한다 -
    // renderWizard()가 매 렌더마다 패널 HTML을 통째로 새로 그리므로(state.recording과
    // 동일한 이유) 여기 담아둬야 단계 이동/재렌더 후에도 입력값이 사라지지 않는다.
    a2a: {
      draft: {
        label: "", url: "", apiKey: "", agentCardUrl: "",
        method: "SendMessage", getTaskMethod: "GetTask", messageRole: "user",
        taskIdPath: "result.task.id", statusPath: "result.status.state",
        doneStatusValues: "TASK_STATE_COMPLETED",
        failedStatusValues: "TASK_STATE_FAILED,TASK_STATE_CANCELED,TASK_STATE_REJECTED",
        answerPath: "result.status.message.parts[0].text",
        pollIntervalMs: 1000, timeoutMs: 60000, retryIntervalMs: 2000, maxRetries: 2,
        requestScript: "",
      },
      // "이 설정 사용하기"로 서버에 저장한 뒤 받은 agent id - 같은 세션에서 다시 누르면
      // (필드를 고쳐서 재적용) 새 레코드를 또 만들지 않고 이 id를 PUT으로 갱신한다(레코딩
      // 기능의 existingPath와 같은 이유 - 매번 새로 만들면 고아 레코드가 서버에 계속 쌓임).
      savedAgentId: null,
      applyStatus: "", // "이 설정 사용하기" 버튼 옆 상태 텍스트
      testLog: "", // "테스트 메시지 보내기"/"에이전트 카드 확인" 결과 - 탭을 벗어났다 돌아와도 남아있게
      _pendingFetchFor: null, // 프리셋/새로고침으로 다시 연 세션에서 기존 agent 설정을 재조회 중인 대상 id(중복 조회 방지)
    },
    // 크롬을 직접 띄워 실제 조작(로그인/채팅)을 하는 동안 네트워크 요청을 자동 캡처하는
    // "실시간 녹화" 기능(로드러너 스타일) - 개발자도구에서 손으로 복사/붙여넣기 하던
    // 기존 방식(state.recording.curl/sse) 대신, 캡처 목록에서 항목을 고르면 그 텍스트를
    // 자동으로 채워준다.
    liveRecording: {
      id: null, // 서버 recordingSessions의 키
      status: "idle", // idle | starting | recording | stopped
      es: null, // 캡처 목록 SSE 연결
      entries: [], // summarizeEntry() 결과 배열 (본문은 없음 - 고를 때 서버에서 따로 가져옴)
      startUrl: "",
    },
  };

  // 핵심 옵션 블록 안에서 관련 옵션끼리 박스로 묶어서 보여줄 그룹들. 순서 그대로 화면에 쌓인다.
  //  1. 부하 프로파일: concurrency 기반 동시 세션 유지 모델 (동시성/지속시간/ramp/드레인)
  //  2. 목표 TPS: request-rate 기반 open-loop 처리량 고정 모델 (LoadRunner의 "pacing으로 목표
  //     TPS 맞추기"와 같은 목적 - concurrency와는 별개 축이라 서로 대체하거나 같이 쓸 수 있음)
  const OPTION_GROUPS = [
    {
      title: "부하 프로파일 (동시성 · 지속시간 · Ramp-up · 종료 후 드레인)",
      flags: ["concurrency", "benchmark-duration", "concurrency-ramp-duration", "benchmark-grace-period"],
    },
    {
      title: "목표 TPS (처리량 고정 - concurrency와 별개로 초당 요청 수를 직접 지정)",
      flags: ["request-rate", "arrival-pattern", "request-rate-ramp-duration"],
    },
  ];
  const OPTION_GROUP_INDEX = new Map();
  OPTION_GROUPS.forEach((g, i) => g.flags.forEach((f) => OPTION_GROUP_INDEX.set(f, i)));

  const CORE_FLAG_ALIASES = [
    "model-names", "url", "custom-endpoint", "header", "endpoint-type", "streaming", "tokenizer",
    ...OPTION_GROUPS.flatMap((g) => g.flags), "request-count",
    "custom-dataset-type", "input-file", "num-dataset-entries", "dataset-sampling-strategy",
    "output-artifact-dir", "profile-export-prefix",
    "mlflow-tracking-uri", "mlflow-experiment", "mlflow-run-name", "random-seed",
  ];

  // 명령어 폼에서 "찾아보기" 버튼을 붙여줄 경로 필드들. input-file은 데이터셋 종류에 따라
  // 파일/폴더 둘 다 될 수 있어 file 모드로 열되(모달에서 폴더 선택도 가능), output-artifact-dir은
  // 항상 폴더다.
  const BROWSE_FIELDS = {
    "input-file": "file",
    "output-artifact-dir": "folder",
  };

  // 실제 벤치마크가 의미를 가지려면 사실상 항상 채워야 하는 필드들.
  // CLI 자체는 다 기본값이 있어 "필수 인자"는 아니지만, 값 없이 돌리면 무의미하므로 UI상 필수로 취급.
  const ALWAYS_REQUIRED_FLAGS = ["model-names", "url", "concurrency", "benchmark-duration", "concurrency-ramp-duration"];
  // 핵심 옵션 목록의 표시 순서를 이 순서로 고정한다 (나머지는 스키마 원래 순서 유지).
  const PINNED_ORDER = ["model-names", "url", "custom-endpoint", "header", ...OPTION_GROUPS.flatMap((g) => g.flags)];

  // help 텍스트의 "Requires X" / "Required when X is set" 관계를 옮겨 적은 규칙.
  // when(config)이 참이 되는 순간 require에 적힌 필드들을 화면에서 "지금 필수"로 표시한다.
  const REQUIRED_RULES = [
    { when: (cfg) => !!cfg["custom-dataset-type"], require: ["input-file"] },
    { when: (cfg) => !!cfg["search-space"], require: ["search-metric", "search-direction", "search-max-iterations"] },
    { when: (cfg) => !!cfg["user-centric-rate"], require: ["num-users"] },
    { when: (cfg) => parseFloat(cfg["prompt-prefix-pool-size"]) > 0, require: ["prompt-prefix-length"] },
  ];

  // ---------- 빠른 시작 프리셋 (부하 프로파일만 채움 - 대상 서버/모델은 안 건드림) ----------
  const PRESETS = [
    {
      id: "smoke",
      icon: "⚡",
      title: "스모크 테스트",
      desc: "설정이 맞는지 요청 몇 개로 빠르게 확인 (30초 이내)",
      config: { concurrency: "1", "request-count": "5", "benchmark-duration": "", "concurrency-ramp-duration": "0" },
    },
    {
      id: "standard",
      icon: "📊",
      title: "표준 부하 테스트",
      desc: "동시 사용자 10명, 2분 동안 (ramp-up 20초)",
      config: { concurrency: "10", "benchmark-duration": "120", "concurrency-ramp-duration": "20", "request-count": "" },
    },
    {
      id: "endurance",
      icon: "🕐",
      title: "장시간 내구성 테스트",
      desc: "동시 사용자 5명으로 30분간 안정성 확인",
      config: { concurrency: "5", "benchmark-duration": "1800", "concurrency-ramp-duration": "60", "request-count": "" },
    },
  ];

  function applyPreset(preset) {
    for (const [key, val] of Object.entries(preset.config)) {
      if (val === "") delete state.config[key];
      else state.config[key] = val;
      document.querySelectorAll(`#opt-${CSS.escape(key)}`).forEach((el) => (el.value = val));
    }
    recomputeRequiredFields();
    schedulePreview();
    toast(`"${preset.title}" 설정을 적용했습니다 - 대상 서버/모델은 그대로 두었으니 확인해 주세요.`);
  }

  function renderQuickPresets() {
    const box = document.getElementById("quick-presets");
    if (!box) return;
    box.innerHTML = "";
    for (const p of PRESETS) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "preset-card";
      card.innerHTML = `<span class="preset-card-icon">${p.icon}</span>
        <span class="preset-card-title">${escapeHtml(p.title)}</span>
        <span class="preset-card-desc">${escapeHtml(p.desc)}</span>`;
      card.addEventListener("click", () => applyPreset(p));
      box.appendChild(card);
    }
  }

  // 작은 안내 토스트 - 프리셋 적용처럼 "설정이 조용히 바뀌었다"는 걸 짧게 알려줄 때만 쓴다.
  let toastTimer = null;
  function toast(text) {
    let el = document.getElementById("mini-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "mini-toast";
      el.className = "mini-toast";
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3000);
  }
  window.toast = toast; // index.html의 별도 인라인 스크립트(사이드바 네비게이션 등)에서도 재사용

  // ---------- 마법사 (단계별 설정) ----------
  const WIZARD_STEPS = [
    {
      title: "어디에 보낼까요?",
      desc: "모델이 서비스되는 주소만 붙여넣으세요. 즉시 연결을 확인하고 모델 목록을 서버에서 읽어옵니다.",
      flags: ["url", "endpoint-type", "custom-endpoint", "header", "streaming", "model-names", "tokenizer"],
    },
    {
      title: "부하 강도는 어느정도로 할까요?",
      desc: "부하 모양과 동시 사용자 수를 정합니다.",
      flags: ["concurrency", "benchmark-duration", "concurrency-ramp-duration", "benchmark-grace-period", "request-count"],
    },
    {
      title: "무엇을 보낼까요?",
      desc: "문장 내용보다 길이가 중요합니다 — 입력 길이는 prefill, 출력 길이는 decode를 좌우합니다.",
      flags: ["custom-dataset-type", "input-file", "num-dataset-entries", "dataset-sampling-strategy",
              "synthetic-input-tokens-mean", "output-tokens-mean", "extra-inputs"],
    },
    {
      title: "확인하고 실행",
      desc: "먼저 한 문장, 그 아래 근거 수치. 값을 클릭하면 바로 수정됩니다.",
      flags: [],
      isFinal: true,
    },
  ];

  function stepRequiredKeys(stepIdx) {
    const step = WIZARD_STEPS[stepIdx];
    const nowRequired = new Set();
    for (const rule of REQUIRED_RULES) {
      if (rule.when(state.config)) rule.require.forEach((k) => nowRequired.add(k));
    }
    let keys = step.flags.filter((f) => ALWAYS_REQUIRED_FLAGS.includes(f) || nowRequired.has(f));
    // 레코딩 기반 --config가 활성화된 동안은 url/model-names를 일부러 비워둔 상태다
    // (YAML 파일 안에 이미 들어있고, 같이 보내면 우선순위가 모호해짐) - 필수 입력
    // 검사에서 제외해야 마법사 다음 단계로 못 넘어가는 문제가 안 생긴다.
    if (state.config["config"]) {
      keys = keys.filter((k) => k !== "url" && k !== "model-names");
    }
    return keys;
  }

  function stepIsValid(stepIdx) {
    return stepRequiredKeys(stepIdx).every((key) => {
      const v = state.config[key];
      return v !== undefined && v !== null && v !== "";
    });
  }

  /* ── New wizard renderer (2a design) ── */

  // Build aiperf CLI command string from current state.config (client-side, no network).
  // command-builder.js의 buildArgs()가 서버 쪽에서 실제로 지우는 것과 똑같은 목록 -
  // --config(레코딩 기반 YAML)가 있으면 그 안에 이미 endpoint/dataset이 통째로 들어있어서
  // 같은 값을 CLI로 또 보내도 aiperf가 --config 쪽을 쓰고 조용히 무시한다(실측 확인됨).
  // 화면에 보이는 "미리보기 명령어"가 실제로 실행될 명령어와 다르면 안 되므로 여기서도
  // 똑같이 걸러낸다.
  const CONFIG_CONFLICTING_KEYS = [
    "url", "custom-endpoint", "endpoint-type", "header", "api-key", "model-names",
    "input-file", "custom-dataset-type", "dataset-sampling-strategy",
  ];
  function buildCommand() {
    let cfg = state.config;
    if (cfg["config"]) {
      const stripped = { ...cfg };
      for (const key of CONFIG_CONFLICTING_KEYS) delete stripped[key];
      cfg = stripped;
    }
    const ORDER = [
      "url", "model-names", "endpoint-type", "custom-endpoint",
      "api-key", "header", "streaming",
      "concurrency", "concurrency-ramp-duration", "benchmark-grace-period",
      "request-count", "benchmark-duration",
      "synthetic-input-tokens-mean", "output-tokens-mean",
      "ignore-eos", "custom-dataset-type", "input-file",
      "num-dataset-entries", "dataset-sampling-strategy", "extra-inputs",
      "tokenizer", "output", "gpu-metrics-collection-mode",
    ];
    const seen = new Set(ORDER);
    const args = [];
    function addArg(key) {
      const v = cfg[key];
      if (v === undefined || v === null || v === "") return;
      const val = String(v);
      args.push("  --" + key + " " + (val.includes(" ") ? '"' + val + '"' : val));
    }
    for (const key of ORDER) addArg(key);
    // "_"로 시작하는 키(예: _ssl_insecure)는 실제 CLI 플래그가 아니라 control-panel
    // 내부에서만 쓰는 값(server.js가 spawn 시 환경변수로 변환)이라, 여기 미리보기에
    // "--_ssl_insecure true"처럼 실제로는 안 나가는 가짜 플래그로 잘못 보이면 안 된다.
    for (const key of Object.keys(cfg)) { if (!seen.has(key) && !key.startsWith("_")) addArg(key); }
    if (args.length === 0) return "aiperf profile";
    return "aiperf profile \\\n" + args.join(" \\\n");
  }

  // 사용자가 직접 고친 최종 명령어가 있는지("초기화" 버튼/"직접 수정됨" 배지)를
  // #w3-cmd-preview가 다시 그려질 때마다(단계 이동 등) 매번 동기화한다.
  function updateCommandResetUi() {
    const resetBtn = document.getElementById("w3-cmd-reset");
    const badge = document.getElementById("w3-cmd-override-badge");
    const active = state.commandOverride !== null;
    if (resetBtn) resetBtn.style.display = active ? "" : "none";
    if (badge) badge.style.display = active ? "" : "none";
  }

  function updateCommandPreview() {
    const pre = document.getElementById("w3-cmd-preview");
    if (!pre) return;
    const cmd = buildCommand();
    state.commandAutoText = cmd || "aiperf profile \\";
    // 명령어를 직접 고치는 건 "최종 명령어"(마지막 단계)에서만 의미가 있다 - 중간 단계의
    // "지금까지의 명령어"는 위저드가 계속 채워나가는 중간 상태라 고정해서 편집할 대상이
    // 아니다. 그래서 마지막 단계가 아니면 항상 읽기 전용으로 되돌리고 최신 자동 생성
    // 내용을 그대로 보여준다(이전에 마지막 단계에서 고쳤던 내용이 있어도 무시).
    const isFinalStep = state.wizardStep === WIZARD_STEPS.length - 1;
    pre.readOnly = !isFinalStep;
    if (!isFinalStep || state.commandOverride === null) {
      pre.value = state.commandAutoText;
    }
    // else: 최종 단계에서 사용자가 직접 수정한 내용이 있으면 자동 생성 결과로 덮어쓰지 않는다.
    updateCommandResetUi();
  }

  function updateWizardPreflightAndCommand() {
    updateCommandPreview();
    const items = document.getElementById("w3-preflight-items");
    if (!items) return;
    const stepIdx = state.wizardStep || 0;
    const checks = [];
    if (stepIdx >= 0) {
      // 레코딩 기반 설정(--config)을 적용하면 url/model-names는 state.config에서 지워지고
      // (개별 플래그와 --config를 같이 안 보내려고) appliedDisplay 스냅샷에만 남는다 - 그래서
      // "실행 전 점검"도 이 경우엔 그 스냅샷을 봐야, 이미 감지/적용된 값인데도 계속
      // 미확인으로 뜨는 걸 막을 수 있다(recUseBtn의 modelFromConfig와 같은 이유).
      const disp = state.config["config"] ? state.recording.appliedDisplay : null;
      const effectiveUrl = effectiveDisplayUrl(state.config, disp);
      const effectiveModel = state.config["model-names"] || (disp && disp.model) || "";
      checks.push({ ok: !!effectiveUrl, label: "엔드포인트 연결됨", sub: effectiveUrl || "01단계에서 확인" });
      checks.push({ ok: !!effectiveModel, label: "모델 확인됨", sub: effectiveModel || "01단계에서 확인" });
    }
    if (stepIdx >= 2) {
      checks.push({ ok: true, label: "토크나이저 준비됨", sub: "합성 데이터 사용" });
      checks.push({ ok: true, label: "입력이 문맥 창에 들어감", sub: (state.config["synthetic-input-tokens-mean"] || 200) + " / 128,000" });
    } else {
      checks.push({ ok: false, pending: true, label: "토크나이저 — 03단계에서 확인", sub: "" });
      checks.push({ ok: false, pending: true, label: "저장 경로 — 04단계에서 확인", sub: "" });
    }
    items.innerHTML = checks.map(c => `
      <div style="display:flex;gap:10px;align-items:flex-start${c.pending ? ';opacity:.5' : ''}">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="flex:none;margin-top:2px;color:${c.ok ? 'var(--color-accent-700)' : 'var(--color-text)'}">
          ${c.ok ? '<path d="M20 6 9 17l-5-5"/>' : '<circle cx="12" cy="12" r="9"/>'}
        </svg>
        <div>
          <div style="font-size:13px">${c.label}</div>
          ${c.sub ? `<div class="mono" style="font-size:11px;opacity:.55">${c.sub}</div>` : ""}
        </div>
      </div>`).join("");
  }

  // "N || fallback" 패턴은 0/NaN/빈 문자열만 fallback으로 바꾸고 "음수"는 그대로 통과시킨다
  // (JS에서 -10은 truthy라서) - 실제로 지속시간/동시성에 음수를 넣으면(예: 값을 직접
  // 타이핑) "예상 소요: 약 -10초" 같은 말이 안 되는 값이 그대로 표시되는 게 100+ 케이스
  // 퍼징 테스트로 확인됐다. 소요시간/동시성/속도처럼 "0보다 커야 의미 있는" 값은 전부
  // 이 헬퍼로 클램프한다.
  function clampPos(v, fallback) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }
  function updateW3FinalStep() {
    // 레코딩 기반(--config) 설정이 적용된 동안은 model-names/url이 state.config에서 이미
    // 지워진 상태다(recUseBtn 참고 - --config와 개별 플래그를 같이 안 보내려고) - 실제
    // 감지된 값은 state.recording.appliedDisplay에 있다. 1단계 화면(renderWizard i===0의
    // disp 처리)에서는 이미 이렇게 폴백하고 있었는데, 이 최종 요약 문장만 그 처리가
    // 빠져 있어서 레코딩 기반 실행에서 항상 "(모델 미지정)"/"localhost:8000"으로
    // 잘못 나오는 실제 버그가 있었다(사용자 스크린샷으로 확인 - 실제로는 gpt-4o에
    // aide-talk-dev-sk.com으로 정상 실행되는 설정이었음). 동일하게 폴백한다.
    const recordedConfigPath = state.config["config"] || "";
    const disp = recordedConfigPath ? state.recording.appliedDisplay : null;
    const model = (disp ? disp.model : state.config["model-names"]) || "(모델 미지정)";
    const url = effectiveDisplayUrl(state.config, disp) || "localhost:8000";
    const dur = state.config["benchmark-duration"];
    const rc = state.config["request-count"];
    const inp = state.config["synthetic-input-tokens-mean"] || "200";
    const out = state.config["output-tokens-mean"] || "200";
    const traceFile = (state.config["input-file"] || "").split(/[\\/]/).pop() || "트레이스 파일";
    const isSynth = !state.config["input-file"] && state.config["fixed-schedule"] !== "true" && state.config["fixed-schedule"] !== true;

    let loadDesc = "";
    let sec = 120;
    let estReq = 60;
    // 한계점 탐색(concurrency-ramp)은 아래 공통 문구("N초간")가 안 맞는다 - "예상 소요"는
    // 1단계가 아니라 전체 단계 합산이어야 하고, "N초간"도 "쉬지 않고 N초 동안"이 아니라
    // "단계마다 최대 N초씩"이라고 해야 사실과 맞는다. 이 값이 설정돼 있으면 termText를
    // 아래 공통 로직 대신 이걸로 대체한다.
    let termTextOverride = null;

    if (state.config["fixed-schedule"] === "true" || state.config["fixed-schedule"] === true) {
      sec = clampPos(dur, 120);
      const cap = state.config["concurrency"] || "20";
      estReq = Math.round(sec * 10);
      loadDesc = `<span class="w3-hl">실제 트래픽(${traceFile})</span>을 재생(최대 <span class="w3-hl">${cap}명</span> 제한)하여`;
    } else if (state.config["_ramp-min"]) {
      // 사용자가 명시적으로 요구한 LoadRunner식 계단 부하: 컨트롤패널이 동시 사용자를
      // 1단계씩(사용자 지정 스텝 크기) 늘려가며 매번 완전히 독립된 실행을 순서대로
      // 이어붙인다(aiperf 자체의 --search-recipe는 전부 로그 간격/이분탐색/BO라 "1씩 순차
      // 증가"가 안 돼서 컨트롤패널이 직접 오케스트레이션함 - startRampQueue 참고). "예상
      // 소요"는 사용자가 중단하지 않고 상한까지 다 갔을 때의 상한이다(실행 화면에서 언제든
      // 중단 가능 - 일찍 끝나는 건 문제 없음, 사용자 확인).
      const perStepSec = clampPos(dur, 120);
      const mi = clampPos(state.config["_ramp-min"], 1);
      const step = clampPos(state.config["_ramp-step"], 5);
      // mx가 mi+step보다 작으면(예: 최대를 시작보다 작게 입력) numSteps가 0 이하로 나와
      // "최대 -9단계" 같은 말이 안 되는 값이 표시될 뻔했다(100+ 케이스 퍼징으로 발견,
      // startRampQueue/buildLoadProfileSvg와 동일하게 최소 한 단계는 보장한다).
      const mx = Math.max(mi + step, clampPos(state.config["_ramp-max"], 100));
      const numSteps = Math.floor((mx - mi) / step) + 1;
      sec = perStepSec * numSteps;
      estReq = Math.round(perStepSec * (mi + mx) / 2 * 0.5 * numSteps);
      loadDesc = `<span class="w3-hl">${mi}명부터 ${step}명씩 늘려 최대 ${mx}명까지</span> 단계별로 유지하며 측정하는`;
      const autoStopParts = [];
      if (state.config["_ramp-stop-latency-enable"] === "true") {
        autoStopParts.push(`응답시간 ${state.config["_ramp-stop-latency-sec"] || 3}초 이상`);
      }
      if (state.config["_ramp-stop-plateau-enable"] === "true") {
        autoStopParts.push(`처리량 증가율 ${state.config["_ramp-stop-plateau-pct"] || 5}% 미만(정체)`);
      }
      const autoStopTxt = autoStopParts.length ? ` · 자동 중단: ${autoStopParts.join(" 또는 ")}` : "";
      termTextOverride = `단계마다 최대 <span class="w3-hl">${perStepSec}초씩, 최대 ${numSteps}단계</span> (실행 화면에서 언제든 중단 가능${autoStopTxt})`;
    } else if (state.config["request-rate"]) {
      const qps = state.config["request-rate"];
      const pat = state.config["arrival-pattern"] || "constant";
      sec = clampPos(dur, 120);
      estReq = Math.round(sec * clampPos(qps, 1));
      loadDesc = `초당 <span class="w3-hl">${qps} req/s</span>(${pat} 도착 패턴) 속도로`;
    } else {
      const conc = state.config["concurrency"] || "10";
      if (dur) {
        sec = clampPos(dur, 120);
        estReq = Math.round(sec * clampPos(conc, 10) * 0.5);
      } else {
        const count = clampPos(rc, 30);
        sec = Math.max(1, Math.round(count / clampPos(conc, 1) * 0.5));
        estReq = count;
      }
      loadDesc = `가상 사용자 <span class="w3-hl">${conc}명</span>이`;
    }

    let termText = termTextOverride || (dur ? `<span class="w3-hl">${sec}초간</span>` : `<span class="w3-hl">${rc || 30}건 완료 시까지</span>`);
    const minStr = sec < 60 ? sec + "초" : Math.ceil(sec / 60) + "분" + (sec % 60 ? " " + (sec % 60) + "초" : "");
    const tokenPart = isSynth ? `<span class="w3-hl">입력 ${inp} → 출력 ${out} 토큰</span> 요청을 전송하며, ` : `<span class="w3-hl">파일 데이터셋(${traceFile})</span> 요청을 전송하며, `;

    const summEl = document.getElementById("w3-summary");
    if (summEl) {
      summEl.innerHTML = `${loadDesc} <span class="w3-hl">${model.split("/").pop()}</span> 모델(${url.replace(/^https?:\/\//, "")})에 ${tokenPart}${termText} 부하 테스트를 수행합니다. <span style="font-size:16px;opacity:0.8;margin-left:6px">(예상 소요: 약 ${minStr})</span>`;
    }
    const gridEl = document.getElementById("w3-summary-grid");
    // 값이 항상 숫자인 건 아니다("데이터셋 기준"처럼 순수 한글 문구인 경우가 있음) -
    // monospace 서체 스택엔 한글 글리프가 아예 없어서, 숫자용 mono 클래스를 무조건 씌우면
    // 이런 한글 문구만 브라우저가 자기 임의로 고른 대체 폰트로 튀어 보인다(다른 화면들과
    // 다른 서체로 렌더링됨 - 사용자가 실제로 스크린샷 찍어서 지적). 숫자 값일 때만 mono를
    // 붙인다.
    if (gridEl) gridEl.innerHTML = [
      ["예상 소요 시간", minStr, true],
      ["예상 총 요청 수", "≈ " + estReq.toLocaleString() + " <span style='font-size:12px;opacity:.6'>건</span>", true],
      ["예상 토큰 수", isSynth ? "≈ " + (Number(estReq) * (Number(inp) + Number(out))).toLocaleString() : "데이터셋 기준", isSynth],
      ["예상 결과 용량", "≈ " + Math.max(1, Math.round(Number(estReq) * 0.1)) + " MB", true],
    ].map(([label, val, isNumeric]) => `<div class="w3-summary-cell"><div style="font-size:12px;opacity:.6">${label}</div><div class="${isNumeric ? "mono" : ""}" style="font-size:19px;font-weight:700">${val}</div></div>`).join("");
    // Final step: show copy/YAML buttons, update command title
    const cmdActions = document.getElementById("w3-cmd-actions");
    const cmdTitle = document.getElementById("w3-cmd-title");
    const cmdNote = document.getElementById("w3-cmd-note");
    if (cmdActions) cmdActions.style.display = "flex";
    if (cmdTitle) cmdTitle.textContent = "최종 명령어";
    if (cmdNote) {
      let noteText = "프리셋으로 저장하면 이 명령어를 그대로 다시 실행할 수 있습니다 – 재입력 불필요.";
      // Think Time(--conversation-turn-*) + 파일 데이터셋(--input-file)은 aiperf가 조합 자체를 거부한다 -
      // 서버가 실행 직전에 파일을 N줄씩 세션으로 묶은 파생 파일로 바꿔치기해서 실행하므로(server.js
      // think-time-dataset.js), 위 미리보기(변환 전 원본)와 실행 화면의 실제 명령어가 다르다는 걸 알려준다.
      const ttTurns = Number(state.config["conversation-turn-mean"]);
      if (state.config["input-file"] && ttTurns > 1 && !state.config["config"]) {
        const ttDelay = Number(state.config["conversation-turn-delay-mean"]) || 0;
        noteText += ` ※ Think Time + 파일 데이터셋: aiperf가 이 조합을 직접 지원하지 않아서, 실행할 때 파일을 ${ttTurns}줄씩 한 세션으로 묶고 줄 사이에 ${ttDelay}ms 대기를 넣은 파생 파일(dataset_think_time.jsonl, 결과 폴더에 저장)로 자동 변환해 실행합니다. 위 명령어의 --input-file / --conversation-turn-* 는 변환 전 원본이고, 실제 실행 명령어는 실행 화면에 표시됩니다.`;
      }
      cmdNote.textContent = noteText;
    }
    renderWizardIssues();
    // 04단계 "실행 전 점검" - 예전엔 이 단계에 도달하기만 하면 실제 상태와 무관하게 항상
    // "4/4 전부 초록 체크" + 저장 공간 "84 GB free"(고정 문자열)로 덮어썼다. URL/모델이
    // 비어있어도, 디스크가 꽉 차 있어도 무조건 "문제 없음"으로 보였다는 뜻이라 실행 직전
    // 마지막 안전장치로서는 의미가 없었다(실제 코드 확인). 01단계 진짜 점검(updateWizard
    // PreflightAndCommand)과 같은 기준으로 실제 값을 보고, 저장 공간도 진짜 값을 받아온다.
    const items = document.getElementById("w3-preflight-items");
    if (items) {
      const disp = state.config["config"] ? state.recording.appliedDisplay : null;
      const effectiveUrl = effectiveDisplayUrl(state.config, disp);
      const effectiveModel = state.config["model-names"] || (disp && disp.model) || "";
      const hasTokenizer = !!state.config["tokenizer"] || isSynth;
      const streamingOn = state.config["streaming"] === "true" || state.config["streaming"] === true;
      const checks = [
        { ok: !!effectiveUrl, label: "엔드포인트 연결됨", sub: effectiveUrl || "01단계에서 확인 필요" },
        { ok: !!effectiveModel && hasTokenizer, label: "모델·토크나이저 일치", sub: effectiveModel ? (state.config["tokenizer"] || (isSynth ? "합성 데이터 - 토크나이저 불필요" : "토크나이저 미확인")) : "01단계에서 확인 필요" },
        { ok: true, label: streamingOn ? "스트리밍 사용" : "스트리밍 사용 안 함", sub: streamingOn ? "TTFT/ITL 측정 가능" : "TTFT/ITL 측정 불가 - 종단 지연만 측정" },
        { ok: null, label: "저장 경로 사용 가능", sub: "확인 중…", id: "w3-preflight-storage" },
      ];
      const passCount = checks.filter((c) => c.ok !== false).length; // 저장공간처럼 아직 확인 중(null)인 항목은 실패로 안 셈
      const badge = document.getElementById("w3-preflight-badge");
      if (badge) {
        badge.textContent = `${passCount} / ${checks.length}`;
        badge.className = passCount === checks.length ? "tag tag-ok" : "tag tag-warn";
      }
      items.innerHTML = checks.map((c) => `<div style="display:flex;gap:10px;align-items:flex-start" ${c.id ? `id="${c.id}"` : ""}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="flex:none;margin-top:2px;color:${c.ok === false ? "var(--color-bad)" : "var(--color-accent-700)"}">
          ${c.ok === false ? '<circle cx="12" cy="12" r="9"/><path d="M15 9l-6 6M9 9l6 6"/>' : '<path d="M20 6 9 17l-5-5"/>'}
        </svg>
        <div><div style="font-size:13px">${c.label}</div>${c.sub ? `<div class="mono" style="font-size:11px;opacity:.55">${c.sub}</div>` : ""}</div>
      </div>`).join("");
      // 저장 공간은 실제 디스크 값을 받아와야 해서(동기적으로 알 방법이 없음) 비동기로
      // 채운다 - 나머지 3개 체크는 그새 이미 표시된 상태라 렌더링이 안 막힌다.
      fetch("/api/home-summary").then((r) => r.json()).then((d) => {
        const storage = d.storage || {};
        const row = document.getElementById("w3-preflight-storage");
        if (!row) return;
        const ok = storage.freeBytes == null || storage.freeBytes > 500 * 1024 * 1024; // 500MB 미만이면 경고
        const sub = storage.freeBytes != null ? `${homeFormatBytes(storage.freeBytes)} 여유` : "확인 불가";
        row.querySelector("svg").style.color = ok ? "var(--color-accent-700)" : "var(--color-bad)";
        row.querySelector("svg").innerHTML = ok ? '<path d="M20 6 9 17l-5-5"/>' : '<circle cx="12" cy="12" r="9"/><path d="M15 9l-6 6M9 9l6 6"/>';
        row.querySelector("div > div.mono").textContent = sub;
        if (!ok && badge) { badge.textContent = `${passCount} / ${checks.length}`; badge.className = "tag tag-warn"; }
        else if (badge) { badge.textContent = `${passCount + (ok ? 1 : 0)} / ${checks.length}`; badge.className = (passCount + 1 === checks.length) ? "tag tag-ok" : "tag tag-warn"; }
      }).catch(() => {
        const row = document.getElementById("w3-preflight-storage");
        if (row) row.querySelector("div > div.mono").textContent = "확인 불가";
      });
    }
    updateCommandPreview();
  }

  // ---------- "레코딩으로 설정 만들기" 패널 (cURL + SSE -> template 엔드포인트 YAML) ----------
  // 서버(recording-analyzer.js)의 assembleYaml()과 동일한 형식을 클라이언트에서도 다시
  // 만든다 - 사용자가 응답 필드 후보를 바꾸거나 본문 템플릿을 직접 고쳤을 때, 굳이 서버를
  // 다시 왕복하지 않고 "이 설정 사용하기" 버튼 시점의 최신 화면 상태로 바로 조립하기 위함
  // (buildCommand()가 서버 buildCommandPreview()와 별개로 클라이언트에도 존재하는 것과 같은 이유).
  function yamlDoubleQuote(str) {
    return '"' + String(str)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t") + '"';
  }
  function yamlSingleQuote(str) {
    return "'" + String(str).replace(/'/g, "''") + "'";
  }
  function buildRecordedYamlClient({ model, url, path, apiKey, headers, bodyTemplate, responseField, tokenizerName, promptValue, inputFilePath, datasetSamplingStrategy, mlflowTrackingUri }) {
    const lines = [];
    lines.push('schemaVersion: "2.0"');
    lines.push("benchmark:");
    lines.push(`  model: ${yamlDoubleQuote(model || "recorded-target-model")}`);
    if (tokenizerName) {
      lines.push("  tokenizer:");
      lines.push(`    name: ${yamlDoubleQuote(tokenizerName)}`);
    }
    // recording-analyzer.js의 assembleYaml()과 동일한 이유 - --mlflow-tracking-uri를
    // --config와 같이 CLI로 넘기면 조용히 무시되는 걸 확인했다("실행은 성공했는데
    // MLflow에 아무 데이터도 안 나타남" 버그의 원인). YAML 자체에 직접 넣는다.
    if (mlflowTrackingUri) {
      lines.push("  mlflow:");
      lines.push(`    tracking_uri: ${yamlDoubleQuote(mlflowTrackingUri)}`);
    }
    lines.push("  endpoint:");
    lines.push(`    url: ${yamlDoubleQuote(url || "")}`);
    lines.push(`    path: ${yamlDoubleQuote(path || "/")}`);
    lines.push("    type: template");
    lines.push("    streaming: true");
    if (apiKey) lines.push(`    api_key: ${yamlDoubleQuote(apiKey)}`);
    const headerKeys = Object.keys(headers || {});
    if (headerKeys.length) {
      lines.push("    headers:");
      for (const k of headerKeys) lines.push(`      ${yamlDoubleQuote(k)}: ${yamlDoubleQuote(headers[k])}`);
    } else {
      lines.push("    headers: {}");
    }
    lines.push("    template:");
    lines.push(`      body: ${yamlSingleQuote(bodyTemplate || "{}")}`);
    lines.push(`      response_field: ${yamlDoubleQuote(responseField || "")}`);
    lines.push("  dataset:");
    if (inputFilePath) {
      // recording-analyzer.js의 assembleYaml()과 동일한 이유 - --config와 별도로
      // --input-file을 CLI로 같이 넘기면 YAML의 dataset이 이미 채워져 있을 때 그 CLI
      // 플래그가 무시되는 걸 재현/확인했다("파일 안 쓰고 캡처된 질문만 반복" 버그).
      // YAML 자체의 dataset.path를 그 파일로 맞춰서 이 문제를 피한다.
      lines.push("    type: file");
      lines.push("    format: single_turn");
      lines.push(`    path: ${yamlDoubleQuote(inputFilePath)}`);
      // --dataset-sampling-strategy를 CLI로 --config와 같이 넘기면 조용히 무시되는 것과
      // 동일한 이유(위 주석 참고)로, YAML의 dataset.sampling에 직접 넣는다 - aiperf의
      // CLI->YAML 필드 매핑이 dataset_sampling_strategy -> "sampling"이다
      // (config/flags/_converter_dataset.py의 _VERBATIM_DATASET_FIELDS 확인).
      if (datasetSamplingStrategy) lines.push(`    sampling: ${yamlDoubleQuote(datasetSamplingStrategy)}`);
    } else if (promptValue) {
      lines.push("    type: file");
      lines.push("    format: single_turn");
      lines.push("    records:");
      lines.push(`      - text: ${yamlDoubleQuote(promptValue)}`);
    } else {
      lines.push("    type: synthetic");
      lines.push("    entries: 1");
      lines.push("    prompts:");
      lines.push("      isl: 64");
      lines.push("      osl: 128");
    }
    lines.push("  phases:");
    lines.push("    type: concurrency");
    lines.push("    concurrency: 1");
    // duration(시간 상한)을 종료 조건으로 쓴다 - requests: 1로 박아두면 나중에 위저드
    // 2단계에서 --concurrency 10 --benchmark-duration 120 같은 진짜 부하테스트를
    // 돌려도 그 requests 조건이 그대로 남아있어서 1건만 보내고 즉시 끝나버리는 걸
    // 실제로 재현/확인했다(recording-analyzer.js의 assembleYaml 주석 참고). duration은
    // --benchmark-duration과 필드명이 같아 CLI 값으로 정상적으로 덮어써진다.
    lines.push("    duration: 10");
    return lines.join("\n") + "\n";
  }

  function wireRecordingPanel(panel) {
    const recCurl = panel.querySelector("#w3-rec-curl");
    const recSse = panel.querySelector("#w3-rec-sse");
    const recAnalyzeBtn = panel.querySelector("#w3-rec-analyze");
    const recAnalyzeStatus = panel.querySelector("#w3-rec-analyze-status");
    const recResult = panel.querySelector("#w3-rec-result");
    const recUrlLine = panel.querySelector("#w3-rec-url-line");
    const recPathLine = panel.querySelector("#w3-rec-path-line");
    const recApiKeyRow = panel.querySelector("#w3-rec-apikey-row");
    const recApiKeyLine = panel.querySelector("#w3-rec-apikey-line");
    const recHeadersTable = panel.querySelector("#w3-rec-headers-table");
    const recBodyTemplate = panel.querySelector("#w3-rec-body-template");
    const recCandidates = panel.querySelector("#w3-rec-candidates");
    const recCumWarning = panel.querySelector("#w3-rec-cumulative-warning");
    const recUseBtn = panel.querySelector("#w3-rec-use");
    const recUseStatus = panel.querySelector("#w3-rec-use-status");
    const recBannerClear = panel.querySelector("#w3-recorded-config-clear");

    function currentCandidate() {
      const a = state.recording.analysis;
      if (!a) return null;
      return a.candidates.find((c) => c.path === state.recording.selectedPath) || a.topCandidate || null;
    }

    function candidateRowHtml(c) {
      const checked = c.path === state.recording.selectedPath ? "checked" : "";
      const badgeClass = c.classification === "cumulative" ? "tag-warn" : c.classification === "delta" ? "tag-ok" : "tag-neutral";
      const badgeLabel = c.classification === "cumulative" ? "누적형" : c.classification === "delta" ? "델타형" : "1회만 등장";
      return `<label style="display:flex;gap:8px;align-items:flex-start;padding:8px;border:1px solid var(--color-divider);cursor:pointer">
        <input type="radio" name="w3-rec-candidate" value="${escapeHtml(c.path)}" ${checked} style="margin-top:3px" />
        <div style="flex:1;min-width:0">
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
            <span class="mono" style="font-size:12.5px">${escapeHtml(c.path)}</span>
            <span class="tag ${badgeClass}" style="font-size:10px">${badgeLabel}</span>
            <span style="font-size:11px;opacity:.6">${c.count}회 등장</span>
          </div>
          <div class="mono" style="font-size:11px;opacity:.65;margin-top:2px;word-break:break-all">${c.preview.map((p) => escapeHtml(p)).join(" → ")}</div>
        </div>
      </label>`;
    }

    function renderCandidateList() {
      const a = state.recording.analysis;
      if (!a || !recCandidates) return;
      // "1회만 등장"(classification==="single") 후보는 SSE 이벤트 하나에만 우연히 나타난 값이라
      // 실제 스트리밍 답변 필드일 가능성이 거의 없다 - 그런데도 실제 요청에서는 흔히 수십 개씩
      // 섞여 나와서(각종 메타데이터/ID 필드 등) 정작 중요한 누적형/델타형 후보를 목록 맨 아래로
      // 밀어내는 문제가 있었다(요청 반영). 누적형/델타형은 항상 펼쳐서 보여주고, 1회 등장
      // 후보는 하나로 접어서 필요할 때만 펼쳐 보게 한다.
      const mainCandidates = a.candidates.filter((c) => c.classification !== "single");
      const singleCandidates = a.candidates.filter((c) => c.classification === "single");
      let html = mainCandidates.map(candidateRowHtml).join("");
      if (singleCandidates.length) {
        // 지금 선택된 후보가 접힌 쪽에 있으면(드문 경우 - 사용자가 예전에 직접 골랐을 수 있음)
        // 숨겨진 채로 선택만 유지되면 안 보이니 자동으로 펼친다.
        const hasSelectedInside = singleCandidates.some((c) => c.path === state.recording.selectedPath);
        html += `<details ${hasSelectedInside ? "open" : ""} style="margin-top:2px;border:1px solid var(--color-divider);border-top:none">
          <summary style="cursor:pointer;font-size:11.5px;opacity:.6;padding:7px 8px;user-select:none">
            1회만 등장한 필드 ${singleCandidates.length}개 더 보기 (실제 응답 필드일 가능성 낮음)
          </summary>
          <div>${singleCandidates.map(candidateRowHtml).join("")}</div>
        </details>`;
      }
      recCandidates.innerHTML = html;
      recCandidates.querySelectorAll('input[name="w3-rec-candidate"]').forEach((input) => {
        input.addEventListener("change", () => {
          state.recording.selectedPath = input.value;
          updateCumulativeWarning();
        });
      });
    }

    function updateCumulativeWarning() {
      const c = currentCandidate();
      if (recCumWarning) recCumWarning.style.display = c && c.classification === "cumulative" ? "block" : "none";
    }

    function maskSecret(v) {
      if (!v) return "";
      if (v.length <= 8) return v[0] + "…" + v[v.length - 1];
      return v.slice(0, 4) + "…" + v.slice(-4);
    }

    function renderAnalysisResult() {
      const a = state.recording.analysis;
      if (!a || !recResult) return;
      recResult.style.display = "flex";
      if (recUrlLine) recUrlLine.textContent = `${a.method || "POST"} ${a.url || "(URL 인식 실패)"}`;
      if (recPathLine) recPathLine.textContent = a.path || "(없음 - 루트 경로)";
      if (recApiKeyRow && recApiKeyLine) {
        if (a.apiKey) {
          recApiKeyRow.style.display = "";
          recApiKeyLine.textContent = `${maskSecret(a.apiKey)}  (원래 헤더: ${a.apiKeyHeaderName || "Authorization"})`;
        } else {
          recApiKeyRow.style.display = "none";
        }
      }
      if (recHeadersTable) {
        const entries = Object.entries(a.headers || {});
        recHeadersTable.innerHTML = entries.length
          ? entries.map(([k, v]) => `<div class="mono" style="font-size:11px;display:flex;gap:6px"><span style="opacity:.6;min-width:140px;flex:none">${escapeHtml(k)}</span><span style="word-break:break-all">${escapeHtml(v)}</span></div>`).join("")
          : `<div style="font-size:11px;opacity:.5">헤더 없음</div>`;
      }
      if (recBodyTemplate && document.activeElement !== recBodyTemplate) recBodyTemplate.value = state.recording.bodyTemplateText;
      renderCandidateList();
      updateCumulativeWarning();
    }

    if (state.recording.analysis) renderAnalysisResult();

    if (recCurl) recCurl.addEventListener("input", () => { state.recording.curl = recCurl.value; });
    if (recSse) recSse.addEventListener("input", () => { state.recording.sse = recSse.value; });
    if (recBodyTemplate) recBodyTemplate.addEventListener("input", () => { state.recording.bodyTemplateText = recBodyTemplate.value; });

    if (recAnalyzeBtn) {
      recAnalyzeBtn.addEventListener("click", async () => {
        const curlText = recCurl ? recCurl.value.trim() : "";
        const sseText = recSse ? recSse.value.trim() : "";
        if (!curlText || !sseText) {
          if (recAnalyzeStatus) recAnalyzeStatus.textContent = "cURL 명령어와 SSE 응답 샘플을 모두 입력하세요.";
          return;
        }
        if (recAnalyzeStatus) recAnalyzeStatus.textContent = "분석 중…";
        recAnalyzeBtn.disabled = true;
        try {
          const res = await fetch("/api/analyze-recording", {
            method: "POST", headers: { "Content-Type": "application/json" },
            // state.config["model-names"]는 "이 설정 사용하기"를 한 번이라도 성공시키면
            // 지워진다(아래 modelFromConfig 주석 참고) - 그 뒤 "분석"을 다시 눌러 후보를
            // 바꿔볼 때도 처음 골랐던 모델의 토크나이저 매핑이 그대로 적용되도록
            // appliedDisplay.model을 폴백으로 쓴다.
            body: JSON.stringify({ curl: curlText, sse: sseText, model: state.config["model-names"] || (state.recording.appliedDisplay && state.recording.appliedDisplay.model) || "" }),
          });
          const data = await res.json();
          if (!data.ok) {
            if (recAnalyzeStatus) recAnalyzeStatus.textContent = data.error || "분석에 실패했습니다.";
            return;
          }
          state.recording.analysis = data;
          state.recording.selectedPath = data.topCandidate ? data.topCandidate.path : null;
          state.recording.bodyTemplateText = data.bodyTemplate || "";
          if (recAnalyzeStatus) {
            recAnalyzeStatus.textContent = data.eventCount > 0
              ? `이벤트 ${data.eventCount}개 분석 완료 (JSON 아닌 블록 ${data.skippedEventCount}개 제외)`
              : "SSE 샘플에서 JSON 이벤트를 찾지 못했습니다 - 형식을 확인하세요.";
          }
          renderAnalysisResult();
        } catch (e) {
          if (recAnalyzeStatus) recAnalyzeStatus.textContent = "분석 오류: " + (e.message || e);
        } finally {
          recAnalyzeBtn.disabled = false;
        }
      });
    }

    if (recUseBtn) {
      recUseBtn.addEventListener("click", async () => {
        // renderWizard()가 끝에서 항상 1단계로 되돌리는데(새로 마법사를 여는 상황을 위한
        // 기본 동작), 이 버튼은 사용자가 실제로 1단계에 있을 때뿐 아니라 3단계("무엇을
        // 보낼까요")에서 파일/정렬 방식을 바꿀 때도 배경에서 조용히 재클릭된다
        // (scheduleRecordedYamlRegenForFileMode/"레코딩된 그대로 전송" 카드 참고) - 그때도
        // 매번 1단계로 튕기면 "파일 고르려는데 자꾸 처음 화면으로 돌아간다"는 버그가 된다.
        // 클릭 시점의 단계를 기억해뒀다가 끝나고 그대로 복원한다.
        const stepBeforeApply = state.wizardStep;
        const a = state.recording.analysis;
        if (!a) return;
        // 이 핸들러가 async라서 맨 첫 await(토크나이저 조회)가 끝나기 전까지는 버튼이
        // 여전히 disabled=false 상태다 - 그 짧은 틈에 또 클릭(특히
        // scheduleRecordedYamlRegenForFileMode가 debounce 이후 배경에서 자동으로 재클릭
        // 하는 경우, 사용자가 파일 경로를 빠르게 여러 번 고치면서 겹칠 수 있음)이 들어오면
        // 두 실행이 동시에 돌면서 서로 다른 YAML을 각자 저장하려는 경합이 생긴다(실제
        // 재현 가능한 레이스 컨디션 - 나중에 도착하는 응답이 이기므로 어느 게 최종 저장될지
        // 예측 불가능). 첫 await 전에 곧바로 잠가서 이 틈 자체를 없앤다.
        if (recUseBtn.disabled) return;
        recUseBtn.disabled = true;
        const chosen = currentCandidate();
        // "이 설정 사용하기"가 성공하면 바로 아래에서 state.config["model-names"]를 지운다
        // (--config와 개별 플래그를 같이 안 보내려고). 그런데 그 지운 값을 다시 보여주려고
        // appliedDisplay.model에 스냅샷을 남겨두고 화면엔 그 값을 그대로 채워 보여주기 때문에,
        // 사용자 입장에선 "모델을 이미 선택했는데" 다른 후보를 골라 다시 저장하려 하면
        // (재적용) state.config에는 이미 없는 값이라 여기 체크가 실패해서 "선택하라"는
        // 메시지가 다시 뜨는 버그가 있었다 - appliedDisplay.model도 폴백으로 인정해서 고친다.
        const modelFromConfig = state.config["model-names"]
          || (a.bodyParsed && a.bodyParsed.model)
          || (state.recording.appliedDisplay && state.recording.appliedDisplay.model);
        // 사내 에이전트 API처럼 호출자가 뒤에서 실제로 어떤 모델이 쓰이는지 모르거나 신경 쓸
        // 필요가 없는 경우가 있어서, 레코딩 흐름에서는 모델명을 필수로 막지 않는다(사용자
        // 요청). 비워두면 recording-analyzer.js의 assembleYaml/buildRecordedYamlClient가
        // 원래도 "recorded-target-model" 플레이스홀더로 채우던 걸 여기서 미리 정해서
        // 파일명·화면 표시·아래 토크나이저 조회에 일관되게 쓴다. 이 이름은 aiperf의
        // "가짜 모델명" 휴리스틱(tokenizer_fake_names.py) 패턴과 안 겹치게 고른 값이라,
        // 바로 아래에서 tokenizer.name을 명시하기만 하면 tiktoken 자동 다운로드로 안 샌다.
        const modelForYaml = modelFromConfig || "recorded-target-model";
        // a.tokenizerName은 "분석" 버튼을 눌렀던 그 시점의 모델명 기준으로 서버가 미리
        // 계산해 둔 값이다 - 만약 모델을 분석 "이후에" 골랐다면(흔한 순서) 그때는 모델이
        // 없어서 null이었을 수 있다. 여기서 지금 모델 기준으로 다시 찾아서 덮어써야,
        // "모델은 나중에 골랐는데 토크나이저 매핑만 옛날 값(null)"인 채로 저장되는 걸 막는다.
        let tokenizerNameForYaml = a.tokenizerName;
        try {
          const settingsRes = await fetch("/api/settings");
          const settingsData = await settingsRes.json();
          tokenizerNameForYaml = (settingsData.tokenizerMap && settingsData.tokenizerMap[modelForYaml]) || null;
        } catch { /* 조회 실패해도 a.tokenizerName으로 폴백 */ }
        if (!tokenizerNameForYaml) {
          // 모델명을 몰라서(또는 매핑에 없는 이름이라) 토크나이저를 못 찾은 경우 - YAML에
          // tokenizer.name을 아예 안 넣으면 aiperf가 자체 판단하다 오프라인에서 tiktoken을
          // 받으려 시도해 실패한다(과거 실제 재현됨). 이미 오프라인 번들에 캐시돼 있는 게
          // 보장된 범용 토크나이저(Xenova/gpt-4o, tokenizerMap 기본값과 동일)로 대신 채워서
          // "정확한 토큰 수"는 포기하더라도 최소한 실행은 항상 되게 한다.
          tokenizerNameForYaml = "Xenova/gpt-4o";
        }
        if (recUseStatus) recUseStatus.textContent = "저장 중…";
        try {
          // 위저드 "데이터셋" 섹션에서 이미 --input-file(실제 질문 파일)을 지정해 뒀으면
          // 그 경로를 YAML의 dataset.path로 직접 넣는다(buildRecordedYamlClient 안 주석
          // 참고) - --config와 별도로 --input-file을 CLI 플래그로 같이 넘기면, YAML의
          // dataset 섹션이 이미 채워져 있을 때 그 CLI 값이 무시되고 YAML 쪽(레코딩 시점에
          // 캡처했던 프롬프트 하나)이 계속 이기는 걸 실제로 재현/확인했다. 그래서
          // --input-file/--custom-dataset-type은 이제 개별 CLI 플래그로 안 보내고
          // (아래에서 지움) YAML 자체가 그 파일을 직접 가리키게 한다.
          const finalYaml = buildRecordedYamlClient({
            model: modelForYaml,
            url: a.url,
            path: a.path,
            apiKey: a.apiKey,
            headers: a.headers,
            bodyTemplate: state.recording.bodyTemplateText,
            responseField: chosen ? chosen.path : "",
            inputFilePath: state.config["input-file"] || null,
            datasetSamplingStrategy: state.config["dataset-sampling-strategy"] || null,
            tokenizerName: tokenizerNameForYaml,
            promptValue: a.promptValue,
            mlflowTrackingUri: state.config["mlflow-tracking-uri"] || null,
          });
          // 파일 모드에서 경로/정렬을 바꿀 때마다 이 버튼이 배경에서 자동으로 재클릭되는데
          // (scheduleRecordedYamlRegenForFileMode), 매번 새 파일을 만들면 recorded-configs/
          // 밑에 예전 버전이 고아로 계속 쌓인다 - 이미 적용된 --config 경로가 있으면
          // (state.config["config"]) 그 파일 자체를 덮어써 달라고 서버에 알려준다.
          const res = await fetch("/api/save-recorded-config", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ yaml: finalYaml, name: modelForYaml, existingPath: state.config["config"] || null }),
          });
          const data = await res.json();
          if (!data.ok) {
            if (recUseStatus) recUseStatus.textContent = data.error || "저장에 실패했습니다.";
            return;
          }
          // --config와 같이 보내면 우선순위가 모호해지는 개별 엔드포인트 플래그들은 state.config에서
          // 비운다(command-builder.js buildArgs가 --config와 --url/--header를 동시에 안 내보내게).
          // 하지만 입력란 자체를 빈 값으로 보여주면 "분석했는데 아무것도 안 채워졌다"로 보이므로,
          // 감지된 값을 appliedDisplay에 스냅샷으로 저장해서 아래 입력란에는 그 값을 disabled로
          // 채워 보여준다 - 실제 실행에 쓰이는 값(state.config)과 화면 표시(appliedDisplay)를 분리.
          delete state.config["url"];
          delete state.config["custom-endpoint"];
          delete state.config["endpoint-type"];
          delete state.config["header"];
          delete state.config["api-key"];
          delete state.config["model-names"];
          // A2A 탭에서 적용해 둔 게 있었다면(레코딩과 A2A는 둘 다 url/custom-endpoint를
          // 정하는 서로 배타적인 방법) 그 표시 마커도 같이 지운다 - 안 지우면 url/
          // custom-endpoint는 이미 사라졌는데 "A2A 프록시 경유" 배너/문구만 남아 실제로는
          // 아무 데도 안 가는 상태를 가리키는 유령 표시가 된다.
          delete state.config["_a2a-real-target-url"];
          // input-file 내용은 이미 위에서 YAML의 dataset.path로 직접 옮겨 담았다 - 실제
          // 실행 명령어에는 buildArgs/buildCommand의 CONFIG_CONFLICTING_KEYS 스트리핑이
          // --config와 같이 있을 때 --input-file을 항상 걸러내므로, 여기서 state.config
          // 자체에서까지 지울 필요는 없다(예전엔 지웠었는데, 지워버리면 "무엇을 보낼까요"
          // 3단계의 카드 활성 상태(isCustomFile = !!state.config["input-file"])가 다시
          // 그려질 때마다 "내 파일 사용"이 아니라 "레코딩된 그대로 전송"으로 되돌아가
          // 버리는 실제 버그가 됐다 - 특히 파일 모드에서 배경으로 재저장될 때마다 매번
          // 이 문제가 발생). 파일 모드가 아니었던 저장(레코딩된 그대로/최초 1단계 적용)은
          // 애초에 input-file이 비어 있으니 아래 delete는 그 경우에만 실질적으로 동작한다.
          if (!state.config["input-file"]) delete state.config["custom-dataset-type"];
          // mlflow-tracking-uri는 일부러 안 지운다 - YAML 안에 mlflow.tracking_uri로도
          // 이미 넣어뒀으니 CLI로 같이 나가도(무시될 뿐 해는 없음) 문제는 없고, 오히려
          // 지우면 "MLflow에서 열기" 링크가 실시간 데이터 도착 전까지 쓸 기본 주소를
          // 잃어서 또 href="#" 문제로 돌아간다(위 EventSource 연결 직후 코드 참고).
          state.config["config"] = data.path;
          // "전체 옵션" 목록(별도 뷰)의 opt-* 입력들은 renderWizard()가 다시 그리는 대상이 아니라
          // 수동으로 동기화해야 한다 - opt-config는 실제 값으로, 지운 개별 플래그들은 빈 값으로.
          document.querySelectorAll("#opt-config").forEach((el) => { el.value = data.path; });
          document.querySelectorAll("#opt-url,#opt-custom-endpoint,#opt-endpoint-type,#opt-header,#opt-api-key,#opt-model-names,#opt-input-file,#opt-custom-dataset-type").forEach((el) => { el.value = ""; });
          state.recording.appliedDisplay = {
            url: a.url || "",
            path: a.path || "",
            headers: Object.entries(a.headers || {}).map(([k, v]) => `${k}:${v}`).join("\n"),
            apiKey: a.apiKey || "",
            model: modelForYaml,
          };
          if (recUseStatus) recUseStatus.textContent = "적용됨";
          toast("레코딩 기반 설정을 적용했습니다: " + (data.fileName || ""));
          recomputeRequiredFields();
          schedulePreview();
          updateCommandPreview();
          renderWizard(); // 배너/필드 초기화를 반영해 단계 패널을 다시 그림
          if (stepBeforeApply !== 0) showWizardStep(stepBeforeApply); // 위 주석 참고 - 원래 있던 단계로 복원
        } catch (e) {
          if (recUseStatus) recUseStatus.textContent = "오류: " + (e.message || e);
        } finally {
          recUseBtn.disabled = false;
        }
      });
    }

    if (recBannerClear) {
      recBannerClear.addEventListener("click", () => {
        delete state.config["config"];
        state.recording.appliedDisplay = null;
        document.querySelectorAll("#opt-config").forEach((el) => { el.value = ""; });
        toast("레코딩 기반 설정을 해제했습니다 - 수동 설정으로 돌아갑니다.");
        recomputeRequiredFields();
        schedulePreview();
        updateCommandPreview();
        renderWizard();
      });
    }

    // ---- 실시간 녹화(크롬 자동 캡처) ----
    // panel.innerHTML이 매 renderWizard() 호출마다 통째로 새로 그려지므로 이 아래 DOM
    // 참조들은 매번 새로 잡아야 한다. 반면 진행 중인 SSE 연결(state.liveRecording.es)은
    // 재렌더 중간에 끊기면 안 되므로 state에 보관해 재사용한다.
    const liveRecUrlInput = panel.querySelector("#w3-live-rec-url");
    const liveRecStartBtn = panel.querySelector("#w3-live-rec-start");
    const liveRecStopBtn = panel.querySelector("#w3-live-rec-stop");
    const liveRecStatus = panel.querySelector("#w3-live-rec-status");
    const liveRecList = panel.querySelector("#w3-live-rec-list");

    function renderLiveRecList() {
      if (!liveRecList) return;
      const visible = state.liveRecording.entries
        .filter((e) => !LIVE_REC_NOISY_TYPES.has(e.resourceType))
        .slice()
        .sort((a, b) => liveRecPriority(a) - liveRecPriority(b));
      const bestId = liveRecBestGuessId(visible);
      liveRecList.innerHTML = visible.length ? visible.map((e) => {
        const isSse = e.mimeType && e.mimeType.includes("event-stream");
        const methodTagClass = e.method === "GET" ? "tag-neutral" : "tag-accent";
        const isBest = e.requestId === bestId;
        return `
        <button type="button" class="w3-live-rec-item${isBest ? " w3-live-rec-best" : ""}" data-request-id="${escapeHtml(e.requestId)}" style="text-align:left;background:none;border:none;border-bottom:1px solid var(--color-divider);padding:6px 8px;cursor:${e.hasBody ? "pointer" : "default"};opacity:${e.hasBody ? "1" : ".4"};display:flex;gap:8px;align-items:center;font-family:ui-monospace,'SFMono-Regular',Consolas,monospace;width:100%" ${e.hasBody ? "" : "disabled"}>
          <span class="tag ${methodTagClass}" style="font-size:9px;flex:none">${escapeHtml(e.method || "")}</span>
          ${isSse ? `<span class="tag tag-ok" style="font-size:9px;flex:none">SSE</span>` : ""}
          <span style="flex:none;opacity:.7">${e.status || ""}</span>
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">${escapeHtml(e.url || "")}</span>
          ${isBest ? `<span style="flex:none;font-size:10.5px;font-weight:600;color:var(--color-accent-700)">★ 대상 추정</span>` : ""}
        </button>
      `;
      }).join("") : `<div style="padding:8px;font-size:11.5px;opacity:.5">아직 잡힌 요청이 없습니다.</div>`;
      liveRecList.querySelectorAll(".w3-live-rec-item").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const requestId = btn.dataset.requestId;
          if (liveRecStatus) liveRecStatus.textContent = "불러오는 중…";
          try {
            const res = await fetch(`/api/recording/${state.liveRecording.id}/analyze`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ requestId }),
            });
            const data = await res.json();
            if (!res.ok || data.error) {
              if (liveRecStatus) liveRecStatus.textContent = data.error || "가져오기 실패";
              return;
            }
            state.recording.curl = data.curl || "";
            state.recording.sse = data.sse || "";
            if (recCurl) recCurl.value = state.recording.curl;
            if (recSse) recSse.value = state.recording.sse;
            if (liveRecStatus) liveRecStatus.textContent = "선택한 요청을 아래 입력란에 채웠습니다. 자동으로 분석합니다…";
            if (recAnalyzeBtn) recAnalyzeBtn.click();
          } catch (e) {
            if (liveRecStatus) liveRecStatus.textContent = "가져오기 실패: " + (e.message || e);
          }
        });
      });
    }

    function updateLiveRecButtons() {
      const busy = state.liveRecording.status === "recording" || state.liveRecording.status === "starting";
      if (liveRecStartBtn) liveRecStartBtn.disabled = busy;
      if (liveRecStopBtn) liveRecStopBtn.disabled = !busy;
      if (liveRecStatus && !busy) {
        liveRecStatus.textContent = state.liveRecording.status === "stopped"
          ? "종료됨 — 위 목록에서 항목을 골라 분석하세요"
          : "";
      } else if (liveRecStatus && state.liveRecording.status === "recording") {
        liveRecStatus.textContent = "녹화 중… 크롬 창에서 조작하세요";
      } else if (liveRecStatus && state.liveRecording.status === "starting") {
        liveRecStatus.textContent = "브라우저 시작 중…";
      }
    }

    function connectLiveRecStream(id) {
      if (state.liveRecording.es) { try { state.liveRecording.es.close(); } catch {} }
      const es = new EventSource(`/api/recording/${id}/stream`);
      state.liveRecording.es = es;
      es.addEventListener("init", (ev) => {
        const data = JSON.parse(ev.data);
        state.liveRecording.status = data.status;
        state.liveRecording.entries = data.entries || [];
        renderLiveRecList();
        updateLiveRecButtons();
      });
      es.addEventListener("entry", (ev) => {
        const entry = JSON.parse(ev.data);
        const idx = state.liveRecording.entries.findIndex((e) => e.requestId === entry.requestId);
        if (idx >= 0) state.liveRecording.entries[idx] = entry; else state.liveRecording.entries.push(entry);
        renderLiveRecList();
      });
      es.addEventListener("status", (ev) => {
        const data = JSON.parse(ev.data);
        state.liveRecording.status = data.status;
        updateLiveRecButtons();
        if (data.status === "stopped") {
          try { es.close(); } catch {}
          state.liveRecording.es = null;
        }
      });
    }

    renderLiveRecList();
    updateLiveRecButtons();
    // 다른 입력값 변경으로 패널이 재렌더돼도 진행 중이던 녹화의 SSE 연결은 새로 만들지
    // 않고 이어서 쓴다.
    if (state.liveRecording.id && !state.liveRecording.es && state.liveRecording.status !== "stopped" && state.liveRecording.status !== "idle") {
      connectLiveRecStream(state.liveRecording.id);
    }

    if (liveRecUrlInput) {
      liveRecUrlInput.addEventListener("input", () => { state.liveRecording.startUrl = liveRecUrlInput.value; });
    }

    if (liveRecStartBtn) {
      liveRecStartBtn.addEventListener("click", async () => {
        liveRecStartBtn.disabled = true;
        state.liveRecording.status = "starting";
        if (liveRecStatus) liveRecStatus.textContent = "브라우저 시작 중…";
        try {
          const res = await fetch("/api/recording/start", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: (liveRecUrlInput && liveRecUrlInput.value.trim()) || "about:blank" }),
          });
          const data = await res.json();
          if (!res.ok || data.error) {
            state.liveRecording.status = "idle";
            if (liveRecStatus) liveRecStatus.textContent = data.error || "시작 실패";
            updateLiveRecButtons();
            return;
          }
          state.liveRecording.id = data.id;
          state.liveRecording.entries = [];
          connectLiveRecStream(data.id);
        } catch (e) {
          state.liveRecording.status = "idle";
          if (liveRecStatus) liveRecStatus.textContent = "시작 실패: " + (e.message || e);
          updateLiveRecButtons();
        }
      });
    }

    if (liveRecStopBtn) {
      liveRecStopBtn.addEventListener("click", async () => {
        if (!state.liveRecording.id) return;
        liveRecStopBtn.disabled = true;
        try {
          await fetch(`/api/recording/${state.liveRecording.id}/stop`, { method: "POST" });
        } catch {}
      });
    }
  }

  function renderWizard() {
    const navEl = document.getElementById("w3-step-nav");
    const bodyEl = document.getElementById("w3-step-body");
    if (!navEl || !bodyEl) return;
    navEl.innerHTML = "";
    bodyEl.innerHTML = "";

    WIZARD_STEPS.forEach(function(step, i) {
      // ── Stepper item ──
      const item = document.createElement("div");
      item.className = "w3-stepper-item";
      item.dataset.step = String(i);
      item.innerHTML = `<span class="w3-step-num mono">${String(i + 1).padStart(2, "0")}</span><div class="w3-step-info"><div class="w3-step-title">${escapeHtml(step.title)}</div><div class="w3-step-sub"></div></div>`;
      item.addEventListener("click", (function(idx) { return function() { if (idx <= state.wizardMaxReached) showWizardStep(idx); }; })(i));
      navEl.appendChild(item);

      // ── Step panel ──
      const panel = document.createElement("div");
      panel.className = "w3-step-panel";
      panel.dataset.step = String(i);

      if (i === 0) {
        // Step 01: Server URL + model selection + traffic type
        const recordedConfigPath = state.config["config"] || "";
        const recordedConfigName = recordedConfigPath.split(/[\\/]/).pop();
        // 레코딩된 설정이 적용된 동안은 아래 입력란들이 state.config가 아니라 appliedDisplay
        // 스냅샷을 보여준다("이 설정 사용하기" 클릭 시 저장됨) - 실행에는 --config 파일이
        // 쓰이지만, 뭐가 감지됐는지는 눈에 보여야 하므로 표시값과 disabled 처리로 구분한다.
        const disp = recordedConfigPath ? state.recording.appliedDisplay : null;
        // A2A 에이전트 탭에서 "이 설정 사용하기"를 누르면 url/custom-endpoint/endpoint-type을
        // 레코딩처럼 별도 파일로 우회하지 않고 state.config에 바로 써넣는다 - 그래서 레코딩과
        // 달리 "표시용 스냅샷"이 따로 필요 없고, 이 마커 키 하나만 보면 활성 여부를 알 수 있다.
        const a2aRealTarget = state.config["_a2a-real-target-url"] || "";
        // 레코딩(--config)과 A2A(프록시)는 둘 다 결국 url/custom-endpoint를 정하는 서로
        // 배타적인 방법이다 - "직접 입력" 탭 필드가 같은 config 키를 그대로 공유하므로,
        // 이 중 하나라도 활성화된 동안은 반드시 그 탭을 잠가야 타이핑 한 번으로 조용히
        // 덮어써지는 걸 막을 수 있다(레코딩만 잠그던 recDisabled를 두 상태 모두로 넓힘).
        const manualLockedBy = recordedConfigPath ? "record" : (a2aRealTarget ? "a2a" : null);
        const urlVal = escapeHtml(manualLockedBy === "a2a" ? effectiveDisplayUrl(state.config, null) : (disp ? disp.url : (state.config["url"] || "")));
        const modelVal = escapeHtml(disp ? disp.model : (state.config["model-names"] || ""));
        const apiKeyVal = escapeHtml(disp ? disp.apiKey : (state.config["api-key"] || ""));
        const customHeadersVal = escapeHtml(disp ? disp.headers : (state.config["header"] || ""));
        const customEndpointVal = escapeHtml(manualLockedBy === "a2a" ? (state.config["custom-endpoint"] || "") : (disp ? disp.path : (state.config["custom-endpoint"] || "")));
        const recDisabled = manualLockedBy ? "disabled" : "";
        // 탭 선택 상태 - 사용자가 아직 고르지 않았으면(uiTab === null) 이미 적용된 설정이
        // 있는 쪽을 기본으로 보여준다(A2A/레코딩 둘 다 동시에 활성화될 수는 없음).
        const connTab = state.recording.uiTab || (a2aRealTarget ? "a2a" : (recordedConfigPath || state.recording.analysis ? "record" : "manual"));
        const a2aD = state.a2a.draft;
        // GPU 텔레메트리 - 기본은 꺼짐(no-gpu-telemetry=true, applyGpuTelemetryDefault 참고).
        // 켜져 있으면 state.config["gpu-telemetry"] 값으로 로컬(pynvml/amdsmi)인지 원격
        // DCGM URL인지를 역으로 판별해 라디오/입력창 초기값을 맞춘다.
        const gpuTelEnabled = state.config["no-gpu-telemetry"] !== "true";
        const gpuTelRaw = state.config["gpu-telemetry"] || "";
        const gpuTelIsLocal = gpuTelRaw === "pynvml" || gpuTelRaw === "amdsmi";
        const gpuTelLoc = gpuTelIsLocal ? "local" : "remote";
        const gpuTelVendor = gpuTelIsLocal ? gpuTelRaw : "pynvml";
        const gpuTelRemoteUrl = escapeHtml(gpuTelIsLocal ? "" : gpuTelRaw);
        panel.innerHTML = `
        <div id="w3-recorded-config-banner" style="display:${recordedConfigPath ? "flex" : "none"};margin-bottom:16px;padding:10px 12px;border:1px solid var(--color-accent-400);background:color-mix(in srgb,var(--color-accent) 10%,transparent);align-items:center;gap:10px;font-size:12.5px">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="color:var(--color-accent-700);flex:none"><path d="M20 6 9 17l-5-5"/></svg>
          <span>레코딩 기반 설정 사용 중: <span class="mono" id="w3-recorded-config-name">${escapeHtml(recordedConfigName)}</span> — 아래 서버 주소/헤더/트래픽 종류 입력은 무시되고 이 파일(--config)이 그대로 실행에 쓰입니다.</span>
          <button type="button" class="btn btn-ghost" style="margin-left:auto;font-size:12px;flex:none" id="w3-recorded-config-clear">해제</button>
        </div>

        <div id="w3-a2a-banner" style="display:${a2aRealTarget ? "flex" : "none"};margin-bottom:16px;padding:10px 12px;border:1px solid var(--color-accent-400);background:color-mix(in srgb,var(--color-accent) 10%,transparent);align-items:center;gap:10px;font-size:12.5px">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="color:var(--color-accent-700);flex:none"><path d="M20 6 9 17l-5-5"/></svg>
          <span>A2A 에이전트 프록시 사용 중: <span class="mono" style="word-break:break-all">${escapeHtml(a2aRealTarget.replace(/^https?:\/\//, ""))}</span> — 아래 직접 입력 탭의 서버 주소/헤더는 무시되고 이 프록시가 그대로 실행에 쓰입니다.</span>
          <button type="button" class="btn btn-ghost" style="margin-left:auto;font-size:12px;flex:none" id="w3-a2a-clear">해제</button>
        </div>

        <!-- 1. 서버 연결 설정 -->
        <div class="w3-substep">
          <div class="w3-substep-head"><span class="w3-substep-num">1</span><span>서버 연결 설정</span></div>

          <div class="w3-conn-tabs" style="display:flex;gap:6px;margin:10px 0 12px">
            <button type="button" class="w3-conn-tab ${connTab === "manual" ? "active" : ""}" data-conn-tab="manual">직접 입력</button>
            <button type="button" class="w3-conn-tab ${connTab === "record" ? "active" : ""}" data-conn-tab="record">레코딩으로 자동 설정 <span style="opacity:.6">(사내 API 등)</span></button>
            <button type="button" class="w3-conn-tab ${connTab === "a2a" ? "active" : ""}" data-conn-tab="a2a">A2A 에이전트 <span style="opacity:.6">(비동기 폴링형)</span></button>
          </div>

          <!-- 3a. 직접 입력 -->
          <div id="w3-conn-tab-manual" style="display:${connTab === "manual" ? "flex" : "none"};flex-direction:column;gap:10px">
            <div style="display:flex;gap:10px;align-items:flex-end">
              <div class="field" style="flex:1">
                <label>서버 주소</label>
                <input class="input mono" id="opt-url" placeholder="http://localhost:8000" value="${urlVal}" ${recDisabled} />
              </div>
              <!-- "연결 확인"은 이 input이 disabled여도 버튼 자체는 클릭 가능하고, 핸들러가
                   urlInput.value를 그대로 읽어 state.config["url"]에 덮어쓴다 - 잠긴 동안
                   보이는 값은 실제 URL이 아니라 표시용 문구(예: "A2A 프록시 경유 → ...")라서,
                   버튼만 안 잠그면 그 문구가 그대로 --url로 나가 aiperf pydantic 검증이
                   깨지는 실제 버그가 있었다(공백 포함 문자열이라 즉시 실패). 필드와 같이 잠근다. -->
              <button type="button" class="btn btn-secondary" id="w3-test-connection" ${recDisabled}>연결 확인</button>
            </div>
            <!-- 홈 화면에서 등록해둔 엔드포인트를 여기서 바로 골라 채울 수 있게 한다(요청
                 반영) - 예전엔 홈 화면으로 나가서 그 항목을 클릭해야만 마법사가 새로
                 열리면서 채워졌는데, 이미 마법사 1단계에 있을 땐 그게 오히려 번거로웠다.
                 잠긴 동안은 이 선택도 같은 이유로 막는다(선택 시 disabled input에 값을
                 강제로 써넣고 input 이벤트를 dispatch하므로 위와 동일한 위험이 있음). -->
            <div class="field" id="w3-saved-ep-manual-box" style="display:none">
              <label style="font-size:12px;font-weight:400;opacity:.75">또는 저장된 엔드포인트에서 선택</label>
              <select class="input" id="w3-saved-ep-manual" style="font-size:12.5px" ${recDisabled}><option value="">— 선택 —</option></select>
            </div>
            <div id="w3-url-error" class="w3-field-error" style="display:none;color:var(--color-bad);font-size:12px"></div>
            <div id="w3-connection-status" class="w3-conn-status" style="display:none"></div>

            <details id="w3-auth-details" ${state.config['api-key'] || state.config['header'] || state.config['custom-endpoint'] || manualLockedBy ? 'open' : ''}>
              <summary style="font-size:12px;color:color-mix(in srgb,var(--color-text) 55%,transparent);cursor:pointer;list-style:none;display:flex;align-items:center;gap:5px;user-select:none">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>
                인증 / 커스텀 헤더 / SSL <span id="w3-auth-badge" style="font-size:10px;background:color-mix(in srgb,var(--color-accent) 12%,transparent);color:var(--color-accent-700);padding:1px 6px;border:1px solid var(--color-accent-400);${state.config['api-key'] || state.config['header'] || manualLockedBy ? '' : 'display:none'}">설정됨</span>
              </summary>
              <div style="margin-top:10px;display:flex;flex-direction:column;gap:10px;padding:12px;border:1px solid var(--color-divider);background:color-mix(in srgb,var(--color-text) 3%,transparent)">
                <div class="field">
                  <label style="font-size:12px">API Key <span style="font-weight:400;opacity:.6">→ Authorization: Bearer …</span></label>
                  <input class="input mono" id="w3-api-key" placeholder="sk-…" value="${apiKeyVal}" style="font-size:12.5px" ${recDisabled} />
                </div>
                <div class="field">
                  <label style="font-size:12px">커스텀 헤더 <span style="font-weight:400;opacity:.6">Key:Value 형식, 여러 개는 줄바꿈</span></label>
                  <textarea class="input mono" id="w3-custom-headers" rows="2" placeholder="x-aiperf-bench-key:abc123&#10;X-Another-Header:value" style="font-size:12px;resize:vertical" ${recDisabled}>${customHeadersVal}</textarea>
                </div>
                <div class="field">
                  <label style="font-size:12px">커스텀 엔드포인트 경로 <span style="font-weight:400;opacity:.6">기본 경로와 다를 때만 입력 (예: /api/agent/chat)</span></label>
                  <input class="input mono" id="w3-custom-endpoint" placeholder="/api/agent/chat" value="${customEndpointVal}" style="font-size:12.5px" ${recDisabled} />
                </div>
                ${manualLockedBy === "record" ? `<p style="margin:0;font-size:11.5px;opacity:.65;line-height:1.5">레코딩 분석에서 감지된 값입니다 - 실제 실행에는 이 값들이 아니라 위에서 만든 설정 파일(--config)이 그대로 쓰입니다. 직접 수정하려면 배너의 "해제"를 누른 뒤 입력하세요.</p>` : ""}
                ${manualLockedBy === "a2a" ? `<p style="margin:0;font-size:11.5px;opacity:.65;line-height:1.5">A2A 에이전트 탭에서 만든 프록시 주소입니다 - 실제 실행에는 이 값이 아니라 위 A2A 탭에서 설정한 내용이 그대로 쓰입니다. 직접 수정하려면 배너의 "해제"를 누르거나 A2A 탭에서 고치세요.</p>` : ""}
                <label style="display:flex;align-items:flex-start;gap:6px;font-size:12px;cursor:pointer">
                  <input type="checkbox" id="w3-ssl-insecure" style="margin-top:2px" ${state.config["_ssl_insecure"] ? "checked" : ""} />
                  <span>SSL 인증서 검증 건너뛰기 <span style="font-weight:400;opacity:.65">(기본 체크됨) — 사내망 자체서명/사내 CA 인증서를 쓰는 서버는 대부분 필요합니다. 신뢰할 수 있는 사내망에서만 사용하세요.</span></span>
                </label>
              </div>
            </details>
          </div>

          <!-- 3b. 레코딩으로 자동 설정 -->
          <div id="w3-conn-tab-record" style="display:${connTab === "record" ? "flex" : "none"};flex-direction:column;gap:12px">
            <p style="margin:0;font-size:12px;line-height:1.5;opacity:.8">
              대상 API가 OpenAI chat/completions 형식이 아니라면(사내 API 등) 이 방법을 쓰세요.
              아래 <b>①번 → ②번 → ③번</b> 순서대로 진행하면 됩니다.
            </p>

            <div style="display:flex;flex-direction:column;gap:8px;padding:12px;border:1px solid var(--color-divider);background:color-mix(in srgb,var(--color-text) 3%,transparent)">
              <div style="font-size:12px;font-weight:600">① 접속할 페이지 주소를 입력하고 녹화 시작</div>
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <input class="input mono" id="w3-live-rec-url" placeholder="https://example.com/login" style="flex:1;min-width:220px;font-size:12px" value="${escapeHtml(state.liveRecording.startUrl)}">
                <button type="button" class="btn btn-primary" id="w3-live-rec-start" ${state.liveRecording.status === "recording" || state.liveRecording.status === "starting" ? "disabled" : ""}>녹화 시작</button>
                <button type="button" class="btn btn-ghost" id="w3-live-rec-stop" ${state.liveRecording.status === "recording" || state.liveRecording.status === "starting" ? "" : "disabled"}>녹화 종료</button>
              </div>
              <!-- 직접 입력 탭과 동일하게, 홈 화면에 저장해둔 엔드포인트를 여기서도 바로
                   골라 채울 수 있게 한다(요청 반영). -->
              <div id="w3-saved-ep-record-box" style="display:none;align-items:center;gap:6px">
                <label style="font-size:11.5px;opacity:.7;flex:none">저장된 엔드포인트</label>
                <select class="input" id="w3-saved-ep-record" style="font-size:12px;max-width:260px"><option value="">— 선택 —</option></select>
              </div>
              <div style="font-size:12px;color:var(--color-accent-700);font-weight:600">${
                state.liveRecording.status === "recording" ? "● 녹화 중… 새로 뜬 크롬 창에서 평소처럼 로그인·채팅하세요"
                : state.liveRecording.status === "starting" ? "브라우저 시작 중…"
                : state.liveRecording.status === "stopped" ? "종료됨 - 아래 ②에서 방금 보낸 채팅 요청을 클릭하세요"
                : ""
              }</div>

              <div style="font-size:12px;font-weight:600;margin-top:4px">② 캡처된 요청 중 실제 채팅 요청을 클릭</div>
              <div id="w3-live-rec-list" style="display:flex;flex-direction:column;gap:2px;max-height:220px;overflow:auto;font-size:11.5px;border:1px solid var(--color-divider);background:var(--color-surface)">
                ${(function() {
                  const visible = state.liveRecording.entries
                    .filter((e) => !LIVE_REC_NOISY_TYPES.has(e.resourceType))
                    .slice()
                    .sort((a, b) => liveRecPriority(a) - liveRecPriority(b));
                  const bestId = liveRecBestGuessId(visible);
                  return visible.map((e) => {
                    const isSse = e.mimeType && e.mimeType.includes("event-stream");
                    const methodTagClass = e.method === "GET" ? "tag-neutral" : "tag-accent";
                    const isBest = e.requestId === bestId;
                    return `
                  <button type="button" class="w3-live-rec-item${isBest ? " w3-live-rec-best" : ""}" data-request-id="${escapeHtml(e.requestId)}" style="text-align:left;background:none;border:none;border-bottom:1px solid var(--color-divider);padding:6px 8px;cursor:${e.hasBody ? "pointer" : "default"};opacity:${e.hasBody ? "1" : ".4"};display:flex;gap:8px;align-items:center;font-family:ui-monospace,'SFMono-Regular',Consolas,monospace;width:100%" ${e.hasBody ? "" : "disabled"}>
                    <span class="tag ${methodTagClass}" style="font-size:9px;flex:none">${escapeHtml(e.method || "")}</span>
                    ${isSse ? `<span class="tag tag-ok" style="font-size:9px;flex:none">SSE</span>` : ""}
                    <span style="flex:none;opacity:.7">${e.status || ""}</span>
                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">${escapeHtml(e.url || "")}</span>
                    ${isBest ? `<span style="flex:none;font-size:10.5px;font-weight:600;color:var(--color-accent-700)">★ 대상 추정</span>` : ""}
                  </button>
                `;
                  }).join("") || `<div style="padding:8px;font-size:11.5px;opacity:.5">아직 잡힌 요청이 없습니다.</div>`;
                })()}
              </div>

              <details id="w3-live-rec-manual-details" ${state.recording.curl || state.recording.sse ? "open" : ""} style="margin-top:4px">
                <summary style="font-size:11.5px;color:color-mix(in srgb,var(--color-text) 50%,transparent);cursor:pointer;list-style:none;user-select:none">개발자도구로 직접 복사/붙여넣기 (크롬 녹화를 쓸 수 없을 때만)</summary>
                <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px">
                  <p style="margin:0;font-size:11.5px;line-height:1.5;opacity:.75">
                    브라우저 개발자도구 Network 탭에서 요청을 우클릭 → Copy → <b>Copy as cURL</b>로 복사하고,
                    응답의 EventStream/Response 탭에 보이는 SSE 원문을 그대로 붙여넣으세요.
                  </p>
                  <div class="field">
                    <label style="font-size:12px">cURL 명령어</label>
                    <textarea class="input mono" id="w3-rec-curl" rows="4" placeholder="curl 'https://...' -H '...' --data-raw '{...}'" style="font-size:11.5px;resize:vertical">${escapeHtml(state.recording.curl)}</textarea>
                  </div>
                  <div class="field">
                    <label style="font-size:12px">SSE 응답 샘플</label>
                    <textarea class="input mono" id="w3-rec-sse" rows="6" placeholder="event: start&#10;data: {...}&#10;&#10;event: partial&#10;data: {...}" style="font-size:11.5px;resize:vertical">${escapeHtml(state.recording.sse)}</textarea>
                  </div>
                </div>
              </details>

              <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
                <button type="button" class="btn btn-secondary" id="w3-rec-analyze">③ 분석</button>
                <span id="w3-rec-analyze-status" style="font-size:12px;opacity:.7"></span>
              </div>
            </div>

            <div id="w3-rec-result" style="display:${state.recording.analysis ? "flex" : "none"};flex-direction:column;gap:12px;padding:12px;border:1px solid var(--color-divider);background:color-mix(in srgb,var(--color-text) 3%,transparent)">
              <div style="display:flex;flex-direction:column;gap:8px">
                <div>
                  <label style="font-size:12px;font-weight:600">서버 주소 <span style="font-weight:400;opacity:.6">→ url</span></label>
                  <div class="mono" id="w3-rec-url-line" style="font-size:12px;margin-top:3px;word-break:break-all"></div>
                </div>
                <div>
                  <label style="font-size:12px;font-weight:600">커스텀 엔드포인트 경로 <span style="font-weight:400;opacity:.6">→ custom-endpoint</span></label>
                  <div class="mono" id="w3-rec-path-line" style="font-size:12px;margin-top:3px;word-break:break-all"></div>
                </div>
                <div id="w3-rec-apikey-row" style="display:none">
                  <label style="font-size:12px;font-weight:600">API 키 <span style="font-weight:400;opacity:.6">→ api-key (Authorization 헤더에서 자동 추출)</span></label>
                  <div class="mono" id="w3-rec-apikey-line" style="font-size:12px;margin-top:3px;word-break:break-all"></div>
                </div>
                <div>
                  <label style="font-size:12px;font-weight:600">커스텀 헤더 <span style="font-weight:400;opacity:.6">→ header</span></label>
                  <div id="w3-rec-headers-table" style="margin-top:3px;display:flex;flex-direction:column;gap:2px"></div>
                </div>
              </div>
              <div class="field">
                <label style="font-size:12px;font-weight:600">요청 본문 템플릿 <span style="font-weight:400;opacity:.6">(가장 긴 문자열 값을 {{text}}로 자동 치환 - 직접 수정 가능)</span></label>
                <textarea class="input mono" id="w3-rec-body-template" rows="3" style="font-size:11.5px;resize:vertical">${escapeHtml(state.recording.bodyTemplateText)}</textarea>
              </div>
              <div>
                <label style="font-size:12px;font-weight:600">스트리밍 응답에서 실제 답변 텍스트가 담긴 필드 <span style="font-weight:400;opacity:.6">(추정 결과 - 틀렸으면 다른 후보를 선택하세요)</span></label>
                <div id="w3-rec-candidates" style="margin-top:6px;display:flex;flex-direction:column;gap:6px"></div>
              </div>
              <div id="w3-rec-cumulative-warning" style="display:none;padding:10px;border:1px solid var(--color-warn);background:var(--color-warn-bg);color:var(--color-warn);font-size:12px;line-height:1.6">
                ⚠ 선택한 필드는 <b>누적형</b>입니다 - 매 이벤트마다 처음부터 지금까지의 전체 답변을 다시
                보내는 방식입니다. aiperf는 각 조각을 "새로 온 내용"으로 알고 이어붙이기 때문에, 실제보다
                출력 토큰 수(OSL)와 처리량(토큰/초)이 훨씬 크게 나옵니다. TTFT·지연시간은 조각이 도착한
                "시점"만 보므로 이 문제와 무관하게 정확합니다.
              </div>
              <p style="margin:0;font-size:11.5px;opacity:.6;line-height:1.5">
                아래 "② 대상 모델"은 몰라도 괜찮습니다 — 사내 에이전트 뒤에서 실제로 어떤 모델을
                쓰는지 모를 수 있으니까요. 비워두면 임시 이름으로 실행되고, 입출력 토큰 수 같은
                지표는 실제 모델의 토크나이저가 아닌 범용 토크나이저로 근사치를 계산합니다
                (TTFT·지연시간에는 영향 없음).
              </p>
              <div style="display:flex;gap:8px;align-items:center">
                <button type="button" class="btn btn-primary" id="w3-rec-use">④ 이 설정 사용하기</button>
                <span id="w3-rec-use-status" style="font-size:12px;opacity:.7"></span>
              </div>
            </div>
          </div>

          <!-- 3c. A2A 에이전트 -->
          <div id="w3-conn-tab-a2a" style="display:${connTab === "a2a" ? "flex" : "none"};flex-direction:column;gap:12px">
            <p style="margin:0;font-size:12px;line-height:1.5;opacity:.8">
              SendMessage로 작업을 제출하면 답변 대신 작업 id만 오고, GetTask를 완료될 때까지 반복
              폴링해야 실제 답변이 나오는 A2A(Agent-to-Agent) 비동기 프로토콜을 부하 테스트할 때
              씁니다. 여기서 값을 채우면 그 폴링 과정을 대신 처리해주는 로컬 프록시가 만들어지고,
              위 "직접 입력" 탭의 서버 주소는 이 프록시 주소로 자동 채워집니다.
            </p>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <div class="field">
                <label style="font-size:12px">A2A 엔드포인트 URL</label>
                <input class="input mono" id="w3-a2a-url" placeholder="http://127.0.0.1:8007/agents/ceo-avatar/a2a" value="${escapeHtml(a2aD.url)}" />
              </div>
              <div class="field">
                <label style="font-size:12px">레이블 <span style="font-weight:400;opacity:.6">(선택, 로그 구분용)</span></label>
                <input class="input" id="w3-a2a-label" placeholder="예: ceo-avatar" value="${escapeHtml(a2aD.label)}" />
              </div>
              <div class="field">
                <label style="font-size:12px">API 키 <span style="font-weight:400;opacity:.6">(X-API-Key 헤더)</span></label>
                <input class="input mono" id="w3-a2a-apikey" placeholder="a2a_..." value="${escapeHtml(a2aD.apiKey)}" />
              </div>
              <div class="field">
                <label style="font-size:12px">Agent Card URL <span style="font-weight:400;opacity:.6">(참고용, 선택)</span></label>
                <input class="input mono" id="w3-a2a-cardurl" placeholder="https://.../.well-known/agent-card.json" value="${escapeHtml(a2aD.agentCardUrl)}" />
              </div>
            </div>
            <!-- 직접 입력/레코딩 탭과 동일하게, 홈 화면에 저장해둔 엔드포인트를 여기서도
                 바로 골라 채울 수 있게 한다 - A2A 탭을 처음 추가할 때 이 부분을 빠뜨려서
                 사용자가 지적함(다른 두 탭엔 이미 있었는데 A2A만 없었음). -->
            <div class="field" id="w3-saved-ep-a2a-box" style="display:none">
              <label style="font-size:12px;font-weight:400;opacity:.75">또는 저장된 엔드포인트에서 선택</label>
              <select class="input" id="w3-saved-ep-a2a" style="font-size:12.5px"><option value="">— 선택 —</option></select>
            </div>

            <details class="all-options-block" ${a2aD.method !== "SendMessage" || a2aD.taskIdPath !== "result.task.id" || a2aD.statusPath !== "result.status.state" || a2aD.answerPath !== "result.status.message.parts[0].text" ? "open" : ""}>
              <summary>필드 경로 / 폴링 설정 (기본값이 안 맞으면 조정)</summary>
              <div class="all-options-body">
                <p class="hint" style="margin:0">기본값은 LoadRunner로 실제 검증된 사내 A2A 에이전트 스크립트 기준입니다(SendMessage 응답은 <code class="mono">result.task...</code>, GetTask 폴링 응답은 <code class="mono">result...</code>로 "task" 한 겹이 빠짐). 대상 에이전트의 실제 모양이 다르면 여기서 점(.)과 대괄호로 중첩 값을 가리켜 맞추세요 - 아래 "테스트 메시지 보내기"로 바로 확인할 수 있습니다.</p>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                  <div class="field">
                    <label style="font-size:12px">SendMessage method 이름</label>
                    <input class="input mono" id="w3-a2a-method" value="${escapeHtml(a2aD.method)}" />
                  </div>
                  <div class="field">
                    <label style="font-size:12px">GetTask method 이름</label>
                    <input class="input mono" id="w3-a2a-gettask-method" value="${escapeHtml(a2aD.getTaskMethod)}" />
                  </div>
                  <div class="field">
                    <label style="font-size:12px">message.role 값</label>
                    <input class="input mono" id="w3-a2a-message-role" value="${escapeHtml(a2aD.messageRole)}" />
                  </div>
                  <div class="field">
                    <label style="font-size:12px">SendMessage 응답 → 작업 id 경로</label>
                    <input class="input mono" id="w3-a2a-taskid-path" value="${escapeHtml(a2aD.taskIdPath)}" />
                  </div>
                  <div class="field">
                    <label style="font-size:12px">GetTask 응답 → 상태 경로</label>
                    <input class="input mono" id="w3-a2a-status-path" value="${escapeHtml(a2aD.statusPath)}" />
                  </div>
                  <div class="field">
                    <label style="font-size:12px">완료로 볼 상태값들 (쉼표 구분)</label>
                    <input class="input mono" id="w3-a2a-done-values" value="${escapeHtml(a2aD.doneStatusValues)}" />
                  </div>
                  <div class="field">
                    <label style="font-size:12px">실패로 볼 상태값들 (쉼표 구분)</label>
                    <input class="input mono" id="w3-a2a-failed-values" value="${escapeHtml(a2aD.failedStatusValues)}" />
                  </div>
                  <div class="field">
                    <label style="font-size:12px">GetTask 응답 → 최종 답변 텍스트 경로</label>
                    <input class="input mono" id="w3-a2a-answer-path" value="${escapeHtml(a2aD.answerPath)}" />
                  </div>
                  <div class="field">
                    <label style="font-size:12px">폴링 간격(ms) / 타임아웃(ms)</label>
                    <div style="display:flex;gap:8px">
                      <input class="input mono" id="w3-a2a-poll-interval" type="number" value="${escapeHtml(String(a2aD.pollIntervalMs))}" style="flex:1" />
                      <input class="input mono" id="w3-a2a-timeout" type="number" value="${escapeHtml(String(a2aD.timeoutMs))}" style="flex:1" />
                    </div>
                  </div>
                  <div class="field">
                    <label style="font-size:12px">전송 실패시 재시도 간격(ms) / 최대 재시도 횟수</label>
                    <div style="display:flex;gap:8px">
                      <input class="input mono" id="w3-a2a-retry-interval" type="number" value="${escapeHtml(String(a2aD.retryIntervalMs))}" style="flex:1" />
                      <input class="input mono" id="w3-a2a-max-retries" type="number" value="${escapeHtml(String(a2aD.maxRetries))}" style="flex:1" />
                    </div>
                  </div>
                </div>
              </div>
            </details>

            <details class="all-options-block" ${a2aD.requestScript ? "open" : ""}>
              <summary>요청 스크립트 (선택 - 바디에 필드 추가·파일 첨부 등 직접 구성)</summary>
              <div class="all-options-body">
                <p class="hint" style="margin:0">
                  비워두면 기본 SendMessage 바디(<code class="mono">{message:{role, parts:[{kind:'text', text}]}}</code>, 위 message.role 설정 사용)를 그대로 씁니다.
                  채우면 <code class="mono">(text, ctx) =&gt; ({...})</code> 형태의 함수 표현식 하나만 작성하세요 - 반환한 객체가 SendMessage의 params로 그대로 나가고, 이때는 위 message.role 설정이 무시됩니다.
                  <code class="mono">ctx.requestBody</code>는 aiperf가 이 프록시로 보낸 요청 본문 전체(<code class="mono">--extra-inputs</code> 등으로 덧붙은 커스텀 필드 포함)이고,
                  파일을 첨부하려면 <b>async 화살표 함수</b>로 작성해서 <code class="mono">await ctx.readFileBase64("경로")</code>로 base64 문자열을 얻어 <code class="mono">parts</code> 배열에 넣으세요. 실행마다 최대 5초의 제한시간이 있습니다.
                </p>
                <textarea class="input mono" id="w3-a2a-request-script" rows="8" spellcheck="false" style="font-size:11.5px" placeholder="async (text, ctx) => ({&#10;  message: { role: 'user', parts: [{ kind: 'text', text }] }&#10;})">${escapeHtml(a2aD.requestScript)}</textarea>
              </div>
            </details>

            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <button type="button" class="btn btn-secondary" id="w3-a2a-test">테스트 메시지 보내기</button>
              <button type="button" class="btn btn-secondary" id="w3-a2a-card">에이전트 카드 확인</button>
              <button type="button" class="btn btn-primary" id="w3-a2a-apply" style="margin-left:auto">이 설정 사용하기</button>
              <span id="w3-a2a-apply-status" style="font-size:12px;opacity:.7"></span>
            </div>
            <div class="log-view" id="w3-a2a-log" style="display:none;max-height:260px;font-size:11px;white-space:pre-wrap"></div>
          </div>
        </div>

        <!-- 2. 대상 모델 -->
        <div class="w3-substep">
          <div class="w3-substep-head"><span class="w3-substep-num">2</span><span>대상 모델</span></div>
          <div class="field" style="margin-top:8px">
            <input class="input mono" id="w3-manual-model-input" list="model-names-datalist" placeholder="모델명 선택 또는 입력 (예: llama-3.1-8b, gpt-4o)" style="font-size:13px" value="${modelVal}" />
          </div>
          <div id="w3-model-error" class="w3-field-error" style="display:none;color:var(--color-bad);font-size:12px"></div>
          <p id="w3-model-hint" style="margin:4px 0 0;font-size:11.5px;opacity:.65;line-height:1.5">${modelHintFor(connTab)}</p>

          <!-- 감지된 모델 칩 (연결 확인 성공 시 노출) -->
          <div id="w3-detected-models-box" style="display:none;flex-direction:column;gap:5px;margin-top:8px">
            <span style="font-size:11.5px;color:var(--color-accent-700);font-weight:600">서버 감지 모델:</span>
            <div id="w3-detected-chips" class="w3-chips-wrap"></div>
          </div>

          <!-- 자주 쓰는 추천 모델 칩 -->
          <div id="w3-popular-models-box" style="display:flex;flex-direction:column;gap:5px;margin-top:8px">
            <span style="font-size:11.5px;opacity:.65">자주 쓰는 모델:</span>
            <div class="w3-chips-wrap" id="w3-popular-chips">
              <button type="button" class="w3-model-chip" data-model="llama-3.1-8b">llama-3.1-8b</button>
              <button type="button" class="w3-model-chip" data-model="llama-3.1-70b">llama-3.1-70b</button>
              <button type="button" class="w3-model-chip" data-model="gpt-4o">gpt-4o</button>
              <button type="button" class="w3-model-chip" data-model="gpt-4o-mini">gpt-4o-mini</button>
              <button type="button" class="w3-model-chip" data-model="qwen-2.5-7b">qwen-2.5-7b</button>
              <button type="button" class="w3-model-chip" data-model="mistral-7b">mistral-7b</button>
            </div>
          </div>
        </div>

        <!-- 3. 트래픽 종류 -->
        <div class="w3-substep">
          <div class="w3-substep-head"><span class="w3-substep-num">3</span><span>트래픽 종류</span></div>
          <div class="w3-traffic-cards" style="margin-top:8px">
            <div class="w3-traffic-card ${!state.config['endpoint-type'] || state.config['endpoint-type'] === 'chat' ? 'active' : ''}" data-ep="chat">
              <span style="font-size:14px;font-weight:700">채팅</span>
              <span style="font-size:12px;opacity:.72">메시지 입력 → 스트리밍 응답. TTFT 측정 가능.</span>
              <span class="mono" style="font-size:11px;color:var(--color-accent-700)">chat</span>
            </div>
            <div class="w3-traffic-card ${state.config['endpoint-type'] === 'completions' ? 'active' : ''}" data-ep="completions">
              <span style="font-size:14px">단순 완성</span>
              <span style="font-size:12px;opacity:.72">프롬프트 문자열 입력 → 텍스트 출력.</span>
              <span class="mono" style="font-size:11px;opacity:.6">completions</span>
            </div>
            <div class="w3-traffic-card" data-ep="embeddings" style="opacity:.4;pointer-events:none">
              <span style="font-size:14px">임베딩</span>
              <span style="font-size:12px;opacity:.72">선택한 모델이 제공하지 않음.</span>
              <span class="mono" style="font-size:11px">embeddings</span>
            </div>
          </div>
        </div>

        <!-- 4. GPU 모니터링 (선택) -->
        <div class="w3-substep">
          <div class="w3-substep-head"><span class="w3-substep-num">4</span><span>GPU 모니터링 (선택)</span></div>
          <p class="setting-desc" style="margin:6px 0 10px">테스트 도중 GPU 사용률·메모리를 같이 기록합니다. 기본은 꺼짐 — DCGM Exporter가 없는 환경에서 매번 "연결 안 됨" 경고만 뜨는 걸 막기 위해서입니다.</p>
          <label class="auto-folder-toggle">
            <input type="checkbox" id="w3-gpu-tel-enable" ${gpuTelEnabled ? "checked" : ""} />
            GPU 텔레메트리 사용
          </label>
          <div id="w3-gpu-tel-opts" style="display:${gpuTelEnabled ? "flex" : "none"};flex-direction:column;gap:10px;margin-top:10px">
            <div class="seg" style="align-self:flex-start">
              <label class="seg-opt"><input type="radio" name="w3-gpu-loc" value="local" ${gpuTelLoc === "local" ? "checked" : ""} />로컬 GPU (이 PC)</label>
              <label class="seg-opt"><input type="radio" name="w3-gpu-loc" value="remote" ${gpuTelLoc === "remote" ? "checked" : ""} />원격 GPU (대상 서버)</label>
            </div>

            <div id="w3-gpu-local-box" style="display:${gpuTelLoc === "local" ? "flex" : "none"};flex-direction:column;gap:6px">
              <label style="font-size:12px;font-weight:600">GPU 종류</label>
              <select class="input" id="w3-gpu-vendor" style="width:220px">
                <option value="pynvml" ${gpuTelVendor === "pynvml" ? "selected" : ""}>NVIDIA (pynvml)</option>
                <option value="amdsmi" ${gpuTelVendor === "amdsmi" ? "selected" : ""}>AMD (amdsmi)</option>
              </select>
              <p class="setting-desc" style="margin:2px 0 0">이 PC에 GPU가 있고, 이 PC에서 직접 모델을 서빙 중일 때만 의미가 있습니다. 대상 서버가 다른 컴퓨터라면 "원격 GPU"를 고르세요.</p>
            </div>

            <div id="w3-gpu-remote-box" style="display:${gpuTelLoc === "remote" ? "flex" : "none"};flex-direction:column;gap:6px">
              <label style="font-size:12px;font-weight:600">DCGM Exporter 주소</label>
              <input class="input mono" id="w3-gpu-remote-url" placeholder="http://192.168.0.10:9400/metrics" value="${gpuTelRemoteUrl}" style="font-size:12.5px" />
              <details class="all-options-block">
                <summary>원격 서버에 뭘 준비해야 하나요?</summary>
                <div class="all-options-body">
                  <ol style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:6px;font-size:12.5px;line-height:1.6">
                    <li>대상 GPU 서버(부하를 받을 그 서버)에 <b>NVIDIA DCGM Exporter</b>를 설치·실행합니다. 가장 간단한 방법은 도커: <code>docker run -d --gpus all --restart unless-stopped -p 9400:9400 nvcr.io/nvidia/k8s/dcgm-exporter:&lt;최신태그&gt;</code> (정확한 최신 태그는 NVIDIA NGC 카탈로그에서 확인하세요 — 여기 값은 예시입니다).</li>
                    <li>대상 서버 방화벽에서 9400번 포트를 열어, 이 제어판이 실행되는 머신에서 접근 가능하게 합니다.</li>
                    <li>대상 서버에서 먼저 <code>curl http://localhost:9400/metrics</code>로 응답이 오는지 확인합니다.</li>
                    <li>확인됐으면 위 입력창에 <code>http://&lt;대상서버 IP&gt;:9400/metrics</code> 형식으로 입력합니다.</li>
                  </ol>
                  <p class="setting-desc" style="margin:8px 0 0">쿠버네티스 환경이면 DCGM Exporter가 이미 데몬셋으로 떠 있는 경우가 많습니다 — 그 서비스의 접근 가능한 주소를 대신 넣으면 됩니다.</p>
                </div>
              </details>
            </div>
          </div>
        </div>`;

        setTimeout(function() {
          const urlInput = panel.querySelector("#opt-url");
          const testBtn = panel.querySelector("#w3-test-connection");
          const connStatus = panel.querySelector("#w3-connection-status");
          const manualModelInput = panel.querySelector("#w3-manual-model-input");
          const detectedBox = panel.querySelector("#w3-detected-models-box");
          const detectedChips = panel.querySelector("#w3-detected-chips");
          const apiKeyInput = panel.querySelector("#w3-api-key");
          const customHeadersInput = panel.querySelector("#w3-custom-headers");
          const customEndpointInput = panel.querySelector("#w3-custom-endpoint");
          const urlErr = panel.querySelector("#w3-url-error");
          const modelErr = panel.querySelector("#w3-model-error");

          function syncModelChipState(selectedModel) {
            panel.querySelectorAll(".w3-model-chip").forEach(function(chip) {
              chip.classList.toggle("active", chip.dataset.model === selectedModel);
            });
          }

          function setModelValue(val) {
            const trimmed = (val || "").trim();
            if (manualModelInput) manualModelInput.value = trimmed;
            if (trimmed) {
              state.config["model-names"] = trimmed;
              document.querySelectorAll("#opt-model-names").forEach(function(el) { el.value = trimmed; });
              if (modelErr) modelErr.style.display = "none";
              if (manualModelInput) manualModelInput.classList.remove("input-error");
            } else {
              delete state.config["model-names"];
            }
            syncModelChipState(trimmed);
            applyTokenizerDefault();
            recomputeRequiredFields();
            schedulePreview();
            updateCommandPreview();
          }

          // Build headers object from auth fields for probe
          function getProbeHeaders() {
            const h = {};
            const apiKey = apiKeyInput ? apiKeyInput.value.trim() : "";
            if (apiKey) h["Authorization"] = "Bearer " + apiKey;
            const raw = customHeadersInput ? customHeadersInput.value.trim() : "";
            if (raw) {
              raw.split(/\r?\n/).forEach(function(line) {
                const colon = line.indexOf(":");
                if (colon > 0) {
                  const k = line.slice(0, colon).trim();
                  const v = line.slice(colon + 1).trim();
                  if (k) h[k] = v;
                }
              });
            }
            return h;
          }

          // Wire auth fields → state
          if (apiKeyInput) {
            apiKeyInput.addEventListener("input", function() {
              state.config["api-key"] = apiKeyInput.value.trim();
              document.querySelectorAll("#opt-api-key").forEach(function(el) { el.value = apiKeyInput.value.trim(); });
              const badge = document.getElementById("w3-auth-badge");
              if (badge) badge.style.display = (apiKeyInput.value.trim() || (customHeadersInput && customHeadersInput.value.trim())) ? "" : "none";
              recomputeRequiredFields(); schedulePreview(); updateCommandPreview();
            });
          }
          if (customHeadersInput) {
            customHeadersInput.addEventListener("input", function() {
              state.config["header"] = customHeadersInput.value.trim();
              const badge = document.getElementById("w3-auth-badge");
              if (badge) badge.style.display = (customHeadersInput.value.trim() || (apiKeyInput && apiKeyInput.value.trim())) ? "" : "none";
              recomputeRequiredFields(); schedulePreview(); updateCommandPreview();
            });
          }
          if (customEndpointInput) {
            customEndpointInput.addEventListener("input", function() {
              state.config["custom-endpoint"] = customEndpointInput.value.trim();
              document.querySelectorAll("#opt-custom-endpoint").forEach(function(el) { el.value = customEndpointInput.value.trim(); });
              recomputeRequiredFields(); schedulePreview(); updateCommandPreview();
            });
          }
          const sslInsecureInput = panel.querySelector("#w3-ssl-insecure");
          if (sslInsecureInput) {
            // 스키마에 없는 control-panel 전용 키라 buildArgs는 무시하고, server.js가
            // spawn 시점에 AIPERF_HTTP_SSL_VERIFY=false 환경변수로만 변환한다 - 레코딩
            // 설정(--config) 사용 중에도(개별 플래그와 달리) 안 지워지고 계속 적용된다.
            sslInsecureInput.addEventListener("change", function() {
              if (sslInsecureInput.checked) state.config["_ssl_insecure"] = "true";
              else delete state.config["_ssl_insecure"];
              schedulePreview();
            });
          }

          // GPU 텔레메트리 - "로컬 GPU"/"원격 GPU" 선택에 따라 aiperf --gpu-telemetry 값을
          // 다르게 채운다. 꺼져 있으면 --no-gpu-telemetry만 내보내고 --gpu-telemetry는
          // 지운다(둘 다 동시에 내보내면 aiperf 쪽에서 상충될 수 있어서).
          const gpuTelEnableInput = panel.querySelector("#w3-gpu-tel-enable");
          const gpuTelOptsBox = panel.querySelector("#w3-gpu-tel-opts");
          const gpuLocalBox = panel.querySelector("#w3-gpu-local-box");
          const gpuRemoteBox = panel.querySelector("#w3-gpu-remote-box");
          const gpuVendorSelect = panel.querySelector("#w3-gpu-vendor");
          const gpuRemoteUrlInput = panel.querySelector("#w3-gpu-remote-url");

          function syncGpuTelemetryConfig() {
            if (!gpuTelEnableInput || !gpuTelEnableInput.checked) {
              state.config["no-gpu-telemetry"] = "true";
              delete state.config["gpu-telemetry"];
              document.querySelectorAll("#opt-no-gpu-telemetry").forEach(function(el) { el.value = "true"; });
              document.querySelectorAll("#opt-gpu-telemetry").forEach(function(el) { el.value = ""; });
              return;
            }
            delete state.config["no-gpu-telemetry"];
            document.querySelectorAll("#opt-no-gpu-telemetry").forEach(function(el) { el.value = ""; });
            const locChecked = panel.querySelector('input[name="w3-gpu-loc"]:checked');
            const loc = locChecked ? locChecked.value : "remote";
            const gpuVal = loc === "local"
              ? ((gpuVendorSelect && gpuVendorSelect.value) || "pynvml")
              : (gpuRemoteUrlInput ? gpuRemoteUrlInput.value.trim() : "");
            if (gpuVal) state.config["gpu-telemetry"] = gpuVal;
            else delete state.config["gpu-telemetry"];
            document.querySelectorAll("#opt-gpu-telemetry").forEach(function(el) { el.value = gpuVal; });
          }

          if (gpuTelEnableInput) {
            gpuTelEnableInput.addEventListener("change", function() {
              if (gpuTelOptsBox) gpuTelOptsBox.style.display = gpuTelEnableInput.checked ? "flex" : "none";
              syncGpuTelemetryConfig();
              schedulePreview(); updateCommandPreview();
            });
          }
          panel.querySelectorAll('input[name="w3-gpu-loc"]').forEach(function(r) {
            r.addEventListener("change", function() {
              const isLocal = r.value === "local";
              if (gpuLocalBox) gpuLocalBox.style.display = isLocal ? "flex" : "none";
              if (gpuRemoteBox) gpuRemoteBox.style.display = isLocal ? "none" : "flex";
              syncGpuTelemetryConfig();
              schedulePreview(); updateCommandPreview();
            });
          });
          if (gpuVendorSelect) {
            gpuVendorSelect.addEventListener("change", function() { syncGpuTelemetryConfig(); schedulePreview(); updateCommandPreview(); });
          }
          if (gpuRemoteUrlInput) {
            gpuRemoteUrlInput.addEventListener("input", function() { syncGpuTelemetryConfig(); schedulePreview(); updateCommandPreview(); });
          }

          // URL input handling
          if (urlInput) {
            urlInput.addEventListener("input", function() {
              const val = urlInput.value.trim();
              if (val) {
                state.config["url"] = val;
                if (urlErr) urlErr.style.display = "none";
                urlInput.classList.remove("input-error");
              } else {
                delete state.config["url"];
              }
              document.querySelectorAll("#opt-url").forEach(function(el) { if (el !== urlInput) el.value = val; });
              recomputeRequiredFields(); schedulePreview(); updateCommandPreview();
            });
          }

          // Model input handling
          if (manualModelInput) {
            manualModelInput.addEventListener("input", function() {
              setModelValue(manualModelInput.value);
            });
            manualModelInput.addEventListener("change", function() {
              setModelValue(manualModelInput.value);
            });
          }

          // Popular chips click
          panel.querySelectorAll("#w3-popular-chips .w3-model-chip").forEach(function(chip) {
            chip.addEventListener("click", function() {
              setModelValue(chip.dataset.model);
            });
          });

          // Connection Test button
          if (testBtn && connStatus) {
            testBtn.addEventListener("click", async function() {
              // 버튼 자체를 disabled로 잠가뒀지만(레코딩/A2A 활성 중), 혹시라도 다른 경로로
              // 클릭이 들어와도 urlInput.value(레코딩/A2A 활성 중엔 실제 URL이 아니라
              // "A2A 프록시 경유 → ..." 같은 표시용 문구)를 state.config["url"]에 덮어써서
              // 실행이 깨지는 일이 없도록 한 번 더 막는다.
              if (urlInput && urlInput.disabled) return;
              const url = (urlInput ? urlInput.value.trim() : "") || "http://localhost:8000";
              if (urlInput && !urlInput.value.trim()) urlInput.value = url;
              state.config["url"] = url;
              connStatus.style.display = "flex";
              connStatus.className = "w3-conn-status loading";
              connStatus.innerHTML = "<span>연결 확인 중…</span>";
              try {
                const probeHeaders = getProbeHeaders();
                const res = await fetch("/api/probe-models", {
                  method: "POST", headers: {"Content-Type": "application/json"},
                  body: JSON.stringify({ url, headers: probeHeaders })
                });
                const data = await res.json();
                if (data.ok && Array.isArray(data.models) && data.models.length > 0) {
                  const typeLabel = data.serverType === "ollama" ? "Ollama" : data.serverType === "openai" ? "OpenAI-compatible" : "서버";
                  connStatus.className = "w3-conn-status ok";
                  connStatus.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="color:var(--color-accent-700);flex:none"><path d="M20 6 9 17l-5-5"/></svg><span>${typeLabel} 감지 · 모델 ${data.models.length}개 발견 <span class="mono" style="font-size:10.5px;opacity:.6">${escapeHtml(data.detectedPath || "")}</span></span>`;

                  // Render detected chips
                  if (detectedBox && detectedChips) {
                    detectedChips.innerHTML = data.models.map(function(m) {
                      return `<button type="button" class="w3-model-chip ${m === state.config['model-names'] ? 'active' : ''}" data-model="${escapeHtml(m)}">${escapeHtml(m)}</button>`;
                    }).join("");
                    detectedChips.querySelectorAll(".w3-model-chip").forEach(function(c) {
                      c.addEventListener("click", function() {
                        setModelValue(c.dataset.model);
                      });
                    });
                    detectedBox.style.display = "flex";
                  }

                  // Auto select first model if none selected yet
                  if (!state.config["model-names"]) {
                    setModelValue(data.models[0]);
                  }
                } else {
                  connStatus.className = "w3-conn-status error";
                  connStatus.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="color:var(--color-bad);flex:none"><circle cx="12" cy="12" r="9"/><path d="M15 9l-6 6M9 9l6 6"/></svg><span>${escapeHtml(data.error || "모델 목록을 가져올 수 없습니다")} — 아래에서 모델명을 직접 입력하세요.</span>`;
                }
              } catch(e) {
                connStatus.className = "w3-conn-status error";
                connStatus.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="color:var(--color-bad);flex:none"><circle cx="12" cy="12" r="9"/><path d="M15 9l-6 6M9 9l6 6"/></svg><span>연결 오류: ${escapeHtml(String(e.message || e))} — 아래에서 모델명을 직접 입력하세요.</span>`;
              }
              updateWizardPreflightAndCommand();
            });
          }

          // Traffic cards click
          panel.querySelectorAll(".w3-traffic-card").forEach(function(card) {
            card.addEventListener("click", function() {
              panel.querySelectorAll(".w3-traffic-card").forEach(function(c) { c.classList.remove("active"); });
              card.classList.add("active");
              state.config["endpoint-type"] = card.dataset.ep;
              state.config["streaming"] = card.dataset.ep === "chat" ? "true" : "false";
              document.querySelectorAll("#opt-endpoint-type").forEach(function(el) { el.value = card.dataset.ep; });
              recomputeRequiredFields(); schedulePreview(); updateCommandPreview();
            });
          });

          // Sync initial chip state
          if (state.config["model-names"]) {
            syncModelChipState(state.config["model-names"]);
          }

          // 서버 연결 설정 탭("직접 입력" / "레코딩으로 자동 설정" / "A2A 에이전트") - 전체
          // 패널을 다시 그리지 않고 세 탭 div의 display만 바꿔서 입력 중이던 포커스/커서
          // 위치가 깨지지 않게 한다. 선택 상태는 state.recording.uiTab에 저장해 재렌더 후에도 유지한다.
          panel.querySelectorAll(".w3-conn-tab").forEach(function(tab) {
            tab.addEventListener("click", function() {
              const target = tab.dataset.connTab;
              state.recording.uiTab = target;
              panel.querySelectorAll(".w3-conn-tab").forEach(function(t) { t.classList.toggle("active", t.dataset.connTab === target); });
              const manualPane = panel.querySelector("#w3-conn-tab-manual");
              const recordPane = panel.querySelector("#w3-conn-tab-record");
              const a2aPane = panel.querySelector("#w3-conn-tab-a2a");
              if (manualPane) manualPane.style.display = target === "manual" ? "flex" : "none";
              if (recordPane) recordPane.style.display = target === "record" ? "flex" : "none";
              if (a2aPane) a2aPane.style.display = target === "a2a" ? "flex" : "none";
              const modelHint = panel.querySelector("#w3-model-hint");
              if (modelHint) modelHint.textContent = modelHintFor(target);
            });
          });

          wireRecordingPanel(panel);
          wireA2aPanel(panel);

          // --config는 있는데 "감지된 서버 주소/모델" 표시 정보(appliedDisplay)가 없는 경우 -
          // 프리셋을 새로 불러왔거나(이 스냅샷은 저장 당시 브라우저 메모리에만 있던 값이라
          // 프리셋 안에 없을 수 있음 - savePreset의 _recordingDisplay 참고), 새로고침으로
          // 이 세션의 메모리 자체가 날아간 경우다. 실제 실행은 --config 파일 자체를 그대로
          // 쓰므로 정상 동작하지만("지금까지의 명령어"에 --config가 정확히 찍힘), 화면의
          // "① 서버 연결 설정"/"② 대상 모델" 표시 칸은 채울 값이 없어 텅 비어 보인다(사용자
          // 재현 확인). 파일 자체가 실행에 쓰이는 유일한 진짜 출처이므로, 거기서 다시 읽어와
          // 채운다 - 프리셋에 스냅샷이 있었는지와 무관하게 항상 정확하다.
          if (recordedConfigPath && !state.recording.appliedDisplay && state.recording._pendingSummaryFor !== recordedConfigPath) {
            state.recording._pendingSummaryFor = recordedConfigPath;
            (async function loadRecordedConfigSummary() {
              try {
                const res = await fetch("/api/recorded-config-summary?path=" + encodeURIComponent(recordedConfigPath));
                const data = await res.json();
                if (!res.ok || !data.ok) {
                  // 실패를 조용히 삼키면 "왜 계속 비어있지?"를 진단할 방법이 없다 - 콘솔과
                  // 토스트로 이유를 남긴다(예: 서버에 이 라우트가 아직 없음/404, 경로가
                  // recorded-configs 폴더 밖/400, 파일이 실제로 없음 등).
                  console.warn("[recorded-config-summary] 실패:", res.status, data && data.error);
                  toast(`레코딩 설정 표시 정보를 못 불러왔습니다 (${res.status}${data && data.error ? ": " + data.error : ""}) - 실행 자체엔 지장 없습니다.`);
                  return;
                }
                // 그 사이 사용자가 --config를 해제했거나 다른 파일로 바꿨으면 이 결과는
                // 더 이상 안 맞다 - 아직도 같은 파일을 가리키고 있을 때만 반영한다.
                if (state.config["config"] !== recordedConfigPath) return;
                state.recording.appliedDisplay = {
                  url: data.url || "", path: data.path || "",
                  headers: Object.entries(data.headers || {}).map(([k, v]) => `${k}:${v}`).join("\n"),
                  apiKey: data.apiKey || "", model: data.model || "",
                };
                const stepBeforeReload = state.wizardStep;
                renderWizard(); // renderWizard()는 항상 1단계로 되돌리므로 원래 있던 단계로 복원한다
                showWizardStep(stepBeforeReload);
              } catch (e) {
                console.warn("[recorded-config-summary] fetch 오류:", e);
                toast("레코딩 설정 표시 정보를 불러오는 중 오류: " + (e.message || e));
              } finally {
                state.recording._pendingSummaryFor = null;
              }
            })();
          }

          // 홈 화면에 저장해둔 엔드포인트를 마법사 1단계(직접 입력/레코딩 둘 다)에서 바로
          // 골라 채울 수 있게 한다(요청 반영) - 예전엔 홈 화면으로 나가서 그 카드를
          // 클릭해야만 마법사가 새로 열리며 채워졌는데, 이미 마법사 안에 있을 땐 그게
          // 오히려 돌아가는 길이었다. 저장된 게 없으면 선택 상자 자체를 숨겨둔다.
          (function initSavedEndpointQuickSelect() {
            const endpoints = loadSavedEndpoints();
            if (!endpoints.length) return;
            const optionsHtml = '<option value="">— 선택 —</option>' +
              endpoints.map(function(ep) { return `<option value="${escapeHtml(ep.id)}">${escapeHtml(ep.label || ep.url)}</option>`; }).join("");

            const manualBox = panel.querySelector("#w3-saved-ep-manual-box");
            const manualSel = panel.querySelector("#w3-saved-ep-manual");
            if (manualBox && manualSel) {
              manualSel.innerHTML = optionsHtml;
              manualBox.style.display = "block";
              manualSel.addEventListener("change", function() {
                const ep = endpoints.find(function(x) { return x.id === manualSel.value; });
                manualSel.value = "";
                if (!ep) return;
                const urlInput2 = panel.querySelector("#opt-url");
                if (urlInput2) { urlInput2.value = ep.url; urlInput2.dispatchEvent(new Event("input")); }
                if (ep.model) setModelValue(ep.model);
                toast(`"${ep.label || ep.url}" 엔드포인트를 채웠습니다.`);
              });
            }

            const recordBox = panel.querySelector("#w3-saved-ep-record-box");
            const recordSel = panel.querySelector("#w3-saved-ep-record");
            if (recordBox && recordSel) {
              recordSel.innerHTML = optionsHtml;
              recordBox.style.display = "flex";
              recordSel.addEventListener("change", function() {
                const ep = endpoints.find(function(x) { return x.id === recordSel.value; });
                recordSel.value = "";
                if (!ep) return;
                const liveUrlInput = panel.querySelector("#w3-live-rec-url");
                if (liveUrlInput) { liveUrlInput.value = ep.url; liveUrlInput.dispatchEvent(new Event("input")); }
                toast(`"${ep.label || ep.url}" 엔드포인트 주소를 채웠습니다.`);
              });
            }

            // A2A 탭 - 여기서 고르는 건 "실제 A2A 엔드포인트 주소"지 이 컨트롤패널 자신의
            // 프록시 주소가 아니다(둘을 헷갈리기 쉬워서 라벨을 다른 두 탭과 다르게 씀).
            const a2aBox = panel.querySelector("#w3-saved-ep-a2a-box");
            const a2aSel = panel.querySelector("#w3-saved-ep-a2a");
            if (a2aBox && a2aSel) {
              a2aSel.innerHTML = optionsHtml;
              a2aBox.style.display = "block";
              a2aSel.addEventListener("change", function() {
                const ep = endpoints.find(function(x) { return x.id === a2aSel.value; });
                a2aSel.value = "";
                if (!ep) return;
                const a2aUrlInput = panel.querySelector("#w3-a2a-url");
                if (a2aUrlInput) { a2aUrlInput.value = ep.url; a2aUrlInput.dispatchEvent(new Event("input")); }
                toast(`"${ep.label || ep.url}" 엔드포인트 주소를 채웠습니다.`);
              });
            }
          })();

          updateWizardPreflightAndCommand();
        }, 0);

      } else if (i === 1) {
        // Step 02: Load type + parameters + timeline (rampup/duration/drain) + live profile graph
        const LOAD_TYPES = [
          { key: "concurrency", title: "동시 사용자 수 고정", desc: "사용자 N명이 쉬지 않고 요청합니다.", flag: "--concurrency", rec: true },
          { key: "request-rate", title: "초당 요청 수 고정 (TPS)", desc: "일정한 속도(QPS)로 요청이 도착합니다.", flag: "--request-rate", rec: false },
          { key: "fixed-schedule", title: "실제 트래픽 재생", desc: "트레이스 파일로 운영 트래픽을 재생합니다.", flag: "--fixed-schedule", rec: false },
          { key: "concurrency-ramp", title: "사용자 몇 명까지 받을 수 있나 (계단식 램프)", desc: "동시 사용자를 단계적으로 늘리며 각 단계를 측정, 원할 때 중단합니다.", flag: "--concurrency (단계별)", rec: false },
        ];

        // 현재 설정 기반 초기 모드 결정
        let initialLoadType = "concurrency";
        if (state.config["fixed-schedule"] === "true" || state.config["fixed-schedule"] === true) {
          initialLoadType = "fixed-schedule";
        } else if (state.config["_ramp-min"]) {
          initialLoadType = "concurrency-ramp";
        } else if (state.config["request-rate"] && !state.config["concurrency"]) {
          initialLoadType = "request-rate";
        }

        const cv0 = state.config["concurrency"] || "10";
        const rr0 = state.config["request-rate"] || "10";
        const cRamp0 = state.config["concurrency-ramp-duration"] || "20";
        const rRamp0 = state.config["request-rate-ramp-duration"] || "15";
        const rPattern0 = state.config["arrival-pattern"] || "constant";
        const rSmoothness0 = state.config["arrival-smoothness"] || "0.5";
        const traceFile0 = state.config["input-file"] || "";
        const traceCap0 = state.config["concurrency"] || "20";
        const traceIdleGap0 = state.config["trace-idle-gap-cap-seconds"] || "5";
        const rampMin0 = state.config["_ramp-min"] || "1";
        const rampStepSize0 = state.config["_ramp-step"] || "5";
        const rampMax0 = state.config["_ramp-max"] || "100";
        const rampHold0 = state.config["_ramp-hold-sec"] || "15";
        const rampStopLatencyEnable0 = state.config["_ramp-stop-latency-enable"] === "true";
        const rampStopLatencySec0 = state.config["_ramp-stop-latency-sec"] || "3";
        const rampStopPlateauEnable0 = state.config["_ramp-stop-plateau-enable"] === "true";
        const rampStopPlateauPct0 = state.config["_ramp-stop-plateau-pct"] || "5";

        // Pacing/Think Time: 두 값이 이미 있으면(프리셋 등) 켜진 것으로 간주
        const pacing0 = Number(state.config["conversation-turn-mean"]) > 1;
        const thinkTime0 = state.config["conversation-turn-delay-mean"] || "1000";

        // 기본 종료조건을 "시간(120초)"으로 기본 설정
        const hasExplicitCount = !!state.config["request-count"] && !state.config["benchmark-duration"];
        const isTimeMode = !hasExplicitCount;
        const dur0 = state.config["benchmark-duration"] || (isTimeMode ? "120" : "");
        const rc0 = state.config["request-count"] || String(Number(cv0) * 3);
        const grace0 = state.config["benchmark-grace-period"] || "30";

        if (isTimeMode && !state.config["benchmark-duration"]) {
          state.config["benchmark-duration"] = dur0;
          delete state.config["request-count"];
        }
        if (initialLoadType === "concurrency" && !state.config["concurrency-ramp-duration"] && cRamp0 !== "0") {
          state.config["concurrency-ramp-duration"] = cRamp0;
        }

        panel.innerHTML = `
        <!-- 부하 타입 탭 -->
        <div class="load-type-tabs">
          ${LOAD_TYPES.map(function(lt) {
            const isActive = lt.key === initialLoadType;
            return `<div class="load-type-tab ${isActive ? 'active' : ''}" data-type="${lt.key}">
              ${lt.rec ? '<span style="font-size:9px;background:var(--color-accent);color:#fff;padding:0 5px;border-radius:3px;margin-bottom:2px;display:inline-block">추천</span>' : ''}
              <div class="load-type-tab-title">${lt.title}</div>
              <div class="load-type-tab-flag">${lt.flag}</div>
            </div>`;
          }).join("")}
        </div>

        <!-- 실시간 부하 모델 그래프 -->
        <div style="border:1px solid var(--color-divider);border-radius:6px;padding:10px 12px;background:var(--color-surface)">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
            <span style="font-size:12.5px;font-weight:700">부하 프로파일 미리보기</span>
            <span class="tag tag-outline" id="w3-graph-badge" style="font-size:11px">동시 사용자 고정</span>
          </div>
          <div id="w3-live-load-graph" style="display:flex;justify-content:center;overflow:hidden"></div>
        </div>

        <!-- 1. 동시 사용자 고정 패널 -->
        <div id="w3-panel-concurrency" class="w3-load-panel" style="display:${initialLoadType === 'concurrency' ? 'flex' : 'none'};flex-direction:column;gap:8px">
          <div class="param-section">
            <div class="param-section-title">동시 사용자 수</div>
            <div class="param-row">
              <span class="param-label">Concurrency</span>
              <input type="range" class="concurrency-slider" id="w3-conc-slider" min="1" max="500" step="1" value="${escapeHtml(cv0)}" />
              <div class="param-value-box"><input type="number" class="input mono" id="w3-conc-input" min="1" max="10000" step="1" value="${escapeHtml(cv0)}" /><span class="param-unit">명</span></div>
            </div>
            <div class="param-row">
              <span class="param-label">Ramp-up 시간</span>
              <input type="range" class="concurrency-slider" id="w3-conc-ramp-slider" min="0" max="120" step="5" value="${escapeHtml(cRamp0)}" />
              <div class="param-value-box"><input type="number" class="input mono" id="w3-conc-ramp-input" min="0" max="600" step="5" value="${escapeHtml(cRamp0)}" /><span class="param-unit">초</span></div>
            </div>
            <div style="font-size:11px;opacity:.55" id="w3-conc-ramp-desc">${cRamp0 === '0' ? '0초 (즉시 투입)' : cRamp0 + '초 동안 계단식 증가 → ' + cv0 + '명'}</div>
          </div>
          <div class="param-section">
            <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;cursor:pointer">
              <input type="checkbox" id="w3-conc-pacing-enable" ${pacing0 ? 'checked' : ''} />
              Think Time (응답 받은 후 다음 요청까지 대기시간)
            </label>
            <div id="w3-conc-pacing-box" style="display:${pacing0 ? 'flex' : 'none'};flex-direction:column;gap:8px;margin-top:6px">
              <div class="param-row">
                <span class="param-label">Think Time</span>
                <input type="range" class="concurrency-slider" id="w3-conc-thinktime-slider" min="0" max="10000" step="50" value="${escapeHtml(thinkTime0)}" />
                <div class="param-value-box"><input type="number" class="input mono" id="w3-conc-thinktime-input" min="0" max="600000" step="50" value="${escapeHtml(thinkTime0)}" /><span class="param-unit">ms</span></div>
              </div>
              <div style="font-size:11px;opacity:.55" id="w3-conc-pacing-desc"></div>
            </div>
          </div>
        </div>

        <!-- 2. TPS 고정 패널 -->
        <div id="w3-panel-request-rate" class="w3-load-panel" style="display:${initialLoadType === 'request-rate' ? 'flex' : 'none'};flex-direction:column;gap:8px">
          <div class="param-section">
            <div class="param-section-title">요청 속도</div>
            <div class="param-row">
              <span class="param-label">Target TPS</span>
              <input type="range" class="concurrency-slider" id="w3-reqrate-slider" min="1" max="200" step="1" value="${escapeHtml(rr0)}" />
              <div class="param-value-box"><input type="number" class="input mono" id="w3-reqrate-input" min="0.1" max="5000" step="1" value="${escapeHtml(rr0)}" /><span class="param-unit">r/s</span></div>
            </div>
            <div class="param-row">
              <span class="param-label">Ramp-up 시간</span>
              <input type="range" class="concurrency-slider" id="w3-reqrate-ramp-slider" min="0" max="120" step="5" value="${escapeHtml(rRamp0)}" />
              <div class="param-value-box"><input type="number" class="input mono" id="w3-reqrate-ramp-input" min="0" max="600" step="5" value="${escapeHtml(rRamp0)}" /><span class="param-unit">초</span></div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;margin-top:4px;flex-wrap:wrap">
              <span class="param-label" style="opacity:.7;min-width:80px">도착 패턴</span>
              <label style="display:flex;align-items:center;gap:4px;font-size:12px;cursor:pointer">
                <input type="radio" name="w3-arrival-pattern" id="w3-arrival-pattern-constant" value="constant" ${rPattern0 === 'constant' ? 'checked' : ''} style="accent-color:var(--color-accent)" />
                <span>균일 (constant)</span>
              </label>
              <label style="display:flex;align-items:center;gap:4px;font-size:12px;cursor:pointer">
                <input type="radio" name="w3-arrival-pattern" value="poisson" ${rPattern0 === 'poisson' ? 'checked' : ''} style="accent-color:var(--color-accent)" />
                <span>푸아송 (poisson)</span>
              </label>
              <label style="display:flex;align-items:center;gap:4px;font-size:12px;cursor:pointer">
                <input type="radio" name="w3-arrival-pattern" value="gamma" ${rPattern0 === 'gamma' ? 'checked' : ''} style="accent-color:var(--color-accent)" />
                <span>감마/버스트 (gamma)</span>
              </label>
            </div>
          </div>
          <div id="w3-gamma-smoothness-box" class="param-section" style="display:${rPattern0 === 'gamma' ? 'flex' : 'none'}">
            <div class="param-section-title">버스트 강도 (Smoothness)</div>
            <div class="param-row">
              <span class="param-label">Smoothness</span>
              <input type="range" class="concurrency-slider" id="w3-smoothness-slider" min="0.1" max="3.0" step="0.1" value="${escapeHtml(rSmoothness0)}" />
              <div class="param-value-box"><input type="number" class="input mono" id="w3-smoothness-input" min="0.1" max="3.0" step="0.1" value="${escapeHtml(rSmoothness0)}" /><span class="param-unit"></span></div>
            </div>
            <div style="font-size:11px;opacity:.55" id="w3-smoothness-desc">${Number(rSmoothness0) < 1.0 ? '강한 버스트 (순간 스파이크)' : Number(rSmoothness0) === 1.0 ? '1.0 = 푸아송과 동일' : '완만한 변동'}</div>
          </div>
        </div>

        <!-- 3. 실제 트래픽 재생 패널 -->
        <div id="w3-panel-fixed-schedule" class="w3-load-panel" style="display:${initialLoadType === 'fixed-schedule' ? 'flex' : 'none'};flex-direction:column;gap:8px">
          <div class="param-section">
            <div class="param-section-title">트레이스 파일</div>
            <div style="display:flex;gap:6px">
              <input type="text" class="input mono" id="w3-trace-file-input" placeholder="./data/trace.jsonl" value="${escapeHtml(traceFile0)}" style="flex:1;font-size:12px;height:28px" />
              <button type="button" class="btn btn-secondary btn-browse" data-target="w3-trace-file-input" data-mode="file" style="height:28px;padding:0 10px;font-size:12px">찾아보기</button>
            </div>
            <div class="param-row">
              <span class="param-label">세션 상한 (Cap)</span>
              <input type="range" class="concurrency-slider" id="w3-trace-cap-slider" min="1" max="200" step="1" value="${escapeHtml(traceCap0)}" />
              <div class="param-value-box"><input type="number" class="input mono" id="w3-trace-cap-input" min="1" max="1000" step="1" value="${escapeHtml(traceCap0)}" /><span class="param-unit">명</span></div>
            </div>
            <div class="param-row">
              <span class="param-label">유휴 압축 상한</span>
              <input type="range" class="concurrency-slider" id="w3-trace-idlegap-slider" min="0" max="60" step="1" value="${escapeHtml(traceIdleGap0)}" />
              <div class="param-value-box"><input type="number" class="input mono" id="w3-trace-idlegap-input" min="0" max="60" step="1" value="${escapeHtml(traceIdleGap0)}" /><span class="param-unit">초</span></div>
            </div>
            <label style="font-size:11.5px;display:flex;align-items:center;gap:6px;margin-top:2px">
              <input type="checkbox" id="w3-trace-auto-offset" checked /> 첫 요청을 0s에 맞춰 즉시 시작 (auto-offset)
            </label>
          </div>
        </div>

        <!-- 4. 한계점 찾기 패널 -->
        <div id="w3-panel-concurrency-ramp" class="w3-load-panel" style="display:${initialLoadType === 'concurrency-ramp' ? 'flex' : 'none'};flex-direction:column;gap:8px">
          <div class="param-section">
            <div class="param-section-title">사용자 수 램프 (계단식 증가)</div>
            <div class="param-row">
              <span class="param-label">시작 사용자</span>
              <input type="range" class="concurrency-slider" id="w3-ramp-min-slider" min="1" max="50" step="1" value="${escapeHtml(rampMin0)}" />
              <div class="param-value-box"><input type="number" class="input mono" id="w3-ramp-min" min="1" max="1000" value="${escapeHtml(rampMin0)}" /><span class="param-unit">명</span></div>
            </div>
            <div class="param-row">
              <span class="param-label">스텝 크기</span>
              <input type="range" class="concurrency-slider" id="w3-ramp-stepsize-slider" min="1" max="50" step="1" value="${escapeHtml(rampStepSize0)}" />
              <div class="param-value-box"><input type="number" class="input mono" id="w3-ramp-stepsize" min="1" max="1000" value="${escapeHtml(rampStepSize0)}" /><span class="param-unit">명씩</span></div>
            </div>
            <div class="param-row">
              <span class="param-label">최대 사용자 (상한)</span>
              <input type="range" class="concurrency-slider" id="w3-ramp-max-slider" min="10" max="500" step="5" value="${escapeHtml(rampMax0)}" />
              <div class="param-value-box"><input type="number" class="input mono" id="w3-ramp-max" min="2" max="10000" value="${escapeHtml(rampMax0)}" /><span class="param-unit">명</span></div>
            </div>
            <div class="param-row">
              <span class="param-label">단계 유지 시간</span>
              <input type="range" class="concurrency-slider" id="w3-ramp-hold-slider" min="5" max="120" step="5" value="${escapeHtml(rampHold0)}" />
              <div class="param-value-box"><input type="number" class="input mono" id="w3-ramp-hold" min="1" max="3600" value="${escapeHtml(rampHold0)}" /><span class="param-unit">초</span></div>
            </div>
            <p class="hint" style="margin:2px 0 0">동시 사용자 <b>${escapeHtml(rampMin0)}명</b>부터 시작해 매 단계 <b>+${escapeHtml(rampStepSize0)}명</b>씩 늘리며, 각 단계를 이 시간만큼 유지하고 응답시간·처리량을 측정합니다(이 모드는 일반 "종료 조건" 대신 이 값을 씁니다). 실행 화면에서 단계별 결과를 보면서 "충분하다" 싶으면 언제든 <b>중단</b> 버튼으로 멈출 수 있고, 안 멈추면 최대 사용자(상한)에서 자동으로 끝납니다.</p>
          </div>
          <div class="param-section">
            <div class="param-section-title">자동 중단 조건 (선택)</div>
            <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;cursor:pointer">
              <input type="checkbox" id="w3-ramp-stop-latency-enable" ${rampStopLatencyEnable0 ? 'checked' : ''} />
              응답시간이 기준을 넘으면 자동 중단
            </label>
            <div class="param-row" style="display:${rampStopLatencyEnable0 ? 'flex' : 'none'}" id="w3-ramp-stop-latency-row">
              <span class="param-label">응답시간 기준</span>
              <input type="range" class="concurrency-slider" id="w3-ramp-stop-latency-slider" min="1" max="30" step="1" value="${escapeHtml(rampStopLatencySec0)}" />
              <div class="param-value-box"><input type="number" class="input mono" id="w3-ramp-stop-latency" min="1" max="600" value="${escapeHtml(rampStopLatencySec0)}" /><span class="param-unit">초</span></div>
            </div>
            <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;cursor:pointer;margin-top:8px">
              <input type="checkbox" id="w3-ramp-stop-plateau-enable" ${rampStopPlateauEnable0 ? 'checked' : ''} />
              처리량이 더 이상 늘지 않으면 자동 중단
            </label>
            <div class="param-row" style="display:${rampStopPlateauEnable0 ? 'flex' : 'none'}" id="w3-ramp-stop-plateau-row">
              <span class="param-label">최소 증가율</span>
              <input type="range" class="concurrency-slider" id="w3-ramp-stop-plateau-slider" min="1" max="30" step="1" value="${escapeHtml(rampStopPlateauPct0)}" />
              <div class="param-value-box"><input type="number" class="input mono" id="w3-ramp-stop-plateau" min="0" max="100" value="${escapeHtml(rampStopPlateauPct0)}" /><span class="param-unit">%</span></div>
            </div>
            <p class="hint" style="margin:6px 0 0">직전 단계 대비 처리량(토큰/초) 증가율이 이 값보다 작으면(정체) 자동으로 멈춥니다. 둘 다 꺼두면 최대 사용자(상한)에 도달하거나 사용자가 직접 중단할 때까지 계속 진행합니다.</p>
          </div>
          <div class="param-section">
            <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;cursor:pointer">
              <input type="checkbox" id="w3-ramp-pacing-enable" ${pacing0 ? 'checked' : ''} />
              Think Time (응답 받은 후 다음 요청까지 대기시간)
            </label>
            <div id="w3-ramp-pacing-box" style="display:${pacing0 ? 'flex' : 'none'};flex-direction:column;gap:8px;margin-top:6px">
              <div class="param-row">
                <span class="param-label">Think Time</span>
                <input type="range" class="concurrency-slider" id="w3-ramp-thinktime-slider" min="0" max="10000" step="50" value="${escapeHtml(thinkTime0)}" />
                <div class="param-value-box"><input type="number" class="input mono" id="w3-ramp-thinktime-input" min="0" max="600000" step="50" value="${escapeHtml(thinkTime0)}" /><span class="param-unit">ms</span></div>
              </div>
              <div style="font-size:11px;opacity:.55" id="w3-ramp-pacing-desc"></div>
            </div>
          </div>
        </div>

        <!-- 공통 종료 조건 / Timeline - "사용자 몇 명까지" 모드는 이 선택이 필요 없어서
             (사용자 요청) 숨기고 그 패널 자체의 "단계 유지 시간"을 대신 쓴다. -->
        <div class="param-section" id="w3-term-section" style="margin-top:0;display:${initialLoadType === 'concurrency-ramp' ? 'none' : 'block'}">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <div class="param-section-title" style="margin-bottom:0;white-space:nowrap">종료 조건</div>
            <div class="seg" style="flex-shrink:0">
              <label class="seg-opt"><input type="radio" name="w3-term-type" value="time" ${isTimeMode ? "checked" : ""} />시간</label>
              <label class="seg-opt"><input type="radio" name="w3-term-type" value="count" ${!isTimeMode ? "checked" : ""} />요청 수</label>
            </div>
            <div id="w3-term-time-group" style="display:${isTimeMode ? 'flex' : 'none'};align-items:center;flex:1;min-width:200px">
              <div class="param-row" style="width:100%">
                <span class="param-label">지속 시간</span>
                <input type="range" class="concurrency-slider" id="w3-term-time-slider" min="10" max="1800" step="10" value="${escapeHtml(dur0 || '120')}" />
                <div class="param-value-box"><input type="number" class="input mono" id="w3-term-time" value="${escapeHtml(dur0 || '120')}" min="5" step="5" /><span class="param-unit">초</span></div>
              </div>
            </div>
            <div id="w3-term-count-group" style="display:${!isTimeMode ? 'flex' : 'none'};align-items:center;flex:1;min-width:200px">
              <div class="param-row" style="width:100%">
                <span class="param-label">총 요청 수</span>
                <input type="range" class="concurrency-slider" id="w3-term-count-slider" min="10" max="1000" step="10" value="${escapeHtml(rc0)}" />
                <div class="param-value-box"><input type="number" class="input mono" id="w3-term-count" value="${escapeHtml(rc0)}" min="1" /><span class="param-unit">건</span></div>
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:4px;margin-left:auto;flex-shrink:0">
              <span style="font-size:11.5px;opacity:.6;white-space:nowrap">드레인</span>
              <input type="number" class="input mono" id="w3-term-grace" value="${escapeHtml(grace0)}" min="0" max="300" step="5" style="width:56px;text-align:right;font-size:12.5px;height:26px" />
              <span style="font-size:11px;opacity:.6">초</span>
            </div>
          </div>
        </div>

        <div class="wizard-estimate" id="w3-estimate" style="margin-top:4px"></div>

        <div class="w3-substep" id="w3-dist-substep" style="display:none">
          <div class="w3-substep-head"><span>여러 부하발생기에 분산 (선택)</span></div>
          <p class="setting-desc" style="margin:6px 0 10px">"부하발생기" 화면에서 등록·배포해 "준비됨" 상태인 머신에 목표치를 나눠서 이 PC와 동시에 실행합니다. 동시 사용자 수 고정 / 초당 요청 수 고정 모드에서만 지원합니다.</p>
          <label class="auto-folder-toggle">
            <input type="checkbox" id="w3-dist-enable" />
            여러 대에 나눠서 실행
          </label>
          <div id="w3-dist-opts" style="display:none;flex-direction:column;gap:10px;margin-top:10px">
            <div id="w3-dist-node-list" style="display:flex;flex-direction:column;gap:6px"></div>
            <div class="seg" style="align-self:flex-start">
              <label class="seg-opt"><input type="radio" name="w3-dist-mode" value="auto" checked />자동 분할</label>
              <label class="seg-opt"><input type="radio" name="w3-dist-mode" value="manual" />수동 분할</label>
            </div>
            <p id="w3-dist-summary" class="setting-desc" style="margin:0"></p>
            <div>
              <button type="button" class="btn btn-primary" id="w3-dist-start" style="font-size:12.5px">분산 실행 시작</button>
              <span id="w3-dist-start-error" class="hint" style="color:var(--color-bad);margin-left:8px"></span>
            </div>
            <div id="w3-dist-status-list" style="display:flex;flex-direction:column;gap:8px"></div>
            <div id="w3-dist-finalize-result"></div>
          </div>
        </div>`;

        setTimeout(function() {
          let currentLoadType = initialLoadType;

          // DOM 요소 참조
          const graphBadge = document.getElementById("w3-graph-badge");
          const termSection = document.getElementById("w3-term-section");
          const graphContainer = document.getElementById("w3-live-load-graph");
          const estEl = document.getElementById("w3-estimate");

          // Concurrency 패널
          const concSlider = document.getElementById("w3-conc-slider");
          const concInput = document.getElementById("w3-conc-input");
          const concRampInput = document.getElementById("w3-conc-ramp-input");
          const concRampSlider = document.getElementById("w3-conc-ramp-slider");
          const concRampDesc = document.getElementById("w3-conc-ramp-desc");
          const concPacingEnable = document.getElementById("w3-conc-pacing-enable");
          const concPacingBox = document.getElementById("w3-conc-pacing-box");
          const concThinktimeSlider = document.getElementById("w3-conc-thinktime-slider");
          const concThinktimeInput = document.getElementById("w3-conc-thinktime-input");
          const concPacingDesc = document.getElementById("w3-conc-pacing-desc");

          // Request Rate 패널
          const reqrateSlider = document.getElementById("w3-reqrate-slider");
          const reqrateInput = document.getElementById("w3-reqrate-input");
          const reqrateRampInput = document.getElementById("w3-reqrate-ramp-input");
          const reqrateRampSlider = document.getElementById("w3-reqrate-ramp-slider");
          const arrivalPatternSelect = { value: panel.querySelector('input[name="w3-arrival-pattern"]:checked')?.value || 'constant' };

          // Fixed Schedule 패널
          const traceFileInput = document.getElementById("w3-trace-file-input");
          const traceCapInput = document.getElementById("w3-trace-cap-input");
          const traceCapSlider = document.getElementById("w3-trace-cap-slider");
          const traceIdleGapInput = document.getElementById("w3-trace-idlegap-input");
          const traceIdleGapSlider = document.getElementById("w3-trace-idlegap-slider");
          const traceAutoOffsetCheckbox = document.getElementById("w3-trace-auto-offset");

          // Concurrency Ramp 패널
          const rampMinInput = document.getElementById("w3-ramp-min");
          const rampMinSlider = document.getElementById("w3-ramp-min-slider");
          const rampMaxInput = document.getElementById("w3-ramp-max");
          const rampMaxSlider = document.getElementById("w3-ramp-max-slider");
          const rampStepSizeInput = document.getElementById("w3-ramp-stepsize");
          const rampStepSizeSlider = document.getElementById("w3-ramp-stepsize-slider");
          const rampHoldInput = document.getElementById("w3-ramp-hold");
          const rampHoldSlider = document.getElementById("w3-ramp-hold-slider");
          const rampStopLatencyEnable = document.getElementById("w3-ramp-stop-latency-enable");
          const rampStopLatencyRow = document.getElementById("w3-ramp-stop-latency-row");
          const rampStopLatencyInput = document.getElementById("w3-ramp-stop-latency");
          const rampStopLatencySlider = document.getElementById("w3-ramp-stop-latency-slider");
          const rampStopPlateauEnable = document.getElementById("w3-ramp-stop-plateau-enable");
          const rampStopPlateauRow = document.getElementById("w3-ramp-stop-plateau-row");
          const rampStopPlateauInput = document.getElementById("w3-ramp-stop-plateau");
          const rampStopPlateauSlider = document.getElementById("w3-ramp-stop-plateau-slider");
          const rampPacingEnable = document.getElementById("w3-ramp-pacing-enable");
          const rampPacingBox = document.getElementById("w3-ramp-pacing-box");
          const rampThinktimeSlider = document.getElementById("w3-ramp-thinktime-slider");
          const rampThinktimeInput = document.getElementById("w3-ramp-thinktime-input");
          const rampPacingDesc = document.getElementById("w3-ramp-pacing-desc");

          // Timeline / Termination
          const timeInput = document.getElementById("w3-term-time");
          const timeSlider = document.getElementById("w3-term-time-slider");
          const countInput = document.getElementById("w3-term-count");
          const countSlider = document.getElementById("w3-term-count-slider");
          const graceInput = document.getElementById("w3-term-grace");
          const timeGroup = document.getElementById("w3-term-time-group");
          const countGroup = document.getElementById("w3-term-count-group");

          // "증가(ramp)" 시간은 논리적으로 총 지속시간을 넘을 수 없다(넘으면 "유지" 구간이
          // 아예 없어져 버림) - 지속시간을 바꿀 때마다 램프 슬라이더의 최대값도 같이
          // 따라가게 하고, 이미 그 값을 넘어선 상태였으면 지속시간에 맞춰 깎는다. 종료
          // 조건이 "요청 건수" 모드면 총 지속시간 자체가 없으므로 원래 상한(120초)으로
          // 되돌린다.
          const RAMP_SLIDER_DEFAULT_MAX = 120;
          function syncRampSliderMax() {
            const byTime = getCurrentTermMode() === "time";
            const dur = byTime
              ? Math.max(1, parseInt(timeInput ? timeInput.value : state.config["benchmark-duration"], 10) || RAMP_SLIDER_DEFAULT_MAX)
              : RAMP_SLIDER_DEFAULT_MAX;
            [
              [concRampSlider, concRampInput, "concurrency-ramp-duration"],
              [reqrateRampSlider, reqrateRampInput, "request-rate-ramp-duration"],
            ].forEach(([slider, input, key]) => {
              if (!slider) return;
              slider.max = dur;
              if (input) input.max = dur;
              if (parseInt(slider.value, 10) > dur) {
                slider.value = dur;
                if (input) input.value = dur;
                if (dur > 0) state.config[key] = String(dur);
                else delete state.config[key];
              }
            });
          }

          function updateLiveGraph() {
            if (!graphContainer) return;
            const res = buildLoadProfileSvg(state.config, { modeOverride: currentLoadType });
            if (res && res.html) {
              graphContainer.innerHTML = res.html;
            }
          }

          function getCurrentTermMode() {
            const checked = panel.querySelector('input[name="w3-term-type"]:checked');
            return checked ? checked.value : (isTimeMode ? "time" : "count");
          }

          function refreshEst() {
            const mode = getCurrentTermMode();
            const sec = clampPos(timeInput ? timeInput.value : dur0, 120);
            const minText = sec < 60 ? sec + "초" : Math.ceil(sec / 60) + "분" + (sec % 60 ? " " + (sec % 60) + "초" : "");

            if (currentLoadType === "concurrency") {
              const cv = clampPos(concInput ? concInput.value : 10, 10);
              const rVal = concRampInput ? concRampInput.value : "0";
              if (concRampDesc) {
                concRampDesc.textContent = rVal === "0" ? "0초 (즉시 목표 사용자 수 투입)" : rVal + "초 동안 1명에서 " + cv + "명까지 계단식 증가";
              }
              if (mode === "time") {
                const estReq = Math.round(sec * cv * 0.5);
                if (estEl) estEl.textContent = "ℹ  가상 사용자 " + cv + "명이 " + sec + "초 동안 쉬지 않고 요청 · 예상 소요 " + minText + " · 약 " + estReq + "건 요청 예상";
              } else {
                const rc = clampPos(countInput ? countInput.value : cv * 3, 30);
                const estSec = Math.max(1, Math.round(rc / cv * 0.5));
                if (estEl) estEl.textContent = "ℹ  가상 사용자 " + cv + "명이 " + rc + "건 완료까지 요청 · 예상 소요 약 " + (estSec < 60 ? estSec + "초" : Math.ceil(estSec / 60) + "분");
              }
            } else if (currentLoadType === "request-rate") {
              const qps = clampPos(reqrateInput ? reqrateInput.value : 10, 10);
              const estReq = Math.round(sec * qps);
              if (estEl) estEl.textContent = "ℹ  초당 " + qps + "건(TPS) 속도로 " + sec + "초간 전송 · 예상 총 " + estReq.toLocaleString() + "건 요청";
            } else if (currentLoadType === "fixed-schedule") {
              const cap = traceCapInput ? traceCapInput.value : "20";
              if (estEl) estEl.textContent = "ℹ  트레이스 타임스탬프 재생 (최대 동시성 " + cap + "명 제한) · " + sec + "초 동안 실제 운영 환경 트래픽 재현";
            } else if (currentLoadType === "concurrency-ramp") {
              // 이 모드는 공용 "종료 조건"(위쪽의 시간/건수 선택, 숨겨져 있음)이 아니라
              // 이 패널의 "단계 유지 시간"을 쓴다 - 위에서 계산한 공용 sec를 그대로 쓰면
              // 숨겨진 입력창의 오래된 값(기본 120초)을 잘못 읽어온다.
              const holdSec = clampPos(rampHoldInput ? rampHoldInput.value : 15, 15);
              const mi = clampPos(rampMinInput ? rampMinInput.value : 1, 1);
              const step = clampPos(rampStepSizeInput ? rampStepSizeInput.value : 5, 5);
              // "예상 소요"는 중단 없이 상한까지 다 갔을 때의 상한이고, 실행 화면에서
              // 언제든 중단하면 그보다 일찍 끝난다. mx를 mi+step 미만으로 클램프 안 하면
              // numSteps가 0/음수로 나올 수 있다(퍼징으로 발견 - "최대 -9단계" 방지).
              const mx = Math.max(mi + step, clampPos(rampMaxInput ? rampMaxInput.value : 100, 100));
              const numSteps = Math.floor((mx - mi) / step) + 1;
              const totalSec = holdSec * numSteps;
              const totalText = totalSec < 60 ? totalSec + "초" : Math.ceil(totalSec / 60) + "분";
              if (estEl) estEl.textContent = "ℹ  " + mi + "명부터 " + step + "명씩 늘려 최대 " + mx + "명까지 · 단계당 " + holdSec + "초 유지 · 최대 " + numSteps + "단계 · 예상 소요 최대 약 " + totalText + " (언제든 중단 가능)";
            }
          }

          // Pacing/Think Time 체크박스+슬라이더(동시 사용자 고정 / 한계점 찾기 각각 자기 것) →
          // state.config의 --conversation-turn-* 3종 세트로 변환. 매번 지웠다가 현재 활성
          // 모드에서 체크돼 있을 때만 다시 채워서, 다른 모드로 이동해도 값이 새지 않게 한다.
          function applyPacingConfig() {
            delete state.config["conversation-turn-delay-mean"];
            delete state.config["conversation-turn-stddev"];
            delete state.config["conversation-turn-mean"];

            const durationSec = Number(timeInput ? timeInput.value : (dur0 || 120)) || 120;
            if (currentLoadType === "concurrency" && concPacingEnable && concPacingEnable.checked) {
              const thinkMs = Number(concThinktimeInput ? concThinktimeInput.value : thinkTime0) || 0;
              state.config["conversation-turn-delay-mean"] = String(thinkMs);
              state.config["conversation-turn-stddev"] = "0";
              state.config["conversation-turn-mean"] = String(neededConversationTurns(durationSec, thinkMs));
              if (concPacingDesc) {
                const cv = Number(concInput ? concInput.value : 10) || 10;
                concPacingDesc.textContent = "요청 완료 후 평균 " + thinkMs + "ms 대기 후 다음 요청 · 가상 사용자 " + cv + "명 기준 예상 " + estimatePacingTps(cv, thinkMs).toFixed(1) + " TPS";
              }
            } else if (currentLoadType === "concurrency-ramp" && rampPacingEnable && rampPacingEnable.checked) {
              const thinkMs = Number(rampThinktimeInput ? rampThinktimeInput.value : thinkTime0) || 0;
              state.config["conversation-turn-delay-mean"] = String(thinkMs);
              state.config["conversation-turn-stddev"] = "0";
              state.config["conversation-turn-mean"] = String(neededConversationTurns(durationSec, thinkMs));
              if (rampPacingDesc) {
                const mi = Number(rampMinInput ? rampMinInput.value : 1) || 1;
                const mx = Number(rampMaxInput ? rampMaxInput.value : 100) || 100;
                rampPacingDesc.textContent = "요청 완료 후 평균 " + thinkMs + "ms 대기 · 단계별 예상 " + estimatePacingTps(mi, thinkMs).toFixed(1) + "~" + estimatePacingTps(mx, thinkMs).toFixed(1) + " TPS";
              }
            }
          }

          function syncAndPreview() {
            applyPacingConfig();
            recomputeRequiredFields();
            schedulePreview();
            refreshEst();
            updateLiveGraph();
            updateCommandPreview();
            syncDistributedPlan();
          }

          // ── 여러 부하발생기에 분산 (선택) ────────────────────────────────────────
          // "부하발생기" 화면에 등록된 노드 중 헬스체크 결과가 "ready"인 것만 후보로 보여준다
          // (deploy가 아직 안 됐거나 연결이 안 되는 노드를 골라서 나중에 실행 실패로 놀라는 걸
          // 방지). 동시 사용자 수 고정/초당 요청 수 고정처럼 목표치가 스칼라 하나인 모드에서만
          // 의미가 있어서(계단식 램프·트레이스 재생은 노드별로 어떻게 나눌지가 자체로 복잡한
          // 별도 설계가 필요) 그 두 모드에서만 이 섹션을 보여준다.
          let distReadyNodes = [];
          const distSubstep = document.getElementById("w3-dist-substep");
          const distEnable = document.getElementById("w3-dist-enable");
          const distOpts = document.getElementById("w3-dist-opts");
          const distNodeList = document.getElementById("w3-dist-node-list");
          const distSummary = document.getElementById("w3-dist-summary");

          function distTargetValue() {
            if (currentLoadType === "concurrency") return parseInt(state.config["concurrency"], 10) || 0;
            if (currentLoadType === "request-rate") return parseFloat(state.config["request-rate"]) || 0;
            return 0;
          }
          function distTargetUnit() {
            return currentLoadType === "request-rate" ? "req/s" : "명";
          }

          function renderDistNodeList() {
            if (!distNodeList) return;
            const rows = [{ id: "local", label: "로컬 (이 PC)" }].concat(
              distReadyNodes.map(function(n) { return { id: n.id, label: n.label || n.host }; })
            );
            distNodeList.innerHTML = rows.map(function(r) {
              return `
              <label style="display:flex;align-items:center;gap:8px;font-size:12.5px">
                <input type="checkbox" class="w3-dist-node-check" data-node-id="${escapeHtml(r.id)}" checked />
                <span style="flex:1">${escapeHtml(r.label)}</span>
                <input type="number" class="input mono w3-dist-node-conc" data-node-id="${escapeHtml(r.id)}" style="width:76px;display:none;height:26px;font-size:12px" min="0" />
              </label>`;
            }).join("");
            distNodeList.querySelectorAll(".w3-dist-node-check").forEach(function(cb) {
              cb.addEventListener("change", function() { syncDistributedPlan(); updateCommandPreview(); });
            });
            distNodeList.querySelectorAll(".w3-dist-node-conc").forEach(function(inp) {
              inp.addEventListener("input", function() { syncDistributedPlan(); updateCommandPreview(); });
            });
          }

          function syncDistributedPlan() {
            if (!distSubstep) return;
            const supported = currentLoadType === "concurrency" || currentLoadType === "request-rate";
            const hasReadyNodes = distReadyNodes.length > 0;
            distSubstep.style.display = (supported && hasReadyNodes) ? "block" : "none";
            if (!supported || !hasReadyNodes) { delete state.distributedPlan; return; }
            if (!distEnable || !distEnable.checked) {
              if (distOpts) distOpts.style.display = "none";
              delete state.distributedPlan;
              return;
            }
            if (distOpts) distOpts.style.display = "flex";

            const mode = (document.querySelector('input[name="w3-dist-mode"]:checked') || {}).value || "auto";
            const checks = distNodeList ? Array.from(distNodeList.querySelectorAll(".w3-dist-node-check")) : [];
            const concInputs = {};
            if (distNodeList) {
              distNodeList.querySelectorAll(".w3-dist-node-conc").forEach(function(inp) {
                inp.style.display = mode === "manual" ? "block" : "none";
                concInputs[inp.dataset.nodeId] = inp;
              });
            }
            const selectedIds = checks.filter(function(c) { return c.checked; }).map(function(c) { return c.dataset.nodeId; });
            if (selectedIds.length === 0) {
              if (distSummary) distSummary.textContent = "선택된 부하발생기가 없습니다.";
              delete state.distributedPlan;
              return;
            }

            const total = distTargetValue();
            const unit = distTargetUnit();
            const isInt = currentLoadType === "concurrency";
            function autoSplit() {
              const base = isInt ? Math.floor(total / selectedIds.length) : total / selectedIds.length;
              let remainder = isInt ? total - base * selectedIds.length : 0;
              return selectedIds.map(function(id) {
                let v = base;
                if (isInt && remainder > 0) { v += 1; remainder -= 1; }
                return { nodeId: id, concurrency: isInt ? v : Number(v.toFixed(2)) };
              });
            }

            let plan;
            if (mode === "auto") {
              plan = autoSplit();
            } else {
              // 수동 모드로 막 전환했을 때 입력창이 비어있으면(처음 켠 순간) 전부 0으로 보이지
              // 않도록 자동 분할 값을 기본값으로 한 번 채워준다 - 이후로는 사용자가 직접 고친 값을 그대로 쓴다.
              const anyEmpty = Object.keys(concInputs).some(function(id) { return concInputs[id].value === ""; });
              if (anyEmpty) {
                autoSplit().forEach(function(p) {
                  const inp = concInputs[p.nodeId];
                  if (inp && inp.value === "") inp.value = String(p.concurrency);
                });
              }
              plan = selectedIds.map(function(id) {
                const inp = concInputs[id];
                const v = inp ? (isInt ? parseInt(inp.value, 10) : parseFloat(inp.value)) : 0;
                return { nodeId: id, concurrency: v || 0 };
              });
            }

            state.distributedPlan = plan;
            const nameFor = function(id) {
              if (id === "local") return "로컬";
              const n = distReadyNodes.find(function(n) { return n.id === id; });
              return (n && n.label) || id;
            };
            const sum = plan.reduce(function(s, p) { return s + (p.concurrency || 0); }, 0);
            const parts = plan.map(function(p) { return nameFor(p.nodeId) + " " + p.concurrency + unit; }).join(" · ");
            const warn = (mode === "manual" && sum !== total) ? ` (합계 ${sum}${unit}, 목표 ${total}${unit}과 다릅니다)` : "";
            if (distSummary) distSummary.textContent = parts + warn;
          }

          if (distEnable) {
            distEnable.addEventListener("change", function() { syncDistributedPlan(); updateCommandPreview(); });
          }
          document.querySelectorAll('input[name="w3-dist-mode"]').forEach(function(r) {
            r.addEventListener("change", function() { syncDistributedPlan(); updateCommandPreview(); });
          });

          (async function loadDistNodes() {
            try {
              const res = await fetch("/api/remote-nodes");
              const nodes = await res.json();
              distReadyNodes = (nodes || []).filter(function(n) { return n.status === "ready"; });
            } catch (e) { distReadyNodes = []; }
            renderDistNodeList();
            syncDistributedPlan();
          })();

          // "분산 실행 시작" - 기존 단일 실행 화면(#screen-run)의 btn-run 흐름은 건드리지
          // 않고, 여기 위저드 안에서 노드별 상태/로그를 바로 보여준다(각 노드는 서버에서
          // 기존 runs Map에 독립 등록되므로 /api/run/:id/stream을 그대로 재사용).
          const distStartBtn = document.getElementById("w3-dist-start");
          const distStartError = document.getElementById("w3-dist-start-error");
          const distStatusList = document.getElementById("w3-dist-status-list");
          const distFinalizeResult = document.getElementById("w3-dist-finalize-result");

          function renderDistStatusList(distId, nodeRuns) {
            if (!distStatusList) return;
            if (distFinalizeResult) distFinalizeResult.innerHTML = "";
            let doneCount = 0;
            let finalizeStarted = false;

            distStatusList.innerHTML = nodeRuns.map(function(nr) {
              return `
              <div style="border:1px solid var(--color-divider);border-radius:var(--radius-md);padding:10px 12px;display:flex;flex-direction:column;gap:6px" data-run-id="${escapeHtml(nr.runId)}">
                <div style="display:flex;justify-content:space-between;align-items:center;font-size:12.5px">
                  <b>${escapeHtml(nr.label)}</b>
                  <span class="dist-node-status tag tag-neutral">실행 중…</span>
                </div>
                <div class="log-view dist-node-log" style="max-height:120px;font-size:11px"></div>
              </div>`;
            }).join("");

            // 노드 전부가 끝나야만(성공/실패 무관) 원격 결과를 회수하고 취합할 수 있다 -
            // 원시 파일이 아직 다 안 써진 상태로 scp하면 잘리거나 없는 파일을 잡을 수 있어서.
            async function maybeFinalize() {
              if (doneCount < nodeRuns.length || finalizeStarted) return;
              finalizeStarted = true;
              if (distFinalizeResult) distFinalizeResult.innerHTML = '<p class="hint">모든 노드 완료 — 결과 회수·취합 중…</p>';
              try {
                const res = await fetch(`/api/distributed-run/${distId}/finalize`, { method: "POST" });
                const data = await res.json();
                if (!res.ok) {
                  if (distFinalizeResult) distFinalizeResult.innerHTML = `<p class="hint" style="color:var(--color-bad)">결과 취합 실패: ${escapeHtml(data.error || res.status)}</p>`;
                  return;
                }
                const warnHtml = data.warnings && data.warnings.length
                  ? `<p class="hint" style="color:var(--color-warn);margin-top:4px">일부 노드 회수 경고: ${escapeHtml(data.warnings.join("; "))}</p>` : "";
                // 실패·누락 노드가 있으면 "일부 노드만으로 계산한 결과"임을 분명히 표시한다.
                const missingNodes = (data.nodes || []).filter((n) => !n.included);
                const partialHtml = data.partial
                  ? `<div class="analysis-item level-warn"><span class="analysis-icon">!</span>부분 결과입니다 - ${data.includedNodeCount}/${data.nodeCount}개 노드만 포함됐습니다. 빠진 노드: ${missingNodes.map((n) => escapeHtml(`${n.label} (${n.status || "?"}${n.error ? ": " + n.error : ""})`)).join(", ")}</div>`
                  : "";
                if (distFinalizeResult) {
                  distFinalizeResult.innerHTML = `
                    <div class="analysis-box" style="margin-top:8px">
                      <h4>${data.partial ? "취합 완료 (부분 결과)" : "취합 완료"}</h4>
                      <div class="analysis-item ${data.partial ? "level-warn" : "level-ok"}"><span class="analysis-icon">${data.partial ? "!" : "✓"}</span>${data.includedNodeCount ?? data.nodeCount}개 노드, 총 ${data.recordCount}건 요청을 하나로 합쳐 백분위수를 다시 계산했습니다. "테스트 수행 결과"에서 확인하세요.</div>
                      ${partialHtml}
                      ${warnHtml}
                      <button type="button" class="btn btn-secondary" style="margin-top:8px;align-self:flex-start" id="w3-dist-view-results">테스트 수행 결과에서 보기</button>
                    </div>`;
                  const viewBtn = document.getElementById("w3-dist-view-results");
                  if (viewBtn) viewBtn.addEventListener("click", function() {
                    showScreen("results");
                    if (window.loadRunList) window.loadRunList();
                  });
                }
              } catch (e) {
                if (distFinalizeResult) distFinalizeResult.innerHTML = `<p class="hint" style="color:var(--color-bad)">결과 취합 실패: ${escapeHtml(e.message || String(e))}</p>`;
              }
            }

            nodeRuns.forEach(function(nr) {
              const box = distStatusList.querySelector(`[data-run-id="${CSS.escape(nr.runId)}"]`);
              const statusEl = box ? box.querySelector(".dist-node-status") : null;
              const logEl = box ? box.querySelector(".dist-node-log") : null;
              let settled = false;
              function setStatusTag(text, cls) {
                if (statusEl) { statusEl.textContent = text; statusEl.className = "dist-node-status tag " + cls; }
                if (!settled) { settled = true; doneCount += 1; maybeFinalize(); }
              }
              const es = new EventSource(`/api/run/${nr.runId}/stream`);
              es.addEventListener("init", function(ev) {
                const payload = JSON.parse(ev.data);
                if (logEl && payload.backlog) logEl.textContent = payload.backlog;
                if (payload.status !== "running") {
                  setStatusTag(payload.status === "success" ? "완료" : "실패", payload.status === "success" ? "tag-ok" : "tag-bad");
                  es.close();
                }
              });
              es.addEventListener("log", function(ev) {
                const payload = JSON.parse(ev.data);
                if (logEl) { logEl.textContent += payload.text; logEl.scrollTop = logEl.scrollHeight; }
              });
              es.addEventListener("status", function(ev) {
                const payload = JSON.parse(ev.data);
                setStatusTag(payload.status === "success" ? "완료" : "실패", payload.status === "success" ? "tag-ok" : "tag-bad");
                es.close();
              });
              es.onerror = function() { es.close(); };
            });
          }

          if (distStartBtn) {
            distStartBtn.addEventListener("click", async function() {
              if (distStartError) distStartError.textContent = "";
              if (!state.distributedPlan || state.distributedPlan.length === 0) {
                if (distStartError) distStartError.textContent = "먼저 부하발생기를 선택하세요.";
                return;
              }
              distStartBtn.disabled = true;
              distStartBtn.textContent = "시작 중…";
              try {
                const res = await fetch("/api/distributed-run", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ config: state.config, distributedPlan: state.distributedPlan }),
                });
                const data = await res.json();
                if (!res.ok) {
                  if (distStartError) distStartError.textContent = data.error || "시작 실패";
                } else {
                  renderDistStatusList(data.distId, data.nodeRuns);
                }
              } catch (e) {
                if (distStartError) distStartError.textContent = "시작 실패: " + (e.message || e);
              }
              distStartBtn.disabled = false;
              distStartBtn.textContent = "분산 실행 시작";
            });
          }

          // 부하 유형별 state.config 반영 - 탭을 클릭했을 때뿐 아니라, 이 단계에
          // 처음 진입했을 때(사용자가 슬라이더를 한 번도 안 건드리고 기본값 그대로
          // "다음"을 눌러도) 화면에 보이는 기본값이 실제로 state.config에 채워지도록
          // 아래 초기 렌더링에서도 이 함수를 그대로 호출한다. 예전에는 탭 클릭
          // 핸들러 안에만 이 로직이 있어서, concurrency 기본값(10명)을 한 번도 안
          // 건드리면 --concurrency 플래그 자체가 누락되고 aiperf가 자기 기본값인
          // 1명으로 조용히 돌아버리는 문제가 있었다.
          function applyLoadTypeConfig(type) {
            // ── 전체 상충 키를 먼저 모두 지운 후 해당 모드 키만 설정 ──
            const ALL_MODE_KEYS = [
              "concurrency", "concurrency-ramp-duration",
              "request-rate", "request-rate-ramp-duration", "arrival-pattern", "arrival-smoothness",
              "fixed-schedule", "input-file", "trace-idle-gap-cap-seconds", "fixed-schedule-auto-offset",
              "_ramp-min", "_ramp-step", "_ramp-max", "_ramp-hold-sec",
              "_ramp-stop-latency-enable", "_ramp-stop-latency-sec",
              "_ramp-stop-plateau-enable", "_ramp-stop-plateau-pct",
              // 아래 키들은 예전 버전들(그리드 스윕 concurrency-ramp, 그다음 적응형 탐색
              // max-concurrency-under-sla)이 쓰던 것이다 - 지금은 컨트롤패널이 직접 1단계씩
              // 순차 실행하는 방식으로 바뀌어서 안 쓰지만, 그때 저장된 프리셋을 불러온 뒤
              // 다른 모드로 바꾸면 이 키들이 안 지워지고 남아있을 수 있어 방어적으로 정리한다.
              "search-recipe", "concurrency-min", "concurrency-max", "search-max-iterations", "ttft-sla-ms",
              "concurrency-steps", "degradation-threshold", "degradation-metric-tag", "degradation-stat"
            ];
            ALL_MODE_KEYS.forEach(k => delete state.config[k]);

            if (type === "concurrency") {
              state.config["concurrency"] = concInput ? concInput.value : "10";
              const rv = concRampInput ? concRampInput.value : "0";
              if (rv && rv !== "0") state.config["concurrency-ramp-duration"] = rv;
            } else if (type === "request-rate") {
              state.config["request-rate"] = reqrateInput ? reqrateInput.value : "10";
              const patternRadio = panel.querySelector('input[name="w3-arrival-pattern"]:checked');
              state.config["arrival-pattern"] = patternRadio ? patternRadio.value : "constant";
              const rr = reqrateRampInput ? reqrateRampInput.value : "0";
              if (rr && rr !== "0") state.config["request-rate-ramp-duration"] = rr;
            } else if (type === "fixed-schedule") {
              state.config["fixed-schedule"] = "true";
              if (traceCapInput && traceCapInput.value) state.config["concurrency"] = traceCapInput.value;
              if (traceIdleGapInput && traceIdleGapInput.value) state.config["trace-idle-gap-cap-seconds"] = traceIdleGapInput.value;
              if (traceFileInput && traceFileInput.value) state.config["input-file"] = traceFileInput.value;
              state.config["fixed-schedule-auto-offset"] = traceAutoOffsetCheckbox ? String(traceAutoOffsetCheckbox.checked) : "true";
            } else if (type === "concurrency-ramp") {
              // 사용자가 명시적으로 요구한 방식(LoadRunner식 계단 부하): 동시 사용자를
              // 1단계씩(사용자 지정 스텝 크기) 늘려가며 각 단계를 유지 시간 동안 측정하고,
              // 화면에서 결과를 보다가 "충분하다" 싶으면 언제든 중단한다. aiperf 자체에는
              // 이런 기능이 없다(--search-recipe들은 로그 간격 그리드이거나 이분탐색/BO라
              // "1씩 순차 증가"가 아니고, 있는 조기종료도 전부 자동 판정이지 사용자가 보고
              // 멈추는 방식이 아님 - 소스코드 전수 조사로 확인) - 그래서 여기서는 aiperf의
              // 스윕 기능을 아예 쓰지 않고, 컨트롤패널이 직접 매 단계를 "완전히 독립된
              // 일반 실행"으로 하나씩 순서대로 실행한다(startRampQueue 참고). 여기서는
              // 실제 --concurrency 값이 아니라 그 큐를 만들 때 쓸 시작값/스텝/상한만
              // "_ramp-*"(밑줄 - 실제 CLI 플래그 아님, buildCommand가 걸러냄)로 저장해두고,
              // 미리보기용으로 시작값을 --concurrency에도 채워둔다.
              const miVal = clampPos(rampMinInput ? rampMinInput.value : 1, 1);
              const stepVal = Math.max(1, clampPos(rampStepSizeInput ? rampStepSizeInput.value : 5, 5));
              const mxVal = Math.max(miVal + stepVal, clampPos(rampMaxInput ? rampMaxInput.value : 100, 100));
              state.config["_ramp-min"] = String(miVal);
              state.config["_ramp-step"] = String(stepVal);
              state.config["_ramp-max"] = String(mxVal);
              state.config["concurrency"] = String(miVal);
              // 이 모드는 공용 "종료 조건"(시간/건수 선택) 대신 단계별 유지 시간을 직접
              // --benchmark-duration으로 쓴다(사용자 요청: "사용자 몇명까지"에는 종료조건
              // 선택이 필요 없음).
              const holdSec = Math.max(1, clampPos(rampHoldInput ? rampHoldInput.value : 15, 15));
              state.config["_ramp-hold-sec"] = String(holdSec);
              state.config["benchmark-duration"] = String(holdSec);
              delete state.config["request-count"];
              // 자동 중단 조건(응답시간 임계값 / 처리량 정체) - 둘 다 선택사항이고 기본은
              // 꺼짐. 실제 판정은 startRampQueueStep 완료 시 SSE 핸들러에서 이 스테이징
              // 값을 읽어서 한다.
              state.config["_ramp-stop-latency-enable"] = String(!!(rampStopLatencyEnable && rampStopLatencyEnable.checked));
              state.config["_ramp-stop-latency-sec"] = String(Math.max(1, clampPos(rampStopLatencyInput ? rampStopLatencyInput.value : 3, 3)));
              state.config["_ramp-stop-plateau-enable"] = String(!!(rampStopPlateauEnable && rampStopPlateauEnable.checked));
              state.config["_ramp-stop-plateau-pct"] = String(Math.max(0, clampPos(rampStopPlateauInput ? rampStopPlateauInput.value : 5, 5)));
            }
          }

          // 1. 부하 유형 탭 전환 이벤트
          panel.querySelectorAll('.load-type-tab').forEach(function(card) {
            card.addEventListener("click", function() {
              panel.querySelectorAll('.load-type-tab').forEach(c => c.classList.remove('active'));
              card.classList.add('active');
              const type = card.dataset.type;
              currentLoadType = type;

              // 패널 전환
              panel.querySelectorAll('.w3-load-panel').forEach(p => p.style.display = 'none');
              const targetPanel = document.getElementById("w3-panel-" + type);
              if (targetPanel) targetPanel.style.display = 'flex';
              if (termSection) termSection.style.display = type === "concurrency-ramp" ? "none" : "block";

              applyLoadTypeConfig(type);

              // 배지 갱신
              if (graphBadge) {
                const titles = {
                  "concurrency": "동시 사용자 고정",
                  "request-rate": "초당 요청 수 고정 (Target TPS)",
                  "fixed-schedule": "실제 트래픽 재생 (Trace Replay)",
                  "concurrency-ramp": "최대 동시 사용자 수 탐색 (SLA Search)"
                };
                graphBadge.textContent = titles[type] || type;
              }

              syncAndPreview();
            });
          });

          // 2. Concurrency 입력 이벤트
          if (concSlider && concInput) {
            concSlider.addEventListener("input", function() {
              concInput.value = concSlider.value;
              state.config["concurrency"] = concSlider.value;
              syncAndPreview();
            });
            concInput.addEventListener("input", function() {
              const val = Math.max(1, parseInt(concInput.value, 10) || 1);
              if (val <= 500) concSlider.value = val;
              state.config["concurrency"] = String(val);
              syncAndPreview();
            });
          }
          if (concRampSlider && concRampInput) {
            concRampSlider.addEventListener("input", function() {
              concRampInput.value = concRampSlider.value;
              const val = parseInt(concRampSlider.value, 10) || 0;
              if (val > 0) state.config["concurrency-ramp-duration"] = String(val);
              else delete state.config["concurrency-ramp-duration"];
              syncAndPreview();
            });
            concRampInput.addEventListener("input", function() {
              const val = parseInt(concRampInput.value, 10) || 0;
              if (val <= (parseInt(concRampSlider.max, 10) || 120)) concRampSlider.value = val;
              if (val > 0) state.config["concurrency-ramp-duration"] = String(val);
              else delete state.config["concurrency-ramp-duration"];
              syncAndPreview();
            });
          }
          if (concPacingEnable) {
            concPacingEnable.addEventListener("change", function() {
              if (concPacingBox) concPacingBox.style.display = concPacingEnable.checked ? "flex" : "none";
              syncAndPreview();
            });
          }
          if (concThinktimeSlider && concThinktimeInput) {
            concThinktimeSlider.addEventListener("input", function() {
              concThinktimeInput.value = concThinktimeSlider.value;
              syncAndPreview();
            });
            concThinktimeInput.addEventListener("input", function() {
              const val = Math.max(0, parseInt(concThinktimeInput.value, 10) || 0);
              if (val <= 10000) concThinktimeSlider.value = val;
              syncAndPreview();
            });
          }

          // 3. Request-Rate 입력 이벤트
          if (reqrateSlider && reqrateInput) {
            reqrateSlider.addEventListener("input", function() {
              reqrateInput.value = reqrateSlider.value;
              state.config["request-rate"] = reqrateSlider.value;
              syncAndPreview();
            });
            reqrateInput.addEventListener("input", function() {
              const val = parseFloat(reqrateInput.value) || 1;
              if (val <= 200) reqrateSlider.value = val;
              state.config["request-rate"] = String(val);
              syncAndPreview();
            });
          }
          if (reqrateRampSlider && reqrateRampInput) {
            reqrateRampSlider.addEventListener("input", function() {
              reqrateRampInput.value = reqrateRampSlider.value;
              state.config["request-rate-ramp-duration"] = reqrateRampSlider.value;
              syncAndPreview();
            });
            reqrateRampInput.addEventListener("input", function() {
              const val = parseInt(reqrateRampInput.value, 10) || 0;
              if (val <= (parseInt(reqrateRampSlider.max, 10) || 120)) reqrateRampSlider.value = val;
              state.config["request-rate-ramp-duration"] = String(val);
              syncAndPreview();
            });
          }
          const gammaBox = document.getElementById("w3-gamma-smoothness-box");
          const smoothnessSlider = document.getElementById("w3-smoothness-slider");
          const smoothnessInput = document.getElementById("w3-smoothness-input");
          const smoothnessDesc = document.getElementById("w3-smoothness-desc");

          // arrival-pattern 라디오 이벤트
          panel.querySelectorAll('input[name="w3-arrival-pattern"]').forEach(function(radio) {
            radio.addEventListener("change", function() {
              const val = radio.value;
              const isGamma = val === "gamma";
              if (gammaBox) gammaBox.style.display = isGamma ? "flex" : "none";
              state.config["arrival-pattern"] = val;
              if (isGamma) {
                state.config["arrival-smoothness"] = smoothnessInput ? smoothnessInput.value || "0.5" : "0.5";
              } else {
                delete state.config["arrival-smoothness"];
              }
              syncAndPreview();
            });
          });


          if (smoothnessSlider && smoothnessInput) {
            function updateSmoothness(val) {
              const num = parseFloat(val) || 0.5;
              state.config["arrival-smoothness"] = String(num);
              if (smoothnessInput) smoothnessInput.value = num;
              if (smoothnessSlider) smoothnessSlider.value = num;
              if (smoothnessDesc) {
                smoothnessDesc.textContent = num < 1.0 ? `${num} (강한 버스트: 요청이 순간적으로 폭주)` : num === 1.0 ? '1.0 (푸아송 무작위와 동일)' : `${num} (완만한 변동)`;
              }
              syncAndPreview();
            }
            smoothnessSlider.addEventListener("input", function() {
              updateSmoothness(smoothnessSlider.value);
            });
            smoothnessInput.addEventListener("input", function() {
              updateSmoothness(smoothnessInput.value);
            });
          }

          // 4. Fixed Schedule 입력 이벤트
          if (traceFileInput) {
            traceFileInput.addEventListener("input", function() {
              state.config["input-file"] = traceFileInput.value;
              syncAndPreview();
            });
          }
          if (traceCapSlider && traceCapInput) {
            traceCapSlider.addEventListener("input", function() {
              traceCapInput.value = traceCapSlider.value;
              state.config["concurrency"] = traceCapSlider.value;
              syncAndPreview();
            });
            traceCapInput.addEventListener("input", function() {
              const val = Math.max(1, parseInt(traceCapInput.value, 10) || 1);
              if (val <= 200) traceCapSlider.value = val;
              state.config["concurrency"] = String(val);
              syncAndPreview();
            });
          }
          if (traceIdleGapSlider && traceIdleGapInput) {
            traceIdleGapSlider.addEventListener("input", function() {
              traceIdleGapInput.value = traceIdleGapSlider.value;
              state.config["trace-idle-gap-cap-seconds"] = traceIdleGapSlider.value;
              syncAndPreview();
            });
            traceIdleGapInput.addEventListener("input", function() {
              const val = Math.max(0, parseInt(traceIdleGapInput.value, 10) || 0);
              if (val <= 60) traceIdleGapSlider.value = val;
              state.config["trace-idle-gap-cap-seconds"] = String(val);
              syncAndPreview();
            });
          }
          if (traceAutoOffsetCheckbox) {
            traceAutoOffsetCheckbox.addEventListener("change", function() {
              state.config["fixed-schedule-auto-offset"] = String(traceAutoOffsetCheckbox.checked);
              syncAndPreview();
            });
          }

          // 5. Concurrency Ramp 입력 이벤트 - 실제 CLI 플래그가 아니라 startRampQueue()가
          // 쓸 "_ramp-*" 스테이징 값만 갱신한다(밑줄 시작 키는 buildCommand가 미리보기에서
          // 걸러낸다 - applyLoadTypeConfig의 concurrency-ramp 분기 주석 참고).
          if (rampMinSlider && rampMinInput) {
            // "concurrency"는 실제 스윕 실행(startRampQueue)에는 안 쓰이지만(단계마다
            // _ramp-min 기준으로 다시 계산됨), 미리보기 명령어(buildCommand)에 보이는
            // --concurrency 값이 시작 사용자를 바꿔도 안 따라오면 "미리보기랑 실제가 다름"
            // 같은 혼란을 준다 - 같이 맞춰준다.
            rampMinSlider.addEventListener("input", function() {
              rampMinInput.value = rampMinSlider.value;
              state.config["_ramp-min"] = rampMinSlider.value;
              state.config["concurrency"] = rampMinSlider.value;
              syncAndPreview();
            });
            rampMinInput.addEventListener("input", function() {
              const val = Math.max(1, parseInt(rampMinInput.value, 10) || 1);
              if (val <= 50) rampMinSlider.value = val;
              state.config["_ramp-min"] = String(val);
              state.config["concurrency"] = String(val);
              syncAndPreview();
            });
          }
          if (rampStepSizeSlider && rampStepSizeInput) {
            rampStepSizeSlider.addEventListener("input", function() {
              rampStepSizeInput.value = rampStepSizeSlider.value;
              state.config["_ramp-step"] = rampStepSizeSlider.value;
              syncAndPreview();
            });
            rampStepSizeInput.addEventListener("input", function() {
              const val = Math.max(1, parseInt(rampStepSizeInput.value, 10) || 1);
              if (val <= 50) rampStepSizeSlider.value = val;
              state.config["_ramp-step"] = String(val);
              syncAndPreview();
            });
          }
          if (rampMaxSlider && rampMaxInput) {
            rampMaxSlider.addEventListener("input", function() {
              rampMaxInput.value = rampMaxSlider.value;
              state.config["_ramp-max"] = rampMaxSlider.value;
              syncAndPreview();
            });
            rampMaxInput.addEventListener("input", function() {
              const val = Math.max(2, parseInt(rampMaxInput.value, 10) || 2);
              if (val <= 500) rampMaxSlider.value = val;
              state.config["_ramp-max"] = String(val);
              syncAndPreview();
            });
          }
          if (rampHoldSlider && rampHoldInput) {
            // "_ramp-hold-sec"뿐 아니라 실제 CLI에 쓰이는 "benchmark-duration"도 같이
            // 갱신해야 한다 - applyLoadTypeConfig는 탭 전환/최초 진입 때만 다시 계산해서
            // 넣어주므로, 탭을 안 바꾸고 이 슬라이더만 조정하면 실제 실행값이 미리보기와
            // 어긋난 채로 굳어버리는 문제가 있었다(100+ 케이스 퍼징 관례에 따라 직접
            // 코드리뷰로 발견 - "확인하고 실행" 문구가 실제 값과 안 맞는 것과 같은 종류).
            rampHoldSlider.addEventListener("input", function() {
              rampHoldInput.value = rampHoldSlider.value;
              state.config["_ramp-hold-sec"] = rampHoldSlider.value;
              state.config["benchmark-duration"] = rampHoldSlider.value;
              syncAndPreview();
            });
            rampHoldInput.addEventListener("input", function() {
              const val = Math.max(1, parseInt(rampHoldInput.value, 10) || 1);
              if (val <= 120) rampHoldSlider.value = val;
              state.config["_ramp-hold-sec"] = String(val);
              state.config["benchmark-duration"] = String(val);
              syncAndPreview();
            });
          }
          if (rampStopLatencyEnable) {
            rampStopLatencyEnable.addEventListener("change", function() {
              state.config["_ramp-stop-latency-enable"] = String(rampStopLatencyEnable.checked);
              if (rampStopLatencyRow) rampStopLatencyRow.style.display = rampStopLatencyEnable.checked ? "flex" : "none";
              syncAndPreview();
            });
          }
          if (rampStopLatencySlider && rampStopLatencyInput) {
            rampStopLatencySlider.addEventListener("input", function() {
              rampStopLatencyInput.value = rampStopLatencySlider.value;
              state.config["_ramp-stop-latency-sec"] = rampStopLatencySlider.value;
              syncAndPreview();
            });
            rampStopLatencyInput.addEventListener("input", function() {
              const val = Math.max(1, parseInt(rampStopLatencyInput.value, 10) || 1);
              if (val <= 30) rampStopLatencySlider.value = val;
              state.config["_ramp-stop-latency-sec"] = String(val);
              syncAndPreview();
            });
          }
          if (rampStopPlateauEnable) {
            rampStopPlateauEnable.addEventListener("change", function() {
              state.config["_ramp-stop-plateau-enable"] = String(rampStopPlateauEnable.checked);
              if (rampStopPlateauRow) rampStopPlateauRow.style.display = rampStopPlateauEnable.checked ? "flex" : "none";
              syncAndPreview();
            });
          }
          if (rampStopPlateauSlider && rampStopPlateauInput) {
            rampStopPlateauSlider.addEventListener("input", function() {
              rampStopPlateauInput.value = rampStopPlateauSlider.value;
              state.config["_ramp-stop-plateau-pct"] = rampStopPlateauSlider.value;
              syncAndPreview();
            });
            rampStopPlateauInput.addEventListener("input", function() {
              const val = Math.max(0, parseInt(rampStopPlateauInput.value, 10) || 0);
              if (val <= 30) rampStopPlateauSlider.value = val;
              state.config["_ramp-stop-plateau-pct"] = String(val);
              syncAndPreview();
            });
          }
          if (rampPacingEnable) {
            rampPacingEnable.addEventListener("change", function() {
              if (rampPacingBox) rampPacingBox.style.display = rampPacingEnable.checked ? "flex" : "none";
              syncAndPreview();
            });
          }
          if (rampThinktimeSlider && rampThinktimeInput) {
            rampThinktimeSlider.addEventListener("input", function() {
              rampThinktimeInput.value = rampThinktimeSlider.value;
              syncAndPreview();
            });
            rampThinktimeInput.addEventListener("input", function() {
              const val = Math.max(0, parseInt(rampThinktimeInput.value, 10) || 0);
              if (val <= 10000) rampThinktimeSlider.value = val;
              syncAndPreview();
            });
          }

          // 6. 타임라인 (종료 조건 & 드레인 시간)
          panel.querySelectorAll('input[name="w3-term-type"]').forEach(function(r) {
            r.addEventListener("change", function() {
              const byTime = r.value === "time";
              if (timeGroup) timeGroup.style.display = byTime ? "flex" : "none";
              if (countGroup) countGroup.style.display = byTime ? "none" : "flex";
              if (byTime) {
                delete state.config["request-count"];
                state.config["benchmark-duration"] = timeInput ? timeInput.value || "120" : "120";
              } else {
                delete state.config["benchmark-duration"];
                state.config["request-count"] = countInput ? countInput.value || "30" : "30";
              }
              syncRampSliderMax();
              syncAndPreview();
            });
          });
          syncRampSliderMax(); // 패널을 처음 열 때도 현재 지속시간 기준으로 램프 상한을 맞춰둔다

          if (timeSlider && timeInput) {
            timeSlider.addEventListener("input", function() {
              timeInput.value = timeSlider.value;
              state.config["benchmark-duration"] = timeSlider.value;
              syncRampSliderMax();
              syncAndPreview();
            });
            timeInput.addEventListener("input", function() {
              const val = Math.max(5, parseInt(timeInput.value, 10) || 5);
              if (val <= 1800) timeSlider.value = val;
              state.config["benchmark-duration"] = String(val);
              syncRampSliderMax();
              syncAndPreview();
            });
          }
          if (countSlider && countInput) {
            countSlider.addEventListener("input", function() {
              countInput.value = countSlider.value;
              state.config["request-count"] = countSlider.value;
              syncAndPreview();
            });
            countInput.addEventListener("input", function() {
              const val = Math.max(1, parseInt(countInput.value, 10) || 1);
              if (val <= 1000) countSlider.value = val;
              state.config["request-count"] = String(val);
              syncAndPreview();
            });
          }
          if (graceInput) {
            graceInput.addEventListener("input", function() {
              state.config["benchmark-grace-period"] = graceInput.value;
              syncAndPreview();
            });
          }

          // 파일 브라우저 버튼 바인딩
          panel.querySelectorAll(".btn-browse").forEach(function(btn) {
            btn.addEventListener("click", function() {
              const targetId = btn.dataset.target;
              if (typeof window.openFileBrowser === "function") {
                window.openFileBrowser({
                  mode: btn.dataset.mode || "file",
                  onSelect: function(selectedPath) {
                    const input = document.getElementById(targetId);
                    if (input) {
                      input.value = selectedPath;
                      input.dispatchEvent(new Event("input"));
                    }
                  }
                });
              }
            });
          });

          // 초기 그래프 및 예상치 렌더링 - 사용자가 슬라이더를 하나도 안 건드리고 바로
          // "다음"을 눌러도, 화면에 보이는 기본값(예: Concurrency 10명)이 실제로
          // state.config에 반영되도록 현재 활성 탭 기준으로 한 번 채워준다.
          applyLoadTypeConfig(currentLoadType);
          syncAndPreview();
        }, 0);

      } else if (i === 2) {
        // Step 03: Dataset type + token length sliders & number inputs
        const synthInput = state.config["synthetic-input-tokens-mean"] || "200";
        const synthOutput = state.config["output-tokens-mean"] || "200";
        const isCustomFile = !!state.config["input-file"] && state.config["fixed-schedule"] !== "true";
        // 레코딩(1단계 "레코딩으로 자동 설정")을 거쳤으면(저장된 --config가 있거나, 아직
        // "이 설정 사용하기"는 안 눌렀어도 curl 분석까지는 끝났으면) "레코딩된 그대로 전송"
        // 카드를 보여준다 - 레코딩을 안 거친 사용자에게는 의미 없는 선택지라 안 보여준다.
        const hasRecordedSource = !!(state.config["config"] || (state.recording.analysis && state.recording.analysis.promptValue));
        const isRecordedVerbatim = hasRecordedSource && !isCustomFile;

        panel.innerHTML = `
        <div style="display:grid;grid-template-columns:${hasRecordedSource ? "1fr 1fr 1fr" : "1fr 1fr"};gap:12px">
          <div class="load-type-card ${!isCustomFile && !isRecordedVerbatim ? 'active' : ''}" id="w3-data-synth" style="cursor:pointer">
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
              <span style="font-size:15px;font-weight:700">합성 텍스트 (Synthetic)</span>
              <span class="tag tag-accent" style="margin-left:auto;font-size:10px">추천</span>
            </div>
            <span style="font-size:13px;opacity:.75">지정한 토큰 길이에 정확히 맞춰 생성됩니다. 재현 가능하고 준비할 데이터가 없습니다.</span>
          </div>
          <div class="load-type-card ${isCustomFile ? 'active' : ''}" id="w3-data-file" style="cursor:pointer">
            <div style="margin-bottom:6px"><span style="font-size:15px;font-weight:700">내 파일 사용 (Custom JSONL)</span></div>
            <span style="font-size:13px;opacity:.75">실제 프롬프트 JSONL 파일. 길이는 슬라이더가 아니라 데이터셋 내용이 결정합니다.</span>
          </div>
          ${hasRecordedSource ? `
          <div class="load-type-card ${isRecordedVerbatim ? 'active' : ''}" id="w3-data-recorded" style="cursor:pointer">
            <div style="margin-bottom:6px"><span style="font-size:15px;font-weight:700">레코딩된 그대로 전송</span></div>
            <span style="font-size:13px;opacity:.75">캡처한 요청을 변형 없이 매번 똑같이 반복 전송합니다.</span>
          </div>` : ""}
        </div>

        <!-- 1. 합성 텍스트 토큰 길이 설정 -->
        <div id="w3-token-sliders" style="display:${!isCustomFile ? 'flex' : 'none'};gap:28px;border-top:1px solid var(--color-divider);padding-top:18px">
          <div style="flex:1;display:flex;flex-direction:column;gap:8px">
            <div style="display:flex;align-items:center;justify-content:space-between">
              <div style="display:flex;align-items:baseline;gap:8px">
                <span style="font-size:13px;font-weight:600">입력 프롬프트 길이</span>
                <span style="font-size:11.5px;opacity:.55">토큰 ≈ <span id="w3-input-words">${Math.round(Number(synthInput) * 0.75)}</span> 단어</span>
              </div>
              <div style="display:flex;align-items:center;gap:6px">
                <input type="number" class="input mono" id="w3-input-num" min="1" max="128000" step="10" value="${escapeHtml(synthInput)}" style="width:85px;font-size:16px;text-align:right;font-weight:700;color:var(--color-accent-700);padding:4px 8px" />
                <span style="font-size:13px;opacity:.7">토큰</span>
              </div>
            </div>
            <input type="range" class="concurrency-slider" id="w3-input-slider" min="50" max="32000" step="50" value="${escapeHtml(synthInput)}" />
            <div class="concurrency-slider-ticks"><span>50 (짧은질문)</span><span>2K (RAG/문서)</span><span>8K</span><span>16K</span><span>32K (긴문맥)</span></div>
          </div>
          <div style="flex:1;display:flex;flex-direction:column;gap:8px">
            <div style="display:flex;align-items:center;justify-content:space-between">
              <div style="display:flex;align-items:baseline;gap:8px">
                <span style="font-size:13px;font-weight:600">출력 응답 길이</span>
                <span style="font-size:11.5px;opacity:.55">생성할 토큰 수</span>
              </div>
              <div style="display:flex;align-items:center;gap:6px">
                <input type="number" class="input mono" id="w3-output-num" min="1" max="16000" step="10" value="${escapeHtml(synthOutput)}" style="width:85px;font-size:16px;text-align:right;font-weight:700;color:var(--color-accent-700);padding:4px 8px" />
                <span style="font-size:13px;opacity:.7">토큰</span>
              </div>
            </div>
            <input type="range" class="concurrency-slider" id="w3-output-slider" min="50" max="4000" step="50" value="${escapeHtml(synthOutput)}" />
            <div class="concurrency-slider-ticks"><span>50 (단답)</span><span>200 (일반응답)</span><span>500</span><span>1000</span><span>4000 (긴응답)</span></div>
            <label style="font-size:12.5px;display:flex;align-items:center;gap:8px;margin-top:6px">
              <input type="checkbox" id="w3-ignore-eos" checked /> 모든 응답이 이 길이에 도달하도록 강제 (ignore_eos)
            </label>
          </div>
        </div>

        <!-- 2. 내 파일 사용 설정 -->
        <div id="w3-file-section" style="display:${isCustomFile ? 'flex' : 'none'};flex-direction:column;gap:8px;border-top:1px solid var(--color-divider);padding-top:16px">
          <label style="font-size:13px;font-weight:600">프롬프트 JSONL 파일 경로</label>
          <div style="display:flex;gap:8px">
            <input class="input mono" id="w3-file-path" placeholder="prompts.jsonl 또는 ./data/prompts.jsonl" value="${escapeHtml(state.config['input-file'] || '')}" style="flex:1" />
            <button type="button" class="btn btn-secondary btn-browse" data-target="w3-file-path" data-mode="file">찾아보기</button>
          </div>
          <span style="font-size:11.5px;opacity:.6">파일의 각 줄이 하나의 JSON 오브젝트입니다. 예: {"text": "질문 내용"} (이미지 포함 시 {"text": "...", "image": "경로"}). <b>.txt 파일(한 줄에 질문 하나씩)을 고르면 자동으로 JSONL로 변환해줍니다.</b></span>
          ${state.config["config"] ? '<p style="margin:0;font-size:11.5px;opacity:.65;line-height:1.5">레코딩 기반 설정(--config)을 쓰는 중이라 이 필드는 비어 보여도 정상입니다 - "이 설정 사용하기"를 누른 시점의 파일 경로가 그 설정 파일 안(dataset.path)에 이미 들어가 있습니다. 다른 파일로 바꾸려면 여기 다시 입력한 뒤 레코딩 패널에서 "이 설정 사용하기"를 다시 눌러주세요.</p>' : ""}
          <div class="field" style="margin-top:4px;max-width:280px">
            <label style="font-size:12px;font-weight:600">데이터셋 순서</label>
            <select class="input" id="w3-dataset-order" style="font-size:13px">
              <option value="">기본값 (자동)</option>
              <option value="sequential" ${state.config["dataset-sampling-strategy"] === "sequential" ? "selected" : ""}>순차 - 파일에 적힌 순서 그대로</option>
              <option value="random" ${state.config["dataset-sampling-strategy"] === "random" ? "selected" : ""}>랜덤 - 매번 무작위로 뽑음(중복 가능)</option>
              <option value="shuffle" ${state.config["dataset-sampling-strategy"] === "shuffle" ? "selected" : ""}>셔플 - 섞어서 한 번씩, 다 쓰면 다시 섞음</option>
            </select>
            <span style="font-size:11px;opacity:.6">비워두면 aiperf 기본값(파일 데이터셋은 순차)을 씁니다.</span>
          </div>
        </div>

        <!-- 3. 레코딩된 그대로 전송 - 레코딩(curl 분석)을 거친 경우에만 뜬다. "내 파일 사용"과
             달리 aiperf가 매번 같은 값을 그대로 반복 전송한다(레코딩 시 캡처한 실제 값). -->
        <div id="w3-data-recorded-section" style="display:${isRecordedVerbatim ? 'flex' : 'none'};flex-direction:column;gap:6px;border-top:1px solid var(--color-divider);padding-top:16px">
          <span style="font-size:11.5px;opacity:.7;line-height:1.6">레코딩 패널(1단계 "레코딩으로 자동 설정")에서 캡처한 요청 본문을 그대로, 매 요청마다 똑같이 반복 전송합니다 - 변형 없이 실제 트래픽을 재현하고 싶을 때 씁니다. 다른 파일이나 합성 텍스트로 바꾸려면 위/아래 카드를 다시 선택하세요.</span>
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--color-divider);padding-top:16px">
          <div style="display:flex;align-items:center;gap:10px">
            <h6 style="margin:0">보낼 요청 미리보기</h6>
            <span class="tag tag-outline mono" id="w3-req-preview-badge" style="font-size:11px">1 / ${escapeHtml(String(state.config["request-count"] || 30))}</span>
          </div>
          <div id="w3-file-json-warning" style="display:none;padding:9px 12px;border:1px solid var(--color-bad);background:color-mix(in srgb, var(--color-bad) 8%, transparent);color:var(--color-bad);font-size:12px;line-height:1.6"></div>
          <div class="mono" id="w3-req-preview" style="margin:0;padding:12px;border:1px solid var(--color-divider);background:var(--color-surface);font-size:11.5px;line-height:1.8;white-space:pre-wrap;color:var(--color-text);max-height:380px;overflow-y:auto">{"messages":[{"role":"user","content":"Cargo bay manifest revision …"}],\n "max_tokens":${escapeHtml(synthOutput)},"stream":true,"ignore_eos":true}</div>
          <span style="font-size:11.5px;opacity:.6" id="w3-tokenizer-estimate">모델 자체 토크나이저로 측정한 실제 길이 ≈ ${Math.round(Number(synthInput) * 1.015)} 토큰.</span>
        </div>`;

        setTimeout(function() {
          const inputSlider = document.getElementById("w3-input-slider");
          const inputNum = document.getElementById("w3-input-num");
          const inputWords = document.getElementById("w3-input-words");
          const outputSlider = document.getElementById("w3-output-slider");
          const outputNum = document.getElementById("w3-output-num");
          const ignoreEos = document.getElementById("w3-ignore-eos");
          const synthCard = document.getElementById("w3-data-synth");
          const fileCard = document.getElementById("w3-data-file");
          const recordedCard = document.getElementById("w3-data-recorded");
          const tokenSliders = document.getElementById("w3-token-sliders");
          const fileSection = document.getElementById("w3-file-section");
          const recordedSection = document.getElementById("w3-data-recorded-section");
          const filePathInput = document.getElementById("w3-file-path");
          const datasetOrderSelect = document.getElementById("w3-dataset-order");
          const preview = document.getElementById("w3-req-preview");
          const previewBadge = document.getElementById("w3-req-preview-badge");
          const fileJsonWarning = document.getElementById("w3-file-json-warning");
          const tokEst = document.getElementById("w3-tokenizer-estimate");

          // "내 파일 사용" 모드일 때 실제 파일 내용을 서버에서 읽어와 미리보기에 보여준다
          // (합성 텍스트의 고정 예시 문구가 그대로 남아있던 문제 수정). 예전엔 첫 레코드
          // 한 건만 보여줬는데, 선택한 파일에 실제로 뭐가 들어있는지 전체를 보고 싶다는
          // 요청 반영 - /api/file-preview가 이제 여러 건(entries)을 내려주므로 전부 나열한다
          // (서버 쪽에 바이트/줄 수 상한이 있어 아주 큰 파일은 앞부분만 온다 - 그럴 땐
          // "더 있음" 안내를 같이 보여준다). 타이핑 중 계속 요청이 쌓이지 않도록 디바운스하고,
          // 응답이 늦게 와도 그 사이 파일 경로가 또 바뀌었으면(reqId 불일치) 낡은 응답으로
          // 덮어쓰지 않는다.
          let filePreviewTimer = null;
          let filePreviewReqId = 0;
          function scheduleFilePreview() {
            if (!preview) return;
            const filePath = filePathInput ? filePathInput.value.trim() : "";
            clearTimeout(filePreviewTimer);
            if (fileJsonWarning) fileJsonWarning.style.display = "none";
            if (!filePath) {
              preview.textContent = "파일 경로를 입력하거나 찾아보기로 선택하세요.";
              if (previewBadge) previewBadge.textContent = "0 / 0";
              return;
            }
            preview.textContent = "불러오는 중...";
            const myReqId = ++filePreviewReqId;
            filePreviewTimer = setTimeout(function() {
              fetch("/api/file-preview?path=" + encodeURIComponent(filePath))
                .then((r) => r.json())
                .then((data) => {
                  if (myReqId !== filePreviewReqId) return;
                  if (data.error) { preview.textContent = "⚠ " + data.error; if (previewBadge) previewBadge.textContent = "0 / 0"; return; }
                  if (data.empty) { preview.textContent = "(파일에 내용이 없습니다)"; if (previewBadge) previewBadge.textContent = "0 / 0"; return; }
                  const entries = data.entries || [];
                  if (previewBadge) {
                    previewBadge.textContent = entries.length + " / " + data.totalEntries +
                      (data.truncatedByLineCap || data.truncatedByByteCap ? "+ (파일이 커서 일부만 표시)" : "");
                  }
                  // 실제 실행(aiperf dataset/loader/base_loader.py)이 이 파일을 그대로 한 줄씩
                  // JSON으로 파싱하다가 실패하면 그 시점에야 "Invalid JSON in dataset file ...
                  // at line N" 오류로 테스트 자체가 실패한다 - 테스트를 실제로 돌려보기 전에는
                  // 몰랐던 문제라 시간 낭비가 컸다(사용자 요청 반영). 여기서 서버가 파일을 미리
                  // 읽어 같은 방식(줄 번호도 aiperf와 동일하게 빈 줄 포함해서 셈)으로 검사한
                  // 결과를 실행 전에 미리 보여준다.
                  const errorLines = data.errorLines || [];
                  const errorCount = data.errorCount || 0;
                  if (fileJsonWarning) {
                    if (errorCount) {
                      const shown = errorLines.slice(0, 8).join(", ");
                      const more = errorCount > errorLines.slice(0, 8).length ? ` 외 ${errorCount - errorLines.slice(0, 8).length}개` : "";
                      const scanNote = data.fullScanCapped ? " (파일이 너무 커서 앞부분만 검사했습니다)" : "";
                      fileJsonWarning.style.display = "";
                      fileJsonWarning.innerHTML = `⚠ <b>${errorCount}개 줄이 올바른 JSON이 아닙니다</b> (${escapeHtml(shown)}${more}번째 줄)${scanNote} - 이대로 실행하면 aiperf가 데이터셋을 읽는 단계에서 바로 실패합니다. 먼저 파일을 열어 해당 줄을 확인·수정하세요 (각 줄은 <code>{"text": "..."}</code> 형태여야 합니다).`;
                    } else {
                      fileJsonWarning.style.display = "none";
                    }
                  }
                  // 예전엔 줄마다 "파일 N번째 줄" 딱지 + 들여쓴 JSON 전체를 펼쳐 보여줘서,
                  // 파일 하나에 수십~수백 줄만 있어도 미리보기가 한없이 길어지고 정작 각
                  // 줄에 실제로 무슨 질문이 들어있는지는 눈에 잘 안 들어왔다(사용자 지적) -
                  // 줄번호 | 실제 텍스트 한 줄짜리 표로 바꿔서 한눈에 쭉 훑어볼 수 있게 한다.
                  // {"text": "..."} 형태면 그 문자열만 뽑아 보여주고, 그 외의(이미지 포함 등)
                  // 모양이면 JSON을 한 줄로 압축해서 보여준다 - 원본 JSON 전체는 그대로 필요한
                  // 사람도 있으니 title 속성(hover)에 남겨둔다.
                  preview.innerHTML = entries.length
                    ? '<table style="width:100%;border-collapse:collapse">' + entries.map(function(entry) {
                        const isBad = !!entry.parseError;
                        let text;
                        if (!isBad && entry.parsed && typeof entry.parsed === "object" && typeof entry.parsed.text === "string") {
                          text = entry.parsed.text;
                        } else if (!isBad && entry.parsed !== null && entry.parsed !== undefined) {
                          text = JSON.stringify(entry.parsed);
                        } else {
                          text = entry.raw;
                        }
                        const fullTitle = escapeHtml(entry.parsed !== null && entry.parsed !== undefined ? JSON.stringify(entry.parsed, null, 1) : entry.raw);
                        const cellHtml = isBad
                          ? escapeHtml(text) + ' <span style="color:var(--color-bad)">⚠' + (entry.parseError ? " " + escapeHtml(entry.parseError) : "") + '</span>'
                          : '"' + escapeHtml(text) + '"';
                        return '<tr' + (isBad ? ' style="background:color-mix(in srgb, var(--color-bad) 8%, transparent)"' : '') + '>' +
                          '<td style="padding:3px 10px 3px 0;text-align:right;opacity:.45;vertical-align:top;white-space:nowrap">' + entry.lineNumber + '</td>' +
                          '<td style="padding:3px 10px;opacity:.3;vertical-align:top">|</td>' +
                          // 이 칸은 실제 질문 본문(자연어, 한글 포함)이라 부모(#w3-req-preview)의
                          // .mono 고정폭 글꼴을 그대로 물려받으면 안 된다 - monospace 서체
                          // 스택엔 한글 글리프가 없어서 한글만 브라우저가 임의로 고른 다른
                          // 폰트로 튀어 보인다(사용자가 실제로 화면 캡처해서 지적). 줄번호/구분선
                          // 칸은 숫자/기호뿐이라 그대로 둬도 상관없다.
                          '<td style="padding:3px 0;word-break:break-word;vertical-align:top;font-family:var(--font-body)" title="' + fullTitle + '">' + cellHtml + '</td>' +
                          '</tr>';
                      }).join("") + '</table>'
                    : "(표시할 내용이 없습니다)";
                })
                .catch((e) => { if (myReqId === filePreviewReqId) { preview.textContent = "⚠ 미리보기를 불러오지 못했습니다: " + e.message; if (previewBadge) previewBadge.textContent = "0 / 0"; } });
            }, 300);
          }

          function currentDataMode() {
            if (recordedCard && recordedCard.classList.contains("active")) return "recorded";
            if (fileCard && fileCard.classList.contains("active")) return "file";
            return "synth";
          }

          // "내 파일 사용" + 레코딩 기반 --config가 동시에 켜져 있을 때 - YAML은 "이 설정
          // 사용하기"를 눌렀던 그 순간의 input-file 값으로 한 번 구워져서 저장되고, 그 뒤에
          // 여기서 파일 경로/정렬 방식을 바꿔도 YAML은 저절로 안 바뀐다. --config가 있으면
          // 그 안의 dataset 섹션이 CLI --input-file/--dataset-sampling-strategy보다 항상
          // 우선하므로(이미 확인된 aiperf 동작), 파일을 나중에 바꾼 게 조용히 무시되고
          // "처음 레코딩했던 문장만 반복 전송"되는 버그로 실제 재현됨. "레코딩된 그대로 전송"
          // 카드가 이미 쓰는 것과 동일한 방법(recUseBtn 재클릭)으로 YAML을 다시 구워서
          // 항상 최신 파일 경로/정렬 방식을 반영하게 한다. 타이핑마다 재저장 요청이 쌓이지
          // 않도록 디바운스한다.
          let recordedYamlRegenTimer = null;
          function scheduleRecordedYamlRegenForFileMode(immediate) {
            if (currentDataMode() !== "file") return;
            if (!state.config["config"]) return; // 레코딩 기반이 아니면 --input-file이 그대로 정상 동작하니 해당 없음
            if (!state.recording.analysis) return;
            const fire = () => {
              // 디바운스 대기(600ms) 도중에 사용자가 "합성 텍스트"/"레코딩된 그대로 전송"
              // 카드로 모드를 바꿔버렸을 수 있다 - 예약 시점엔 file 모드였어도 실제로 쏠
              // 시점엔 아닐 수 있으므로 여기서 한 번 더 확인한다(그 사이 setDataType이
              // input-file을 이미 지웠을 수도 있어, 다시 확인 안 하면 엉뚱하게 프롬프트 1건
              // 모드로 되돌리는 재클릭이 나갈 수 있음).
              if (currentDataMode() !== "file") return;
              const btn = document.querySelector('.w3-step-panel[data-step="0"] #w3-rec-use');
              if (btn && !btn.disabled) btn.click();
            };
            clearTimeout(recordedYamlRegenTimer);
            if (immediate) fire();
            else recordedYamlRegenTimer = setTimeout(fire, 600);
          }

          function updatePreview() {
            const inp = inputNum ? inputNum.value : (inputSlider ? inputSlider.value : synthInput);
            const out = outputNum ? outputNum.value : (outputSlider ? outputSlider.value : synthOutput);
            const eos = ignoreEos && ignoreEos.checked;
            const mode = currentDataMode();

            if (mode === "synth") {
              state.config["synthetic-input-tokens-mean"] = String(inp);
              state.config["output-tokens-mean"] = String(out);
              delete state.config["input-file"];
              delete state.config["custom-dataset-type"];
              delete state.config["dataset-sampling-strategy"];
            } else if (mode === "file") {
              delete state.config["synthetic-input-tokens-mean"];
              delete state.config["output-tokens-mean"];
              if (filePathInput && filePathInput.value) {
                state.config["input-file"] = filePathInput.value;
                state.config["custom-dataset-type"] = "single-turn";
              }
              if (datasetOrderSelect && datasetOrderSelect.value) state.config["dataset-sampling-strategy"] = datasetOrderSelect.value;
              else delete state.config["dataset-sampling-strategy"];
            } else {
              // "레코딩된 그대로 전송" - 캡처된 프롬프트 1건이 그대로 쓰이게 다른 모드의
              // 흔적을 전부 지운다. (이 주석은 예전엔 "input-file은 setDataType()이 이미
              // 지웠다"고 돼 있었지만 실제로는 그 어디서도 지워지지 않고 있었다 - "내 파일
              // 사용"에서 이 모드로 바로 전환하면 낡은 input-file 값이 그대로 남아있다가,
              // 재생성되는 레코딩 YAML에 방금 나간 파일 경로가 다시 구워지는 실제 버그로
              // 이어졌다. 여기서 직접 지운다.)
              delete state.config["input-file"];
              delete state.config["custom-dataset-type"];
              delete state.config["synthetic-input-tokens-mean"];
              delete state.config["output-tokens-mean"];
              delete state.config["dataset-sampling-strategy"];
            }

            if (eos) state.config["extra-inputs"] = "ignore_eos:true";
            else delete state.config["extra-inputs"];

            document.querySelectorAll("#opt-synthetic-input-tokens-mean").forEach(el => el.value = inp);
            document.querySelectorAll("#opt-output-tokens-mean").forEach(el => el.value = out);

            if (mode === "synth") {
              if (inputWords) inputWords.textContent = String(Math.round(Number(inp) * 0.75));
              if (tokEst) tokEst.textContent = `모델 자체 토크나이저로 측정한 실제 길이 ≈ ${Math.round(Number(inp) * 1.015)} 토큰.`;
              const obj = { "messages": [{"role": "user", "content": "Cargo bay manifest revision …"}], "max_tokens": Number(out), "stream": true };
              if (eos) obj.ignore_eos = true;
              if (preview) preview.textContent = JSON.stringify(obj, null, 1);
              if (previewBadge) previewBadge.textContent = "1 / " + (state.config["request-count"] || 30);
            } else if (mode === "file") {
              if (tokEst) tokEst.textContent = "";
              scheduleFilePreview();
            } else {
              // 레코딩 본문 템플릿의 {{text}}를 캡처된 실제 값(promptValue)으로 채워서
              // "실제로 매번 전송될 그 본문"을 그대로 보여준다.
              if (tokEst) tokEst.textContent = "";
              const analysis = state.recording.analysis;
              const promptValue = analysis && analysis.promptValue;
              const template = state.recording.bodyTemplateText || "";
              let renderedBody = template;
              if (promptValue && template.indexOf("{{text}}") !== -1) {
                const escapedForJson = JSON.stringify(promptValue).slice(1, -1);
                renderedBody = template.split("{{text}}").join(escapedForJson);
              }
              if (preview) preview.textContent = renderedBody || "(레코딩 패널에서 아직 분석된 요청 본문이 없습니다)";
              if (previewBadge) previewBadge.textContent = "고정 1건 반복";
            }
            recomputeRequiredFields(); schedulePreview(); updateCommandPreview();
          }

          if (inputSlider && inputNum) {
            inputSlider.addEventListener("input", function() {
              inputNum.value = inputSlider.value;
              updatePreview();
            });
            inputNum.addEventListener("input", function() {
              const val = parseInt(inputNum.value, 10) || 50;
              if (val <= 32000) inputSlider.value = val;
              updatePreview();
            });
          }

          if (outputSlider && outputNum) {
            outputSlider.addEventListener("input", function() {
              outputNum.value = outputSlider.value;
              updatePreview();
            });
            outputNum.addEventListener("input", function() {
              const val = parseInt(outputNum.value, 10) || 50;
              if (val <= 4000) outputSlider.value = val;
              updatePreview();
            });
          }

          if (ignoreEos) ignoreEos.addEventListener("change", updatePreview);

          // .txt(한 줄에 질문 하나)를 고르면 매번 손으로 {"text": "..."}로 감싸는 게
          // 귀찮다는 요청 반영 - 자동으로 서버에 변환을 맡기고, 실제 실행에는 변환된
          // .jsonl 경로를 쓴다. 미리보기/유효성 검사도 항상 "실제로 쓰일 파일" 기준으로
          // 돌아가게, 원본 .txt가 아니라 변환된 파일 경로로 바꾼 뒤에 나머지 흐름을 그대로 이어간다.
          function afterFilePathApplied() {
            scheduleFilePreview();
            recomputeRequiredFields(); schedulePreview(); updateCommandPreview();
            scheduleRecordedYamlRegenForFileMode(false);
          }
          function autoConvertTxtDataset(rawPath) {
            if (preview) preview.textContent = ".txt 파일 감지 - 한 줄당 질문 하나로 보고 JSONL로 자동 변환하는 중...";
            fetch("/api/convert-txt-dataset", {
              method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: rawPath }),
            })
              .then((r) => r.json())
              .then((data) => {
                if (data.error) {
                  toast("txt 파일 자동 변환 실패: " + data.error);
                  if (preview) preview.textContent = "⚠ " + data.error;
                  return;
                }
                filePathInput.value = data.convertedPath;
                state.config["input-file"] = data.convertedPath;
                state.config["custom-dataset-type"] = "single-turn";
                toast(`.txt 파일의 ${data.lineCount}개 줄을 JSONL로 자동 변환했습니다 → ${data.convertedPath}`);
                afterFilePathApplied();
              })
              .catch((e) => toast("txt 파일 변환 중 오류: " + (e.message || e)));
          }
          if (filePathInput) {
            filePathInput.addEventListener("input", function() {
              const raw = filePathInput.value.trim();
              if (raw) {
                if (/\.txt$/i.test(raw)) {
                  autoConvertTxtDataset(raw);
                  return; // autoConvertTxtDataset가 완료되면 스스로 state.config/미리보기를 채운다
                }
                state.config["input-file"] = filePathInput.value;
                state.config["custom-dataset-type"] = "single-turn";
              } else {
                delete state.config["input-file"];
                delete state.config["custom-dataset-type"];
              }
              afterFilePathApplied();
            });
          }

          if (datasetOrderSelect) {
            datasetOrderSelect.addEventListener("change", function() {
              updatePreview();
              scheduleRecordedYamlRegenForFileMode(false);
            });
          }

          function setDataType(mode) {
            if (synthCard) synthCard.classList.toggle("active", mode === "synth");
            if (fileCard) fileCard.classList.toggle("active", mode === "file");
            if (recordedCard) recordedCard.classList.toggle("active", mode === "recorded");
            if (tokenSliders) tokenSliders.style.display = mode === "synth" ? "flex" : "none";
            if (fileSection) fileSection.style.display = mode === "file" ? "flex" : "none";
            if (recordedSection) recordedSection.style.display = mode === "recorded" ? "flex" : "none";
            // updatePreview()가 먼저 state.config를 이번 모드 기준으로 정리해야(input-file을
            // 채우거나 지우거나) 그 아래 레코딩 YAML 재생성(recUseBtn 재클릭)이 방금 지나간
            // 모드의 낡은 값이 아니라 지금 모드의 올바른 값으로 이뤄진다 - 예전엔 "recorded"
            // 분기의 재클릭이 updatePreview()보다 먼저 실행돼서, "내 파일 사용"에서 바로
            // "레코딩된 그대로 전송"으로 넘어갈 때 방금 전 파일 경로가 지워지기도 전에 YAML에
            // 다시 구워지는 실제 버그가 있었다.
            updatePreview();
            if (mode === "recorded") {
              // 레코딩 패널에 저장된 --config를 지금 상태(파일 없음 = 캡처된 프롬프트
              // 그대로 반복 - 바로 위 updatePreview()가 이미 input-file을 지웠음)로 다시
              // 맞춰서 저장한다 - 1단계로 돌아가 "이 설정 사용하기"를 또 누를 필요 없게
              // 여기서 그 버튼을 그대로 눌러준다(실제 버튼과 완전히 같은 로직 재사용).
              const recUseBtnEl = document.querySelector('.w3-step-panel[data-step="0"] #w3-rec-use');
              if (recUseBtnEl && !recUseBtnEl.disabled && state.recording.analysis) {
                recUseBtnEl.click();
              } else if (!state.recording.analysis) {
                toast('레코딩 분석 결과가 없습니다 - 1단계 "레코딩으로 자동 설정"에서 먼저 분석해주세요.');
              }
            } else if (mode === "file" && filePathInput && filePathInput.value) {
              // 실제 재현된 버그: "내 파일 사용" 카드를 막 클릭한 순간에는 아직 파일 경로를
              // 하나도 안 골랐을 수 있다(사용자가 카드 -> 찾아보기/입력 순서로 진행하는 게
              // 자연스러운 흐름) - 그런데 여기서 경로가 비어있는 채로 바로 재구우면, 구울
              // 대상이 없어서(inputFilePath=null) 레코딩 YAML이 "캡처된 프롬프트 1건" 쪽으로
              // 다시 만들어지고, 그 결과 renderWizard()가 이 패널을 다시 그릴 때
              // isCustomFile(=!!state.config["input-file"])이 false라서 "레코딩된 그대로
              // 전송" 카드가 다시 active로 뜨며 "내 파일 사용"을 선택할 수조차 없게 되는
              // 실제 버그로 이어졌다(사용자 재현 확인). 파일 경로가 실제로 있을 때만
              // 재생성한다 - 아직 없으면 카드 전환 자체(위에서 이미 끝남)로 충분하고, 이후
              // 경로를 입력/선택하면 filePathInput의 input 리스너가 알아서 재생성을 예약한다.
              scheduleRecordedYamlRegenForFileMode(true);
            }
          }

          if (synthCard) synthCard.addEventListener("click", function() { setDataType("synth"); });
          if (fileCard) fileCard.addEventListener("click", function() { setDataType("file"); });
          if (recordedCard) recordedCard.addEventListener("click", function() { setDataType("recorded"); });

          // 파일 브라우저 버튼 바인딩
          panel.querySelectorAll(".btn-browse").forEach(function(btn) {
            btn.addEventListener("click", function() {
              const targetId = btn.dataset.target;
              if (typeof window.openFileBrowser === "function") {
                window.openFileBrowser({
                  mode: btn.dataset.mode || "file",
                  onSelect: function(selectedPath) {
                    const input = document.getElementById(targetId);
                    if (input) {
                      input.value = selectedPath;
                      input.dispatchEvent(new Event("input"));
                    }
                  }
                });
              }
            });
          });

          // 초기 미리보기 렌더링 (프리셋 등으로 이미 "내 파일 사용"이 선택된 채로
          // 이 단계에 처음 진입해도, 굳은 합성 텍스트 예시가 아니라 실제 선택 상태를 반영한다)
          updatePreview();
        }, 0);

      } else if (i === 3) {
        // Step 04: Review & run
        panel.innerHTML = `
        <div class="w3-summary-sentence" id="w3-summary" style="border:1px solid var(--color-accent-300);background:color-mix(in srgb, var(--color-accent) 6%, transparent);padding:18px;font-family:var(--font-heading);font-size:22px;line-height:1.5;border-radius:0"></div>
        <div class="w3-summary-grid" id="w3-summary-grid" style="display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:12px"></div>
        <div style="display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--color-divider);padding-top:16px;margin-top:4px">
          <h6 style="margin:0">받게 되는 결과</h6>
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px">
            <div style="display:flex;flex-direction:column;gap:3px"><span class="mono" style="font-size:13px;color:var(--color-accent-700)">TTFT</span><span style="font-size:12.5px;opacity:.72">첫 단어가 나오기까지의 시간.</span></div>
            <div style="display:flex;flex-direction:column;gap:3px"><span class="mono" style="font-size:13px;color:var(--color-accent-700)">ITL</span><span style="font-size:12.5px;opacity:.72">이후 응답이 얼마나 매끄럽게 흐르는지.</span></div>
            <div style="display:flex;flex-direction:column;gap:3px"><span style="font-size:13px;color:var(--color-accent-700)">처리량</span><span style="font-size:12.5px;opacity:.72">이 부하에서의 초당 토큰·요청 수.</span></div>
          </div>
        </div>

        <!-- 전체 실행 전 1회 테스트(사전테스트): 동시성 1로 실제 요청 1건만 보내서
             엔드포인트/인증/데이터셋 설정이 실제로 맞는지 먼저 확인한다. 전체 실행과
             완전히 별개의 짧은 프로세스라 여기서 실패해도 전체 실행에 영향 없다. -->
        <div style="display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--color-divider);padding-top:16px;margin-top:4px">
          <div style="display:flex;align-items:baseline;gap:8px;flex-wrap:wrap">
            <h6 style="margin:0">먼저 1건만 실제로 보내보기</h6>
            <span style="font-size:11.5px;opacity:.6">동시성 1로 실제 요청 1건 전송 (최대 90초) · 전체 실행 전에 설정이 맞는지 확인</span>
          </div>
          <div style="display:flex;align-items:center;gap:10px">
            <button type="button" class="btn btn-secondary" id="w3-btn-smoketest" style="flex:none">1회 테스트 실행</button>
            <span id="w3-smoketest-status" class="validate-status idle" style="flex:1;min-width:0">아직 테스트하지 않았습니다.</span>
          </div>
          <div id="w3-smoketest-detail"></div>
        </div>`;
        setTimeout(function() {
          updateW3FinalStep();

          const smokeBtn = document.getElementById("w3-btn-smoketest");
          const smokeStatus = document.getElementById("w3-smoketest-status");
          const smokeDetailSlot = document.getElementById("w3-smoketest-detail");
          // 상세 내용(진단 카드 등)을 상태 배지 옆(같은 flex row)에 형제로 끼워넣으면 그
          // row 전체가 flex라서 버튼/상태 배지까지 같이 쪼그라들어 한글이 세로로 한 글자씩
          // 줄바꿈되는 문제가 있었다 - 전용 슬롯(#w3-smoketest-detail, 블록 레벨)에
          // 따로 넣어서 버튼/상태 배지 줄과 완전히 분리한다.
          function setW3SmoketestStatus(kind, text, detailNode, logDir) {
            if (!smokeStatus) return;
            smokeStatus.className = "validate-status " + kind;
            smokeStatus.textContent = text;
            if (smokeDetailSlot) {
              smokeDetailSlot.innerHTML = "";
              if (detailNode) smokeDetailSlot.appendChild(detailNode);
              // 성공/실패와 무관하게 항상 로그 폴더를 열 수 있게 - 실패 진단이 안 맞을 때
              // 사용자가 직접 aiperf.log 원본을 봐야 할 수 있고, 예전엔 이 폴더가 테스트
              // 종료 직후 자동 삭제돼서 "로그 파일을 못 찾겠다"는 불만으로 이어졌었다.
              if (logDir) {
                const row = document.createElement("div");
                row.style.cssText = "margin-top:6px;font-size:11.5px;display:flex;align-items:center;gap:6px;opacity:.8";
                row.innerHTML = `<span class="mono" style="word-break:break-all">${escapeHtml(logDir)}</span>`;
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "btn btn-ghost";
                btn.style.cssText = "font-size:11px;flex:none;padding:2px 8px";
                btn.textContent = "폴더 열기";
                btn.addEventListener("click", () => {
                  fetch("/api/open-folder", {
                    method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ path: logDir }),
                  }).catch(() => {});
                });
                row.appendChild(btn);
                smokeDetailSlot.appendChild(row);
              }
            }
          }
          // 서버가 알아본 실패 패턴(diagnosis)을 "실행 진단" 카드와 같은 모양으로 보여준다 -
          // raw 로그만 던지면 어떤 옵션을 고쳐야 하는지 사용자가 알 방법이 없다는 피드백으로
          // 추가. 원본 로그는 접어서 그 아래에 그대로 남겨(원인 특정이 틀렸을 때 대비) 둔다.
          function buildSmoketestDiagnosis(diagnosis, logTail, requestErrors) {
            const box = document.createElement("div");
            box.className = "analysis-box";
            // 서버가 요청별로 실제 돌려준 오류(HTTP 코드 + 응답 본문 등, server.js readErrorSummary) - 로그 끝부분
            // ("All 1 inference request(s) failed")만으로는 401인지 404인지 알 수 없어서 맨 위에 그대로 보여준다.
            // 실행 화면 "Errors" 카드와 같은 렌더러(renderErrorSummaryBoxHtml)를 재사용해 표시가 항상 일치한다.
            const errorsHtml = requestErrors && requestErrors.length
              ? `<h4>서버가 돌려준 실제 오류</h4>${renderErrorSummaryBoxHtml(requestErrors)}`
              : "";
            const diagHtml = diagnosis && diagnosis.length
              ? `<h4${errorsHtml ? ' style="margin-top:12px"' : ""}>왜 실패했을까요</h4>` + diagnosis.map((d) => `
              <div class="analysis-item level-${d.level}">
                <span class="analysis-icon">${d.level === "error" ? "✗" : "⚠"}</span>
                <div><b>${escapeHtml(d.title)}</b><br/>${escapeHtml(d.explain)}${d.options && d.options.length ? `<br/><span class="hint">관련 옵션: ${d.options.map((o) => "--" + o).join(", ")}</span>` : ""}</div>
              </div>`).join("")
              : "";
            box.innerHTML = errorsHtml + diagHtml;
            if (logTail) {
              const details = document.createElement("details");
              details.style.marginTop = "8px";
              const summary = document.createElement("summary");
              summary.style.cssText = "cursor:pointer;font-size:11.5px;opacity:.7";
              summary.textContent = "원본 로그 보기";
              details.appendChild(summary);
              const pre = buildPlainDetail(logTail);
              pre.style.marginTop = "6px";
              details.appendChild(pre);
              box.appendChild(details);
            }
            return box;
          }
          if (smokeBtn) {
            smokeBtn.addEventListener("click", async function() {
              smokeBtn.disabled = true;
              const startedAt = Date.now();
              const tick = () => {
                const sec = Math.floor((Date.now() - startedAt) / 1000);
                setW3SmoketestStatus("checking", `테스트 중... (${sec}초 경과 / 최대 90초, 동시성 1로 실제 요청 전송)`);
              };
              tick();
              const timer = setInterval(tick, 1000);
              try {
                const res = await fetch("/api/smoketest", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ config: state.config, commandOverride: state.commandOverride }),
                });
                const data = await res.json();
                if (data.fieldErrors && data.fieldErrors.length) {
                  setW3SmoketestStatus("error", `✗ ${data.message}`, buildFieldErrorSummary(data.fieldErrors), data.logDir);
                } else if (!data.success && ((data.diagnosis && data.diagnosis.length) || (data.requestErrors && data.requestErrors.length))) {
                  setW3SmoketestStatus("error", `✗ ${data.message}`, buildSmoketestDiagnosis(data.diagnosis, data.logTail, data.requestErrors), data.logDir);
                } else if (data.success) {
                  setW3SmoketestStatus("ok", `✓ ${data.message}`, undefined, data.logDir);
                } else {
                  setW3SmoketestStatus("error", `✗ ${data.message}`, data.logTail ? buildPlainDetail(data.logTail) : undefined, data.logDir);
                }
              } catch (e) {
                setW3SmoketestStatus("error", "테스트 요청 실패", buildPlainDetail(e.message));
              } finally {
                clearInterval(timer);
                smokeBtn.disabled = false;
              }
            });
          }
        }, 0);
      }

      bodyEl.appendChild(panel);
    });

    state.wizardMaxReached = 0;
    showWizardStep(0);
  }

  // 각 단계 왼쪽 스테퍼에 그 단계의 실제 핵심 값(접속 주소, 부하 강도 등)을 보여준다 -
  // 예전엔 "진행 중"(지금 단계)/회색 빈 칸(다음 단계 - 마치 비활성화된 것처럼 보임)/
  // "완료 ✓" 또는 요약(지나온 단계)으로 상태마다 완전히 다른 문구를 썼는데, 탭을
  // 오갈 때마다 같은 자리의 텍스트가 매번 형식이 바뀌어서 오히려 헷갈린다는 지적
  // (사용자 요청) - 대신 상태(지금/지나옴/아직 안 감)와 무관하게 항상 "이 단계에
  // 지금 뭐가 설정돼 있는지"를 그대로 보여준다. 지금 단계인지/지나왔는지는 이 텍스트가
  // 아니라 .active/.done 클래스가 주는 배경색만으로 구분한다.
  function stepSummaryParts(i) {
    const cfg = state.config;
    const summary = [];
    if (i === 0) {
      if (cfg["config"]) {
        summary.push("레코딩 기반 설정");
      } else {
        if (cfg["url"]) summary.push(cfg["url"].replace(/^https?:\/\//, ""));
        if (cfg["model-names"]) summary.push(cfg["model-names"]);
        if (cfg["endpoint-type"] && cfg["endpoint-type"] !== "chat") summary.push(cfg["endpoint-type"]);
      }
    } else if (i === 1) {
      if (cfg["fixed-schedule"] === "true" || cfg["fixed-schedule"] === true) {
        summary.push("트레이스 재생");
      } else if (cfg["_ramp-min"]) {
        summary.push("계단식 램프 (" + (cfg["_ramp-min"] || "1") + "~" + (cfg["_ramp-max"] || "100") + "명)");
      } else if (cfg["request-rate"]) {
        summary.push(cfg["request-rate"] + " TPS");
      } else if (cfg["concurrency"]) {
        summary.push("사용자 " + cfg["concurrency"] + "명");
      }
      if (cfg["benchmark-duration"]) summary.push(cfg["benchmark-duration"] + "초");
      else if (cfg["request-count"]) summary.push(cfg["request-count"] + "건");
    } else if (i === 2) {
      // 3단계 카드 3개(합성/내 파일/레코딩 그대로)와 동일한 판단 기준
      // (renderWizard의 isCustomFile/isRecordedVerbatim 계산과 일치시킴).
      const isCustomFile = !!cfg["input-file"] && cfg["fixed-schedule"] !== "true";
      const hasRecordedSource = !!cfg["config"];
      if (isCustomFile) {
        summary.push("내 파일 사용");
        if (cfg["dataset-sampling-strategy"]) summary.push(cfg["dataset-sampling-strategy"]);
      } else if (hasRecordedSource) {
        summary.push("레코딩된 그대로 전송");
      } else if (cfg["synthetic-input-tokens-mean"] || cfg["output-tokens-mean"]) {
        summary.push("합성 " + (cfg["synthetic-input-tokens-mean"] || "200") + "+" + (cfg["output-tokens-mean"] || "200") + " 토큰");
      }
    }
    return summary;
  }

  function updateWizardStepStatus() {
    const navEl = document.getElementById("w3-step-nav");
    if (!navEl) return;
    navEl.querySelectorAll(".w3-stepper-item").forEach(function(item, i) {
      item.classList.toggle("done", i < state.wizardStep);
      item.classList.toggle("active", i === state.wizardStep);
      const sub = item.querySelector(".w3-step-sub");
      if (sub) {
        if (i === WIZARD_STEPS.length - 1) {
          // 마지막 "확인하고 실행" 단계는 요약할 개별 값이 없는 리뷰 단계라 그대로 둔다.
          sub.textContent = i === state.wizardStep ? "진행 중" : (i < state.wizardStep ? "완료 ✓" : "");
        } else {
          // 색상은 여기서 강제로 안 정한다 - .w3-stepper-item.active/.done .w3-step-sub의
          // CSS가 지금/지나온/아직 안 간 단계를 색으로 자연스럽게 구분해준다(강조색/완료색/
          // 기본색). 문구 자체는 상태와 무관하게 항상 똑같은 알고리즘으로 채운다.
          const summary = stepSummaryParts(i);
          sub.innerHTML = summary.length
            ? '<span class="mono" style="font-size:11px">' + escapeHtml(summary.join(" · ")) + '</span>'
            : '<span style="font-size:11px;opacity:.45">아직 설정 안 함</span>';
        }
      }
    });
    const nextBtn = document.getElementById("w3-next");
    if (nextBtn) {
      const isLast = state.wizardStep === WIZARD_STEPS.length - 1;
      if (isLast) {
        // 예전엔 실제 설정과 무관하게 항상 "약 1분 20초"로 고정돼 있었다 - 한계점 탐색처럼
        // 실제로는 수십 분 걸리는 설정에서도 그대로 떠서 오해를 줬다(이번 세션에서 발견한
        // "확인하고 실행" 문장의 소요시간 왜곡과 같은 종류의 문제). updateW3FinalStep()의
        // 핵심 분기와 같은 로직으로 대략치를 다시 계산한다.
        const cfg = state.config;
        const dur = cfg["benchmark-duration"];
        let sec;
        if (cfg["fixed-schedule"] === "true" || cfg["fixed-schedule"] === true) {
          sec = clampPos(dur, 120);
        } else if (cfg["_ramp-min"]) {
          const mi = clampPos(cfg["_ramp-min"], 1);
          const step = clampPos(cfg["_ramp-step"], 5);
          const mx = Math.max(mi + step, clampPos(cfg["_ramp-max"], 100));
          const numSteps = Math.floor((mx - mi) / step) + 1;
          sec = clampPos(dur, 120) * numSteps;
        } else if (dur) {
          sec = clampPos(dur, 120);
        } else {
          const conc = clampPos(cfg["concurrency"], 10);
          const count = clampPos(cfg["request-count"], conc * 3);
          sec = Math.max(1, Math.round(count / conc * 0.5));
        }
        const secText = sec < 60 ? sec + "초" : Math.ceil(sec / 60) + "분";
        nextBtn.textContent = "실행 – 약 " + secText;
      } else {
        nextBtn.textContent = "다음: " + (WIZARD_STEPS[state.wizardStep + 1] ? WIZARD_STEPS[state.wizardStep + 1].title : "") + " ›";
      }
      nextBtn.disabled = false;
      nextBtn.title = "";
      if (isLast) nextBtn.className = "btn btn-primary";
    }
    const prevBtn = document.getElementById("w3-prev");
    if (prevBtn) prevBtn.disabled = state.wizardStep === 0;
    if (prevBtn) prevBtn.style.visibility = state.wizardStep === 0 ? "hidden" : "visible";
    // Save btn in final step
    const saveBtn = document.getElementById("w3-save-preset");
    if (saveBtn) saveBtn.style.display = state.wizardStep === WIZARD_STEPS.length - 1 ? "inline-flex" : "none";
    updateWizardPreflightAndCommand();
  }

  function showWizardStep(i) {
    state.wizardStep = i;
    state.wizardMaxReached = Math.max(state.wizardMaxReached || 0, i);
    // Show/hide panels
    document.querySelectorAll(".w3-step-panel").forEach(function(p) {
      p.classList.toggle("active", Number(p.dataset.step) === i);
    });
    // Update header
    const header = document.getElementById("w3-step-header");
    if (header) {
      const step = WIZARD_STEPS[i];
      header.innerHTML =
        '<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--color-accent-700);margin-bottom:4px">STEP ' +
        String(i + 1).padStart(2, "0") + ' / ' + String(WIZARD_STEPS.length).padStart(2, "0") + '</div>' +
        '<h2 style="margin:0 0 6px;font-size:29px">' + escapeHtml(step.title) + '</h2>' +
        '<p style="margin:0;font-size:14px;opacity:.7;max-width:540px">' + escapeHtml(step.desc) + '</p>';
    }
    // Stepper hint
    const hint = document.getElementById("w3-stepper-hint");
    const hints = [
      "서버 주소와 대상 모델을 지정하세요. 연결 확인으로 모델을 자동 감지하거나 직접 입력할 수 있습니다.",
      "부하가 작을수록 지연이 낮게 나옵니다 — 운영 예상 사용자 수를 기준으로 설정하세요.",
      "문장 내용보다 길이가 중요합니다. 합성 데이터는 재현이 가능합니다.",
      "설정 내용을 확인하고 실행합니다. 값을 클릭하면 해당 단계로 바로 돌아갑니다.",
    ];
    if (hint) hint.textContent = hints[i] || "";
    // any-step btn
    const anyStep = document.getElementById("w3-any-step");
    if (anyStep) anyStep.style.display = i === WIZARD_STEPS.length - 1 ? "inline-flex" : "none";
    // cmd title/actions
    const cmdTitle = document.getElementById("w3-cmd-title");
    const cmdActions = document.getElementById("w3-cmd-actions");
    const cmdNote = document.getElementById("w3-cmd-note");
    if (cmdTitle) cmdTitle.textContent = i === WIZARD_STEPS.length - 1 ? "최종 명령어" : "지금까지의 명령어";
    if (cmdActions) cmdActions.style.display = i === WIZARD_STEPS.length - 1 ? "flex" : "none";
    if (cmdNote) cmdNote.textContent = i === WIZARD_STEPS.length - 1 ? "프리셋으로 저장하면 이 명령어를 그대로 다시 실행할 수 있습니다." : "강조된 줄이 이 단계에서 추가된 부분입니다.";
    const issuesEl = document.getElementById("w3-issues");
    if (issuesEl && i !== WIZARD_STEPS.length - 1) issuesEl.innerHTML = "";
    updateWizardStepStatus();
    if (i === WIZARD_STEPS.length - 1) setTimeout(updateW3FinalStep, 50);
  }

  function initWizardNav() {
    document.getElementById("w3-prev")?.addEventListener("click", function() {
      if (state.wizardStep > 0) showWizardStep(state.wizardStep - 1);
    });
    document.getElementById("w3-next")?.addEventListener("click", function() {
      if (state.wizardStep === WIZARD_STEPS.length - 1) {
        // Final step: run - 계단식 램프 모드는 단일 실행이 아니라 순차 실행 큐를 시작한다
        // (startRampQueue 참고).
        if (state.config["_ramp-min"]) {
          startRampQueue();
          return;
        }
        if (window.showScreen) window.showScreen("run");
        document.getElementById("btn-run")?.click();
        return;
      }

      // Step 01 validation
      if (state.wizardStep === 0) {
        const stepPanel = document.querySelector('.w3-step-panel[data-step="0"]');
        const urlInput = stepPanel ? stepPanel.querySelector("#opt-url") : null;
        const modelInput = stepPanel ? stepPanel.querySelector("#w3-manual-model-input") : null;
        const urlErr = stepPanel ? stepPanel.querySelector("#w3-url-error") : null;
        const modelErr = stepPanel ? stepPanel.querySelector("#w3-model-error") : null;

        // 레코딩(--config)이나 A2A가 활성화된 동안은 이 input이 disabled고, 화면에 보이는
        // 값은 실제 URL이 아니라 표시용 문구("A2A 프록시 경유 → ..." 등)다 - "다음"을 누를
        // 때마다 그 문구를 그대로 읽어서 state.config["url"]에 덮어쓰면, 화면은 멀쩡해
        // 보여도 실제 실행에 쓰이는 --url이 조용히 깨진다(실제 재현된 버그 - 스모크테스트는
        // 이 검증 코드를 안 거치는 경로라 성공했는데 "다음"을 눌러 이 단계를 지나간 뒤의
        // 최종 실행만 실패했다). 잠긴 동안은 이 필드를 절대 신뢰하지 않고, 그 대신
        // state.config["url"]/["config"] 중 하나가 이미(적용 시점에) 채워져 있다는 사실
        // 자체만으로 "URL 있음"으로 인정한다 - 값 자체는 절대 다시 쓰지 않는다.
        const urlLocked = !!(urlInput && urlInput.disabled);
        const urlVal = urlLocked
          ? (state.config["url"] || state.config["config"] || "(잠김)")
          : (urlInput ? urlInput.value.trim() : "") || (state.config["url"] || "").trim();
        const modelVal = (modelInput ? modelInput.value.trim() : "") || (state.config["model-names"] || "").trim();

        if (!urlVal) {
          if (urlErr) {
            urlErr.textContent = "서버 주소를 입력해 주세요 (예: http://localhost:8000).";
            urlErr.style.display = "block";
          }
          if (urlInput) {
            urlInput.classList.add("input-error");
            urlInput.focus();
          }
          toast("서버 주소를 입력해 주세요.");
          return;
        } else {
          if (!urlLocked) state.config["url"] = urlVal;
          if (urlErr) urlErr.style.display = "none";
          if (urlInput) urlInput.classList.remove("input-error");
        }

        if (!modelVal || modelVal === "(자동 감지됨)") {
          if (modelErr) {
            modelErr.textContent = "대상 모델명을 입력하거나 아래 추천 모델을 선택해 주세요 (예: llama-3.1-8b).";
            modelErr.style.display = "block";
          }
          if (modelInput) {
            modelInput.classList.add("input-error");
            modelInput.focus();
          }
          toast("대상 모델명을 입력하거나 선택해 주세요.");
          return;
        } else {
          state.config["model-names"] = modelVal;
          if (modelErr) modelErr.style.display = "none";
          if (modelInput) modelInput.classList.remove("input-error");
        }
      }

      showWizardStep(state.wizardStep + 1);
    });
    document.getElementById("w3-cmd-copy")?.addEventListener("click", function() {
      const pre = document.getElementById("w3-cmd-preview");
      if (pre) navigator.clipboard.writeText(pre.value).then(function() { toast("명령어를 클립보드에 복사했습니다"); });
    });
    // 최종 단계에서 명령어를 직접 고치면 그 내용을 override로 기억해 둔다 - "실행"과
    // "1회 테스트 실행" 둘 다 이 값이 있으면 자동 생성 대신 그대로 사용한다
    // (server.js parseArgsFromCommandText 참고). readonly인 중간 단계에서는 애초에
    // 사용자가 입력할 수 없어 이 리스너가 의미 있게 발동하지 않는다.
    document.getElementById("w3-cmd-preview")?.addEventListener("input", function(e) {
      state.commandOverride = e.target.value;
      updateCommandResetUi();
    });
    document.getElementById("w3-cmd-reset")?.addEventListener("click", function() {
      state.commandOverride = null;
      const pre = document.getElementById("w3-cmd-preview");
      if (pre) pre.value = state.commandAutoText;
      updateCommandResetUi();
    });
    // Save preset from wizard final step
    document.getElementById("w3-save-preset")?.addEventListener("click", function() {
      const name = prompt("프리셋 이름을 입력하세요:", "채팅 지연 점검 (P99)");
      if (name) { savePreset(name); toast("프리셋이 저장되었습니다: " + name); }
    });
  }

  // ---------- openWizard (replaces setUiMode/initModeToggle) ----------
  function setUiMode(mode) {
    // Legacy compat: mode "wizard" → show wizard screen
    if (mode === "wizard" && window.showScreen) { window.showScreen("wizard"); renderWizard(); }
    state.uiMode = mode;
  }
  function initModeToggle() {
    // no-op in new UI
  }
  // "+ 새 실행"이 눌렸을 때만 쓴다 - 이전에 만들다 만 설정(모델/URL/헤더, 직접 고친
  // "최종 명령어", 레코딩 입력/분석 결과 등)이 새 설정에 섞여 들어가면 안 된다. "마법사로
  // 직접 구성"(openWizard() 그냥 호출)은 반대로 하던 작업을 이어보는 용도라 이 함수를
  // 안 거치고 지금 상태 그대로 위저드만 다시 연다.
  function resetWizardState() {
    // 진행 중인 실시간 녹화가 있으면 브라우저 창이 백그라운드에 떠 있는 채로 남지 않도록
    // 정리만 요청한다 - 실패해도(이미 끝났거나 등) 어차피 새로 시작하는 거라 무시해도 된다.
    if (state.liveRecording.id && state.liveRecording.status !== "stopped") {
      fetch(`/api/recording/${state.liveRecording.id}/stop`, { method: "POST" }).catch(() => {});
    }
    if (state.liveRecording.es) { try { state.liveRecording.es.close(); } catch {} }

    for (const key of state.optionIndex.keys()) {
      document.querySelectorAll(`#opt-${CSS.escape(key)}`).forEach((el) => (el.value = ""));
    }
    state.config = {};
    state.wizardStep = 0;
    state.wizardMaxReached = 0;
    state.commandOverride = null;
    state.commandAutoText = "";
    state.recording = {
      curl: "", sse: "", analysis: null, selectedPath: null, bodyTemplateText: "",
      appliedDisplay: null, uiTab: null,
    };
    state.liveRecording = { id: null, status: "idle", es: null, entries: [], startUrl: "" };
    state.a2a = {
      draft: {
        label: "", url: "", apiKey: "", agentCardUrl: "",
        method: "SendMessage", getTaskMethod: "GetTask", messageRole: "user",
        taskIdPath: "result.task.id", statusPath: "result.status.state",
        doneStatusValues: "TASK_STATE_COMPLETED",
        failedStatusValues: "TASK_STATE_FAILED,TASK_STATE_CANCELED,TASK_STATE_REJECTED",
        answerPath: "result.status.message.parts[0].text",
        pollIntervalMs: 1000, timeoutMs: 60000, retryIntervalMs: 2000, maxRetries: 2,
        requestScript: "",
      },
      savedAgentId: null, applyStatus: "", testLog: "", _pendingFetchFor: null,
    };

    // 첫 로딩 때와 동일한 기본값(SSL 우회 체크/GPU 텔레메트리 끄기/MLflow 주소/트래픽 종류)을 다시 채운다.
    applyGpuTelemetryDefault();
    applySslInsecureDefault();
    applyTrafficTypeDefault();
    applyMlflowDefault();
  }

  window.openWizard = function(opts) {
    if (opts && opts.reset) resetWizardState();
    // 홈 화면 시나리오 카드(예: "사용자 몇 명까지?")가 위저드를 열자마자 특정 모드로
    // 미리 맞춰두고 싶을 때 쓴다 - resetWizardState() 다음, renderWizard()가 2단계 HTML을
    // state.config 기준으로 만들기 전에 반드시 여기서 끼워 넣어야 한다(연 다음에 바꾸면
    // 이미 그려진 2단계 패널에는 안 반영됨).
    if (opts && opts.presetConfig) Object.assign(state.config, opts.presetConfig);
    state.uiMode = "wizard"; // must be set before renderWizard so recomputeRequiredFields() → updateWizardStepStatus() works
    if (window.showScreen) window.showScreen("wizard");
    renderWizard();
  };

  // ---------- screen nav (new design) ----------
  // Tab buttons removed; navigation is now handled by the inline script in index.html.
  // Legacy: btn-go-run → show run screen
  document.getElementById("btn-go-run")?.addEventListener("click", function() {
    if (window.showScreen) window.showScreen("run");
  });
  // Legacy: results tab → load run list
  document.addEventListener("aiperf-show-results", function() { loadRunList(); });

  function keyOf(option) { return option.primary.replace(/^--/, ""); }

  // ---------- schema-driven form ----------
  function renderForm(schema) {
    const form = document.getElementById("config-form");
    form.innerHTML = "";

    const coreOptions = [];
    for (const cat of schema) {
      for (const opt of cat.options) {
        state.optionIndex.set(keyOf(opt), opt);
        if (opt.flags.some((f) => CORE_FLAG_ALIASES.includes(f.replace(/^--/, "")))) {
          coreOptions.push(opt);
        }
      }
    }
    // PINNED_ORDER에 있는 필드를 그 순서대로 맨 위로 끌어올림 - 나머지는 원래(스키마) 순서 유지
    coreOptions.sort((a, b) => {
      const aIdx = PINNED_ORDER.indexOf(keyOf(a));
      const bIdx = PINNED_ORDER.indexOf(keyOf(b));
      const aRank = aIdx === -1 ? PINNED_ORDER.length : aIdx;
      const bRank = bIdx === -1 ? PINNED_ORDER.length : bIdx;
      return aRank - bRank;
    });

    form.appendChild(renderCoreSection(coreOptions));

    const totalCount = schema.reduce((n, c) => n + c.options.length, 0);
    const allBlock = document.createElement("details");
    allBlock.className = "all-options-block";
    allBlock.innerHTML = `<summary>전체 옵션 보기 (${totalCount}개 - 자주 안 쓰는 고급 옵션 포함)</summary>`;
    const allBody = document.createElement("div");
    allBody.className = "all-options-body";
    for (const cat of schema) {
      allBody.appendChild(renderCategoryBlock(cat, false));
    }
    allBlock.appendChild(allBody);
    form.appendChild(allBlock);
  }

  // "핵심 옵션"은 251개 전체 나열식이 아니라, 자주 쓰는 항목만 촘촘한 격자로 한눈에 보여준다
  // (renderCompactField) - concurrency/목표 TPS처럼 서로 관련된 필드는 opt-group-compact로 묶는다.
  function renderCoreSection(coreOptions) {
    const wrap = document.createElement("div");
    wrap.className = "core-section";
    wrap.innerHTML = `<h3 class="core-section-title">핵심 설정 (자주 씀)</h3>`;

    let currentGroupIdx = null;
    let groupGrid = null;
    let looseGrid = null;
    for (const opt of coreOptions) {
      const gIdx = OPTION_GROUP_INDEX.has(keyOf(opt)) ? OPTION_GROUP_INDEX.get(keyOf(opt)) : null;
      if (gIdx !== currentGroupIdx) {
        currentGroupIdx = gIdx;
        groupGrid = null;
        looseGrid = null;
      }
      if (gIdx !== null) {
        if (!groupGrid) {
          const groupEl = document.createElement("div");
          groupEl.className = "opt-group-compact";
          groupEl.innerHTML = `<div class="opt-group-title">${escapeHtml(OPTION_GROUPS[gIdx].title)}</div>`;
          groupGrid = document.createElement("div");
          groupGrid.className = "field-compact-grid";
          groupEl.appendChild(groupGrid);
          wrap.appendChild(groupEl);
        }
        groupGrid.appendChild(renderCompactField(opt));
      } else {
        if (!looseGrid) {
          looseGrid = document.createElement("div");
          looseGrid.className = "field-compact-grid";
          wrap.appendChild(looseGrid);
        }
        looseGrid.appendChild(renderCompactField(opt));
      }
    }
    return wrap;
  }

  function renderCategoryBlock(cat, openByDefault) {
    const block = document.createElement("div");
    block.className = "category-block" + (openByDefault ? " open" : "");
    block.dataset.category = cat.category;

    const header = document.createElement("div");
    header.className = "category-header";
    header.innerHTML = `<span>${cat.category}</span><span class="count">${cat.options.length}개</span>`;
    header.addEventListener("click", () => block.classList.toggle("open"));
    block.appendChild(header);

    const body = document.createElement("div");
    body.className = "category-body";
    for (const opt of cat.options) body.appendChild(renderOptionRow(opt));
    block.appendChild(body);

    return block;
  }

  // opt에 맞는 <input>/<select>를 만들고, 필요하면 "찾아보기" 버튼까지 붙인 wrapper를 반환한다.
  // renderOptionRow(전체 옵션 목록)과 renderCompactField(핵심 설정/마법사)가 이 로직을 공유한다 -
  // 두 군데 다 input.id를 "opt-"+key로 똑같이 붙이므로, 같은 필드가 여러 화면에 동시에
  // 렌더링돼 있어도 onFieldChange의 querySelectorAll(#opt-key) 동기화로 항상 값이 맞는다.
  function createFieldInput(opt) {
    const key = keyOf(opt);
    const i18n = state.i18n.options[opt.primary] || {};
    let input;
    if (opt.type === "boolean") {
      input = document.createElement("select");
      input.innerHTML = `<option value="">(기본값 유지: ${opt.default ?? "자동"})</option><option value="true">true</option><option value="false">false</option>`;
    } else if (opt.type === "select") {
      input = document.createElement("select");
      const choicesKo = i18n.choicesKo || {};
      input.innerHTML = `<option value="">(기본값: ${opt.default ?? "-"})</option>` +
        opt.choices.map((c) => {
          const desc = choicesKo[c];
          return `<option value="${escapeHtml(c)}">${escapeHtml(c)}${desc ? " — " + escapeHtml(desc) : ""}</option>`;
        }).join("");
    } else if (opt.type === "number") {
      input = document.createElement("input");
      input.type = "number";
      input.step = "any";
      input.placeholder = opt.default ?? "";
    } else if (opt.type === "list" || opt.type === "list-default") {
      input = document.createElement("input");
      input.type = "text";
      input.placeholder = "쉼표로 구분 (기본값: " + (opt.default ?? "[]") + ")";
    } else {
      input = document.createElement("input");
      input.type = "text";
      input.placeholder = opt.default ?? "";
    }
    // --model-names는 자유 입력을 막지 않으면서(직접 타이핑 가능), 이 오프라인 번들이
    // 토크나이저까지 미리 알고 있는 모델(tokenizerMap에 등록된 것)은 목록에서 골라 쓸 수 있게
    // <datalist>를 연결한다 - 고르면 --tokenizer도 자동으로 채워진다(applyTokenizerDefault).
    if (key === "model-names" && input.tagName === "INPUT") {
      input.setAttribute("list", "model-names-datalist");
      input.setAttribute("autocomplete", "off");
    }
    input.id = "opt-" + key;
    input.addEventListener("input", () => onFieldChange(key, input));
    input.addEventListener("change", () => onFieldChange(key, input));

    const browseMode = BROWSE_FIELDS[key];
    if (browseMode) {
      const wrap = document.createElement("div");
      wrap.className = "setting-input-row";
      wrap.appendChild(input);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-browse";
      btn.textContent = "찾아보기";
      btn.addEventListener("click", () => openBrowseModal(input, browseMode));
      wrap.appendChild(btn);
      return { el: wrap, input };
    }
    return { el: input, input };
  }

  function renderOptionRow(opt) {
    const key = keyOf(opt);
    const i18n = state.i18n.options[opt.primary] || {};
    const helpText = i18n.helpKo || opt.help;
    const categoryNote = state.i18n.categoryNotes && state.i18n.categoryNotes[opt.primary];
    const row = document.createElement("div");
    row.className = "opt-row" + (ALWAYS_REQUIRED_FLAGS.includes(key) ? " required-now always-required" : "");
    row.dataset.searchText = (opt.flags.join(" ") + " " + opt.help + " " + helpText).toLowerCase();

    const label = document.createElement("label");
    label.className = "opt-flag";
    label.htmlFor = "opt-" + key;
    label.innerHTML = `${opt.flags.join(", ")}
      <span class="opt-help">${escapeHtml(helpText)}</span>
      ${categoryNote ? `<span class="opt-note">${escapeHtml(categoryNote)}</span>` : ""}
      <span class="opt-example"><span class="opt-example-tag">예시</span><code>${escapeHtml(opt.example)}</code></span>`;
    row.appendChild(label);
    row.appendChild(createFieldInput(opt).el);
    return row;
  }

  // 핵심 설정/마법사 전용 - 도움말/예시를 항상 펼쳐두지 않고 "?" 버튼으로 숨겨서, 짧은
  // 라벨+입력창만 격자로 촘촘하게 배치할 수 있게 한다 (251개 나열식이 아니라 자주 쓰는
  // 15~20개만 한눈에 훑어보고 채울 수 있게 하는 게 목적).
  function renderCompactField(opt) {
    const key = keyOf(opt);
    const i18n = state.i18n.options[opt.primary] || {};
    const helpText = i18n.helpKo || opt.help;
    const categoryNote = state.i18n.categoryNotes && state.i18n.categoryNotes[opt.primary];
    const wrap = document.createElement("div");
    wrap.className = "field-compact" + (ALWAYS_REQUIRED_FLAGS.includes(key) ? " required-now always-required" : "");
    wrap.dataset.searchText = (opt.flags.join(" ") + " " + opt.help + " " + helpText).toLowerCase();
    wrap.dataset.fieldKey = key;

    const labelRow = document.createElement("div");
    labelRow.className = "field-compact-label-row";
    const label = document.createElement("label");
    label.className = "field-compact-label";
    label.htmlFor = "opt-" + key;
    label.textContent = opt.flags[0];
    labelRow.appendChild(label);
    const infoBtn = document.createElement("button");
    infoBtn.type = "button";
    infoBtn.className = "field-info-btn";
    infoBtn.title = "설명 보기";
    infoBtn.textContent = "?";
    labelRow.appendChild(infoBtn);
    wrap.appendChild(labelRow);

    wrap.appendChild(createFieldInput(opt).el);

    // 툴팁: 레이아웃에서 완전히 빼서(position:absolute) 떠 있게 그린다 - 예전처럼 문서
    // 흐름 안에 펼치면 그 행이 늘어나면서 아래 필드들이 전부 밀려 화면이 계속 길어지는
    // 문제가 있었다. 마우스 오버로 바로 보이고, 클릭하면 계속 떠 있게 고정(터치/키보드 대비).
    const helpBox = document.createElement("div");
    helpBox.className = "field-compact-help hidden";
    helpBox.innerHTML = `${escapeHtml(helpText)}` +
      (categoryNote ? `<br/><span class="opt-note">${escapeHtml(categoryNote)}</span>` : "") +
      `<br/><span class="opt-example-tag">예시</span> <code>${escapeHtml(opt.example)}</code>`;
    wrap.appendChild(helpBox);
    infoBtn.addEventListener("mouseenter", () => helpBox.classList.remove("hidden"));
    infoBtn.addEventListener("mouseleave", () => { if (!helpBox.classList.contains("pinned")) helpBox.classList.add("hidden"); });
    infoBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const nowPinned = !helpBox.classList.contains("pinned");
      helpBox.classList.toggle("pinned", nowPinned);
      helpBox.classList.toggle("hidden", !nowPinned);
    });

    return wrap;
  }

  function onFieldChange(key, input) {
    // 복사-붙여넣기 등으로 앞뒤 공백이 섞이기 쉬운데, --custom-endpoint/--header 값에 공백이
    // 있으면 실제 요청 경로/헤더가 미묘하게 달라져 서버가 404 등으로 거부해도 화면상 값은
    // 멀쩡해 보여서 원인을 알아채기 매우 어렵다 - 저장 시점에 항상 trim한다(입력창 표시는 그대로 둠).
    const val = input.value.trim();
    if (val === "") delete state.config[key];
    else state.config[key] = val;
    // keep every rendered instance of this field in sync (core section + full category share the same key)
    document.querySelectorAll(`#opt-${CSS.escape(key)}`).forEach((el) => {
      if (el !== input) el.value = val;
    });
    if (key === "model-names") applyTokenizerDefault();
    recomputeRequiredFields();
    schedulePreview();
  }

  // 다른 필드 값에 따라 "지금은 필수"가 되는 필드들을 다시 계산해서 배지를 갱신한다.
  // 항상 필수인 필드(.always-required)는 여기서 건드리지 않는다.
  function recomputeRequiredFields() {
    const nowRequired = new Set();
    for (const rule of REQUIRED_RULES) {
      if (rule.when(state.config)) rule.require.forEach((k) => nowRequired.add(k));
    }
    document.querySelectorAll(".opt-row.required-now:not(.always-required), .field-compact.required-now:not(.always-required)").forEach((row) => {
      row.classList.remove("required-now");
    });
    for (const key of nowRequired) {
      document.querySelectorAll(`#opt-${CSS.escape(key)}`).forEach((input) => {
        input.closest(".opt-row, .field-compact")?.classList.add("required-now");
      });
    }
    if (state.uiMode === "wizard") updateWizardStepStatus();
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // ---------- 고급 구성 (251개 옵션 전부를 카드로) ----------
  // 마법사가 다루는 15~20개 핵심 필드 밖에 있는 옵션까지 전부 직접 조합하고 싶은 사용자를 위한
  // 화면. renderForm()이 이미 만들어 둔 state.schema/state.i18n/state.optionIndex/createFieldInput/
  // onFieldChange/recomputeRequiredFields/buildCommand를 그대로 재사용하고, 이 화면 전용으로
  // 필요한 부분(즐겨찾기, 라디오/체크박스 카드, 명령어 <-> 카드 양방향 동기화)만 새로 만든다.
  const ADV_FAVORITES_KEY = "aiperf_advanced_favorites";
  function loadAdvFavorites() {
    try {
      const raw = localStorage.getItem(ADV_FAVORITES_KEY);
      return raw ? new Set(JSON.parse(raw)) : new Set();
    } catch { return new Set(); }
  }
  function saveAdvFavorites(set) {
    try { localStorage.setItem(ADV_FAVORITES_KEY, JSON.stringify([...set])); } catch {}
  }
  const advFavorites = loadAdvFavorites();
  function isAdvFavorite(key) { return advFavorites.has(key); }
  function toggleAdvFavoriteAndRefresh(key) {
    if (advFavorites.has(key)) advFavorites.delete(key); else advFavorites.add(key);
    saveAdvFavorites(advFavorites);
    const nowFav = isAdvFavorite(key);
    document.querySelectorAll(`.adv-card-star[data-adv-star-key="${CSS.escape(key)}"]`).forEach((btn) => {
      btn.classList.toggle("active", nowFav);
      btn.textContent = nowFav ? "★" : "☆";
      btn.title = nowFav ? "즐겨찾기 해제" : "즐겨찾기에 추가";
    });
    renderAdvFavoritesSection();
  }

  let advRadioSeq = 0;
  // name을 카드 인스턴스마다 다르게 줘서(같은 key라도 즐겨찾기 칸 + 카테고리 칸에 동시에
  // 그려질 수 있음) 브라우저의 "같은 name = 같은 라디오 그룹" 자동 동작이 서로 다른 위치의
  // 카드끼리 뒤섞이지 않게 하고, 대신 data-adv-key로 값 동기화를 직접 관리한다.
  function buildAdvRadioGroup(key, items) {
    const wrap = document.createElement("div");
    wrap.className = "adv-radio-group";
    const groupName = "adv-radio-" + key + "-" + (advRadioSeq++);
    const current = state.config[key] !== undefined ? String(state.config[key]) : "";
    for (const item of items) {
      const label = document.createElement("label");
      label.className = "adv-radio-opt";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = groupName;
      radio.value = item.value;
      radio.dataset.advKey = key;
      radio.checked = current === item.value;
      radio.addEventListener("change", () => onAdvancedFieldChange(key, item.value));
      label.appendChild(radio);
      label.appendChild(document.createTextNode(" " + item.label));
      wrap.appendChild(label);
    }
    return wrap;
  }

  // 다중 선택(체크박스) - 지금 스키마엔 type:list + choices가 있는 옵션이 없지만, 나중에
  // 생기더라도 바로 동작하도록 일반적으로 구현해 둔다. 콤마로 join한 문자열을 그대로
  // state.config[key]에 넣는다(buildArgs의 list 처리와 동일한 포맷).
  function buildAdvCheckboxGroup(key, choices) {
    const wrap = document.createElement("div");
    wrap.className = "adv-checkbox-group";
    const current = new Set(String(state.config[key] || "").split(",").map((s) => s.trim()).filter(Boolean));
    for (const c of choices) {
      const label = document.createElement("label");
      label.className = "adv-checkbox-opt";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.dataset.advKey = key;
      cb.dataset.advChoice = c;
      cb.checked = current.has(c);
      cb.addEventListener("change", () => {
        const set = new Set(String(state.config[key] || "").split(",").map((s) => s.trim()).filter(Boolean));
        if (cb.checked) set.add(c); else set.delete(c);
        onAdvancedFieldChange(key, [...set].join(","));
        document.querySelectorAll(`input[type="checkbox"][data-adv-key="${CSS.escape(key)}"][data-adv-choice="${CSS.escape(c)}"]`)
          .forEach((other) => { other.checked = cb.checked; });
      });
      label.appendChild(cb);
      label.appendChild(document.createTextNode(" " + c));
      wrap.appendChild(label);
    }
    return wrap;
  }

  // boolean -> 3지 라디오(기본값 유지/true/false), select -> 선택지 전부 라디오, 그 외(경로/숫자/
  // 자유 텍스트)는 기존 createFieldInput을 그대로 재사용(찾아보기 버튼 등도 자동으로 딸려옴).
  function buildAdvCardControl(opt) {
    const key = keyOf(opt);
    if (opt.type === "boolean") {
      return buildAdvRadioGroup(key, [
        { value: "", label: `기본값 유지 (${opt.default ?? "자동"})` },
        { value: "true", label: "true" },
        { value: "false", label: "false" },
      ]);
    }
    if (opt.type === "select" && Array.isArray(opt.choices)) {
      const i18n = state.i18n.options[opt.primary] || {};
      const choicesKo = i18n.choicesKo || {};
      const items = [{ value: "", label: `기본값 (${opt.default ?? "-"})` }];
      for (const c of opt.choices) {
        const desc = choicesKo[c];
        items.push({ value: c, label: desc ? `${c} — ${desc}` : c });
      }
      return buildAdvRadioGroup(key, items);
    }
    if ((opt.type === "list" || opt.type === "list-default") && Array.isArray(opt.choices) && opt.choices.length) {
      return buildAdvCheckboxGroup(key, opt.choices);
    }
    return createFieldInput(opt).el;
  }

  function buildAdvCard(opt, opts) {
    const key = keyOf(opt);
    const i18n = state.i18n.options[opt.primary] || {};
    const helpText = i18n.helpKo || opt.help;
    const card = document.createElement("div");
    card.className = "adv-card" + (opts.isRequired ? " is-required" : "");
    card.dataset.advCardKey = key;
    card.dataset.searchText = (opt.flags.join(" ") + " " + (opt.help || "") + " " + helpText).toLowerCase();

    const head = document.createElement("div");
    head.className = "adv-card-head";
    const flagSpan = document.createElement("span");
    flagSpan.className = "adv-card-flag";
    flagSpan.textContent = opt.flags.join(", ");
    head.appendChild(flagSpan);
    if (opts.showStar) {
      const fav = isAdvFavorite(key);
      const star = document.createElement("button");
      star.type = "button";
      star.className = "adv-card-star" + (fav ? " active" : "");
      star.dataset.advStarKey = key;
      star.title = fav ? "즐겨찾기 해제" : "즐겨찾기에 추가";
      star.textContent = fav ? "★" : "☆";
      star.addEventListener("click", (e) => { e.stopPropagation(); toggleAdvFavoriteAndRefresh(key); });
      head.appendChild(star);
    }
    card.appendChild(head);

    if (helpText) {
      const help = document.createElement("div");
      help.className = "adv-card-help";
      help.textContent = helpText;
      card.appendChild(help);
    }
    if (opt.example) {
      const ex = document.createElement("div");
      ex.className = "adv-card-example";
      ex.textContent = "예시: " + opt.example;
      card.appendChild(ex);
    }

    const body = document.createElement("div");
    body.className = "adv-card-body";
    body.appendChild(buildAdvCardControl(opt));
    card.appendChild(body);

    const has = state.config[key] !== undefined && state.config[key] !== null && state.config[key] !== "";
    card.classList.toggle("is-set", has);
    return card;
  }

  // ---------- 옵션 상관관계 점검 (public/option-rules.js) ----------
  // 251개 옵션 중 상당수는 "다른 옵션이 특정 값일 때만" 의미가 있다. 어긋나면 aiperf가 실행을 거부하거나
  // (수십 초 뒤에야 알게 됨), 더 나쁘게는 그 옵션을 조용히 버리고 그냥 돈다 - 화면에는 설정한 대로
  // 보이는데 실제 부하는 다르게 나가므로 결과를 믿고 판단하면 틀린 결론에 도달한다. 실행 전에 미리 짚어준다.
  let lastOptionIssues = [];
  const ISSUE_BADGE = { error: "오류", warn: "주의", info: "참고" };

  function analyzeOptionIssues() {
    if (!window.AiperfOptionRules || !Array.isArray(state.schema)) return (lastOptionIssues = []);
    try {
      lastOptionIssues = window.AiperfOptionRules.analyze(state.config, state.schema) || [];
    } catch (e) {
      lastOptionIssues = []; // 점검은 보조 기능이라, 여기서 터져도 설정/실행 자체를 막으면 안 된다
    }
    return lastOptionIssues;
  }

  // onKeyClick이 있으면 옵션 이름이 "그 옵션으로 데려가는" 버튼이 되고, 없으면 그냥 라벨로 보여준다.
  function renderOptionIssues(container, findings, onKeyClick) {
    if (!container) return;
    container.innerHTML = "";
    for (const f of findings) {
      const card = document.createElement("div");
      card.className = "opt-issue level-" + f.level;
      const head = document.createElement("div");
      head.className = "opt-issue-head";
      head.innerHTML = `<span class="opt-issue-badge">${ISSUE_BADGE[f.level] || "참고"}</span>` +
        `<span class="opt-issue-title">${escapeHtml(f.title)}</span>`;
      card.appendChild(head);
      if (f.detail) {
        const det = document.createElement("div");
        det.className = "opt-issue-detail";
        det.textContent = f.detail;
        card.appendChild(det);
      }
      if (f.fix) {
        const fix = document.createElement("div");
        fix.className = "opt-issue-fix";
        fix.innerHTML = "<b>해결:</b> " + escapeHtml(f.fix);
        card.appendChild(fix);
      }
      const keys = [...new Set(f.keys || [])];
      if (keys.length) {
        const row = document.createElement("div");
        row.className = "opt-issue-keys";
        for (const k of keys) {
          const el = document.createElement(onKeyClick ? "button" : "span");
          el.className = "opt-issue-key";
          el.textContent = "--" + k;
          if (onKeyClick) {
            el.type = "button";
            el.addEventListener("click", () => onKeyClick(k));
          } else {
            el.style.cursor = "default";
          }
          row.appendChild(el);
        }
        card.appendChild(row);
      }
      container.appendChild(card);
    }
  }

  // 목록만 보고 251개 카드 중 어느 게 문제인지 찾는 건 불가능해서, 연루된 카드 자체에도 테두리로 표시한다.
  function applyAdvIssueBadges(findings) {
    const levelByKey = new Map();
    for (const f of findings) {
      if (f.level === "info") continue;
      for (const k of f.keys || []) {
        if (f.level === "error") levelByKey.set(k, "error");
        else if (!levelByKey.has(k)) levelByKey.set(k, "warn");
      }
    }
    document.querySelectorAll(".adv-card[data-adv-card-key]").forEach((card) => {
      const lv = levelByKey.get(card.dataset.advCardKey);
      card.classList.toggle("has-issue-error", lv === "error");
      card.classList.toggle("has-issue-warn", lv === "warn");
    });
  }

  function focusAdvCard(key) {
    let cards = [...document.querySelectorAll(`.adv-card[data-adv-card-key="${CSS.escape(key)}"]`)];
    if (!cards.length) return;
    // 검색어가 걸려 있으면 그 카드가 필터로 숨겨져 있을 수 있다 - 데려갈 수 없으니 검색을 먼저 푼다.
    if (cards.every((c) => c.classList.contains("hidden"))) {
      const search = document.getElementById("adv-search");
      if (search) { search.value = ""; applyAdvSearchFilter(); }
    }
    const target = cards.find((c) => !c.classList.contains("hidden")) || cards[0];
    target.closest(".adv-category-block")?.classList.add("open");
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.classList.remove("issue-focus");
    void target.offsetWidth; // 같은 카드를 연달아 눌러도 강조 애니메이션이 다시 시작되게 한다
    target.classList.add("issue-focus");
  }

  function renderAdvIssues() {
    const box = document.getElementById("adv-issues-box");
    const list = document.getElementById("adv-issues");
    const summary = document.getElementById("adv-issues-summary");
    if (!box || !list) return;
    const findings = analyzeOptionIssues();
    applyAdvIssueBadges(findings);
    if (!findings.length) {
      box.style.display = "none";
      list.innerHTML = "";
      if (summary) summary.textContent = "";
      return;
    }
    box.style.display = "";
    const c = window.AiperfOptionRules.summarize(findings);
    if (summary) {
      summary.textContent = [c.error ? `오류 ${c.error}` : "", c.warn ? `주의 ${c.warn}` : "", c.info ? `참고 ${c.info}` : ""]
        .filter(Boolean).join(" · ");
    }
    renderOptionIssues(list, findings, focusAdvCard);
  }

  // 마법사는 마지막 단계에서만 보여준다 - 중간 단계는 아직 설정을 채우는 중이라 "종료 조건이 없다" 같은
  // 경고가 당연히 뜨고, 그걸 매 단계 들이대면 쓸모없는 잔소리가 된다.
  function renderWizardIssues() {
    const el = document.getElementById("w3-issues");
    if (!el) return;
    renderOptionIssues(el, analyzeOptionIssues(), function (key) {
      const stepIdx = WIZARD_STEPS.findIndex((s) => (s.flags || []).includes(key));
      if (stepIdx !== -1 && stepIdx !== state.wizardStep) showWizardStep(stepIdx);
    });
  }

  function renderAdvRequiredSection() {
    const grid = document.getElementById("adv-required-grid");
    if (!grid) return;
    grid.innerHTML = "";
    for (const key of ALWAYS_REQUIRED_FLAGS) {
      const opt = state.optionIndex.get(key);
      if (!opt) continue;
      grid.appendChild(buildAdvCard(opt, { isRequired: true, showStar: false }));
    }
  }

  function renderAdvFavoritesSection() {
    const grid = document.getElementById("adv-favorites-grid");
    const section = document.getElementById("adv-favorites-section");
    if (!grid || !section) return;
    grid.innerHTML = "";
    const keys = [...advFavorites].filter((k) => !ALWAYS_REQUIRED_FLAGS.includes(k) && state.optionIndex.has(k));
    section.classList.toggle("hidden", keys.length === 0);
    for (const key of keys) {
      grid.appendChild(buildAdvCard(state.optionIndex.get(key), { isRequired: false, showStar: true }));
    }
  }

  function renderAdvCategories() {
    const wrap = document.getElementById("adv-categories");
    if (!wrap) return;
    wrap.innerHTML = "";
    for (const cat of state.schema) {
      const opts = cat.options.filter((o) => !ALWAYS_REQUIRED_FLAGS.includes(keyOf(o)));
      if (!opts.length) continue;
      const block = document.createElement("div");
      block.className = "adv-category-block";
      block.dataset.category = cat.category;
      const head = document.createElement("div");
      head.className = "adv-category-head";
      head.innerHTML = `<span class="chev">▶</span><span>${escapeHtml(cat.category)}</span><span class="count">${opts.length}개</span>`;
      head.addEventListener("click", () => block.classList.toggle("open"));
      block.appendChild(head);
      const body = document.createElement("div");
      body.className = "adv-category-body";
      const grid = document.createElement("div");
      grid.className = "adv-card-grid";
      for (const opt of opts) grid.appendChild(buildAdvCard(opt, { isRequired: false, showStar: true }));
      body.appendChild(grid);
      block.appendChild(body);
      wrap.appendChild(block);
    }
    applyAdvSearchFilter();
  }

  function applyAdvSearchFilter() {
    const search = document.getElementById("adv-search");
    const q = (search?.value || "").trim().toLowerCase();
    document.querySelectorAll("#adv-categories .adv-card").forEach((card) => {
      const match = !q || (card.dataset.searchText || "").includes(q);
      card.classList.toggle("hidden", !match);
    });
    document.querySelectorAll("#adv-categories .adv-category-block").forEach((block) => {
      const anyVisible = [...block.querySelectorAll(".adv-card")].some((c) => !c.classList.contains("hidden"));
      block.classList.toggle("no-match", !anyVisible);
      if (q && anyVisible) block.classList.add("open");
    });
  }

  // 카드 쪽에서 값이 바뀌었을 때(라디오/체크박스 - 일반 텍스트/숫자/찾아보기 필드는 기존
  // createFieldInput -> onFieldChange 경로를 그대로 씀) 공용 상태를 갱신한다. onFieldChange와
  // 거의 같지만 input 엘리먼트가 아니라 값을 직접 받는다는 점만 다르다.
  function onAdvancedFieldChange(key, val) {
    const v = typeof val === "string" ? val.trim() : val;
    if (v === "" || v === undefined || v === null) delete state.config[key];
    else state.config[key] = v;
    document.querySelectorAll(`#opt-${CSS.escape(key)}`).forEach((el) => { el.value = v ?? ""; });
    document.querySelectorAll(`input[type="radio"][data-adv-key="${CSS.escape(key)}"]`).forEach((r) => {
      r.checked = r.value === (v || "");
    });
    if (key === "model-names") applyTokenizerDefault();
    recomputeRequiredFields();
    schedulePreview();
  }

  // 카드에서 뭔가 바뀔 때마다 전체를 다시 그리면(251개 카드) 타이핑 중인 다른 입력창의
  // 포커스/커서 위치를 잃는다 - 그래서 값이 바뀔 때는 절대 다시 그리지 않고, "이미 값이
  // 있는 카드" 테두리 표시(.is-set)와 우측 명령어 미리보기 텍스트만 가볍게 갱신한다.
  // 카드를 다시 그려야 하는 경우(즐겨찾기 토글, 명령어 직접 수정 후 동기화)는 각자 필요한
  // 부분만 별도로 다시 그린다(renderAdvFavoritesSection/renderAdv* 참고).
  let advPreviewEditing = false;
  function refreshAdvCardSetStates() {
    document.querySelectorAll(".adv-card[data-adv-card-key]").forEach((card) => {
      const key = card.dataset.advCardKey;
      const has = state.config[key] !== undefined && state.config[key] !== null && state.config[key] !== "";
      card.classList.toggle("is-set", has);
    });
  }
  function updateAdvancedPreview() {
    const ta = document.getElementById("adv-cmd-preview");
    if (!ta || advPreviewEditing) return;
    ta.value = buildCommand();
  }
  function scheduleAdvancedSync() {
    refreshAdvCardSetStates();
    updateAdvancedPreview();
    renderAdvIssues();
  }

  // 명령어 텍스트를 직접 고치면(디바운스 후) 서버의 /api/parse-command로 보내서 스키마
  // 기준으로 다시 config로 되돌리고, 그 결과로 카드 3구역을 전부 다시 그려 동기화한다.
  let advParseTimer = null;
  async function syncAdvancedFromCommandText(text) {
    const errBox = document.getElementById("adv-cmd-error");
    // 중간에 있는 값 하나만 고치는 도중에도(예: 따옴표 하나를 지웠다가 다시 타이핑하기
    // 직전) 디바운스가 걸려서 그 "아직 안 끝난" 상태로 서버에 보낼 수 있다 - 열린
    // 따옴표 하나가 그 뒤 모든 내용을 통째로 그 값 안으로 삼켜버려서(tokenizeCurl 규칙)
    // 이후 플래그들이 죄다 인식 안 되고, 그 결과로 만든 config가 대부분의 옵션이 빠진
    // 상태가 된다 - "중간 항목 하나만 고쳤는데 명령어가 죄다 망가진다"는 실제 재현된
    // 버그의 원인. 따옴표 개수가 안 맞으면(아직 타이핑 중) 이번 판은 그냥 건너뛰고
    // 다음 디바운스 틱(따옴표가 맞춰진 뒤)에서 다시 시도한다 - state.config는 안 건드림.
    const quoteCount = (text.match(/"/g) || []).length;
    if (quoteCount % 2 !== 0) return;
    try {
      const res = await fetch("/api/parse-command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commandText: text }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (errBox) { errBox.textContent = data.error || "명령어를 해석하지 못했습니다."; errBox.style.display = ""; }
        return;
      }
      // 디바운스(500ms) 대기 도중 사용자가 다른 화면(예: 일반 구성/마법사)으로 넘어가서
      // 거기서 별개로 state.config를 만지고 있었을 수 있다 - 그 뒤에 이 응답이 도착해서
      // 그대로 덮어쓰면, 지금 보고 있지도 않은 화면의 입력이 방금 다른 화면에서 한 작업을
      // 조용히 지워버리는 결과가 된다. 고급 구성 화면이 지금도 실제로 열려 있을 때만 적용한다.
      if (!document.getElementById("screen-advanced")?.classList.contains("active")) return;
      // 따옴표는 맞아도 다른 이유로 토큰화가 꼬여서(예: 플래그 하나를 지우다가 "--"만
      // 남긴 경우 등) 대부분의 옵션을 못 알아보는 경우가 있다 - 그대로 덮어쓰면 멀쩡하던
      // 다른 옵션들까지 조용히 다 사라진다. 기존 옵션 수 대비 갑자기 절반 넘게 줄었으면
      // 의심스러운 파싱으로 보고 적용을 보류한다(state.config는 그대로 보존 - 잃는 것보다
      // 한 틱 반영이 늦는 게 훨씬 안전하다). 사용자가 정말로 대부분을 지우려 한 거라면
      // 계속 그 상태로 두면 다음 입력에서 다시 시도되므로 영영 막히지는 않는다.
      const oldCount = Object.keys(state.config).length;
      const newCount = Object.keys(data.config).length;
      if (oldCount >= 4 && newCount < oldCount * 0.5) {
        if (errBox) {
          errBox.textContent = `옵션이 ${oldCount}개에서 ${newCount}개로 갑자기 줄어들어 반영을 보류했습니다 - 플래그나 따옴표 형식이 깨졌을 수 있습니다. 방금 수정한 부분을 확인해주세요.`;
          errBox.style.display = "";
        }
        return;
      }
      state.config = data.config;
      recomputeRequiredFields();
      renderAdvRequiredSection();
      renderAdvFavoritesSection();
      renderAdvCategories();
      renderAdvIssues();
      if (errBox) errBox.style.display = "none";
    } catch (e) {
      if (errBox) { errBox.textContent = "명령어를 해석하지 못했습니다: " + e.message; errBox.style.display = ""; }
    }
  }

  function wireAdvancedScreenOnce() {
    if (state._advWired) return;
    state._advWired = true;
    const ta = document.getElementById("adv-cmd-preview");
    const search = document.getElementById("adv-search");
    const copyBtn = document.getElementById("adv-cmd-copy");
    const runBtn = document.getElementById("adv-run-btn");

    if (ta) {
      ta.addEventListener("focus", () => { advPreviewEditing = true; });
      ta.addEventListener("blur", () => { advPreviewEditing = false; updateAdvancedPreview(); });
      ta.addEventListener("input", () => {
        const errBox = document.getElementById("adv-cmd-error");
        if (errBox) errBox.style.display = "none";
        clearTimeout(advParseTimer);
        advParseTimer = setTimeout(() => syncAdvancedFromCommandText(ta.value), 500);
      });
    }
    if (search) search.addEventListener("input", () => applyAdvSearchFilter());
    if (copyBtn) {
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(ta ? ta.value : "");
          toast("명령어를 복사했습니다.");
        } catch { toast("복사에 실패했습니다 - 직접 선택해서 복사해주세요."); }
      });
    }
    if (runBtn) {
      runBtn.addEventListener("click", () => {
        const autoText = buildCommand();
        const taVal = (ta ? ta.value : "").trim();
        state.commandOverride = (taVal && taVal !== autoText.trim()) ? ta.value : null;
        document.getElementById("btn-run")?.click();
      });
    }
  }

  window.renderAdvancedScreen = function renderAdvancedScreen() {
    renderAdvRequiredSection();
    renderAdvFavoritesSection();
    renderAdvCategories();
    wireAdvancedScreenOnce();
    updateAdvancedPreview();
    renderAdvIssues();
  };

  // ---------- live command preview ----------
  let previewTimer = null;
  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(updatePreview, 250);
    scheduleValidate();
    renderLoadProfileGraph();
    scheduleAdvancedSync();
    if (state.uiMode === "wizard" && state.wizardStep === WIZARD_STEPS.length - 1) renderWizardIssues();
  }

  // ---------- 부하 프로파일 그래프 (LoadRunner 스타일 동시성 증가/유지/드레인 구간) ----------
  // aiperf는 동시성을 1→목표치로 "증가"시키는 concurrency-ramp-duration은 있지만,
  // LoadRunner처럼 끝에서 목표치→0으로 제어된 "감소" 구간을 만드는 옵션은 없다.
  // benchmark-duration이 끝나면 새 요청만 멈추고, 이미 보낸 요청들이 자연스럽게 끝날 때까지
  // (benchmark-grace-period만큼) 기다리는 것뿐이라 이 구간은 "드레인 구간"으로 정직하게 구분해서 그린다.
  //
  // concurrency는 "동시 세션 수"다(aiperf 로그 표현: "Starting session concurrency ramp: 1 → N").
  // 증가 구간은 부드러운 선형이 아니라, aiperf의 실제 램퍼 구현(timing/ramping.py LinearStrategy,
  // discrete/stepped mode)과 동일하게 "1개 세션으로 즉시 시작 → ramp 구간 동안 (N-1)번, 매번
  // 정확히 1개씩 세션을 추가해서 N에 도달"하는 계단(step) 모양으로 그린다.
  //
  // 순수 함수로 분리해서 "명령어 설정" 탭의 미리보기 그래프와 "실행 & 로그" 탭의 실시간
  // 진행 상황 표시(progressSec 지정 시 흰 세로선으로 현재 위치를 얹어 그림)가 같은 그리기
  // 로직을 공유한다. config에 concurrency가 없으면 null을 반환한다.
  // ---------- Pacing / Think Time (동시 사용자 고정 · 한계점 찾기 공용) ----------
  // aiperf에는 "요청 완료 후 N초 쉬었다가 다음 요청" 같은 세션 단위 pacing 옵션이 따로
  // 없다 - 대신 멀티턴 대화의 "--conversation-turn-delay-mean"(턴 사이 think time)을
  // 빌려 쓴다. 한 세션이 벤치마크 내내 이어지는 "긴 멀티턴 대화" 하나가 되도록
  // --conversation-turn-mean을 duration/think-time 기준으로 충분히 크게 잡아서,
  // 매 턴(=요청) 사이에 think time만큼 쉬는 것이 곧 "가상 사용자의 pacing"이 되게 한다.
  const PACING_ASSUMED_SERVICE_SEC = 2; // 응답 생성 시간 가정치 - 동시성 모드의 기존 "0.5회/초" 추정과 동일한 가정
  function pacingCycleSec(thinkTimeMs) {
    return PACING_ASSUMED_SERVICE_SEC + Math.max(0, Number(thinkTimeMs) || 0) / 1000;
  }
  function estimatePacingTps(concurrency, thinkTimeMs) {
    return Math.max(0, Number(concurrency) || 0) / pacingCycleSec(thinkTimeMs);
  }
  function neededConversationTurns(durationSec, thinkTimeMs) {
    const dur = Math.max(1, Number(durationSec) || 120);
    const turns = Math.ceil((dur / pacingCycleSec(thinkTimeMs)) * 1.3) + 5; // 30% 여유 + 완충 5턴
    return Math.min(5000, Math.max(2, turns));
  }

  // 같은 표시선을 쓰도록 공용 함수로 뺀다.
  function buildProgressMarker({ progressSec, hasTotal, fullSpan, x, padT, plotH, padL, plotW }) {
    if (progressSec == null || !hasTotal) return "";
    const pt = Math.min(Math.max(progressSec, 0), fullSpan);
    const px = x(pt);
    const pct = Math.min(100, Math.round((pt / fullSpan) * 100));
    const label = `${Math.round(pt)}s (${pct}%)`;
    // "middle" 정렬로 두면 진행선이 그래프 오른쪽 끝(100%)에 딱 붙었을 때 라벨의 절반이
    // SVG viewBox 밖으로 잘려나간다(실제 스크린샷으로 확인: "150s (100%" - 닫는 괄호가
    // 잘림). 가장자리 40px 이내에서는 안쪽으로 정렬을 바꿔서 항상 플롯 영역 안에 보이게 한다.
    let anchor = "middle";
    if (padL != null && plotW != null) {
      if (px > padL + plotW - 40) anchor = "end";
      else if (px < padL + 40) anchor = "start";
    }
    return `
      <line x1="${px}" y1="${padT}" x2="${px}" y2="${padT + plotH}" stroke="var(--color-accent-700)" stroke-width="2.5" />
      <circle cx="${px}" cy="${padT + plotH}" r="4" fill="var(--color-accent-700)" />
      <text x="${px}" y="${padT - 4}" text-anchor="${anchor}" font-size="12" fill="var(--color-accent-700)" font-weight="800">${escapeHtml(label)}</text>
    `;
  }

  // ---------- 부하 프로파일 그래프 (4가지 부하 모델 지원) ----------
  function buildLoadProfileSvg(config, { progressSec, modeOverride } = {}) {
    const W = 660, H = 205, padL = 64, padR = 24, padT = 22, padB = 52;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const totalRaw = parseFloat(config["benchmark-duration"]);
    const hasTotal = !isNaN(totalRaw) && totalRaw > 0;
    const grace = hasTotal ? Math.max(0, parseFloat(config["benchmark-grace-period"]) || 30) : 0;

    let mode = modeOverride || "concurrency";
    if (!modeOverride) {
      // modeOverride가 없을 때만 config 기반으로 자동 판별.
      // --input-file은 03단계 "내 파일 사용"(합성 텍스트 대신 내 프롬프트 파일 쓰기)과
      // 02단계 "트레이스 재생"(fixed-schedule) 둘 다에서 같은 플래그를 쓴다 - input-file이
      // 있다고 무조건 트레이스 재생으로 판별하면, "동시 사용자 수 고정 + 내 파일 사용"
      // 조합에서 엉뚱하게 "동시 세션 상한" 트레이스 그래프가 뜬다. fixed-schedule 플래그
      // 자체만으로 판별해야 한다.
      if (config["fixed-schedule"] === "true" || config["fixed-schedule"] === true) {
        mode = "fixed-schedule";
      } else if (config["_ramp-min"]) {
        mode = "concurrency-ramp";
      } else if (config["request-rate"]) {
        mode = "request-rate";
      }
    }


    if (mode === "request-rate") {
      const targetRate = Math.max(1, parseFloat(config["request-rate"]) || 10);
      const ramp = Math.max(0, parseFloat(config["request-rate-ramp-duration"]) || 0);
      const total = hasTotal ? Math.max(totalRaw, ramp) : ramp * 2.4 + 10;
      const fullSpan = total + grace;
      const pattern = config["arrival-pattern"] || "constant";
      const smoothness = parseFloat(config["arrival-smoothness"]) || 0.5;

      const peakRate = pattern === "gamma" ? targetRate * (smoothness < 0.8 ? 2.8 : 2.0) : targetRate * 1.3;
      const x = (t) => padL + (t / fullSpan) * plotW;
      const y = (v) => Math.max(padT + 4, Math.min(padT + plotH, padT + plotH - (v / peakRate) * (plotH - 8)));
      const rampEndX = x(ramp);
      const holdEndX = x(total);
      const drainEndX = x(fullSpan);
      const topY = y(targetRate);
      const baseY = padT + plotH;

      let wavePoints = "";
      let waveLabel = "유지 (균일 속도)";

      // 램프업 구간: 계단형 (stepped)
      const rampStepPts = [];
      if (ramp <= 0) {
        rampStepPts.push(`${x(0)},${baseY}`, `${x(0)},${topY}`);
      } else {
        const nSteps = Math.min(Math.round(targetRate), 30);
        rampStepPts.push(`${x(0)},${baseY}`);
        let prevLvl = 0;
        for (let k = 1; k <= nSteps; k++) {
          const t = (ramp * k) / nSteps;
          const lvl = (targetRate * k) / nSteps;
          rampStepPts.push(`${x(t)},${y(prevLvl)}`);
          rampStepPts.push(`${x(t)},${y(lvl)}`);
          prevLvl = lvl;
        }
        rampStepPts.push(`${x(ramp)},${topY}`);
      }
      const rampPart = rampStepPts.join(" ");

      if (pattern === "poisson") {
        waveLabel = `유지 (푸아송 무작위: ${targetRate} req/s)`;
        const points = [];
        const stepCount = 32;
        for (let idx = 0; idx <= stepCount; idx++) {
          const t = ramp + (total - ramp) * (idx / stepCount);
          const jitter = (Math.sin(idx * 1.8) * 0.10 + Math.cos(idx * 3.4) * 0.08 + Math.sin(idx * 5.7) * 0.05) * targetRate;
          const val = Math.max(targetRate * 0.5, targetRate + jitter);
          points.push(`${x(t)},${y(val)}`);
        }
        wavePoints = `${rampPart} ${points.join(" ")} ${holdEndX},${topY}`;
      } else if (pattern === "gamma") {
        const burstText = smoothness < 0.8 ? '스파이크 폭주' : smoothness <= 1.0 ? '푸아송' : '완만';
        waveLabel = `유지 (감마 버스트: ${burstText}, sm=${smoothness})`;
        const points = [];
        const stepCount = 44;
        const burstMultiplier = Math.max(0.4, 1.3 / Math.max(0.1, smoothness));
        for (let idx = 0; idx <= stepCount; idx++) {
          const t = ramp + (total - ramp) * (idx / stepCount);
          const s1 = Math.sin(idx * 0.9);
          const s2 = Math.cos(idx * 2.1);
          const spike = Math.pow(Math.max(0, s1), 4) * 1.1 * burstMultiplier;
          const lull = Math.pow(Math.max(0, -s1 * 0.8 + s2 * 0.3), 2) * 0.4 * Math.min(1.0, burstMultiplier);
          const jitter = (spike - lull) * targetRate;
          const val = Math.max(targetRate * 0.1, targetRate + jitter);
          points.push(`${x(t)},${y(val)}`);
        }
        wavePoints = `${rampPart} ${points.join(" ")} ${holdEndX},${topY}`;
      } else {
        waveLabel = `유지 (균일: ${targetRate} req/s)`;
        wavePoints = `${rampPart} ${holdEndX},${topY}`;
      }

      const drainPoints = hasTotal ? `${holdEndX},${topY} ${drainEndX},${baseY}` : "";
      const phases = [];
      if (ramp > 0) phases.push({ from: 0, to: ramp, label: `증가 (0s→${Math.round(ramp)}s)` });
      if (hasTotal && total > ramp) phases.push({ from: ramp, to: total, label: waveLabel });
      if (hasTotal && grace > 0) phases.push({ from: total, to: fullSpan, label: `드레인 (${Math.round(grace)}s)` });

      const bracketY = H - padB + 16;
      const brackets = phases.map((p) => {
        const x1 = x(p.from), x2 = x(p.to), mid = (x1 + x2) / 2;
        return `
          <line x1="${x1}" y1="${bracketY}" x2="${x2}" y2="${bracketY}" stroke="var(--color-accent-700)" stroke-width="1.5" />
          <line x1="${x1}" y1="${bracketY}" x2="${x1}" y2="${bracketY - 5}" stroke="var(--color-accent-700)" stroke-width="1.5" />
          <line x1="${x2}" y1="${bracketY}" x2="${x2}" y2="${bracketY - 5}" stroke="var(--color-accent-700)" stroke-width="1.5" />
          <text x="${mid}" y="${bracketY + 18}" text-anchor="middle" font-size="12" fill="var(--color-text)" font-weight="700">${escapeHtml(p.label)}</text>
        `;
      }).join("");

      const timeTicks = [0, ramp, ...(hasTotal ? [total] : []), ...(hasTotal && grace > 0 ? [fullSpan] : [])]
        .filter((v, idx, arr) => arr.indexOf(v) === idx)
        .map((t) => `<text x="${x(t)}" y="${padT + plotH + 15}" text-anchor="middle" font-size="12" font-weight="600" fill="var(--color-text)" opacity="0.85">${Math.round(t)}s</text>
                      <line x1="${x(t)}" y1="${padT}" x2="${x(t)}" y2="${padT + plotH}" stroke="var(--color-divider)" stroke-width="1" stroke-dasharray="2,3" />`)
        .join("");

      const progressMarker = buildProgressMarker({ progressSec, hasTotal, fullSpan, x, padT, plotH, padL, plotW });

      return {
        hasTotal, fullSpan,
        html: `
        <svg viewBox="0 0 ${W} ${H}" style="width:100%; max-width:660px; display:block;">
          <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${baseY}" stroke="var(--color-divider)" stroke-width="1.5" />
          <line x1="${padL}" y1="${baseY}" x2="${W - padR}" y2="${baseY}" stroke="var(--color-divider)" stroke-width="1.5" />

          <!-- 목표 TPS 기준선 -->
          <line x1="${padL}" y1="${topY}" x2="${x(total)}" y2="${topY}" stroke="var(--color-accent-700)" stroke-width="1.5" stroke-dasharray="3,3" opacity="0.7" />

          <text x="${padL - 8}" y="${topY + 4}" text-anchor="end" font-size="12.5" fill="var(--color-text)" font-weight="700">${targetRate} qps</text>
          <text x="${padL - 8}" y="${baseY + 4}" text-anchor="end" font-size="12" fill="var(--color-text)" opacity="0.7">0</text>
          ${timeTicks}
          <polyline points="${wavePoints}" fill="none" stroke="var(--color-accent)" stroke-width="2.5" />
          <polygon points="${x(0)},${baseY} ${wavePoints} ${holdEndX},${baseY}" fill="var(--color-accent)" opacity="0.15" />
          ${drainPoints ? `<polyline points="${drainPoints}" fill="none" stroke="var(--color-accent)" stroke-width="2" stroke-dasharray="4,4" opacity="0.7" />
          <polygon points="${holdEndX},${baseY} ${drainPoints} ${drainEndX},${baseY}" fill="var(--color-accent)" opacity="0.08" />` : ""}
          ${brackets}
          ${progressMarker}
        </svg>`
      };
    }

    if (mode === "concurrency-ramp") {
      // 사용자가 명시적으로 요구한 LoadRunner식 계단 부하 - 이번엔 컨트롤패널이 이 값
      // 목록을 그대로, 순서대로, 하나씩 독립 실행하므로(startRampQueue 참고) 그래프도
      // 그 실제 순서/값을 정밀하게 그려도 된다(그리드/적응형 탐색과 달리 "실행 전에 이미
      // 정확한 값 목록이 정해져 있음"이 사실이기 때문).
      const minConc = Math.max(1, parseInt(config["_ramp-min"], 10) || 1);
      const stepSize = Math.max(1, parseInt(config["_ramp-step"], 10) || 5);
      const maxConc = Math.max(minConc + stepSize, parseInt(config["_ramp-max"], 10) || 100);
      const perStepSec = hasTotal ? totalRaw : 120;
      const values = [];
      for (let v = minConc; v <= maxConc; v += stepSize) values.push(v);
      const n = values.length;
      const fullSpan = perStepSec * n;

      const x = (t) => padL + (t / fullSpan) * plotW;
      const y = (v) => padT + plotH - (v / maxConc) * plotH;
      const baseY = padT + plotH;

      const stairPts = [`${x(0)},${baseY}`];
      values.forEach((v, i) => {
        stairPts.push(`${x(i * perStepSec)},${y(v)}`, `${x((i + 1) * perStepSec)},${y(v)}`);
      });

      const progressMarker = buildProgressMarker({ progressSec, hasTotal, fullSpan, x, padT, plotH, padL, plotW });

      return {
        hasTotal, fullSpan,
        html: `
        <svg viewBox="0 0 ${W} ${H}" style="width:100%; max-width:660px; display:block;">
          <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${baseY}" stroke="var(--color-divider)" stroke-width="1.5" />
          <line x1="${padL}" y1="${baseY}" x2="${W - padR}" y2="${baseY}" stroke="var(--color-divider)" stroke-width="1.5" />
          <text x="${padL - 8}" y="${y(maxConc) + 5}" text-anchor="end" font-size="12" font-weight="700" fill="var(--color-text)">${maxConc}명</text>
          <text x="${padL - 8}" y="${baseY + 4}" text-anchor="end" font-size="12" font-weight="700" fill="var(--color-text)">0</text>
          <polyline points="${stairPts.join(" ")}" fill="none" stroke="var(--color-accent)" stroke-width="2.5" />
          ${progressMarker}
          <text x="${padL + plotW/2}" y="${H - 14}" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--color-text)">${minConc}명부터 ${stepSize}명씩 늘려 최대 ${maxConc}명까지 · 단계당 최대 ${Math.round(perStepSec)}초 · 최대 ${n}단계</text>
          <text x="${padL + plotW/2}" y="${H - 2}" text-anchor="middle" font-size="11" fill="color-mix(in srgb, var(--color-text) 55%, transparent)">실행 화면에서 단계별 결과를 보면서 언제든 중단할 수 있습니다</text>
        </svg>`
      };
    }

    if (mode === "fixed-schedule") {
      const total = hasTotal ? totalRaw : 120;
      const fullSpan = total + grace;
      const cap = Math.max(1, parseInt(config["concurrency"], 10) || 20);
      const x = (t) => padL + (t / fullSpan) * plotW;
      const baseY = padT + plotH;
      const capY = padT + 25;

      const pts = [];
      const sampleCount = 36;
      for (let idx = 0; idx <= sampleCount; idx++) {
        const t = (idx / sampleCount) * total;
        const norm = (Math.sin(idx * 0.8) * 0.35 + Math.cos(idx * 1.9) * 0.25 + Math.sin(idx * 3.4) * 0.2 + 0.48);
        const yVal = baseY - Math.max(0.08, Math.min(0.88, norm)) * (plotH - 25);
        pts.push(`${x(t)},${yVal}`);
      }

      const progressMarker = buildProgressMarker({ progressSec, hasTotal, fullSpan, x, padT, plotH, padL, plotW });

      return {
        hasTotal, fullSpan,
        html: `
        <svg viewBox="0 0 ${W} ${H}" style="width:100%; max-width:660px; display:block;">
          <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${baseY}" stroke="var(--color-divider)" stroke-width="1.5" />
          <line x1="${padL}" y1="${baseY}" x2="${W - padR}" y2="${baseY}" stroke="var(--color-divider)" stroke-width="1.5" />

          <!-- 최대 동시성 상한선 (Cap) -->
          <line x1="${padL}" y1="${capY}" x2="${x(total)}" y2="${capY}" stroke="var(--color-bad)" stroke-width="2" stroke-dasharray="4,3" opacity="0.9" />
          <text x="${x(total) - 8}" y="${capY - 6}" text-anchor="end" font-size="12.5" font-weight="800" fill="var(--color-bad)">동시 세션 상한 (Cap: ${cap}명)</text>

          <text x="${padL - 8}" y="${capY + 5}" text-anchor="end" font-size="12.5" font-weight="700" fill="var(--color-text)">${cap}명</text>
          <text x="${padL - 8}" y="${baseY + 4}" text-anchor="end" font-size="12" fill="var(--color-text)" opacity="0.7">0</text>

          <text x="${x(0)}" y="${baseY + 16}" text-anchor="middle" font-size="12" font-weight="600" fill="var(--color-text)" opacity="0.85">0s</text>
          <text x="${x(total)}" y="${baseY + 16}" text-anchor="middle" font-size="12" font-weight="600" fill="var(--color-text)" opacity="0.85">${Math.round(total)}s</text>
          <line x1="${x(total)}" y1="${padT}" x2="${x(total)}" y2="${baseY}" stroke="var(--color-divider)" stroke-width="1" stroke-dasharray="2,3" />

          <polyline points="${x(0)},${baseY} ${pts.join(' ')} ${x(total)},${baseY}" fill="var(--color-accent)" opacity="0.15" />
          <polyline points="${pts.join(' ')}" fill="none" stroke="var(--color-accent)" stroke-width="2.5" />
          <text x="${padL + plotW/2}" y="${H - 14}" text-anchor="middle" font-size="12.5" font-weight="700" fill="var(--color-text)">트레이스 타임스탬프 기반 트래픽 재생 (최대 ${cap}명 제한 · ${Math.round(total)}초 유지)</text>
          ${progressMarker}
        </svg>`
      };
    }

    // Default concurrency mode
    const targetRaw = parseFloat(config["concurrency"]);
    const target = Math.max(1, Math.round(targetRaw || 10));
    const ramp = Math.max(0, parseFloat(config["concurrency-ramp-duration"]) || 0);
    const total = hasTotal ? Math.max(totalRaw, ramp) : ramp * 2.4 + 10;
    const fullSpan = total + grace;

    const x = (t) => padL + (t / fullSpan) * plotW;
    const y = (v) => padT + plotH - (v / target) * plotH;

    const rampEndX = x(ramp);
    const holdEndX = x(total);
    const drainEndX = x(fullSpan);
    const topY = y(target);
    const baseY = y(0);

    // 계단형 증가 구간 포인트 생성
    // 각 계단은 "이전 레벨에서 수평 → 새 레벨로 수직 점프" 패턴
    const rampStepPts = [];   // SVG 포인트 문자열 배열
    if (ramp <= 0) {
      // 즉시 투입: 수직으로 바로 올라감
      rampStepPts.push(`${x(0)},${y(0)}`, `${x(0)},${y(target)}`);
    } else if (target <= 1) {
      rampStepPts.push(`${x(0)},${y(0)}`, `${x(0)},${y(1)}`, `${x(ramp)},${y(1)}`);
    } else {
      const n = Math.min(target - 1, 30); // 최대 30계단으로 가시성 확보
      let prevLvl = 1;
      rampStepPts.push(`${x(0)},${y(1)}`); // t=0에 1개 세션으로 즉시 시작 (0이 아니라 1부터)
      for (let k = 1; k <= n; k++) {
        const t = (ramp * k) / n;
        const lvl = Math.round(1 + ((target - 1) * k) / n);
        // (1) 이전 레벨에서 현재 시간까지 수평 유지
        rampStepPts.push(`${x(t)},${y(prevLvl)}`);
        // (2) 현재 시간에 새 레벨로 수직 점프
        rampStepPts.push(`${x(t)},${y(lvl)}`);
        prevLvl = lvl;
      }
      // 마지막 계단 끝까지 수평 유지 (ramp 종료 시점)
      rampStepPts.push(`${x(ramp)},${y(target)}`);
    }
    const rampPointsStr = rampStepPts.join(" ");
    const solidPoints = `${rampPointsStr} ${holdEndX},${topY}`;
    const drainPoints = hasTotal ? `${holdEndX},${topY} ${drainEndX},${baseY}` : "";

    // Pacing/Think Time이 켜져 있으면(--conversation-turn-mean > 1) 유지 구간 라벨에
    // "이 동시성 × think time 반영 시 예상 TPS"를 같이 표기한다.
    const pacingMean = Number(config["conversation-turn-mean"]) || 0;
    const thinkMs = Number(config["conversation-turn-delay-mean"]) || 0;
    const pacingOn = pacingMean > 1;
    const holdTpsSuffix = pacingOn ? `, ~${estimatePacingTps(target, thinkMs).toFixed(1)} TPS (Think Time ${Math.round(thinkMs)}ms)` : "";

    const phases = [];
    if (ramp > 0) {
      phases.push({ from: 0, to: ramp, label: `증가 (0s→${Math.round(ramp)}s: ${target}명)` });
    }
    if (hasTotal && total > ramp) {
      phases.push({ from: ramp, to: total, label: `유지 (${Math.round(total - ramp)}s: ${target}명${holdTpsSuffix})` });
    }
    if (hasTotal && grace > 0) {
      phases.push({ from: total, to: fullSpan, label: `드레인 (${Math.round(grace)}s)` });
    }

    const bracketY = H - padB + 16;
    const brackets = phases.map((p) => {
      const x1 = x(p.from), x2 = x(p.to), mid = (x1 + x2) / 2;
      return `
        <line x1="${x1}" y1="${bracketY}" x2="${x2}" y2="${bracketY}" stroke="var(--color-accent-700)" stroke-width="1.5" />
        <line x1="${x1}" y1="${bracketY}" x2="${x1}" y2="${bracketY - 5}" stroke="var(--color-accent-700)" stroke-width="1.5" />
        <line x1="${x2}" y1="${bracketY}" x2="${x2}" y2="${bracketY - 5}" stroke="var(--color-accent-700)" stroke-width="1.5" />
        <text x="${mid}" y="${bracketY + 18}" text-anchor="middle" font-size="12" fill="var(--color-text)" font-weight="700">${escapeHtml(p.label)}</text>
      `;
    }).join("");

    const tickTimes = [0];
    if (ramp > 0) tickTimes.push(ramp);
    if (hasTotal) tickTimes.push(total);
    if (hasTotal && grace > 0) tickTimes.push(fullSpan);

    const timeTicks = tickTimes
      .filter((v, idx, arr) => arr.indexOf(v) === idx)
      .map((t) => {
        const isRampTick = ramp > 0 && Math.round(t) === Math.round(ramp) && Math.round(t) !== 0;
        const tickColor = isRampTick ? "var(--color-accent-700)" : "var(--color-text)";
        return `
          <text x="${x(t)}" y="${padT + plotH + 15}" text-anchor="middle" font-size="12" font-weight="${isRampTick ? '800' : '600'}" fill="${tickColor}" opacity="${isRampTick ? '1' : '0.85'}">${Math.round(t)}s</text>
          <line x1="${x(t)}" y1="${padT}" x2="${x(t)}" y2="${padT + plotH}" stroke="${isRampTick ? 'var(--color-accent)' : 'var(--color-divider)'}" stroke-width="${isRampTick ? '1.5' : '1'}" stroke-dasharray="${isRampTick ? '3,3' : '2,3'}" />
        `;
      })
      .join("");

    const progressMarker = buildProgressMarker({ progressSec, hasTotal, fullSpan, x, padT, plotH, padL, plotW });

    return {
      hasTotal, fullSpan,
      html: `
      <svg viewBox="0 0 ${W} ${H}" style="width:100%; max-width:660px; display:block;">
        <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="var(--color-divider)" stroke-width="1.5" />
        <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="var(--color-divider)" stroke-width="1.5" />
        <text x="${padL - 8}" y="${topY + 5}" text-anchor="end" font-size="12.5" fill="var(--color-text)" font-weight="700">${target}명</text>
        <text x="${padL - 8}" y="${baseY + 4}" text-anchor="end" font-size="12" fill="var(--color-text)" opacity="0.7">0</text>
        ${timeTicks}
        <polyline points="${solidPoints}" fill="none" stroke="var(--color-accent)" stroke-width="2.5" />
        <polygon points="${x(0)},${baseY} ${solidPoints} ${holdEndX},${baseY}" fill="var(--color-accent)" opacity="0.15" />
        ${drainPoints ? `<polyline points="${drainPoints}" fill="none" stroke="var(--color-accent)" stroke-width="2" stroke-dasharray="4,4" opacity="0.7" />
        <polygon points="${holdEndX},${baseY} ${drainPoints} ${drainEndX},${baseY}" fill="var(--color-accent)" opacity="0.08" />` : ""}
        ${!hasTotal ? `<line x1="${rampEndX}" y1="${topY}" x2="${x(fullSpan)}" y2="${topY}" stroke="var(--color-accent)" stroke-width="2" stroke-dasharray="2,4" opacity="0.5" />` : ""}
        ${brackets}
        ${progressMarker}
      </svg>`
    };
  }

  function renderLoadProfileGraph() {
    const container = document.getElementById("load-profile-graph");
    if (!container) return;
    const result = buildLoadProfileSvg(state.config);
    if (!result) {
      container.innerHTML = '<p class="hint">부하 설정을 완료하면 프로파일 그래프가 표시됩니다.</p>';
      return;
    }
    container.innerHTML = result.html;
  }

  // ---------- 실행 & 로그 탭: 실시간 진행 상황 ----------
  // btn-run으로 실제 실행된 config 스냅샷(서버가 SSE init 이벤트로 돌려줌 - 그 사이 폼을
  // 바꿨을 수도 있으니 라이브 state.config를 쓰면 안 된다) + "실제로 요청 전송이 시작된 시각"
  // (profilingStartedAt, 서버가 로그에서 "AIPerf System is PROFILING"을 본 순간)을 t=0으로
  // 삼아, 부하 프로파일 그래프 위에 "지금 여기까지 왔다"는 흰 세로선을 0.5초마다 움직여 그린다.
  // benchmark-duration을 안 정한 실행은 총 길이를 몰라서 그래프 대신 경과 시간 텍스트만 보여준다.
  let runProgressTimer = null;
  function stopRunProgress() {
    clearInterval(runProgressTimer);
    runProgressTimer = null;
  }
  // atMs: 이 시각 기준으로 그린다 (기본값 Date.now() - 실시간 틱). 실행이 끝난 뒤에는
  // 서버가 알려준 실제 종료 시각(endedAt)을 넘겨서, 계획된 총 시간이 아니라 "실제로 걸린
  // 시간"까지만(중간에 죽었으면 그 지점까지만) 그리게 한다.
  // 계단식 램프는 매 단계가 완전히 독립된 실행이라, 이 함수를 그대로 두면 단계가 바뀔
  // 때마다 진행 그래프가 "이번 단계 하나짜리" 그림으로 초기화돼서(사용자 제보: "1명/2명/
  // 3명 형태로 따로 나옴") 전체 흐름을 한눈에 볼 수 없었다. 램프 큐가 떠 있으면 대신
  // 전체 계단(모든 단계, buildLoadProfileSvg의 concurrency-ramp 그래프와 동일한 모양)을
  // 한 번에 그리고, 지금까지의 누적 경과 시간(완료된 단계 수 * 단계 시간 + 현재 단계
  // 경과)만큼 진행 표시선을 옮긴다 - 그래서 1명 구간이 채워지다가 2명으로 넘어가면 그
  // 자리에 이어서 2명 높이가 채워지는 것처럼 보인다.
  function renderRampQueueProgress(q, stepProfilingStartedAt, now, container) {
    const stepElapsed = Math.max(0, Math.min(q.perStepSec, (now - stepProfilingStartedAt) / 1000));
    const cumulativeSec = q.idx * q.perStepSec + stepElapsed;
    const syntheticConfig = {
      ...q.baseConfig,
      "_ramp-min": String(q.rampMin),
      "_ramp-step": String(q.rampStep),
      "_ramp-max": String(q.rampMax),
    };
    if (container) {
      const result = buildLoadProfileSvg(syntheticConfig, { progressSec: cumulativeSec, modeOverride: "concurrency-ramp" });
      if (result) container.innerHTML = result.html;
    }
    run3ApplyTimeProgress(cumulativeSec, q.perStepSec * q.values.length);
  }
  function renderRunProgressOnce(runConfig, profilingStartedAt, { atMs } = {}) {
    const container = document.getElementById("run-progress-graph");
    const now = atMs != null ? atMs : Date.now();
    if (state.rampQueue) {
      renderRampQueueProgress(state.rampQueue, profilingStartedAt, now, container);
      return;
    }
    const totalRaw = parseFloat(runConfig["benchmark-duration"]);
    if (!totalRaw || totalRaw <= 0) {
      const elapsedSec = Math.max(0, (now - profilingStartedAt) / 1000);
      if (container) container.innerHTML = `<p class="hint">프로파일링 중... 실측 경과 ${Math.round(elapsedSec)}초 (benchmark-duration 미지정 — request-count만큼 보내면 종료)</p>`;
      run3ApplyTimeProgress(elapsedSec, 0);
      return;
    }
    const progressSec = Math.max(0, (now - profilingStartedAt) / 1000);
    if (container) {
      const result = buildLoadProfileSvg(runConfig, { progressSec });
      if (result) container.innerHTML = result.html;
    }
    run3ApplyTimeProgress(progressSec, totalRaw);
  }
  function startRunProgress(runConfig, profilingStartedAt) {
    stopRunProgress();
    renderRunProgressOnce(runConfig, profilingStartedAt);
    runProgressTimer = setInterval(() => renderRunProgressOnce(runConfig, profilingStartedAt), 500);
  }
  // ---------- 실행마다 새 폴더 (타임스탬프) ----------
  const AUTO_TIMESTAMP_FOLDER_KEY = "aiperf_auto_timestamp_folder";
  function getAutoTimestampFolder() {
    const el = document.getElementById("auto-timestamp-folder");
    return el ? el.checked : true;
  }
  function initAutoTimestampFolderToggle() {
    const el = document.getElementById("auto-timestamp-folder");
    if (!el) return;
    let saved = null;
    try { saved = localStorage.getItem(AUTO_TIMESTAMP_FOLDER_KEY); } catch {}
    el.checked = saved === null ? true : saved === "true";
    el.addEventListener("change", () => {
      try { localStorage.setItem(AUTO_TIMESTAMP_FOLDER_KEY, String(el.checked)); } catch {}
      schedulePreview();
    });
  }

  async function updatePreview() {
    const res = await fetch("/api/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config: state.config, autoTimestampFolder: getAutoTimestampFolder() }),
    });
    const data = await res.json();
    document.getElementById("command-preview").textContent = data.command;
    // #run-command는 여기서 안 건드린다 - "지금 이 설정이면 뭐가 나갈지" 미리보기(이 함수)와
    // "실제로 지금 실행 중인 명령어"(btn-run의 실제 /api/run 응답)는 다른 개념인데, 여기서
    // 같이 덮어쓰면 재실행(rerunFromDir) 등으로 실제 실행된 명령어가 config만으로 재계산한
    // 값과 다를 때 이 debounce된 미리보기가 뒤늦게 도착해 진짜 실행 명령어를 덮어써버리는
    // 경합이 생긴다(실제 재현: 회귀 재실행 후 잠깐 다른 값이 보였다 사라짐). #run-command는
    // #run-engine이 display:none인 순수 내부 상태라 화면에 보이진 않지만, 그 값 자체가
    // 실제 실행과 안 맞게 되는 건 잘못이다.
  }

  // ---------- 실시간 문법 검증 ----------
  // 실제 aiperf CLI를 잠깐(서버에서 최대 2.5초) 띄워서 인자 파싱 오류만 잡아낸다.
  // 입력이 잦은 텍스트 필드 특성상 매번 프로세스를 띄우면 낭비이므로, preview(250ms)보다
  // 훨씬 긴 자체 디바운스(1.5초)를 두고, 응답이 늦게 와도 최신 요청 결과만 반영한다.
  let validateTimer = null;
  let validateToken = 0;
  function scheduleValidate() {
    setValidateStatus("idle", "입력 대기 중...");
    clearTimeout(validateTimer);
    validateTimer = setTimeout(runValidation, 1500);
  }
  function setValidateStatus(kind, text, detailNode) {
    const el = document.getElementById("validate-status");
    el.className = "validate-status " + kind;
    el.textContent = text;
    const old = document.querySelector(".validate-error-detail");
    if (old) old.remove();
    if (detailNode) {
      detailNode.classList.add("validate-error-detail");
      el.after(detailNode); // Insert INSIDE #tab-run (not after it), so display:none hides it
    }
  }

  // 이전 검증에서 붙여둔 필드별 오류 표시(빨간 테두리 + 인라인 메시지)를 지운다.
  function clearFieldErrorHighlights() {
    document.querySelectorAll(".opt-row.has-error, .field-compact.has-error").forEach((row) => row.classList.remove("has-error"));
    document.querySelectorAll(".opt-field-error").forEach((el) => el.remove());
  }

  // 검증 실패 응답의 fieldErrors를 실제 입력 폼의 정확한 행에 꽂아준다: 빨간 테두리 +
  // "왜, 뭘 고쳐야 하는지" 한글 메시지. 첫 번째 오류 필드는 카테고리를 펼치고 화면에 스크롤한다.
  function applyFieldErrors(fieldErrors) {
    clearFieldErrorHighlights();
    let scrolled = false;
    for (const err of fieldErrors) {
      if (!err.flag) continue;
      const key = err.flag.replace(/^--/, "");
      // 오류 필드가 마법사의 특정 단계에만 있는 필드라면, 지금 보고 있는 단계가 아니면 안
      // 보일 수 있으니 그 단계로 먼저 이동한다 (전체 설정 모드에서는 핵심/전체옵션 둘 다
      // 항상 렌더링돼 있어 해당 없음).
      if (state.uiMode === "wizard") {
        const stepIdx = WIZARD_STEPS.findIndex((s) => s.flags.includes(key));
        if (stepIdx !== -1 && stepIdx !== state.wizardStep) showWizardStep(stepIdx);
      }
      const rows = document.querySelectorAll(`#opt-${CSS.escape(key)}`);
      rows.forEach((input) => {
        const row = input.closest(".opt-row, .field-compact");
        if (!row) return;
        row.classList.add("has-error");
        const msg = document.createElement("div");
        msg.className = "opt-field-error";
        msg.innerHTML = `<b>${escapeHtml(err.flag)}</b>: ${escapeHtml(err.message)}`;
        row.appendChild(msg);
        if (!scrolled && row.offsetParent !== null) {
          row.closest(".category-block")?.classList.add("open");
          const detailsWrap = row.closest(".all-options-block");
          if (detailsWrap) detailsWrap.open = true;
          row.scrollIntoView({ behavior: "smooth", block: "center" });
          scrolled = true;
        }
      });
    }
  }

  function buildFieldErrorSummary(fieldErrors) {
    const box = document.createElement("div");
    box.innerHTML = fieldErrors
      .map((e) => `<div><b>${escapeHtml(e.flag || e.field)}</b>: ${escapeHtml(e.message)}</div>`)
      .join("");
    return box;
  }
  function buildPlainDetail(text) {
    const box = document.createElement("div");
    box.style.whiteSpace = "pre-wrap";
    box.textContent = text;
    return box;
  }

  async function runValidation() {
    const myToken = ++validateToken;
    setValidateStatus("checking", "검증 중... (최대 2.5초, 실제 요청은 보내지 않음)");
    // 서버는 검증마다 같은 임시 폴더(os.tmpdir()/aiperf-control-panel-validate)를 쓰기
    // 때문에, 겹쳐서 여러 번 띄우면 서로의 임시 폴더를 지우면서 경쟁할 수 있다.
    // 버튼을 눌러도 진행 중엔 무시(자동 디바운스 검증은 계속 동작)한다.
    const btn = document.getElementById("btn-validate-now");
    btn.disabled = true;
    try {
      const res = await fetch("/api/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: state.config }),
      });
      const data = await res.json();
      if (myToken !== validateToken) return; // 더 최신 검증이 이미 진행 중 - 이 결과는 버림
      if (data.valid) {
        clearFieldErrorHighlights();
        setValidateStatus("ok", "✓ 문법 검증 통과");
      } else if (data.timedOut) {
        clearFieldErrorHighlights();
        setValidateStatus("error", "✗ 검증 시간 초과 (통과 아님)", buildPlainDetail(data.message));
      } else if (data.fieldErrors && data.fieldErrors.length) {
        applyFieldErrors(data.fieldErrors);
        const names = data.fieldErrors.map((e) => e.flag || e.field).join(", ");
        setValidateStatus("error", `✗ 오류: ${names} (아래 해당 입력창에 빨간 테두리로 표시됨)`, buildFieldErrorSummary(data.fieldErrors));
      } else {
        clearFieldErrorHighlights();
        setValidateStatus("error", "✗ 오류 발견 (아래 상세)", buildPlainDetail(data.message));
      }
    } catch (e) {
      if (myToken !== validateToken) return;
      setValidateStatus("error", "검증 요청 실패", buildPlainDetail(e.message));
    } finally {
      btn.disabled = false;
    }
  }
  document.getElementById("btn-validate-now")?.addEventListener("click", () => {
    if (document.getElementById("btn-validate-now")?.disabled) return;
    clearTimeout(validateTimer);
    runValidation();
  });

  // ---------- pre-test (single real request) ----------
  function setSmoketestStatus(kind, text, detailNode) {
    const el = document.getElementById("smoketest-status");
    if (!el) return;
    el.className = "validate-status " + kind;
    el.textContent = text;
    const old = document.querySelector(".smoketest-detail");
    if (old) old.remove();
    if (detailNode) {
      detailNode.classList.add("smoketest-detail");
      el.after(detailNode); // Insert INSIDE #tab-run (not after it), so display:none hides it
    }
  }

  async function runSmokeTest() {
    const btn = document.getElementById("btn-smoketest-now");
    if (btn) btn.disabled = true;
    const startedAt = Date.now();
    // 서버 응답이 최대 90초까지 걸릴 수 있어서(aiperf 실제 프로세스 실행), 아무 표시 없이
    // 멈춰 보이면 사용자가 멈춘 줄 알고 다시 누르기 쉽다 - 경과 시간만이라도 보여준다.
    const tick = () => {
      const sec = Math.floor((Date.now() - startedAt) / 1000);
      setSmoketestStatus("checking", `사전테스트 중... (${sec}초 경과 / 최대 90초, 동시성 1로 실제 요청 전송)`);
    };
    tick();
    const timer = setInterval(tick, 1000);
    try {
      const res = await fetch("/api/smoketest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: state.config, commandOverride: state.commandOverride }),
      });
      const data = await res.json();
      if (data.fieldErrors && data.fieldErrors.length) {
        applyFieldErrors(data.fieldErrors);
        setSmoketestStatus("error", `✗ ${data.message}`, buildFieldErrorSummary(data.fieldErrors));
      } else if (data.success) {
        setSmoketestStatus("ok", `✓ ${data.message}`);
      } else {
        // 요청별 실제 오류(HTTP 코드/서버 응답 본문)와 진단을 로그 앞에 텍스트로 붙인다(위저드 쪽은 카드로 표시).
        const errLines = (data.requestErrors || []).map((e) => {
          const d = e.error_details || {};
          return `  · ${e.count}건 ${[d.code, d.type].filter((v) => v != null && v !== "").join(" ")} - ${String(d.message || "(메시지 없음)").slice(0, 300)}`;
        });
        const diagLines = (data.diagnosis || []).map((d) => `  · ${d.title}: ${d.explain}`);
        const head = (errLines.length ? "[서버가 돌려준 실제 오류]\n" + errLines.join("\n") + "\n\n" : "") + (diagLines.length ? "[진단]\n" + diagLines.join("\n") + "\n\n" : "");
        const detailText = head + (data.logTail || "");
        setSmoketestStatus("error", `✗ ${data.message}`, detailText ? buildPlainDetail(detailText) : undefined);
      }
    } catch (e) {
      setSmoketestStatus("error", "사전테스트 요청 실패", buildPlainDetail(e.message));
    } finally {
      clearInterval(timer);
      if (btn) btn.disabled = false;
    }
  }
  document.getElementById("btn-smoketest-now")?.addEventListener("click", () => {
    if (document.getElementById("btn-smoketest-now")?.disabled) return;
    runSmokeTest();
  });

  // ---------- search ----------
  document.getElementById("option-search")?.addEventListener("input", (e) => {
    const q = e.target.value.trim().toLowerCase();
    // "전체 옵션 보기"가 접혀 있으면 검색 결과가 매치돼도 안 보이니, 검색어가 있으면 자동으로 펼친다.
    const allOptionsBlock = document.querySelector(".all-options-block");
    if (allOptionsBlock && q) allOptionsBlock.open = true;
    document.querySelectorAll(".category-block").forEach((block) => {
      let anyMatch = false;
      block.querySelectorAll(".opt-row").forEach((row) => {
        const match = !q || row.dataset.searchText.includes(q);
        row.classList.toggle("hidden", !match);
        if (match) anyMatch = true;
      });
      block.style.display = q && !anyMatch ? "none" : "";
      if (q && anyMatch) block.classList.add("open");
    });
  });

  // ---------- presets (localStorage, offline-friendly) ----------
  // 프리셋은 별도 화면 없이 홈 화면 "내 프리셋" 레일에서 바로 관리·로드한다
  // 예전 상단 네비의 "프리셋" 링크는 없앴지만, 홈 화면의 "프리셋에서 시작" 버튼으로는
  // 여전히 #screen-presets 화면(select + 카드 목록)에 접근 가능하다 - 그래서 이 화면의
  // select/목록도 홈 인라인 목록과 함께 계속 최신 상태로 갱신해준다.
  const PRESET_KEY = "aiperf_control_panel_presets";
  function loadPresets() { try { return JSON.parse(localStorage.getItem(PRESET_KEY)) || {}; } catch { return {}; } }
  function savePresets(p) { localStorage.setItem(PRESET_KEY, JSON.stringify(p)); }

  // ---------- 저장된 엔드포인트(홈 화면 "엔드포인트" 레일) - 프리셋과 동일하게 localStorage ----------
  // 예전엔 서버 쪽 settings.json(runtime-settings.json)에 저장했는데, 오프라인 번들을
  // 새로 배포/재설치할 때마다(그 폴더의 data/ 디렉터리가 새로 생성되며) 통째로 사라지는
  // 문제가 있었다 - 반면 프리셋(브라우저 localStorage)은 같은 브라우저·같은 주소로만
  // 다시 열면 폴더가 통째로 바뀌어도 그대로 남아있어서, "프리셋은 있는데 엔드포인트만
  // 없어진다"는 정확히 그 비대칭이 실제로 보고됨(사용자 확인). 프리셋과 똑같이
  // localStorage로 옮겨서 이 비대칭을 근본적으로 없앤다.
  const SAVED_ENDPOINTS_KEY = "aiperf_control_panel_saved_endpoints";
  function loadSavedEndpoints() { try { return JSON.parse(localStorage.getItem(SAVED_ENDPOINTS_KEY)) || []; } catch { return []; } }
  function saveSavedEndpoints(list) { try { localStorage.setItem(SAVED_ENDPOINTS_KEY, JSON.stringify(list)); } catch {} }
  // 1회성 이관: 이 브라우저에 아직 localStorage 값이 없는데 서버 settings.json엔 예전에
  // 저장해둔 값이 남아있으면(마이그레이션 전에 등록한 사용자) 한 번만 그대로 복사해 온다 -
  // 그러면 이번 변경 때문에 기존에 등록해둔 엔드포인트를 잃어버리는 사용자가 없다.
  (async function migrateSavedEndpointsFromServerOnce() {
    if (localStorage.getItem(SAVED_ENDPOINTS_KEY) != null) return;
    try {
      const settings = await (await fetch("/api/settings")).json();
      if (Array.isArray(settings.savedEndpoints) && settings.savedEndpoints.length) {
        saveSavedEndpoints(settings.savedEndpoints);
        // 이관 시점에 이미 홈 화면이 (마이그레이션 전 상태로) 그려졌을 수 있으니 다시 그린다.
        if (window.refreshHomeSummary) window.refreshHomeSummary();
      }
    } catch {}
  })();
  function refreshPresetSelect() {
    const sel = document.getElementById("preset-select");
    if (!sel) return;
    const presets = loadPresets();
    sel.innerHTML = '<option value="">-- 저장된 설정 --</option>' +
      Object.keys(presets).map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join("");
  }
  function refreshHomePresetList() {
    const el = document.getElementById("home-preset-list");
    if (!el) return;
    const presets = loadPresets();
    const names = Object.keys(presets);
    if (!names.length) {
      el.innerHTML = '<span style="font-size:12.5px;opacity:.55">저장된 프리셋 없음</span>';
      return;
    }
    el.innerHTML = names.map((name) => `
      <div style="display:flex;align-items:center;gap:4px">
        <button type="button" class="btn btn-secondary btn-block home-preset-btn" style="justify-content:flex-start;font-size:12.5px;flex:1" data-preset="${escapeHtml(name)}">${escapeHtml(name)}</button>
        <button type="button" class="btn btn-ghost btn-icon home-preset-delete" style="flex:none" data-preset="${escapeHtml(name)}" title="삭제" aria-label="삭제">×</button>
      </div>`).join("");
    el.querySelectorAll(".home-preset-btn").forEach((btn) => {
      btn.addEventListener("click", () => openWizardWithPreset(btn.dataset.preset));
    });
    el.querySelectorAll(".home-preset-delete").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!confirm(`"${btn.dataset.preset}" 프리셋을 삭제할까요?`)) return;
        deletePreset(btn.dataset.preset);
      });
    });
  }
  // ── 홈 화면 "지난번 이후"/"엔드포인트"/"저장 공간" - 예전엔 전부 화면에 그대로 박힌
  // 가짜 값이었다(항상 "localhost:8000", "2일 전 접속", "활성 3" 등). /api/home-summary와
  // /api/home-summary와 localStorage(savedEndpoints)에서 실제 값을 읽어와 채운다. showScreen("home")마다(index.html)
  // 그리고 최초 로딩 시(init()) 호출된다.
  function homeTimeAgo(ms) {
    if (ms == null) return "";
    const diff = Date.now() - ms;
    if (diff < 60000) return "방금 전";
    if (diff < 3600000) return Math.floor(diff / 60000) + "분 전";
    if (diff < 86400000) return Math.floor(diff / 3600000) + "시간 전";
    return Math.floor(diff / 86400000) + "일 전";
  }

  function homeFormatBytes(n) {
    if (n == null) return "—";
    if (n < 1024) return n + " B";
    const units = ["KB", "MB", "GB", "TB"];
    let v = n, i = -1;
    do { v /= 1024; i++; } while (v >= 1024 && i < units.length - 1);
    return v.toFixed(1) + " " + units[i];
  }

  function renderHomeRecentRuns(runs) {
    const tbody = document.getElementById("home-recent-body");
    if (tbody) {
      if (!runs.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="text-muted" style="padding:16px">실행 기록이 없습니다.</td></tr>';
      } else {
        tbody.innerHTML = runs.map((r) => {
          const name = (r.model || r.dir).toString().split(/[\\/]/).pop();
          // 한계점 탐색(스윕)은 findArtifactRuns가 최상위 폴더 하나로 모아주긴 하지만,
          // 여러 단계를 묶은 결과라 TTFT p95/토큰초 하나로 대표할 수 없어서(MLflow에도
          // 스윕 전체를 대표하는 값이 없음 - 각 단계별로 따로 있음) 여기서도 억지로 숫자를
          // 안 만들고 "스윕"이라고만 표시한다. 판정도 FINISHED/FAILED 구분이 애매해서
          // (부분 성공 등) 그냥 "완료"로만 표시한다.
          const verdictTag = r.isSweep ? '<span class="tag tag-accent" style="font-size:10px">스윕</span>'
            : r.verdict === "ok" ? '<span class="tag tag-ok" style="font-size:10px">성공</span>'
            : r.verdict === "error" ? '<span class="tag tag-bad" style="font-size:10px">실패</span>'
            : '<span class="tag tag-neutral" style="font-size:10px">알 수 없음</span>';
          return `<tr class="home-recent-row" data-dir="${escapeHtml(r.dir)}" style="cursor:pointer">
            <td>${escapeHtml(name)}</td>
            <td style="font-size:11.5px">${escapeHtml(homeTimeAgo(r.mtime))}</td>
            <td class="${r.isSweep ? "" : "mono"}">${r.isSweep ? "단계별 참고" : (r.ttftP95Ms != null ? Math.round(r.ttftP95Ms) + " ms" : "—")}</td>
            <td class="mono">${r.isSweep ? "—" : (r.tokensPerSec != null ? r.tokensPerSec.toFixed(1) : "—")}</td>
            <td>${verdictTag}</td>
          </tr>`;
        }).join("");
        tbody.querySelectorAll(".home-recent-row").forEach((row) => {
          row.addEventListener("click", () => {
            if (window.showScreen) window.showScreen("results");
            if (typeof window.loadRunList === "function") window.loadRunList();
          });
        });
      }
    }
    const alertBox = document.getElementById("home-alert");
    const alertBody = document.getElementById("home-alert-body");
    const firstError = runs.find((r) => r.verdict === "error");
    if (alertBox && alertBody) {
      if (firstError) {
        alertBox.style.display = "flex";
        alertBody.innerHTML = `<b>최근 실행이 실패했습니다</b><br><span style="font-size:12.5px;opacity:.8">${escapeHtml(firstError.dir)} · ${escapeHtml(homeTimeAgo(firstError.mtime))}</span>`;
      } else {
        alertBox.style.display = "none";
      }
    }
  }

  function renderHomeStorage(storage) {
    const text = document.getElementById("home-storage-text");
    const fill = document.getElementById("home-storage-fill");
    if (text) {
      text.textContent = (storage && storage.usedBytes != null)
        ? `${homeFormatBytes(storage.usedBytes)} 사용` + (storage.freeBytes != null ? ` · ${homeFormatBytes(storage.freeBytes)} 여유` : "")
        : "— / —";
    }
    if (fill) {
      const pct = (storage && storage.totalBytes) ? Math.min(100, ((storage.totalBytes - storage.freeBytes) / storage.totalBytes) * 100) : 0;
      fill.style.width = Math.max(pct, storage && storage.usedBytes ? 1 : 0) + "%";
    }
  }

  function renderHomeLastVisit() {
    const el = document.getElementById("home-last-visit");
    if (!el) return;
    const KEY = "aiperf_last_visit_ts";
    let prev = null;
    try { prev = localStorage.getItem(KEY); } catch {}
    el.textContent = prev ? homeTimeAgo(Number(prev)) + " 접속" : "첫 방문";
    try { localStorage.setItem(KEY, String(Date.now())); } catch {}
  }

  function renderHomeEndpoints() {
    const list = document.getElementById("home-endpoint-list");
    if (!list) return;
    const endpoints = loadSavedEndpoints();
    if (!endpoints.length) {
      // #home-endpoint-list 자체엔 패딩이 없다(있는 항목은 .rail-endpoint가 알아서
      // 패딩을 넣으므로) - 그래서 비어있을 때 안내 문구엔 직접 패딩을 줘야 한다(안
      // 그러면 카드 모서리에 바로 붙어버림, 사용자가 화면에 표시해서 지적함).
      list.innerHTML = '<span style="font-size:12.5px;opacity:.55;padding:10px 16px;display:block">등록된 엔드포인트가 없습니다 - "추가"를 눌러 자주 쓰는 서버를 등록하세요.</span>';
      return;
    }
    list.innerHTML = endpoints.map((ep) => `
      <div class="rail-endpoint" data-id="${escapeHtml(ep.id)}" style="cursor:pointer">
        <div style="display:flex;align-items:center;gap:8px">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="color:var(--color-divider);flex:none" class="home-ep-icon"><path d="M20 6 9 17l-5-5"/></svg>
          <span class="mono" style="font-size:12.5px;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(ep.label || ep.url)}</span>
          <span class="tag tag-neutral" style="font-size:10px" data-role="ping">확인 중…</span>
          <button type="button" class="btn btn-ghost btn-icon home-ep-delete" data-id="${escapeHtml(ep.id)}" title="삭제" style="flex:none">×</button>
        </div>
        <span style="font-size:11.5px;opacity:.7">${escapeHtml(ep.model || "모델 미지정")}${ep.streaming ? " · streaming" : ""}</span>
      </div>
    `).join("");

    list.querySelectorAll(".home-ep-delete").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!confirm("이 엔드포인트를 삭제할까요?")) return;
        const next = endpoints.filter((x) => x.id !== btn.dataset.id);
        saveSavedEndpoints(next);
        renderHomeEndpoints();
      });
    });

    // 클릭하면 그 엔드포인트 정보로 바로 새 실행 마법사를 채워서 연다.
    list.querySelectorAll(".rail-endpoint").forEach((row) => {
      row.addEventListener("click", () => {
        const ep = endpoints.find((x) => x.id === row.dataset.id);
        if (!ep || !window.openWizard) return;
        window.openWizard({ reset: true });
        setTimeout(() => {
          // #opt-url은 "전체 옵션" 화면에도 같은 id로 하나 더 있어서 document.getElementById로
          // 찾으면 엉뚱한(숨겨진) 쪽을 잡을 수 있다 - 위저드 1단계 패널 안에서만 찾는다
          // (w3-next 클릭 검증 로직과 같은 방식, app.js 상단 참고).
          const stepPanel = document.querySelector('.w3-step-panel[data-step="0"]');
          const urlInput = stepPanel ? stepPanel.querySelector("#opt-url") : null;
          const modelInput = stepPanel ? stepPanel.querySelector("#w3-manual-model-input") : null;
          if (urlInput) { urlInput.value = ep.url; urlInput.dispatchEvent(new Event("input")); }
          if (modelInput && ep.model) { modelInput.value = ep.model; modelInput.dispatchEvent(new Event("input")); }
        }, 150);
      });
    });

    // 실제로 살아있는지 병렬로 핑. 브라우저에서 대상 서버로 직접 fetch하면 대부분의 추론
    // 서버가 Access-Control-Allow-Origin을 안 보내서 실제로는 응답이 왔어도 CORS에
    // 막혀 실패로 보이는 문제가 있었다(실제 재현됨 - curl로는 200인데 브라우저에선 실패).
    // 위저드의 "연결 확인"과 동일하게 서버 쪽에서 대신 찔러보는 /api/probe-models를 쓴다.
    endpoints.forEach(async (ep) => {
      const row = list.querySelector(`.rail-endpoint[data-id="${CSS.escape(ep.id)}"]`);
      if (!row) return;
      const pingEl = row.querySelector('[data-role="ping"]');
      const iconEl = row.querySelector(".home-ep-icon");
      const t0 = performance.now();
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        const res = await fetch("/api/probe-models", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: ep.url }),
          signal: controller.signal,
        });
        clearTimeout(timer);
        const data = await res.json();
        const ms = Math.round(performance.now() - t0);
        if (data.ok) {
          if (pingEl) { pingEl.textContent = ms + " ms"; pingEl.className = "tag tag-accent"; pingEl.style.fontSize = "10px"; }
          if (iconEl) iconEl.style.color = "var(--color-accent-700)";
        } else if (data.unreachable === false) {
          // 서버는 실제로 응답했지만(401/404 등 포함) 표준 모델 목록 API(/v1/models 등)를
          // 못 찾은 경우 - A2A 에이전트나 순수 커스텀 API는 애초에 이 API가 없고, 저장된
          // 엔드포인트는 API 키/헤더를 저장하지 않아 인증이 필요한 서버도 항상 이 경로를 탄다
          // (server.js 주석 참고) - "테스트 메시지 보내기"/실제 실행은 멀쩡히 되는데 여기서만
          // "응답 없음"으로 잘못 보여서 "분명 잘 연결되는데 왜 응답 없음이냐"는 오해를 샀다.
          // 진짜 미응답과 시각적으로 구분되게 중립색+다른 문구로 보여준다.
          if (pingEl) {
            pingEl.textContent = "모델 목록 없음";
            pingEl.className = "tag tag-neutral";
            pingEl.style.fontSize = "10px";
            pingEl.title = "서버에는 연결됐지만 표준 모델 목록 API(/v1/models 등)를 찾지 못했습니다 - A2A 에이전트나 커스텀 API, 또는 인증이 필요한 서버일 수 있습니다. 실제 요청과는 무관합니다.";
          }
          if (iconEl) iconEl.style.color = "var(--color-accent-700)"; // 실제로는 연결되므로 붉은색으로 표시하지 않음
        } else {
          if (pingEl) { pingEl.textContent = "응답 없음"; pingEl.className = "tag tag-bad"; pingEl.style.fontSize = "10px"; }
        }
      } catch {
        if (pingEl) { pingEl.textContent = "응답 없음"; pingEl.className = "tag tag-bad"; pingEl.style.fontSize = "10px"; }
      }
    });
  }

  // ── 홈 화면 "사용자 몇 명까지 받을 수 있나?" (계단식 램프) ──────────────────────
  // 예전엔 aiperf의 --search-recipe(그리드 스윕 또는 적응형 탐색)에 기댔는데, 사용자가
  // 원한 건 LoadRunner식 "1단계씩 늘리며 유지+측정, 화면 보면서 직접 중단"이었다 - aiperf
  // 소스 전체(planner/recipe/orchestrator)를 조사해도 이런 기능은 없어서(모든
  // --search-recipe는 로그 간격 그리드 아니면 이분탐색/BO라 "1씩 순차 증가"가 안 되고,
  // 있는 조기종료도 전부 자동 판정이지 사용자가 보고 멈추는 방식이 아님), 컨트롤패널이
  // 직접 매 단계를 독립 실행으로 순서대로 실행하도록 구현했다(startRampQueue 참고).
  // 위저드의 "concurrency-ramp" 탭이 기본으로 켜지도록 미리 설정만 해준다.
  window.openCapacitySweepWizard = function() {
    window.openWizard({
      reset: true,
      presetConfig: { "_ramp-min": "1", "_ramp-step": "5", "_ramp-max": "100" },
    });
    toast("동시 사용자를 단계적으로 늘려가며 측정하는 모드입니다. 서버 주소/모델을 확인하고 실행하면, 실행 화면에서 단계별 결과를 보다가 원할 때 중단할 수 있습니다.");
  };

  // 계단식 램프 큐 오케스트레이션 - aiperf에 이런 기능이 없어서(위 openCapacitySweepWizard
  // 주석 참고) 컨트롤패널이 직접 "완전히 독립된 일반 실행"을 하나씩 순서대로 시작한다.
  // "어느 서버 구성을 골라야 하나?" 카드의 2단계 순차 실행(state.compareQueue)과 같은
  // 패턴을 N단계로 확장한 것 - 한 실행이 성공으로 끝날 때마다(status SSE 핸들러 참고)
  // 결과를 누적하고, 사용자가 중단을 요청했거나 상한에 도달하지 않았으면 다음 단계를
  // 이어서 시작한다.
  function startRampQueue() {
    const min = clampPos(state.config["_ramp-min"], 1);
    const step = Math.max(1, clampPos(state.config["_ramp-step"], 5));
    const max = Math.max(min + step, clampPos(state.config["_ramp-max"], 100));
    const values = [];
    for (let v = min; v <= max; v += step) values.push(v);
    if (!values.length) values.push(min);
    const baseConfig = { ...state.config };
    delete baseConfig["_ramp-min"];
    delete baseConfig["_ramp-step"];
    delete baseConfig["_ramp-max"];
    // rampMin/rampStep/rampMax/perStepSec는 진행 그래프(renderRunProgressOnce의 ramp
    // 분기)가 전체 계단을 한 번에 그리는 데 쓴다 - baseConfig에서는 지웠으니 따로 보관.
    const perStepSec = clampPos(baseConfig["benchmark-duration"], 15);
    state.rampQueue = { values, idx: 0, results: [], stopRequested: false, baseConfig, rampMin: min, rampStep: step, rampMax: max, perStepSec };
    startRampQueueStep(0);
  }

  function startRampQueueStep(idx) {
    const q = state.rampQueue;
    if (!q) return;
    q.idx = idx;
    state.config = { ...q.baseConfig, concurrency: String(q.values[idx]) };
    state.commandOverride = null;
    state.rerunFromDir = null;
    // 연속 자동 실행 중에는 대화형 대시보드(PTY)를 끄고 평문 로그로만 돌린다 -
    // startCompareRun과 같은 이유(같은 화면에서 실행을 연달아 여러 번 시작하면 PTY 상태가
    // 꼬여 완료 이벤트가 화면에 반영 안 되는 문제를 실제로 겪었음).
    const dashboardToggle = document.getElementById("use-dashboard");
    if (dashboardToggle && dashboardToggle.checked) dashboardToggle.checked = false;
    if (window.showScreen) window.showScreen("run");
    toast(`${idx + 1}/${q.values.length}단계 - 동시성 ${q.values[idx]}명 시작…`);
    document.getElementById("btn-run")?.click();
  }

  window.rampQueueRequestStop = function() {
    if (!state.rampQueue) return;
    state.rampQueue.stopRequested = true;
    toast("현재 단계까지만 진행하고 멈춥니다.");
    updateRampQueueChart(state.rampQueue, false);
  };

  function finalizeRampQueue(reason) {
    const q = state.rampQueue;
    if (!q) return;
    state.rampQueue = null;
    // 예전엔 종료 사유가 로그 위 작은 배너 한 줄에만(눈에 잘 안 띔) 묻혀 있어서 "왜
    // 끝났는지 설명도 없이 무턱대고 종료 처리한다"는 지적을 받았다 - 토스트로도 한 번 더
    // 알리고, 배너를 화면에 바로 스크롤해서 보여준다(updateRampQueueChart 참고).
    toast(`테스트 종료: ${reason}`);
    run3SetStatusText("종료됨 - " + reason);
    if (run3El("run3-kicker")) run3El("run3-kicker").textContent = "테스트 종료";
    updateRampQueueChart(q, true, reason);
  }

  // 종료 사유를 어떤 색/문구로 강조할지 - 응답시간·처리량 정체처럼 "문제를 찾아서
  // 멈춘 것"은 경고색으로, 사용자가 직접 멈췄거나 계획한 상한까지 다 돈 것은 일반
  // 강조색으로 구분한다(둘 다 "그냥 멈춘 것"이 아니라 명확한 이유가 있다는 걸 보여주려는
  // 목적 - "왜 끝났는지 설명 없이 무턱대고 종료 처리한다"는 지적에 따른 것).
  function rampStopSeverity(reason) {
    if (!reason) return "info";
    if (reason.includes("응답시간") || reason.includes("정체") || reason.includes("실패") || reason.includes("조회 실패")) return "warn";
    return "info";
  }
  // 단계가 끝날 때마다(진행 중이든 종료됐든) 다시 그려서 "몇 명일 때 몇 ms/처리량"을
  // 실시간으로 누적해서 보여준다 - 사용자가 직접 포화점을 눈으로 보고 판단하기로 했으므로
  // (자동 SLA 컷오프 없음), 여기서 계속 갱신되는 그래프+표가 유일한 판단 근거다. 끝났을
  // 때는(finalized) 배너를 훨씬 크고 눈에 띄게 바꾸고 화면을 그 자리로 스크롤한다 -
  // 예전엔 로그 위 작은 줄 하나에 사유가 묻혀 있어서 놓치기 쉬웠다.
  function updateRampQueueChart(q, finalized, reason) {
    let box = document.getElementById("run-regression-banner");
    if (!box) {
      box = document.createElement("div");
      box.id = "run-regression-banner";
      const logEl = document.getElementById("run-log");
      if (logEl && logEl.parentNode) logEl.parentNode.insertBefore(box, logEl);
    }
    const severity = finalized ? rampStopSeverity(reason) : "info";
    const borderColor = severity === "warn" ? "var(--color-bad)" : "var(--color-accent-400)";
    const bgColor = severity === "warn" ? "color-mix(in srgb,var(--color-bad) 8%,transparent)" : "color-mix(in srgb,var(--color-accent) 8%,transparent)";
    box.style.cssText = `margin:0 0 10px;padding:${finalized ? "16px 18px" : "11px 14px"};border:${finalized ? "2px" : "1px"} solid ${borderColor};background:${bgColor};font-size:12.5px;line-height:1.8`;
    const results = q.results;
    let chart = "";
    if (results.length >= 2) {
      const w = 320, h = 90, pad = 4;
      const xs = results.map((p) => p.concurrency);
      const xMin = arrMin(xs), xMax = arrMax(xs);
      const sx = (v) => pad + (xMax > xMin ? ((v - xMin) / (xMax - xMin)) * (w - 2 * pad) : (w - 2 * pad) / 2);
      const line = (getY, color) => {
        const pts = results.filter((p) => getY(p) != null);
        if (!pts.length) return "";
        const yMax = arrMax(pts.map(getY)) || 1;
        const sy = (v) => h - pad - (v / yMax) * (h - 2 * pad);
        const path = pts.map((p, i) => `${i === 0 ? "M" : "L"}${sx(p.concurrency).toFixed(1)},${sy(getY(p)).toFixed(1)}`).join(" ");
        const dots = pts.map((p) => `<circle cx="${sx(p.concurrency).toFixed(1)}" cy="${sy(getY(p)).toFixed(1)}" r="2.5" fill="${color}"><title>동시성 ${p.concurrency}명 → ${Math.round(getY(p))}</title></circle>`).join("");
        return `<path d="${path}" fill="none" stroke="${color}" stroke-width="1.5"/>${dots}`;
      };
      chart = `<div style="display:flex;gap:14px;flex-wrap:wrap;margin:8px 0">
        <div><div class="hint" style="margin:0 0 2px">응답시간 p95 (ms)</div><svg viewBox="0 0 ${w} ${h}" style="width:180px;height:64px;display:block">${line((p) => p.requestLatencyP95Ms, "var(--color-bad)")}</svg></div>
        <div><div class="hint" style="margin:0 0 2px">TTFT p95 (ms)</div><svg viewBox="0 0 ${w} ${h}" style="width:180px;height:64px;display:block">${line((p) => p.ttftP95Ms, "var(--color-accent)")}</svg></div>
        <div><div class="hint" style="margin:0 0 2px">처리량 (tok/s)</div><svg viewBox="0 0 ${w} ${h}" style="width:180px;height:64px;display:block">${line((p) => p.tokensPerSec, "var(--color-ok)")}</svg></div>
      </div>`;
    }
    const rows = results.map((p) => `
      <tr>
        <td class="mono">${p.concurrency}명</td>
        <td class="mono">${p.requestLatencyP95Ms != null ? Math.round(p.requestLatencyP95Ms) + "ms" : "—"}</td>
        <td class="mono">${p.ttftP95Ms != null ? Math.round(p.ttftP95Ms) + "ms" : "—"}</td>
        <td class="mono">${p.tokensPerSec != null ? p.tokensPerSec.toFixed(1) + " tok/s" : "—"}</td>
      </tr>`).join("");
    const lastPoint = results[results.length - 1];
    const headline = finalized
      ? `<div style="font-size:16px;font-weight:800;margin-bottom:4px;color:${severity === "warn" ? "var(--color-bad)" : "var(--color-text)"}">테스트 종료: ${escapeHtml(reason || "완료")}</div>
         <div style="opacity:.75;margin-bottom:8px">동시 사용자 ${lastPoint ? lastPoint.concurrency : "?"}명까지 총 ${results.length}단계를 측정했습니다.</div>`
      : `<div style="display:flex;align-items:center;gap:10px;margin-bottom:2px;flex-wrap:wrap">
          <strong>계단식 램프 테스트</strong>
          <span style="opacity:.7">진행 중 - ${results.length}단계 완료</span>
          <span style="margin-left:auto"><button class="btn btn-secondary btn-sm" onclick="window.rampQueueRequestStop()">여기서 그만 (다음 단계 실행 안 함)</button></span>
        </div>`;
    box.innerHTML = `${headline}
      ${chart}
      ${results.length ? `<table style="width:100%;border-collapse:collapse;margin-top:4px" class="mono">
        <thead><tr style="opacity:.6;text-align:left"><th>동시성</th><th>응답시간 p95</th><th>TTFT p95</th><th>처리량</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>` : ""}`;
    if (finalized) {
      // "결과화면으로 바로 넘어가서"라는 요청에 따라, 실행 화면 안에서라도 이 요약이
      // 바로 눈에 들어오도록 화면을 이 위치로 스크롤한다.
      box.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  // ── 홈 화면 "어느 서버 구성을 골라야 하나?" (두 서버 비교) ──────────────────────
  // 예전엔 이 카드도 그냥 빈 마법사만 열었다. 같은 모델·부하로 서버 A를 먼저 실행하고
  // (끝나면) 자동으로 서버 B를 이어서 실행한 뒤, 끝나면 TTFT p95/토큰 처리량을 나란히
  // 보여준다. 지금 UI가 "실행 화면 하나"만 있는 구조라 두 실행을 동시에 띄우진 않고
  // 순차 실행한다 - 결과 비교에는 문제없다(어차피 같은 서버 자원을 동시에 나눠 쓰면
  // 공정한 비교가 안 됨).
  window.openCompareWizard = function() {
    const dl = document.getElementById("compare-endpoint-suggestions");
    if (dl) {
      dl.innerHTML = loadSavedEndpoints().map((ep) => `<option value="${escapeHtml(ep.url)}">${escapeHtml(ep.label || ep.url)}</option>`).join("");
    }
    document.getElementById("compare-modal")?.classList.remove("hidden");
  };

  async function compareRunConfig(url, model, concurrency, duration) {
    // 모델명만으로는 aiperf가 오프라인에서 토크나이저를 못 찾는 경우가 많다(예: "gpt-4o"는
    // 실제 HF 저장소 이름이 아니라 "Xenova/gpt-4o"로 매핑해서 써야 함 - 이 프로젝트 전체에서
    // 반복적으로 겪은 문제, applyTokenizerDefault와 동일한 이유). 여기서도 같은 매핑을
    // 거치지 않으면 "TokenizerError: Failed to load tokenizer 'gpt-4o'"로 바로 실패한다
    // (실제 재현됨) - 매핑에 없으면 이미 오프라인 캐시에 있는 게 보장된 범용 토크나이저로
    // 대신 채운다(recUseBtn의 동일한 처리 참고).
    let tokenizer = null;
    try {
      const settings = await (await fetch("/api/settings")).json();
      tokenizer = (settings.tokenizerMap && settings.tokenizerMap[model]) || null;
    } catch {}
    if (!tokenizer) tokenizer = "Xenova/gpt-4o";
    return {
      "url": url,
      "model-names": model,
      "tokenizer": tokenizer,
      "endpoint-type": "chat",
      "streaming": "true",
      "concurrency": String(concurrency),
      "concurrency-ramp-duration": "1",
      "benchmark-duration": String(duration),
      "synthetic-input-tokens-mean": "200",
      "output-tokens-mean": "200",
      "extra-inputs": "ignore_eos:true",
      "no-gpu-telemetry": "true",
      "_ssl_insecure": "true",
      "mlflow-tracking-uri": state.config["mlflow-tracking-uri"] || "",
    };
  }

  async function startCompareRun(url, label) {
    const q = state.compareQueue;
    state.config = await compareRunConfig(url, q.model, q.concurrency, q.duration);
    state.commandOverride = null;
    state.rerunFromDir = null;
    // 이 화면을 벗어나지 않은 채로(홈 화면 재방문 없이) 같은 세션에서 btn-run을 연달아
    // 두 번(A, B) 누르면 PTY 대시보드(xterm 터미널) 쪽 상태가 꼬여서 두 번째 실행의
    // SSE 완료 이벤트가 화면에 반영이 안 되는 문제를 실제로 겪었다(서버는 정상 완료했는데
    // 화면은 "준비 중..."에 멈춰 있었음) - 자동으로 이어지는 비교 실행에는 대화형
    // 터미널이 필요 없으니, 이 흐름에서는 아예 대시보드를 끄고 평문 로그 모드로만 돌려서
    // 그 문제를 피해간다.
    const dashboardToggle = document.getElementById("use-dashboard");
    if (dashboardToggle && dashboardToggle.checked) dashboardToggle.checked = false;
    if (window.showScreen) window.showScreen("run");
    toast(`서버 ${label} 테스트 시작…`);
    document.getElementById("btn-run")?.click();
  }

  document.getElementById("btn-compare-start")?.addEventListener("click", () => {
    const urlA = document.getElementById("compare-url-a")?.value.trim();
    const urlB = document.getElementById("compare-url-b")?.value.trim();
    const model = document.getElementById("compare-model")?.value.trim();
    const concurrency = document.getElementById("compare-concurrency")?.value.trim() || "10";
    const duration = document.getElementById("compare-duration")?.value.trim() || "30";
    if (!urlA || !urlB || !model) { toast("서버 A/B 주소와 모델명을 모두 입력하세요."); return; }
    document.getElementById("compare-modal")?.classList.add("hidden");
    state.compareQueue = { urlA, urlB, model, concurrency, duration, phase: "A", resultA: null };
    startCompareRun(urlA, "A");
  });

  function showCompareComparison(a, b, urlA, urlB) {
    function fmt(v, unit) { return v != null ? v.toFixed(1) + " " + unit : "—"; }
    function winner(aVal, bVal, lowerIsBetter) {
      if (aVal == null || bVal == null || aVal === bVal) return null;
      if (lowerIsBetter) return aVal < bVal ? "A" : "B";
      return aVal > bVal ? "A" : "B";
    }
    const ttftWinner = winner(a.ttftP95Ms, b.ttftP95Ms, true);
    const tpsWinner = winner(a.tokensPerSec, b.tokensPerSec, false);
    let box = document.getElementById("run-regression-banner"); // 재실행 비교와 같은 자리를 재사용
    if (!box) {
      box = document.createElement("div");
      box.id = "run-regression-banner";
      box.style.cssText = "margin:0 0 10px;padding:11px 14px;border:1px solid var(--color-accent-400);background:color-mix(in srgb,var(--color-accent) 8%,transparent);font-size:12.5px;line-height:1.8";
      const logEl = document.getElementById("run-log");
      if (logEl && logEl.parentNode) logEl.parentNode.insertBefore(box, logEl);
    }
    box.innerHTML = `<strong style="display:block;margin-bottom:4px">서버 A vs 서버 B 비교</strong>
      <div class="mono" style="font-size:11px;opacity:.7;margin-bottom:4px">A: ${escapeHtml(urlA)} · B: ${escapeHtml(urlB)}</div>
      TTFT p95: A ${fmt(a.ttftP95Ms, "ms")} · B ${fmt(b.ttftP95Ms, "ms")} ${ttftWinner ? `<span style="color:var(--color-ok);font-weight:700">→ ${ttftWinner} 승 (더 빠름)</span>` : ""}<br>
      토큰/초: A ${fmt(a.tokensPerSec, "tok/s")} · B ${fmt(b.tokensPerSec, "tok/s")} ${tpsWinner ? `<span style="color:var(--color-ok);font-weight:700">→ ${tpsWinner} 승 (더 높음)</span>` : ""}`;
  }

  // ── 홈 화면 "오늘 배포로 느려졌나?" (회귀 재실행) ──────────────────────────────
  // 직전 실행을 정확히 같은 설정으로 다시 돌리고(서버가 run_config.json 스냅샷으로
  // config/args를 통째로 대체함 - server.js의 /api/run rerunFromDir 처리 참고), 끝나면
  // TTFT p95/토큰 처리량을 직전과 비교해서 보여준다.
  window.startRegressionRerun = async function() {
    let data;
    try { data = await (await fetch("/api/home-summary")).json(); }
    catch { toast("최근 실행 정보를 불러오지 못했습니다."); return; }
    // 한계점 탐색(스윕)은 --benchmark-duration짜리 단계가 여러 번(많으면 수십 분) 반복되는
    // 실행이라, "이 카드는 직전 실행과 같은 설정으로 빠르게 재실행"(카드 설명 "약 1분 20초")
    // 이라는 기대와 안 맞는다 - 최근 실행이 스윕이면 건너뛰고 그 이전의 일반 실행을 찾는다.
    const last = (data.recentRuns || []).find((r) => !r.isSweep);
    if (!last) {
      const hadOnlySweeps = (data.recentRuns || []).length > 0;
      toast(hadOnlySweeps
        ? "가장 최근 실행이 한계점 탐색(스윕)이라 빠른 재실행 대상에서 제외했습니다 - 그 전에 일반 실행이 없습니다."
        : "재실행할 이전 실행이 없습니다 - 먼저 한 번 실행해 보세요.");
      if (window.openWizard) window.openWizard({ reset: true });
      return;
    }
    const summary = [last.model, last.url].filter(Boolean).join(" · ") || last.dir;
    if (!confirm(`직전 실행과 정확히 같은 설정으로 다시 실행할까요?\n\n${summary}\n(${homeTimeAgo(last.mtime)})`)) return;
    state.regressionBaseline = last;
    state.rerunFromDir = last.dir;
    if (window.showScreen) window.showScreen("run");
    document.getElementById("btn-run")?.click();
    // 이전엔 재실행이 끝날 때까지 화면이 평범한 일반 실행과 똑같아 보여서 "이게 비교
    // 테스트인지 그냥 실행인지 구분이 안 된다"는 지적을 받았다 - 시작하자마자 기준값과
    // 함께 "비교 대기 중" 배너를 먼저 보여주고, 끝나면 showRegressionComparison이 같은
    // 자리를 실제 비교 결과로 덮어쓴다.
    setTimeout(() => showRegressionPending(last), 0);
  };

  function showRegressionPending(baseline) {
    let box = document.getElementById("run-regression-banner");
    if (!box) {
      box = document.createElement("div");
      box.id = "run-regression-banner";
      const logEl = document.getElementById("run-log");
      if (logEl && logEl.parentNode) logEl.parentNode.insertBefore(box, logEl);
    }
    box.style.cssText = "margin:0 0 10px;padding:11px 14px;border:1px solid var(--color-accent-400);background:color-mix(in srgb,var(--color-accent) 8%,transparent);font-size:12.5px;line-height:1.8";
    const ttftTxt = baseline.ttftP95Ms != null ? Math.round(baseline.ttftP95Ms) + "ms" : "—";
    const tpsTxt = baseline.tokensPerSec != null ? baseline.tokensPerSec.toFixed(1) + " tok/s" : "—";
    box.innerHTML = `<strong>비교 재실행 중</strong> - 직전 실행(${escapeHtml(homeTimeAgo(baseline.mtime))}, TTFT p95 ${ttftTxt} · 처리량 ${tpsTxt})과 같은 설정으로 다시 실행해서 끝나면 바로 비교 결과를 보여줍니다.`;
    if (run3El("run3-kicker")) run3El("run3-kicker").textContent = "비교 재실행 중 · 측정";
  }

  function showRegressionComparison(baseline, current) {
    function pct(oldV, newV) {
      if (oldV == null || newV == null || oldV === 0) return null;
      return ((newV - oldV) / oldV) * 100;
    }
    function fmtDelta(oldV, newV, unit, higherIsWorse) {
      if (oldV == null || newV == null) {
        return { html: `${newV != null ? newV.toFixed(1) : "—"} ${unit} <span style="opacity:.6">(직전 데이터 없음)</span>`, verdict: null };
      }
      const d = pct(oldV, newV);
      const worse = higherIsWorse ? d > 5 : d < -5;
      const better = higherIsWorse ? d < -5 : d > 5;
      const arrow = d > 0.5 ? "▲" : d < -0.5 ? "▼" : "→";
      const color = worse ? "var(--color-bad)" : better ? "var(--color-ok)" : "inherit";
      return {
        html: `<span style="color:${color};font-weight:700">${arrow} ${Math.abs(d).toFixed(1)}%</span> <span style="opacity:.75">(${oldV.toFixed(1)} → ${newV.toFixed(1)} ${unit})</span>`,
        verdict: worse ? "worse" : better ? "better" : "same",
      };
    }
    let box = document.getElementById("run-regression-banner");
    if (!box) {
      box = document.createElement("div");
      box.id = "run-regression-banner";
      const logEl = document.getElementById("run-log");
      if (logEl && logEl.parentNode) logEl.parentNode.insertBefore(box, logEl);
    }
    const ttft = fmtDelta(baseline.ttftP95Ms, current.ttftP95Ms, "ms", true);
    const tps = fmtDelta(baseline.tokensPerSec, current.tokensPerSec, "tok/s", false);
    // 예전엔 이 배너 하나로 "비교 테스트"라는 게 끝나고 나서야, 그것도 작은 글씨로만
    // 드러나서 "그냥 테스트랑 다를 게 없다"는 지적을 받았다 - 헤드라인으로 결론(좋아짐/
    // 나빠짐/변화 없음)부터 크게 보여주고, 나빠졌으면 경고색 테두리로 구분한다. 시작
    // 시점에는 showRegressionPending이 같은 자리에 먼저 "비교 대기 중"을 보여준다.
    const overallVerdict = ttft.verdict === "worse" || tps.verdict === "worse" ? "worse"
      : ttft.verdict === "better" || tps.verdict === "better" ? "better" : "same";
    const verdictLabel = { worse: "느려짐/저하됨", better: "좋아짐", same: "변화 없음" }[overallVerdict];
    const borderColor = overallVerdict === "worse" ? "var(--color-bad)" : overallVerdict === "better" ? "var(--color-ok)" : "var(--color-accent-400)";
    const bgColor = overallVerdict === "worse" ? "color-mix(in srgb,var(--color-bad) 8%,transparent)" : overallVerdict === "better" ? "color-mix(in srgb,var(--color-ok) 8%,transparent)" : "color-mix(in srgb,var(--color-accent) 8%,transparent)";
    box.style.cssText = `margin:0 0 10px;padding:16px 18px;border:2px solid ${borderColor};background:${bgColor};font-size:12.5px;line-height:1.8`;
    box.innerHTML = `<div style="font-size:16px;font-weight:800;margin-bottom:4px;color:${borderColor}">비교 결과: ${verdictLabel}</div>
      <div style="opacity:.75;margin-bottom:8px">직전 실행(${escapeHtml(homeTimeAgo(baseline.mtime))})과 같은 설정으로 재실행한 결과입니다.</div>
      TTFT p95: ${ttft.html}<br>
      토큰/초: ${tps.html}`;
    run3SetStatusText("완료 - 비교 결과: " + verdictLabel);
    if (run3El("run3-kicker")) run3El("run3-kicker").textContent = "비교 완료";
    box.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  // 한계점 탐색(concurrency-ramp) 스윕이 끝나면 sweep_aggregate/degradation_knee.json을
  // 읽어와 "몇 명일 때 몇 초였는지" 그래프와 기준점/한계점을 보여준다. 이 정보는 실행 중이
  // 아니라 완료 후 사후 분석으로 만들어지는 값이라, 여기서 fetch로 따로 가져와야 한다.
  function showSweepKneeResults(knee) {
    let box = document.getElementById("run-regression-banner");
    if (!box) {
      box = document.createElement("div");
      box.id = "run-regression-banner";
      box.style.cssText = "margin:0 0 10px;padding:11px 14px;border:1px solid var(--color-accent-400);background:color-mix(in srgb,var(--color-accent) 8%,transparent);font-size:12.5px;line-height:1.8";
      const logEl = document.getElementById("run-log");
      if (logEl && logEl.parentNode) logEl.parentNode.insertBefore(box, logEl);
    }
    const points = Array.isArray(knee.all_points) ? knee.all_points.slice().sort((a, b) => a.concurrency - b.concurrency) : [];
    const statLabel = knee.stat ? String(knee.stat).toUpperCase() : "p99";
    const METRIC_LABELS = { time_to_first_token: "TTFT", request_latency: "전체 응답 지연", inter_token_latency: "토큰 간 지연" };
    const metricLabel = METRIC_LABELS[knee.swept_metric] || knee.swept_metric || "지연시간";
    let chart = "";
    if (points.length >= 2) {
      const w = 320, h = 90, pad = 4;
      const xs = points.map((p) => p.concurrency);
      const ys = points.map((p) => p.p99);
      const xMin = arrMin(xs), xMax = arrMax(xs);
      const yMin = 0, yMax = arrMax(ys) || 1;
      const sx = (x) => pad + (xMax > xMin ? ((x - xMin) / (xMax - xMin)) * (w - 2 * pad) : (w - 2 * pad) / 2);
      const sy = (y) => h - pad - ((y - yMin) / (yMax - yMin || 1)) * (h - 2 * pad);
      const path = points.map((p, i) => `${i === 0 ? "M" : "L"}${sx(p.concurrency).toFixed(1)},${sy(p.p99).toFixed(1)}`).join(" ");
      const dots = points.map((p) => {
        const isKnee = knee.knee_concurrency != null && p.concurrency === knee.knee_concurrency;
        return `<circle cx="${sx(p.concurrency).toFixed(1)}" cy="${sy(p.p99).toFixed(1)}" r="${isKnee ? 4 : 2.5}" fill="${isKnee ? "var(--color-bad)" : "var(--color-accent)"}"><title>동시성 ${p.concurrency} → ${statLabel} ${Math.round(p.p99)}ms</title></circle>`;
      }).join("");
      chart = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-width:360px;height:70px;display:block;margin:6px 0">
        <path d="${path}" fill="none" stroke="var(--color-accent)" stroke-width="1.5"/>${dots}
      </svg>`;
    }
    const baselineTxt = knee.baseline_concurrency != null
      ? `동시성 ${knee.baseline_concurrency}명일 때 ${statLabel} ${Math.round(knee.baseline_p99 ?? knee.baseline_stat ?? 0)}ms`
      : "—";
    const kneeTxt = knee.knee_concurrency != null
      ? `<span style="color:var(--color-bad);font-weight:700">동시성 ${knee.knee_concurrency}명</span>부터 ${statLabel}가 기준 대비 ${knee.threshold_pct ?? "?"}% 이상 늘어남 (${Math.round(knee.knee_p99 ?? knee.knee_stat ?? 0)}ms)`
      : "이번 범위 안에서는 한계점을 찾지 못했습니다 (계속 안정적이었거나, 더 높은 동시성으로 다시 시도해보세요)";
    box.innerHTML = `<strong style="display:block;margin-bottom:4px">한계점 탐색 결과 (${escapeHtml(metricLabel)} 기준)</strong>
      기준: ${escapeHtml(baselineTxt)}<br>
      한계점: ${kneeTxt}
      ${chart}`;
  }

  // "사용자 몇 명까지 받을 수 있나?"(--search-recipe max-concurrency-under-sla, 적응형 탐색)
  // 실행이 끝나면 /api/search-result(search_history.json 기반)에서 답을 가져와 보여준다.
  // degradation_knee.json과 스키마가 완전히 달라서(baseline/knee가 아니라 feasibleMax/
  // infeasibleMin, all_points 대신 points에 feasible 불리언 + 실측 SLA 지표값) 별도 함수로
  // 분리했다.
  function showSearchResult(data) {
    let box = document.getElementById("run-regression-banner");
    if (!box) {
      box = document.createElement("div");
      box.id = "run-regression-banner";
      box.style.cssText = "margin:0 0 10px;padding:11px 14px;border:1px solid var(--color-accent-400);background:color-mix(in srgb,var(--color-accent) 8%,transparent);font-size:12.5px;line-height:1.8";
      const logEl = document.getElementById("run-log");
      if (logEl && logEl.parentNode) logEl.parentNode.insertBefore(box, logEl);
    }
    const points = Array.isArray(data.points) ? data.points.slice().sort((a, b) => a.concurrency - b.concurrency) : [];
    const sla = data.slaFilter;
    const METRIC_LABELS = { time_to_first_token: "TTFT", request_latency: "전체 응답 지연", inter_token_latency: "토큰 간 지연" };
    const metricLabel = sla ? (METRIC_LABELS[sla.metric_tag] || sla.metric_tag) : "지연시간";
    const statLabel = sla && sla.stat ? sla.stat.toUpperCase() : "";

    const CONVERGENCE_LABELS = {
      max_iterations: "최대 반복 횟수에 도달해 종료됨",
      smooth_isotonic_no_failure_in_range: "탐색 범위 전체에서 계속 조건을 만족해 일찍 종료됨(더 높은 동시성도 시도해볼 수 있음)",
      smooth_isotonic_no_pass_in_range: "탐색 범위 전체에서 조건을 만족하지 못해 일찍 종료됨",
    };
    const convergenceTxt = data.convergenceReason
      ? (CONVERGENCE_LABELS[data.convergenceReason] || data.convergenceReason)
      : "탐색 진행 중이거나 중간에 종료됨";

    const answerTxt = data.feasibleMax
      ? `<span style="color:var(--color-accent-700);font-weight:700">최대 동시 사용자 ${data.feasibleMax.value}명</span>까지 ${escapeHtml(metricLabel)} ${statLabel} 기준 SLA(${sla ? sla.threshold : "?"}ms)를 만족했습니다`
      : `이 범위(${points.length ? arrMin(points.map((p) => p.concurrency)) : "?"}명~${points.length ? arrMax(points.map((p) => p.concurrency)) : "?"}명) 안에서는 SLA를 만족하는 동시성을 찾지 못했습니다`;
    const infeasibleTxt = data.infeasibleMin
      ? `<br><span style="color:var(--color-bad)">동시 사용자 ${data.infeasibleMin.value}명</span>부터는 SLA를 넘기기 시작합니다`
      : "";

    let chart = "";
    if (points.length >= 2) {
      const w = 320, h = 90, pad = 4;
      const hasSlaValues = points.some((p) => p.slaMetricValue != null);
      const yOf = (p) => hasSlaValues ? p.slaMetricValue : p.throughput;
      const xs = points.map((p) => p.concurrency);
      const ys = points.map(yOf).filter((v) => v != null);
      const xMin = arrMin(xs), xMax = arrMax(xs);
      const yMin = 0, yMax = Math.max(arrMax(ys), sla && hasSlaValues ? sla.threshold : 0) || 1;
      const sx = (x) => pad + (xMax > xMin ? ((x - xMin) / (xMax - xMin)) * (w - 2 * pad) : (w - 2 * pad) / 2);
      const sy = (y) => h - pad - ((y - yMin) / (yMax - yMin || 1)) * (h - 2 * pad);
      const thresholdLine = hasSlaValues && sla
        ? `<line x1="${pad}" y1="${sy(sla.threshold).toFixed(1)}" x2="${w - pad}" y2="${sy(sla.threshold).toFixed(1)}" stroke="var(--color-bad)" stroke-width="1" stroke-dasharray="3,3" opacity="0.7"/>`
        : "";
      const dots = points.filter((p) => yOf(p) != null).map((p) => {
        const v = yOf(p);
        const isBest = data.feasibleMax && p.concurrency === data.feasibleMax.value;
        const color = p.feasible === false ? "var(--color-bad)" : isBest ? "var(--color-accent-700)" : "var(--color-accent)";
        const unit = hasSlaValues ? "ms" : "tok/s";
        return `<circle cx="${sx(p.concurrency).toFixed(1)}" cy="${sy(v).toFixed(1)}" r="${isBest ? 4 : 2.5}" fill="${color}"><title>동시성 ${p.concurrency} → ${Math.round(v)}${unit}${p.feasible === false ? " (SLA 초과)" : ""}</title></circle>`;
      }).join("");
      chart = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-width:360px;height:70px;display:block;margin:6px 0">
        ${thresholdLine}${dots}
      </svg>
      <p class="hint" style="margin:2px 0 0">점 색: <span style="color:var(--color-accent-700)">●</span> 최대 통과 지점 · <span style="color:var(--color-accent)">●</span> 통과 · <span style="color:var(--color-bad)">●</span> SLA 초과${hasSlaValues ? " · 빨간 점선: SLA 기준선" : ""}</p>`;
    }

    box.innerHTML = `<strong style="display:block;margin-bottom:4px">한계점 탐색 결과</strong>
      ${answerTxt}${infeasibleTxt}<br>
      <span style="opacity:.7">${escapeHtml(convergenceTxt)}</span>
      ${chart}`;
  }

  window.refreshHomeSummary = async function() {
    try {
      const res = await fetch("/api/home-summary");
      const data = await res.json();
      renderHomeRecentRuns(data.recentRuns || []);
      renderHomeStorage(data.storage || {});
    } catch { /* 홈 화면 자체는 계속 보여야 하니 에러로 덮지 않는다 */ }
    renderHomeLastVisit();
    renderHomeEndpoints();
  };

  document.getElementById("btn-add-endpoint")?.addEventListener("click", () => {
    // prompt()는 "취소" 클릭 시 null을, "빈 채로 확인" 클릭 시 빈 문자열을 돌려준다 -
    // 이 둘을 구분하지 않고 `|| ""`로 뭉뚱그리면(예전 코드) 2번째/3번째 프롬프트에서
    // "취소"를 눌러도 그냥 그 값만 빈 걸로 치고 계속 진행해 엔드포인트가 그대로
    // 추가돼버린다(실제 사용자 보고: "취소버튼 눌러도 취소가 안됨") - 매 단계마다 null을
    // 명시적으로 확인해서 취소하면 전체 추가 자체를 중단한다.
    const url = prompt("서버 주소 (예: http://localhost:8000):");
    if (url === null) return;
    if (!url.trim()) return;
    const label = prompt("표시 이름 (비워두면 주소 그대로 표시):", "");
    if (label === null) return;
    const model = prompt("모델명 (선택):", "");
    if (model === null) return;
    const next = [...loadSavedEndpoints(), { id: "ep-" + Date.now().toString(36), url: url.trim(), label: label.trim(), model: model.trim(), streaming: true }];
    saveSavedEndpoints(next);
    renderHomeEndpoints();
  });

  document.getElementById("btn-cleanup-storage")?.addEventListener("click", async () => {
    try {
      const res = await fetch("/api/cleanup-preview?days=14");
      const data = await res.json();
      if (!data.count) { toast("14일이 지난 실행 결과가 없습니다."); return; }
      const preview = data.runs.slice(0, 10).map((r) => r.dir).join("\n") + (data.count > 10 ? `\n... 외 ${data.count - 10}개` : "");
      if (!confirm(`14일이 지난 실행 결과 ${data.count}개를 삭제할까요? 이 작업은 되돌릴 수 없습니다.\n\n${preview}`)) return;
      const delRes = await fetch("/api/cleanup-old-results", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ olderThanDays: 14 }) });
      const delData = await delRes.json();
      toast(`${delData.deletedCount}개 삭제, ${homeFormatBytes(delData.freedBytes)} 확보했습니다.`);
      window.refreshHomeSummary();
    } catch (e) {
      toast("정리 중 오류: " + (e.message || e));
    }
  });

  function presetSummaryMeta(config) {
    const parts = [];
    // --config(레코딩) 기반 프리셋은 model-names/url이 원래 비어있다(recUseBtn이 지움) -
    // 그냥 아무것도 안 보이면 "정보가 없는 프리셋"처럼 보이니 이유를 밝혀준다.
    if (config["config"]) parts.push("레코딩 기반 설정");
    if (config["model-names"]) parts.push(config["model-names"]);
    if (config["input-file"]) parts.push("내 파일 사용");
    if (config["concurrency"]) parts.push(`동시성 ${config["concurrency"]}`);
    else if (config["request-rate"]) parts.push(`${config["request-rate"]} req/s`);
    if (config["benchmark-duration"]) parts.push(`${config["benchmark-duration"]}초`);
    return parts.join(" · ") || "설정 정보 없음";
  }
  function refreshPresetsScreenList() {
    const el = document.getElementById("presets-list");
    if (!el) return;
    const presets = loadPresets();
    const names = Object.keys(presets);
    if (!names.length) {
      el.innerHTML = '<p class="hint" style="padding:24px">저장된 프리셋이 없습니다. 마법사로 구성을 완료하면 "프리셋으로 저장"으로 저장할 수 있습니다.</p>';
      return;
    }
    el.innerHTML = `<div class="presets-grid">${names.map((name) => `
      <div class="preset-item" data-preset="${escapeHtml(name)}">
        <div class="preset-item-name">${escapeHtml(name)}</div>
        <div class="preset-item-desc">${escapeHtml(presetSummaryMeta(presets[name]))}</div>
        <div class="preset-item-actions">
          <button type="button" class="btn btn-secondary btn-sm preset-item-load" data-preset="${escapeHtml(name)}">불러오기</button>
          <button type="button" class="btn btn-ghost btn-sm preset-item-delete" data-preset="${escapeHtml(name)}">삭제</button>
        </div>
      </div>`).join("")}</div>`;
    el.querySelectorAll(".preset-item-load").forEach((btn) => {
      btn.addEventListener("click", (e) => { e.stopPropagation(); openWizardWithPreset(btn.dataset.preset); });
    });
    el.querySelectorAll(".preset-item-delete").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!confirm(`"${btn.dataset.preset}" 프리셋을 삭제할까요?`)) return;
        deletePreset(btn.dataset.preset);
      });
    });
  }
  function refreshAllPresetUi() {
    refreshPresetSelect();
    refreshHomePresetList();
    refreshPresetsScreenList();
  }
  // 마법사 04단계("프리셋으로 저장" 버튼)와 (죽은 코드로 남은) 프리셋 화면 둘 다 이
  // 함수 하나로 저장한다.
  // savePreset(현재 state.config 기준)과 run3-cmd-save-preset(방금 실제로 돌린 명령어 문자열
  // 기준) 둘 다 "이 config를 이 이름으로 저장한다"는 같은 동작을 공유하므로 여기 하나로 뺐다.
  function savePresetConfig(name, config) {
    const presets = loadPresets();
    presets[name] = config;
    savePresets(presets);
    refreshAllPresetUi();
  }
  function savePreset(name) {
    const config = { ...state.config };
    // --config(레코딩) 기반 설정이면 화면에 "감지된 서버 주소/모델"을 보여주는
    // appliedDisplay 스냅샷도 같이 담아둔다 - 안 그러면 나중에 이 프리셋을 불러왔을 때
    // (recUseBtn이 이미 url/model-names를 state.config에서 지워버린 상태라) 그 표시용
    // 필드들이 빈 채로 나온다. "_"로 시작하는 키는 실제 CLI 플래그와 매칭되는 스키마
    // 옵션이 하나도 없어서 buildArgs/buildCommand 둘 다 자동으로 건너뛰므로(이미 확립된
    // 관례 - _ssl_insecure 등과 동일) 실행 명령어에 새지 않는다.
    if (config["config"] && state.recording.appliedDisplay) {
      config["_recordingDisplay"] = JSON.stringify(state.recording.appliedDisplay);
    }
    savePresetConfig(name, config);
  }
  function deletePreset(name) {
    const presets = loadPresets();
    delete presets[name];
    savePresets(presets);
    refreshAllPresetUi();
  }
  // state.config를 통째로 프리셋으로 교체한다(마법사 폼/홈 화면 둘 다 이걸 씀).
  // 예전엔 프리셋에 있는 키만 덮어써서, 프리셋에 없는 필드는 화면에 이전 값이 그대로
  // 남아있는 버그가 있었다(내부 state.config는 비워졌는데 화면 입력창만 안 지워짐) -
  // 그래서 항상 "통째로 교체"로 동작한다: 먼저 모든 필드를 비우고 프리셋 값을 채운다.
  function applyPresetConfig(name) {
    const presets = loadPresets();
    if (!presets[name]) return false;
    for (const key of state.optionIndex.keys()) {
      document.querySelectorAll(`#opt-${CSS.escape(key)}`).forEach((el) => (el.value = ""));
    }
    state.config = { ...presets[name] };
    // 실제 재현된 버그: state.recording(레코딩 탭에서 뭘 분석했는지/어느 탭이 열려
    // 있었는지 등)은 이 프리셋과 전혀 무관한, 이전 세션의 잔여 상태일 수 있다. 특히
    // uiTab이 "record"로 남아있거나 analysis가 남아있으면, 위저드 1단계의 탭 결정 로직
    // (`state.recording.uiTab || (recordedConfigPath || state.recording.analysis ?
    // "record" : "manual")`)이 이 프리셋이 실제로는 --config를 안 쓰는 평범한("내 파일
    // 사용" 등) 설정인데도 "레코딩" 탭(내용이 하나도 없어서 텅 비어 보임)을 띄워버린다 -
    // "서버 연결 설정이 빈 상태로 나온다"는 사용자 보고가 바로 이 증상이었다. 프리셋을
    // 불러올 때마다 이 상태를 완전히 초기화해서 항상 지금 이 프리셋 기준으로만 탭이
    // 결정되게 한다. --config 기반 프리셋이었다면 저장 시 같이 담아둔 표시용 스냅샷
    // (_recordingDisplay - savePreset 참고)만 복원해서 "감지된 서버 주소/모델" 표시가
    // 계속 보이게 한다.
    let recordingDisplay = null;
    if (state.config["_recordingDisplay"]) {
      try { recordingDisplay = JSON.parse(state.config["_recordingDisplay"]); } catch {}
    }
    state.recording = {
      curl: "", sse: "", analysis: null, selectedPath: null, bodyTemplateText: "",
      appliedDisplay: recordingDisplay, uiTab: null,
    };
    // 위 state.recording과 완전히 같은 이유(이전 세션의 잔여 상태 방지) - state.a2a.draft/
    // savedAgentId를 그대로 두면, 이 프리셋이 A2A를 아예 안 쓰는데도 이전 세션에서 입력하던
    // 다른 에이전트의 필드가 A2A 탭에 남아있거나, 최악의 경우 "이 설정 사용하기"를 눌렀을 때
    // 그 stale savedAgentId로 전혀 다른(이전 세션의) 서버 레코드를 PUT으로 덮어써버릴 수
    // 있다. 이 프리셋이 실제로 A2A 기반이면 wireA2aPanel의 재조회 로직이
    // state.config["custom-endpoint"]의 agent id로 정확한 draft를 다시 채워준다.
    state.a2a = {
      draft: {
        label: "", url: "", apiKey: "", agentCardUrl: "",
        method: "SendMessage", getTaskMethod: "GetTask", messageRole: "user",
        taskIdPath: "result.task.id", statusPath: "result.status.state",
        doneStatusValues: "TASK_STATE_COMPLETED",
        failedStatusValues: "TASK_STATE_FAILED,TASK_STATE_CANCELED,TASK_STATE_REJECTED",
        answerPath: "result.status.message.parts[0].text",
        pollIntervalMs: 1000, timeoutMs: 60000, retryIntervalMs: 2000, maxRetries: 2,
        requestScript: "",
      },
      savedAgentId: null, applyStatus: "", testLog: "", _pendingFetchFor: null,
    };
    for (const [key, val] of Object.entries(state.config)) {
      document.querySelectorAll(`#opt-${CSS.escape(key)}`).forEach((el) => (el.value = val));
    }
    recomputeRequiredFields();
    applyTokenizerDefault();
    schedulePreview();
    return true;
  }
  // 홈 화면 "내 프리셋"에서 하나를 고르면, 값만 조용히 바꾸는 게 아니라 마법사를 열어서
  // 그 프리셋의 실제 설정 내용을 바로 보여준다(04단계 "확인하고 실행" - 전체 요약 +
  // 최종 명령어가 한 화면에 다 보이는 곳) - 사용자가 "로드했더니 뭐가 바뀌었는지" 바로
  // 확인할 수 있어야 한다는 요청에 따른 것.
  function openWizardWithPreset(name) {
    if (!applyPresetConfig(name)) return;
    window.openWizard();
    state.wizardMaxReached = WIZARD_STEPS.length - 1;
    showWizardStep(WIZARD_STEPS.length - 1);
  }

  // "실행" 화면에서 방금 실제로 돌린 명령어를 그대로 위저드 최종 단계("확인하고 실행")의
  // 편집 가능한 명령어 칸으로 넘겨서, 고쳐서 다시 실행할 수 있게 한다 - openWizardWithPreset과
  // 같은 패턴("최종 단계로 바로 점프"). commandOverride만 채우면 되고 state.config는 그대로
  // 둬도 된다 - 서버는 commandOverride가 있으면 config를 무시하고 그 텍스트만 쓴다.
  document.getElementById("run3-cmd-edit-rerun")?.addEventListener("click", () => {
    if (!state.lastRunCommand) return;
    state.commandOverride = state.lastRunCommand;
    window.openWizard();
    state.wizardMaxReached = WIZARD_STEPS.length - 1;
    showWizardStep(WIZARD_STEPS.length - 1);
    // #w3-cmd-preview는 위저드 셸에 고정된 정적 엘리먼트라(단계 전환 시 다시 안 그려짐)
    // updateCommandPreview()가 커서 위치 보존을 위해 override가 있을 때 값을 안 건드린다 -
    // 그래서 여기서 직접 한 번 채워줘야 이전 세션의 다른 명령어가 남아있지 않는다.
    const pre = document.getElementById("w3-cmd-preview");
    if (pre) pre.value = state.lastRunCommand;
  });
  document.getElementById("run3-cmd-copy")?.addEventListener("click", async () => {
    const btn = document.getElementById("run3-cmd-copy");
    if (!state.lastRunCommand) return;
    try {
      await navigator.clipboard.writeText(state.lastRunCommand);
      if (btn) { const orig = btn.textContent; btn.textContent = "복사됨"; setTimeout(() => { btn.textContent = orig; }, 1200); }
    } catch { toast("클립보드 복사 실패"); }
  });
  // 실행 화면에서 방금 실제로 돌린 명령어를 프리셋으로 바로 저장한다(사용자 요청) - 여기서는
  // state.config를 그대로 쓰면 안 된다: --config(레코딩)로 돌았거나 "편집 후 재실행"으로
  // 명령어를 직접 고쳐서 실행한 경우 state.config는 실제로 실행된 내용과 다를 수 있다
  // (예: 레코딩 적용 시 model-names 등이 지워짐 - recUseBtn 핸들러 참고). 대신 실제로 실행된
  // 명령어 문자열(state.lastRunCommand) 자체를 고급 구성 화면의 명령어 동기화와 똑같은
  // /api/parse-command로 다시 해석해서, 그 결과(진짜 실행된 그대로의 config)를 저장한다.
  document.getElementById("run3-cmd-save-preset")?.addEventListener("click", async () => {
    const btn = document.getElementById("run3-cmd-save-preset");
    if (!state.lastRunCommand) return;
    const name = prompt("이 실행 명령어를 저장할 프리셋 이름:");
    if (!name) return;
    if (btn) btn.disabled = true;
    try {
      const res = await fetch("/api/parse-command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commandText: state.lastRunCommand }),
      });
      const data = await res.json();
      if (!res.ok) { toast(data.error || "명령어를 해석하지 못해 프리셋으로 저장하지 못했습니다."); return; }
      // savePreset()과 동일한 이유로, 방금 이 명령어가 --config 기반이었고 지금 화면에
      // 그 표시용 스냅샷(appliedDisplay)이 남아있으면(보통 이 실행을 만든 바로 그
      // 레코딩이므로 실제로 대응됨) 같이 담아서, 나중에 이 프리셋을 불러왔을 때 "감지된
      // 서버 주소/모델" 표시가 비어있지 않게 한다.
      if (data.config["config"] && state.recording.appliedDisplay) {
        data.config["_recordingDisplay"] = JSON.stringify(state.recording.appliedDisplay);
      }
      savePresetConfig(name, data.config);
      toast(`프리셋으로 저장했습니다: ${name}`);
    } catch (e) {
      toast("프리셋 저장 실패: " + (e.message || e));
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  document.getElementById("btn-save-preset")?.addEventListener("click", () => {
    const name = prompt("설정 이름:");
    if (!name) return;
    savePreset(name);
  });
  document.getElementById("btn-load-preset")?.addEventListener("click", () => {
    const sel = document.getElementById("preset-select");
    const name = sel ? sel.value : "";
    if (!name) return;
    applyPresetConfig(name);
  });
  document.getElementById("btn-delete-preset")?.addEventListener("click", () => {
    const sel = document.getElementById("preset-select");
    const name = sel ? sel.value : "";
    if (!name) return;
    deletePreset(name);
  });

  // ---------- env check ----------
  const ENV_LABELS = {
    docker: "Docker", python: "Python", aiperf: "aiperf 모듈",
    mlflow: "MLflow 서버", artifactDir: "아티팩트 폴더 쓰기 권한",
  };
  async function runEnvCheck() {
    const container = document.getElementById("env-results");
    if (!container) return;
    container.innerHTML = '<p class="hint">확인 중...</p>';
    const res = await fetch("/api/env-check");
    const results = await res.json();
    container.innerHTML = "";
    for (const [k, v] of Object.entries(results)) {
      const item = document.createElement("div");
      item.className = "check-item " + (v.ok ? "ok" : "bad");
      item.innerHTML = `<span class="check-icon">${v.ok ? "✓" : "✗"}</span>
        <div><span class="check-name">${ENV_LABELS[k] || k}</span><span class="check-msg">${escapeHtml(v.message || "")}</span>
        ${v.path ? `<span class="check-path">${escapeHtml(v.path)}</span>` : ""}</div>`;
      container.appendChild(item);
    }
  }
  document.getElementById("btn-recheck")?.addEventListener("click", runEnvCheck);

  // ---------- run & log ----------
  function setStatus(status) {
    const badge = document.getElementById("run-status");
    badge.className = "badge " + status;
    badge.textContent = { idle: "대기중", running: "실행중", success: "성공", failed: "실패", error: "오류" }[status] || status;
    document.getElementById("btn-run").disabled = status === "running";
    document.getElementById("btn-stop").disabled = status !== "running";
    // 사이드바 "실행" 메뉴는 실제로 도는 실행이 있을 때만 보인다(사용자 요청) - 평소엔
    // 숨겨져 있다가 실행이 시작되면 나타나고, 끝나면(성공/실패/오류) 다시 숨는다.
    const navRunLink = document.getElementById("nav-run-link");
    if (navRunLink) navRunLink.classList.toggle("hidden", status !== "running");
    // "중단하고 현재까지 결과 저장"은 실행 중일 때만 의미가 있다 - 이미 끝난 실행 화면에
    // 그대로 남아있으면 눌러도 아무 효과 없는 버튼이 계속 보이는 문제가 있었다(스크린샷
    // 지적: "테스트 종료되면 필요없는 버튼").
    const abortBtn = document.getElementById("btn-run3-abort");
    if (abortBtn) abortBtn.style.display = status === "running" ? "" : "none";
  }

  // 실행 로그에서 자주 보는 실패를 서버가 미리 정의된 패턴으로 찾아 "무슨 뜻인지 + 어떤
  // 옵션을 고쳐야 하는지" 한글로 알려준 것을 여기에 카드로 보여준다 (raw traceback보다
  // 훨씬 먼저 눈에 띄도록 로그 위에 배치). 결과 분석 탭의 analysis-box와 같은 스타일을 쓴다.
  // aiperf 프로세스는 정상 종료(exit code 0)해도 개별 요청 다수가 실패할 수 있는데(예:
  // A2A 프록시 URL이 틀려서 요청마다 404), 그런 경우 diagnoseRun의 알려진 패턴에 하나도
  // 안 걸려서 "실행 진단" 섹션이 비어있었다 - 실패 건수만 보이고 왜/무엇이 실패했는지
  // 알 방법이 없다는 실제 사용자 보고. aiperf 자신이 이미 각 실패의 실제 응답 본문까지
  // 포함해 고유 에러별로 묶어 개수까지 센 결과(profile_export_aiperf.json의 error_summary,
  // server.js readErrorSummary가 그대로 읽어옴)를 그대로 보여준다 - 우리가 로그를 다시
  // 파싱/추측할 필요가 없다.
  //
  // **이 렌더링 대상 자체가 버그였다**: 처음엔 #run-diagnosis(아래 #run-engine 안)에
  // 그렸는데, #run-engine은 index.html에 style="display:none"이 박혀 있는 "화면 밖 데이터
  // 엔진" 블록이다(#screen-run과는 완전히 다른, 별도의 숨김 블록) - 즉 여기 쓴 내용은
  // 처음부터 사용자에게 전혀 안 보이고 있었다(자체 재검토로 뒤늦게 확인된 실제 버그).
  // 실제 화면(#screen-run) 안의 #run3-error-box로 렌더 대상을 바꿨다.
  function renderRunDiagnosis(diagnosis, errorSummary) {
    if (errorSummary && errorSummary.length) state.finalErrorSummaryReceived = true;
    renderRun3ErrorBox(errorSummary, null, diagnosis);
  }
  // 지난 결과("테스트 수행 결과") 상세 화면용 - 고정 DOM을 갱신하는 실행 중 화면과 달리
  // 매번 새로 그려 넣는 화면이라 완성된 HTML 문자열 하나로 만든다 - 칸 렌더링(renderErrorCellsHtml)
  // 은 실행 중 화면과 동일한 걸 그대로 재사용해서 둘의 표시가 항상 일치한다.
  function renderErrorSummaryBoxHtml(errorSummary) {
    if (!errorSummary || !errorSummary.length) return "";
    const total = errorSummary.reduce((sum, e) => sum + (e.count || 0), 0);
    return `<div class="run3-error-box">
      <div class="run3-error-box-head"><span>Errors</span><span class="run3-error-count-badge">${total.toLocaleString()}건</span></div>
      <div class="run3-error-box-grid">${renderErrorCellsHtml(errorSummary)}</div>
    </div>`;
  }

  // ---------- 원본 대시보드 (PTY + xterm.js) ----------
  // aiperf는 stdout이 진짜 터미널인지 자동 감지해서, 파이프로 캡처되는 상황(예전 방식)이면
  // 대시보드 UI(진행률 바 + 실시간 메트릭 표)를 자동으로 꺼버린다. 서버가 가짜 터미널(PTY)에
  // 붙여서 실행하면 aiperf가 실제 CLI에서 보이는 그 화면을 그대로 그리고, 그 원본 바이트를
  // 그대로 받아서 xterm.js로 재생하면 화면이 100% 동일하게 보인다.
  const DASHBOARD_TOGGLE_KEY = "aiperf_use_dashboard";
  let term = null;
  let fitAddon = null;

  function ensureTerminal() {
    if (term) return term;
    term = new Terminal({
      convertEol: true,
      fontSize: 13,
      fontFamily: "Consolas, 'Courier New', monospace",
      theme: { background: "#05060a", foreground: "#d6d9e0" },
      scrollback: 3000,
      disableStdin: true,
    });
    fitAddon = new FitAddon.FitAddon();
    term.loadAddon(fitAddon);
    term.open(document.getElementById("run-terminal"));
    try { fitAddon.fit(); } catch {}
    return term;
  }

  // 실행 도중 PTY 크기를 바꾸면(브라우저 창 크기 변화 등) Textual 대시보드가 리사이즈
  // 신호(SIGWINCH)를 받아 다시 그리는데, 실제로 재현해보니 이 리사이즈가 대시보드 자신의
  // 주기적 리렌더링과 겹치는 순간 이전 프레임을 못 지우고 그 위에 겹쳐 그려서 화면이
  // 이중으로 보이는 현상이 있었다(진짜 폭 변화 여부와 무관하게 재현됨 - Textual/ConPTY
  // 조합의 알려진 한계로 보임). 그래서 실행 시작 시 딱 한 번만 크기를 정해서 넘기고,
  // 실행 도중에는 절대 다시 리사이즈하지 않는다 - 창을 나중에 키워도 화면은 처음 크기
  // 그대로 유지되지만(빈 여백이 남거나 스크롤될 수 있음), 깨지는 것보다는 낫다.

  function getUseDashboard() {
    const el = document.getElementById("use-dashboard");
    return !!(el && !el.disabled && el.checked);
  }

  async function initDashboardToggle() {
    const el = document.getElementById("use-dashboard");
    const row = document.getElementById("dashboard-toggle-row");
    if (!el) return;
    let saved = null;
    try { saved = localStorage.getItem(DASHBOARD_TOGGLE_KEY); } catch {}
    el.checked = saved === null ? true : saved === "true";
    el.addEventListener("change", () => {
      try { localStorage.setItem(DASHBOARD_TOGGLE_KEY, String(el.checked)); } catch {}
    });
    try {
      const res = await fetch("/api/pty-available");
      const info = await res.json();
      if (!info.available) {
        el.checked = false;
        el.disabled = true;
        row.title = "이 빌드에는 PTY 모듈이 포함되어 있지 않아 원본 대시보드를 쓸 수 없습니다 (평문 로그만 표시됩니다).";
        row.style.opacity = "0.5";
      }
    } catch {}
  }

  // ---------- 3a(실행 중) 화면 실데이터 연결 ----------
  // #run-engine(화면 밖, 실제 SSE 데이터를 받는 곳)이 받는 값을 design_handoff_aiperf_ui의
  // 3a 목업 마크업(#screen-run 안 run3-* id들)에 채워 넣는다. #run-engine의 로직/이벤트
  // 처리는 그대로 두고 "받은 데이터를 어디에 보여주는가"만 여기서 덧붙인다.
  function run3El(id) { return document.getElementById(id); }
  // run3-progress-label(진행 막대 옆 라벨)과 오른쪽 레일의 metrics-run-status("현재 상태")는
  // 원래 같은 문구를 보여줘야 하는데, metrics-run-status는 metricsApplyData()가 라이브
  // "metrics" SSE 이벤트를 받을 때만 run3-progress-label 값을 복사해서 갱신했다 - 실행이
  // 끝나면 더 이상 metrics 이벤트가 안 오므로, 비교 결과/한계점 탐색 종료처럼 완료 시점에
  // run3-progress-label만 새로 바꾸면 오른쪽 "현재 상태"는 "측정 데이터 대기 중..." 같은
  // 오래된 문구에 그대로 멈춰 있었다(실제 스크린샷으로 확인된 버그) - 상태 문구를 바꿀
  // 때는 항상 이 함수로 둘 다 같이 갱신한다.
  function run3SetStatusText(text) {
    if (run3El("run3-progress-label")) run3El("run3-progress-label").textContent = text;
    const metricsStatusEl = document.getElementById("metrics-run-status");
    if (metricsStatusEl) metricsStatusEl.textContent = text;
  }

  function run3SetHeader(config) {
    const model = ((config["model-names"] || "").split(/[,\n]/)[0] || "").trim() || "모델 미지정";
    const url = effectiveDisplayUrl(config, null).replace(/^https?:\/\//, "");
    const parts = [model];
    if (url) parts.push(url);
    if (config["concurrency"]) parts.push("c=" + config["concurrency"]);
    else if (config["request-rate"]) parts.push(config["request-rate"] + "qps");
    const inTok = config["synthetic-input-tokens-mean"], outTok = config["output-tokens-mean"];
    if (inTok || outTok) parts.push((inTok || "?") + "→" + (outTok || "?"));
    if (run3El("run3-kicker")) run3El("run3-kicker").textContent = "실행 중 · 측정";
    if (run3El("run3-title")) run3El("run3-title").textContent = model + " 벤치마크";
    if (run3El("run3-meta")) run3El("run3-meta").textContent = parts.join(" · ");
  }

  // GPU 텔레메트리 스냅샷을 "서버 텔레메트리" 칸에 그린다. NVIDIA(nvidia_*)/AMD(amd_*)
  // 필드명이 서로 달라서(공식 문서 확인: aiperf/common/models/telemetry_models.py) 값이
  // 있는 쪽만 골라서 보여준다 - 둘 다 없으면(예: 아직 첫 샘플 전) 그 GPU는 건너뛴다.
  function renderGpuTelemetry(gpus) {
    const el = run3El("run3-telemetry");
    if (!el || !Array.isArray(gpus) || gpus.length === 0) return;
    const rows = gpus.map((g) => {
      const t = g.telemetry_data || {};
      const util = t.nvidia_gpu_utilization ?? t.amd_gfx_activity;
      const mem = t.nvidia_memory_used ?? t.amd_memory_used;
      const power = t.nvidia_power_usage ?? t.amd_power;
      const temp = t.nvidia_temperature ?? t.amd_temperature;
      const label = `GPU ${g.gpu_index ?? "?"}${g.gpu_model_name ? " · " + g.gpu_model_name : ""}`;
      const stats = [
        util != null ? `사용률 ${util.toFixed(0)}%` : null,
        mem != null ? `메모리 ${mem.toFixed(1)}GB` : null,
        power != null ? `${power.toFixed(0)}W` : null,
        temp != null ? `${temp.toFixed(0)}°C` : null,
      ].filter(Boolean).join(" · ");
      return `<div class="run3-status-item" style="flex-direction:column;align-items:stretch;gap:2px">
        <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${escapeHtml(label)}">${escapeHtml(label)}</span>
        <span style="font-size:11.5px;opacity:.8">${escapeHtml(stats || "수집 중…")}</span>
      </div>`;
    }).join("");
    el.innerHTML = rows;
  }

  // "실행 로그" - server.js startAiperfLogWatcher가 logs/aiperf.log에서 새로 읽은
  // 줄을 그대로 보내준다. "준비 중..."으로 한참 멈춰 보이는 동안(모델/데이터셋 로딩,
  // 서비스 등록 등)에도 실제로는 여러 단계를 거치고 있는데 그게 하나도 안 보인다는
  // 지적 반영 - --ui-type(일반/대시보드)과 무관하게 항상 기록되는 이 로그 파일 덕분에
  // 대시보드 모드(stdout에 이 로그가 전혀 안 나감)에서도 똑같이 보여줄 수 있다.
  // 사용자 요청으로 스크롤되는 여러 줄 목록 대신 "지금 막 찍힌 한 줄"만 보여준다 -
  // items는 시간순으로 오므로 마지막 항목이 최신 줄이다.
  function appendActivityLogLines(items) {
    const body = document.getElementById("run3-activity-log-body");
    if (!body || !items.length) return;
    const item = items[items.length - 1];
    const timePart = item.time ? item.time.slice(11, 19) : ""; // "YYYY-MM-DD HH:MM:SS.mmm" -> "HH:MM:SS"
    body.innerHTML = `<div class="run3-activity-log-line${item.level ? ` level-${item.level}` : ""}">` +
      (timePart ? `<span class="t mono">${escapeHtml(timePart)}</span>` : "") +
      `<span title="${escapeHtml(item.message)}">${escapeHtml(item.message)}</span></div>`;
  }
  function resetActivityLog() {
    const body = document.getElementById("run3-activity-log-body");
    if (body) body.innerHTML = "";
  }

  // 예전에 여기 있던 실행 화면 상단의 실시간 "요청 흐름" 애니메이션은 제거했다 - 데이터
  // 소스(server.js의 profile_export.jsonl 폴링)가 요청이 "완료된 뒤"에만 기록을 남기는
  // 구조라 실시간 중계가 아니라 압축된 사후 재생일 수밖에 없었고(aiperf가 개별 요청의
  // 실시간 발신 신호를 외부에 노출하지 않음 - 실측으로 확인됨), 사용자가 "실시간이
  // 아니면 의미 없다"고 판단해서 걷어냈다. server.js의 startRequestFlowWatcher와 SSE
  // "reqflow" 이벤트도 같이 제거됨.

  let run3LineBuf = "";
  let run3RawLogText = "";
  // PTY(원본 대시보드) 실행은 stdout이 "같은 화면을 계속 다시 그리는" Textual 터미널
  // UI라서, ANSI만 제거하고 로그처럼 이어 붙이면 "Profiling 62% ..."가 수백 번 반복되는
  // 알아볼 수 없는 텍스트가 된다(실제로 재현됨). 이 모드에서는 원본 텍스트를 run3-log에
  // 절대 이어 붙이지 않고, xterm.js(#run-terminal, 커서 이동을 실제로 해석하는 터미널
  // 에뮬레이터)로 그 자리에 다시 그린 걸 대신 보여준다 - 아래 run3UpdateLogVisibility.
  let run3PtyMode = false;
  let run3IsMultiRun = false; // 한계점 탐색(스윕) 실행이면 완료 시 degradation_knee.json을 보여준다

  function run3Reset() {
    metricsLatestPayload = null; // 새 실행 시작 - 지표 보드에 이전 실행 데이터가 남아있지 않게 한다
    state.runConfig = null; // 이전 실행의 config/시작 시각이 새 실행에 잘못 섞여 들어가지 않게 한다
    state.runArtifactDir = null;
    state.runProfilingStartedAt = null;
    if (run3El("run3-progress-fill")) run3El("run3-progress-fill").style.width = "0%";
    if (run3El("run3-progress-label")) run3El("run3-progress-label").textContent = "준비 중...";
    if (run3El("run3-elapsed")) run3El("run3-elapsed").textContent = "경과 0:00";
    if (run3El("run3-timer")) run3El("run3-timer").textContent = "0:00";
    if (run3El("metrics-grid")) run3El("metrics-grid").innerHTML = "";
    if (run3El("metrics-kpi-strip")) {
      run3El("metrics-kpi-strip").querySelectorAll('[data-role="value"]').forEach((el) => {
        el.textContent = "—";
        el.classList.remove("has-value");
      });
    }
    if (run3El("run3-status-list")) run3El("run3-status-list").innerHTML = "";
    if (run3El("run3-telemetry")) run3El("run3-telemetry").innerHTML = '<span style="font-size:12px;opacity:.6">GPU 텔레메트리 옵션을 켠 실행에서만 표시됩니다.</span>';
    resetActivityLog();
    // 새 실행 시작 - 이전 실행의 실패 원인이 새 실행 화면에 잠깐이라도 남아있으면 안 된다.
    state.finalErrorSummaryReceived = false;
    if (run3El("run3-error-box")) run3El("run3-error-box").classList.add("hidden");
    if (run3El("run3-error-box-grid")) run3El("run3-error-box-grid").innerHTML = "";
    run3LineBuf = "";
    run3RawLogText = "";
    run3PtyMode = false;
    run3IsMultiRun = false;
    if (run3El("run3-log")) run3El("run3-log").innerHTML = "";
    run3UpdateLogVisibility();
  }

  // run3-log(원본 텍스트)와 #run-terminal-wrap(xterm 원본 대시보드)는 같은 자리를 놓고
  // 번갈아 보여준다 - PTY 실행이면 진짜 터미널을, 아니면(평문 stdout 실행) 원본 텍스트
  // 그대로를 보여준다. "쉬운 말" 요약 모드는 사용자 요청으로 완전히 없앴다 - 항상 원본만.
  function run3UpdateLogVisibility() {
    const termWrap = run3El("run-terminal-wrap");
    const logEl = run3El("run3-log");
    const showTerminal = run3PtyMode;
    if (termWrap) termWrap.classList.toggle("hidden", !showTerminal);
    if (logEl) logEl.style.display = showTerminal ? "none" : "";
    if (showTerminal) { try { fitAddon && fitAddon.fit(); } catch {} }
  }

  // 예전엔 PTY 대시보드 화면(ANSI 제거된 텍스트)에서 "Status:/Progress:/..." 줄을 정규식
  //으로 찾아서 진행률을 뽑았는데, 실제로 붙여보니 심각한 버그였다: Rich/Textual의 Live
  // 화면은 커서 이동 escape로 "제자리에서 다시 그리는" 방식이라, 그 커서 이동 코드까지
  // 걷어내고 텍스트만 이어붙이면 화면상 여러 줄이었던 내용이 실제 개행문자(\n) 없이
  // 하나의 거대한 "줄"로 합쳐져 버린다. 그러면 "Progress:" 뒤를 그 줄 끝까지 잡는
  // 정규식이 그 다음 프레임 전체를 통째로 삼켜버려서, 진행률 라벨에 수백 줄짜리
  // "Profiling ── 8% ⋮ Profiling ──" 반복 텍스트가 그대로 박히는 게 실제로 재현됐다
  // (사용자 스크린샷으로 확인). 그래서 이 방식은 완전히 버리고, 이미 있던 신뢰할 수
  // 있는 방법 두 가지로 교체한다: 진행률/경과/ETA는 (텍스트 파싱 없이) config의
  // duration과 profilingStartedAt으로 직접 계산하고, 동시성/오류 같은 상태는 MLflow
  // 실시간 폴링 값(run3UpdateStatusListFromMetrics가 받는 것)을 그대로 쓴다.
  function formatMinSec(totalSec) {
    const s = Math.max(0, Math.round(totalSec));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60), r = s % 60;
    return r ? `${m}m ${r}s` : `${m}m`;
  }
  // 한계점 탐색(--search-recipe concurrency-ramp) 같은 멀티런/스윕은 서로 다른 동시성 값으로
  // 독립된 벤치마크를 N번 순서대로 도는 것이라, 단일 실행 전용인 concurrency-ramp 그래프
  // (run3ApplyTimeProgress + run-progress-graph의 부하 프로파일 미리보기)를 그대로 쓰면
  // 실제와 무관한 그래프가 그려진다. 대신 "N개 중 M번째" 진행만 단순하게 보여준다.
  function run3ApplyMultiRunProgress(current, total, currentValue) {
    run3IsMultiRun = true;
    const pct = total > 0 ? Math.min(100, ((current - 1) / total) * 100) : 0;
    if (run3El("run3-progress-fill")) run3El("run3-progress-fill").style.width = pct + "%";
    // max-concurrency-under-sla(적응형 탐색)는 total이 "최대 반복 횟수"일 뿐, 조건에 따라
    // 더 일찍 끝날 수 있다(사용자 요청: 예정된 전체 시간 기준으로 잡아두고 일찍 끝나는 건
    // 상관없음) - 그래서 "M/N"이 아니라 "최대 N개 중 M번째"로 표기해 오해를 줄인다.
    const valueTxt = currentValue ? ` (동시성 ${currentValue}명 시도 중)` : "";
    if (run3El("run3-progress-label")) run3El("run3-progress-label").textContent = `측정 중 · 최대 ${total}개 중 ${current}번째 실행${valueTxt}`;
    if (run3El("run3-elapsed")) run3El("run3-elapsed").textContent = "";
    if (run3El("run3-timer")) run3El("run3-timer").textContent = "—";
    const graphEl = document.getElementById("run-progress-graph");
    if (graphEl) {
      const boxes = Array.from({ length: total }, (_, i) => {
        const done = i < current - 1, active = i === current - 1;
        const bg = done ? "var(--color-accent)" : active ? "var(--color-accent-400)" : "var(--color-divider)";
        return `<div style="flex:1;height:18px;background:${bg};border-radius:2px" title="${i + 1}/${total}"></div>`;
      }).join("");
      graphEl.innerHTML = `
        <p class="hint" style="margin:0 0 8px">한계점 탐색 - 서로 다른 동시성 값으로 최대 ${total}개 실행을 순서대로 진행합니다(조건을 만족하면 더 일찍 끝날 수 있음). 각 칸이 실행 1개입니다.</p>
        <div style="display:flex;gap:3px">${boxes}</div>`;
    }
  }
  function run3ApplyTimeProgress(elapsedSec, totalSec) {
    const hasTotal = totalSec > 0;
    const pct = hasTotal ? Math.min(100, (elapsedSec / totalSec) * 100) : null;
    if (run3El("run3-progress-fill") && pct != null) run3El("run3-progress-fill").style.width = pct + "%";
    if (run3El("run3-progress-label")) run3El("run3-progress-label").textContent = "측정 중" + (pct != null ? ` · ${Math.round(pct)}%` : "");
    if (run3El("run3-elapsed")) run3El("run3-elapsed").textContent = "경과 " + formatMinSec(elapsedSec);
    if (run3El("run3-timer")) run3El("run3-timer").textContent = hasTotal ? formatMinSec(Math.max(0, totalSec - elapsedSec)) : "—";
  }
  function run3UpdateStatusListFromMetrics(metrics) {
    const el = run3El("run3-status-list");
    if (!el) return;
    const items = [];
    const targetConc = Number(state.config["concurrency"]) || null;
    const concPts = metrics && metrics.vusers;
    if (targetConc && concPts && concPts.length) {
      const liveConc = concPts[concPts.length - 1].v;
      items.push({ ok: liveConc >= targetConc * 0.5, text: `사용자 ${Math.round(liveConc)}/${targetConc}명 활성` });
    }
    const errPts = metrics && metrics.errors;
    if (errPts && errPts.length) {
      const errCount = errPts[errPts.length - 1].v;
      items.push({ ok: errCount === 0, text: errCount === 0 ? "타임아웃·오류 없음" : `오류 ${Math.round(errCount)}건 발생` });
    }
    el.innerHTML = items.length
      ? items.map((it) => `
        <div style="display:flex;align-items:center;gap:6px;font-size:12.5px;padding:3px 0">
          <span style="color:${it.ok ? "var(--color-ok)" : "var(--color-bad)"}">${it.ok ? "✓" : "✕"}</span>
          <span>${escapeHtml(it.text)}</span>
        </div>`).join("")
      : '<span style="font-size:12px;opacity:.6">측정 데이터 대기 중...</span>';
  }

  // "쉬운 말 로그"(자주 나오는 줄만 골라 평서문으로 바꿔 보여주던 요약 모드)는 사용자
  // 요청으로 완전히 없앴다 - 토글도, 번역 규칙도 없이 항상 원본 출력만 그대로 보여준다.
  function run3RenderLog() {
    run3UpdateLogVisibility();
    const el = run3El("run3-log");
    if (!el) return;
    el.textContent = run3PtyMode ? "" : run3RawLogText; // PTY면 xterm 쪽이 보이므로 여긴 비워둔다
    el.scrollTop = el.scrollHeight;
  }
  // PTY 실행은 원본 텍스트를 아예 이 버퍼에 넣지 않는다(위 run3PtyMode 주석 참고) -
  // 진행률/상태는 run3ApplyProgress(run3ParseDashboard(...))가 이미 따로 처리한다.
  function run3IngestLogChunk(text) {
    if (run3PtyMode) return;
    run3RawLogText += text;
    if (run3RawLogText.length > 30000) run3RawLogText = run3RawLogText.slice(-15000);
    run3RenderLog();
  }

  // aiperf에는 진짜 pause/resume(멈췄다 이어서 계속하기)이 없어서, 3a 디자인의 "일시
  // 정지" 버튼은 빼고 "중단하고 현재까지 결과 저장" 하나만 둔다 - 실제로는 btn-stop과
  // 같은 동작이다.
  run3El("btn-run3-abort")?.addEventListener("click", () => run3El("btn-stop")?.click());
  run3El("btn-run3-open-folder")?.addEventListener("click", () => {
    // 실제 근본 원인(재조사로 확인): config["output-artifact-dir"]는 사용자가 위저드에서
    // 직접 지정하지 않은 한 애초에 비어있다 - 자동 기본 경로는 command-builder.js의
    // buildArgs()가 그 함수 안에서만 계산해서 실제 실행 인자(args) 배열에 반영할 뿐, 그
    // 결과를 다시 config 객체에 채워 넣지 않기 때문이다. 그래서 state.config든
    // state.runConfig든 어느 쪽을 봐도 이 필드는 똑같이 비어있었다("어느 config를 볼까"는
    // 애초에 잘못된 진단이었다). 진짜 정답은 서버가 실제로 spawn한 args에서 뽑아 SSE로
    // 내려주는 state.runArtifactDir(server.js의 run.artifactDir) 하나뿐이다 - 다른 모든
    // 기능(결과 CSV 합성, GPU/MLflow 폴링, 실패 원인 요약 등)도 전부 이 값을 쓰고 있어서
    // 검증된 경로다.
    const dir = state.runArtifactDir;
    if (!dir) { toast("이 실행은 결과 폴더 경로를 알 수 없습니다."); return; }
    fetch("/api/open-folder", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: dir }) });
  });

  // ---------- 4a: 실행 중 지표 보드 (MLflow) ----------
  // design_handoff_aiperf_ui의 4a 사양 중 실현 가능한 핵심만 구현했다: 왼쪽 체크리스트로
  // 카드 켜고 끄기(로컬스토리지에 저장돼 다음에도 유지), 카드별 실시간 그래프+통계,
  // "MLflow에서 열기". 템플릿 시스템·드래그 순서변경·CSV 내보내기·"지연 vs 동시 사용자"
  // 비교 차트·커스텀 지표 직접추가는 범위가 커서 이번엔 뺐다.
  const METRICS_CATALOG = [
    { key: "ttftSec", group: "지연", label: "TTFT", sub: "첫 단어까지", mlflowKey: "live.gen_ai...time_to_first_chunk", unit: "ms", scale: 1000,
      direction: "낮을수록 좋음", caveat: "높으면 = 입력 대기 · prefill 지배", desc: "첫 토큰까지 걸린 시간.", default: true, streamingOnly: true },
    { key: "itlSec", group: "지연", label: "토큰 간 지연 (ITL)", sub: "스트리밍 매끄러움", mlflowKey: "live.gen_ai...time_per_output_chunk", unit: "ms", scale: 1000,
      direction: "낮을수록 좋음", caveat: "높거나 튀면 = 텍스트 끊김·배치 경합", desc: "토큰 사이 간격 (응답 매끄러움).", default: true, streamingOnly: true },
    { key: "e2eSec", group: "지연", label: "요청 전체 지연", sub: "종단 간", mlflowKey: "live.gen_ai...operation.duration", unit: "ms", scale: 1000,
      direction: "낮을수록 좋음", caveat: "부하뿐 아니라 출력 길이에도 비례", desc: "요청부터 완료까지 총 시간.", default: true },
    { key: "tps", group: "처리량", label: "출력 토큰 / 초", sub: "전체 사용자", mlflowKey: "live.aiperf.e2e_output_token_throughput", unit: "tok/s", scale: 1,
      direction: "높을수록 좋음", caveat: "사용자가 늘어도 평평해지면 포화", desc: "초당 생성 토큰 수 (전체 사용자).", default: true },
    { key: "reqRate", group: "처리량", label: "요청 / 초", sub: "완료 기준 · 계산값", mlflowKey: "requests.completed 증가율로 계산", unit: "req/s", scale: 1, derived: true,
      direction: "높을수록 좋음", caveat: "사용자가 대기하기 시작하면 더 안 오름", desc: "초당 완료 요청 수 (계산값).", default: true },
    { key: "vusers", group: "처리량", label: "실행 중인 Vuser", sub: "실시간 · 세션 기준", mlflowKey: "live.aiperf.timing...sessions.in_flight.profiling", unit: "명", scale: 1,
      direction: "설정한 동시성과 비슷해야 정상", caveat: "target보다 낮으면 ramp가 덜 올라갔거나 서버가 못 따라가는 것", desc: "지금 활성 상태인 가상 사용자(세션) 수.", default: true },
    { key: "concurrency", group: "처리량", label: "동시 처리 중 요청", sub: "실시간 · 요청 기준", mlflowKey: "live.aiperf.timing...in_flight.profiling", unit: "건", scale: 1,
      direction: "설정값과 비슷해야 정상", caveat: "멀티턴 세션이면 vuser 수보다 낮게 보일 수 있음", desc: "응답 대기 중인 요청 수.", default: true },
    { key: "errors", group: "서버 (MLFLOW)", label: "누적 오류", sub: "실행 전체", mlflowKey: "live.aiperf.timing...requests.errors.profiling", unit: "건", scale: 1,
      direction: "0이어야 좋음", caveat: "1건이라도 늘면 원인부터 확인", desc: "누적 오류 요청 수.", default: false },
  ];
  const METRICS_BOARD_KEY = "aiperf_metrics_board_selection_v1";
  function loadMetricsSelection() {
    try {
      const raw = JSON.parse(localStorage.getItem(METRICS_BOARD_KEY));
      if (Array.isArray(raw)) return new Set(raw);
    } catch {}
    return new Set(METRICS_CATALOG.filter((m) => m.default).map((m) => m.key));
  }
  let metricsSelection = loadMetricsSelection();
  function saveMetricsSelection() {
    try { localStorage.setItem(METRICS_BOARD_KEY, JSON.stringify([...metricsSelection])); } catch {}
  }
  let metricsLatestPayload = null; // 마지막 'metrics' SSE 데이터 - 체크박스를 새로 켜도 바로 채워지도록 보관
  let metricsWindowSec = null; // null = 전체 구간, 30 = 최근 30초만

  function metricsFilterPoints(points) {
    if (!points || !points.length) return [];
    if (!metricsWindowSec) return points;
    const cutoff = Date.now() - metricsWindowSec * 1000;
    return points.filter((p) => p.t >= cutoff);
  }
  // 시간순 점 배열을 buckets개 구간으로 나눠 구간마다 최소·최대 점만 남긴다(시간순 유지).
  function downsampleMinMax(points, buckets) {
    if (points.length <= buckets * 2) return points;
    const t0 = points[0].t, t1 = points[points.length - 1].t;
    const span = Math.max(1, t1 - t0);
    const out = [];
    let curBucket = -1, lo = null, hi = null;
    const flush = () => {
      if (!lo) return;
      if (lo === hi) out.push(lo);
      else if (lo.t <= hi.t) out.push(lo, hi);
      else out.push(hi, lo);
    };
    for (const p of points) {
      const b = Math.min(buckets - 1, Math.floor(((p.t - t0) / span) * buckets));
      if (b !== curBucket) { flush(); curBucket = b; lo = p; hi = p; continue; }
      if (p.v < lo.v) lo = p;
      if (p.v > hi.v) hi = p;
    }
    flush();
    return out;
  }
  function metricsStats(values) {
    if (!values.length) return null;
    const sorted = Float64Array.from(values).sort(); // 숫자 비교 함수 정렬보다 훨씬 빠르다(요청 15만 건 대비)
    let total = 0;
    for (let i = 0; i < values.length; i++) total += values[i];
    const avg = total / values.length;
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    return { avg, min: sorted[0], max: sorted[sorted.length - 1], p95 };
  }
  // MLflow는 "요청/초"를 직접 안 주고(요약 시점에만 계산) 누적 완료 건수만 실시간으로
  // 준다 - 연속된 두 점 사이의 (건수 증가량 / 시간 증가량)으로 순간 처리율을 직접 계산한다.
  // aiperf가 MLflow에 완료 건수를 기록하는 간격은 폴링 주기(2초)와 무관하게 요청이 끝나는
  // 대로 촘촘하게(때론 수십 ms 간격으로) 찍힌다 - 바로 인접한 두 점만 보고 나누면 분모(시간차)가
  // 우연히 아주 작을 때 순간 처리율이 실제와 무관하게 수십 배로 튀는 스파이크가 실제로
  // 재현됐다(동시성 3인데 순간 41.7 req/s로 표시됨). 최소 이만큼 시간이 지난 점끼리만
  // 짝지어 비교해서 이런 division-by-tiny-dt 스파이크를 없앤다.
  const RATE_MIN_DT_SEC = 1;
  function metricsDeriveRate(cumulativePoints) {
    const pts = cumulativePoints;
    const out = [];
    let baseIdx = 0;
    for (let i = 1; i < pts.length; i++) {
      const dt = (pts[i].t - pts[baseIdx].t) / 1000;
      if (dt < RATE_MIN_DT_SEC) continue;
      const dv = pts[i].v - pts[baseIdx].v;
      out.push({ t: pts[i].t, v: Math.max(0, dv / dt) });
      baseIdx = i;
    }
    return out;
  }

  // null = 아직 실행 config를 모름(막 열었을 때) -> 일단 다 보여준다. true/false = 실제로
  // 방금 시작된(혹은 마지막) 실행의 --streaming 값을 안다 -> TTFT/ITL처럼 스트리밍
  // 전용인 지표는 아예 체크 못 하게 막는다("해당 안 되는 항목의 그래프가 계속 '데이터
  // 대기 중'으로 떠 있으면 안 된다"는 피드백에 따른 것 - aiperf 소스의
  // MetricFlags.STREAMING_TOKENS_ONLY와 동일한 조건).
  let metricsStreamingEnabled = null;
  function metricsIsApplicable(entry) {
    return !(entry.streamingOnly && metricsStreamingEnabled === false);
  }
  function metricsRenderChecklist() {
    const el = document.getElementById("metrics-checklist");
    if (!el) return;
    // 스트리밍이 꺼진 실행이면 TTFT/ITL은 체크돼 있어도(다른, 스트리밍 켠 실행에서
    // 저장된 선택일 수 있음) 강제로 선택 해제한다 - 카드가 안 뜨는 것과 체크 상태가
    // 어긋나면 안 되니까.
    if (metricsStreamingEnabled === false) {
      METRICS_CATALOG.forEach((m) => { if (m.streamingOnly) metricsSelection.delete(m.key); });
    }
    const q = (document.getElementById("metrics-search")?.value || "").trim().toLowerCase();
    const groups = [...new Set(METRICS_CATALOG.map((m) => m.group))];
    el.innerHTML = groups.map((g) => {
      const items = METRICS_CATALOG.filter((m) => m.group === g && (!q || m.label.toLowerCase().includes(q) || m.key.toLowerCase().includes(q)));
      if (!items.length) return "";
      return `<div class="metrics-checklist-group">
        <div class="metrics-checklist-group-title">${escapeHtml(g)}</div>
        ${items.map((m) => {
          const applicable = metricsIsApplicable(m);
          return `
          <label class="metrics-checklist-item${applicable ? "" : " disabled"}" ${applicable ? "" : 'title="스트리밍이 꺼진 실행이라 측정되지 않습니다"'}>
            <input type="checkbox" data-metric="${m.key}" ${metricsSelection.has(m.key) ? "checked" : ""} ${applicable ? "" : "disabled"} />
            <span>${escapeHtml(m.label)}</span>
            ${applicable ? "" : '<span style="font-size:10.5px;opacity:.7;margin-left:auto">스트리밍 아님</span>'}
          </label>`;
        }).join("")}
      </div>`;
    }).join("");
    el.querySelectorAll("input[data-metric]").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) metricsSelection.add(cb.dataset.metric);
        else metricsSelection.delete(cb.dataset.metric);
        saveMetricsSelection();
        metricsRenderGrid();
        metricsUpdateCount();
      });
    });
  }
  function metricsUpdateCount() {
    const el = document.getElementById("metrics-board-count");
    const applicableTotal = METRICS_CATALOG.filter(metricsIsApplicable).length;
    if (el) el.textContent = `${metricsSelection.size} / ${applicableTotal}`;
  }
  function metricCardShellHtml(entry) {
    return `
      <div class="metric-card" data-metric-card="${entry.key}">
        <div class="metric-card-head">
          <span class="metric-card-title" title="${escapeHtml(entry.mlflowKey)}">${escapeHtml(entry.label)}</span>
          <span class="metric-card-sub">${escapeHtml(entry.sub || "")}</span>
          <button type="button" class="btn btn-ghost btn-icon" data-expand-metric="${entry.key}" title="크게 보기" style="width:22px;height:22px;flex:none;align-self:center">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
          </button>
          <span class="metric-card-value" data-role="value">—</span>
        </div>
        <div class="metric-card-meta">
          <span class="metric-card-desc">${escapeHtml(entry.desc)}</span>
          <span class="tag tag-accent">${escapeHtml(entry.direction)}</span>
          <span class="tag tag-outline">${escapeHtml(entry.caveat)}</span>
        </div>
        <div class="metric-card-chart" data-role="chart"></div>
        <div class="metric-card-stats">
          <div><span class="metric-card-stat-label">평균</span><span class="metric-card-stat-value" data-role="avg">—</span></div>
          <div><span class="metric-card-stat-label">최소</span><span class="metric-card-stat-value" data-role="min">—</span></div>
          <div><span class="metric-card-stat-label">최대</span><span class="metric-card-stat-value" data-role="max">—</span></div>
          <div><span class="metric-card-stat-label">p95</span><span class="metric-card-stat-value" data-role="p95">—</span></div>
        </div>
      </div>`;
  }
  function metricsRenderGrid() {
    const grid = document.getElementById("metrics-grid");
    if (!grid) return;
    const ordered = METRICS_CATALOG.filter((m) => metricsSelection.has(m.key) && metricsIsApplicable(m));
    grid.innerHTML = ordered.map(metricCardShellHtml).join("") ||
      '<p class="hint">왼쪽 체크리스트에서 표시할 지표를 골라주세요.</p>';
    metricsUpdateCount();
    if (metricsLatestPayload) metricsApplyData(metricsLatestPayload);
  }
  // run3-chart와 같은 형태의 작은 SVG 라인 차트를 그린다 - 필요하면 동시성 계단선을
  // 옅은 보조 축으로 겹쳐 그린다("동시 사용자 겹쳐 보기" 체크박스).
  // aiperf는 동시성처럼 "상태값"인 지표는 값이 바뀔 때만 MLflow에 점을 찍는다(안
  // 바뀌면 아예 기록 안 함) - 그래서 점들을 직선으로 그냥 이으면, 값이 한동안 그대로
  // 였던 구간(예: 램프업 후 목표 동시성에서 계속 유지)이 마치 서서히 변한 것처럼
  // 보이고, 다음 기록이 한참 뒤(예: 종료 시점 감소)에야 찍히면 그 사이가 급격한
  // 대각선처럼 보인다(실제로 재현해서 확인함). 계단식(step-after)으로 그려서 "다음
  // 기록 전까지는 그 값 그대로 유지"를 정확히 보여주고, 마지막 기록 이후 지금까지도
  // 이어지도록 오른쪽 끝(extendToT)까지 연장한다.
  // 연속값 지표(TTFT/ITL/처리량 등)는 점들을 직선(polyline)으로만 이으면 각 점마다 꺾여서
  // 들쭉날쭉해 보인다는 지적으로 곡선(스플라인)을 넣었는데, 처음 쓴 방식(Catmull-Rom)은
  // 점 간격이 고르지 않거나 값이 급하게 튀면 제어점이 시간축 뒤쪽으로 넘어가면서 선이
  // 실제로 원(고리) 모양으로 꼬여버리는 문제가 실측 확인됐다 - x(시간)는 항상 증가해야
  // 하는데 곡선이 잠깐 x가 줄어드는 방향으로 휘어버린 것. "단조(monotone) 3차 에르미트
  // 스플라인"으로 바꿔서 이 문제를 근본적으로 없앤다 - 각 구간의 베지어 제어점 x좌표가
  // 항상 그 구간의 시작/끝 x 사이(정확히 1/3, 2/3 지점)로만 고정되므로 x가 절대 뒤로
  // 안 간다. 동시에 기울기(tangent)를 인접 구간 기울기에 맞게 제한해서(Fritsch-Carlson)
  // 실제 데이터에 없는 오버슈트(가짜 봉우리/골짜기)도 안 생긴다.
  function smoothPathFromPoints(pts) {
    const n = pts.length;
    if (n === 0) return "";
    if (n === 1) return `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
    if (n === 2) return `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)} L${pts[1].x.toFixed(1)},${pts[1].y.toFixed(1)}`;

    const slope = new Array(n - 1);
    for (let i = 0; i < n - 1; i++) {
      const h = pts[i + 1].x - pts[i].x;
      slope[i] = h !== 0 ? (pts[i + 1].y - pts[i].y) / h : 0;
    }
    const m = new Array(n);
    m[0] = slope[0];
    m[n - 1] = slope[n - 2];
    for (let i = 1; i < n - 1; i++) {
      const a = slope[i - 1], b = slope[i];
      m[i] = (a === 0 || b === 0 || (a > 0) !== (b > 0)) ? 0 : (a + b) / 2;
    }
    for (let i = 0; i < n - 1; i++) {
      if (slope[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
      const a = m[i] / slope[i], b = m[i + 1] / slope[i];
      const s = a * a + b * b;
      if (s > 9) {
        const tau = 3 / Math.sqrt(s);
        m[i] = tau * a * slope[i];
        m[i + 1] = tau * b * slope[i];
      }
    }

    let d = `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < n - 1; i++) {
      const x0 = pts[i].x, y0 = pts[i].y, x1 = pts[i + 1].x, y1 = pts[i + 1].y;
      const h = x1 - x0;
      const c1x = x0 + h / 3, c1y = y0 + (m[i] * h) / 3;
      const c2x = x1 - h / 3, c2y = y1 - (m[i + 1] * h) / 3;
      d += ` C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`;
    }
    return d;
  }
  function stepLinePoints(pts, xFn, yFn, extendToT) {
    const out = [];
    pts.forEach((p, i) => {
      if (i > 0) out.push(`${xFn(p.t)},${yFn(pts[i - 1].v)}`);
      out.push(`${xFn(p.t)},${yFn(p.v)}`);
    });
    if (extendToT != null && pts.length) {
      out.push(`${xFn(extendToT)},${yFn(pts[pts.length - 1].v)}`);
    }
    return out.join(" ");
  }
  // vuser/동시성 카드는 "지금까지 관측된 최댓값"으로 y축을 맞추면, 램프업 도중(아직 목표치에
  // 못 미친 상태)인데도 그래프가 매번 자기 칸 꼭대기까지 꽉 차 보여서 "이미 다 올라갔다"는
  // 착시를 일으킨다(사용자 제보: "시작부터 10으로 바로 시작하는 것처럼 보임" - 실제 원본
  // MLflow 데이터는 1→10까지 20초에 걸쳐 정상적으로 계단식 증가함을 직접 확인함). 목표
  // 동시성을 알고 있으면 y축 상한을 그 값으로 고정해서, 램프 진행률이 눈에 보이는 높이로
  // 정직하게 나타나게 한다.
  // el의 실제 렌더링 크기를 그대로 SVG viewBox로 쓸 수 있게 재준다 - 화면이 안 보이는
  // 상태(예: 실행 화면이 아닌 다른 화면을 보는 동안)면 clientWidth/Height가 0이 되므로
  // 그런 경우엔 null을 돌려줘서 metricsBuildChartSvg가 기본 크기(600x110)로 대체하게 한다.
  function chartBoxFor(el) {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 10 && r.height > 10 ? { w: r.width, h: r.height } : null;
  }
  function metricsBuildChartSvg(points, concurrencyPoints, isStepMetric, targetMax, entry, box) {
    // 확대 팝업은 사용자가 세로로 마음대로 늘릴 수 있게 됐는데, viewBox 종횡비가 고정
    // (600x110)이면 SVG가 항상 그 비율을 유지한 채로만 커져서(letterbox) 세로로는 안
    // 커지는 것처럼 보인다 - 실제 컨테이너 픽셀 크기를 그대로 viewBox로 써서
    // (preserveAspectRatio="none"과 함께) 어떤 종횡비로 늘려도 꽉 채워지게 한다. 작은
    // 카드는 box를 안 넘기므로 기존 600x110 그대로다.
    // viewBox 단위가 이제 실제 화면 픽셀과 1:1이므로(위 이유), font-size/선 굵기는
    // 컨테이너 크기에 비례해서 키우면 안 된다 - 그러면 확대 팝업에서 눈금 글자가
    // 30px 넘게 나오는 문제가 실제로 재현됐다. 나머지 UI 텍스트(예: 설명 문구 12.5px)와
    // 비슷하게, 그래프 크기와 무관하게 항상 같은 실제 픽셀 크기를 쓴다.
    const W = (box && box.w) || 600;
    const H = (box && box.h) || 110;
    const padL = 36, padR = 10, padT = 10, padB = 18;
    const fontSize = 11;
    const lineW = 2;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    if (!points.length) return '<p class="hint" style="margin:0;font-size:11px">데이터 대기 중...</p>';
    // 점이 화면 가로 픽셀보다 훨씬 많으면(요청 기록 수만~수십만 건) 픽셀 구간마다 최소/최대 점만 남긴다 -
    // 모양(튀는 값 포함)은 그대로이고 SVG 경로 길이와 그리기 시간만 줄어든다.
    if (!isStepMetric) points = downsampleMinMax(points, Math.max(200, Math.round(plotW)));
    const t0 = points[0].t, t1 = points[points.length - 1].t || t0 + 1;
    const span = Math.max(1, t1 - t0);
    const x = (t) => padL + ((t - t0) / span) * plotW;
    const vMaxRaw = Math.max(arrMax(points.map((p) => p.v)), 0.001);
    const vMax = (isStepMetric && targetMax) ? Math.max(targetMax, vMaxRaw) * 1.1 : vMaxRaw * 1.1;
    const y = (v) => padT + plotH - (v / vMax) * plotH;
    const lineD = isStepMetric
      ? stepLinePoints(points, x, y, t1)
      : smoothPathFromPoints(points.map((p) => ({ x: x(p.t), y: y(p.v) })));
    let overlay = "";
    const showOverlay = document.getElementById("metrics-overlay-concurrency")?.checked;
    if (showOverlay && concurrencyPoints && concurrencyPoints.length) {
      const cMax = targetMax
        ? Math.max(targetMax, arrMax(concurrencyPoints.map((p) => p.v))) * 1.1
        : Math.max(arrMax(concurrencyPoints.map((p) => p.v)), 1) * 1.1;
      const cy = (v) => padT + plotH - (v / cMax) * plotH;
      const cLine = stepLinePoints(concurrencyPoints, x, cy, t1);
      overlay = `<polyline points="${cLine}" fill="none" stroke="var(--color-accent-800)" stroke-width="1.5" opacity="0.55" stroke-dasharray="3,2" />`;
    }
    // 눈금(Y: 값 3단계, X: 경과 시간 시작/끝) - entry가 있으면 그 지표의 실제 단위/스케일로
    // 표시하고(예: ms), 없으면(오버레이 등 부차적 호출) 그냥 반올림한 숫자로 표시한다.
    const fmtV = (v) => (entry ? metricsFormatValue(v, entry) : (Math.round(v * 10) / 10).toLocaleString());
    const fmtT = (sec) => (sec < 60 ? `${Math.round(sec)}s` : formatMinSec(sec));
    const yGrid = [0, 0.5, 1].map((frac) => {
      const v = (vMax / 1.1) * frac;
      const yy = y(v);
      return `<line x1="${padL.toFixed(1)}" y1="${yy.toFixed(1)}" x2="${(W - padR).toFixed(1)}" y2="${yy.toFixed(1)}" stroke="var(--color-divider)" stroke-width="1" opacity="${frac === 0 ? 0.9 : 0.35}" />
        <text x="${(padL - 5).toFixed(1)}" y="${yy.toFixed(1)}" text-anchor="end" dominant-baseline="middle" font-size="${fontSize}" fill="var(--color-text)" opacity="0.7">${escapeHtml(fmtV(v))}</text>`;
    }).join("");
    const xGrid = `
      <text x="${padL.toFixed(1)}" y="${(H - 3).toFixed(1)}" text-anchor="start" font-size="${fontSize}" fill="var(--color-text)" opacity="0.65">0s</text>
      <text x="${(W - padR).toFixed(1)}" y="${(H - 3).toFixed(1)}" text-anchor="end" font-size="${fontSize}" fill="var(--color-text)" opacity="0.65">${escapeHtml(fmtT(span / 1000))}</text>
    `;
    const lineEl = isStepMetric
      ? `<polyline points="${lineD}" fill="none" stroke="var(--color-accent)" stroke-width="${lineW}" stroke-linejoin="round" />`
      : `<path d="${lineD}" fill="none" stroke="var(--color-accent)" stroke-width="${lineW}" stroke-linejoin="round" stroke-linecap="round" />`;
    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="width:100%;height:100%;display:block">
      ${yGrid}
      ${xGrid}
      ${overlay}
      ${lineEl}
    </svg>`;
  }
  // ms 단위 지표(TTFT/ITL/요청 전체 지연/응답시간 KPI)는 1초를 넘어가면 "10447ms"처럼
  // 자릿수만 늘어나 한눈에 읽기 어렵다 - formatMinSec과 같은 분/초 표기에 남는 ms만 덧붙인다.
  function formatLatencyMs(ms) {
    if (ms == null || isNaN(ms)) return "—";
    const total = Math.max(0, Math.round(ms));
    if (total < 1000) return `${total}ms`;
    const totalSec = Math.floor(total / 1000), remMs = total % 1000;
    const m = Math.floor(totalSec / 60), s = totalSec % 60;
    const secPart = m > 0 ? `${m}m ${s}s` : `${s}s`;
    return remMs ? `${secPart} ${remMs}ms` : secPart;
  }
  function metricsFormatValue(v, entry) {
    if (v == null || isNaN(v)) return "—";
    const scaled = v * entry.scale;
    if (entry.unit === "ms") return formatLatencyMs(scaled);
    return (scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10).toLocaleString();
  }
  // ms 단위는 formatLatencyMs가 이미 "13s 372ms"처럼 단위 글자를 값 안에 박아서 돌려주므로,
  // 카드 맨 위 "지금 값"에 entry.unit을 또 붙이면 "13s 372ms ms"처럼 두 번 나온다(실제
  // 버그로 확인됨, 스크린샷 제보). ms가 아닌 단위(req/s, tok/s 등)만 따로 붙여준다.
  function metricsFormatValueWithUnit(v, entry) {
    const formatted = metricsFormatValue(v, entry);
    if (formatted === "—") return formatted;
    return entry.unit === "ms" ? formatted : `${formatted} ${entry.unit}`;
  }
  // aiperf의 동시성 램프는 항상 선형(1 -> 목표치, 총 ramp초 동안 1명씩 균등 간격 증가)이다
  // (runner.py의 _create_rampers가 RampType.LINEAR를 고정으로 씀 - CLI에 별도 전략 선택
  // 플래그가 없음). MLflow가 이 값을 실시간으로도 주지만, 워밍업 뒤에 프로파일링이 이어지는
  // 실행에서는 aiperf의 MLflow 내보내기가 램프 중간값들을 한꺼번에 모았다가 한 시각에
  // 몰아서 보내는 현상이 실측으로 확인됐다(1~10이 전부 똑같은 타임스탬프로 찍힘) - 그 배치가
  // 도착하는 순간 화면 숫자가 실제보다 훨씬 이르게 목표치로 튀어 보인다. 그 순간에도 우리가
  // 아는 건 "지금이 램프 시작 후 몇 초째인지"뿐이므로, 같은 공식으로 "이론상 지금 있어야
  // 할 값"을 직접 계산해서 실측치와 min을 취한다 - 이러면 (a) 배치가 일찍 튀어도 이론상
  // 아직 못 왔어야 할 값 이상으로는 절대 안 보여주고, (b) 서버가 못 따라가서 실측치가 이론치
  // 보다 낮은 진짜 문제 상황은 여전히 그대로(작은 쪽이 이기므로) 화면에 드러난다.
  function estimateRampLevel(elapsedSec, target, rampSec) {
    if (!target || target <= 1 || !rampSec || rampSec <= 0) return target;
    if (elapsedSec <= 0) return 1;
    if (elapsedSec >= rampSec) return target;
    return Math.min(target, Math.floor((elapsedSec * (target - 1)) / rampSec) + 1);
  }
  function currentVuserEstimate(realValue) {
    const cfg = state.runConfig || state.config;
    const target = Number(cfg["concurrency"]) || null;
    if (!target) return { value: realValue, target: null };
    const rampSec = Number(cfg["concurrency-ramp-duration"]) || 0;
    if (!rampSec || !state.runProfilingStartedAt) return { value: realValue, target };
    const elapsedSec = (Date.now() - state.runProfilingStartedAt) / 1000;
    const estimate = estimateRampLevel(elapsedSec, target, rampSec);
    const value = realValue != null ? Math.min(estimate, Math.max(realValue, 0)) : estimate;
    return { value, target };
  }
  // 카드를 하나씩 열어보지 않아도 바로 보이는 5개 핵심 숫자(사용자 요청) - 이미
  // metricsApplyData가 카드마다 쓰는 같은 raw 시리즈(completed/errors/tps/e2eSec)에서
  // 마지막 값만 뽑아서 크게 보여준다. 별도 서버 조회 없이 이미 오고 있는 SSE 데이터로 채운다.
  function metricsUpdateKpiStrip(metrics) {
    const strip = document.getElementById("metrics-kpi-strip");
    if (!strip) return;
    const lastOf = (pts) => (pts && pts.length ? pts[pts.length - 1].v : null);
    const vuserEst = currentVuserEstimate(lastOf(metrics.vusers));
    const vusers = vuserEst.value;
    const targetConc = vuserEst.target;
    // aiperf의 requests.completed 카운터는 "성공"이 아니라 "응답이 돌아온 요청 수(성공+실패
    // 포함)"다 - 에러난 요청도 도착은 했으니 completed를 그대로 증가시키고, 거기에 더해
    // errors도 따로 증가시킨다(timing/phase/credit_counter.py의 increment_returned 직접 확인:
    // else 분기에서 무조건 _requests_completed += 1 한 뒤, errored일 때만 추가로
    // _request_errors += 1). 그래서 completed를 그대로 "Passed Transactions"에 쓰면 실패한
    // 요청까지 합산돼 보인다는 게 실사용에서 확인됨 - 진짜 성공 건수는 completed에서 errors를
    // 뺀 값이다.
    const completedRaw = lastOf(metrics.completed);
    const failed = lastOf(metrics.errors);
    const passed = completedRaw != null ? Math.max(0, completedRaw - (failed || 0)) : null;
    const tps = lastOf(metricsDeriveRate(metrics.completed || []));
    const toks = lastOf(metrics.tps);
    const e2e = lastOf(metrics.e2eSec);
    const latencyMs = e2e != null ? e2e * 1000 : null;
    const setKpi = (key, text, warn) => {
      const el = strip.querySelector(`[data-kpi="${key}"] [data-role="value"]`);
      if (!el) return;
      el.textContent = text;
      el.classList.toggle("has-value", !!warn);
    };
    setKpi("vusers", vusers != null ? `${Math.round(vusers)}${targetConc ? " / " + targetConc : ""}` : "—");
    setKpi("passed", passed != null ? Math.round(passed).toLocaleString() : "—");
    setKpi("failed", failed != null ? Math.round(failed).toLocaleString() : "—", failed != null && failed > 0);
    setKpi("tps", tps != null ? tps.toFixed(1) : "—");
    setKpi("toks", toks != null ? Math.round(toks).toLocaleString() : "—");
    setKpi("latency", formatLatencyMs(latencyMs));
    // 실행 중에도 누적 오류 건수만큼은 실시간으로 보여준다(이미 폴링 중인 값 재사용) -
    // 각 오류의 실제 메시지는 aiperf가 실행이 끝나야 만드는 error_summary에만 있어서
    // (개별 실패는 실시간 텍스트 로그로 안 남음, records/record_processor_service.py 확인)
    // 지금은 건수만, 메시지 카드는 완료 시점(renderRun3ErrorBox 다른 호출부)에 채워진다.
    if (!state.finalErrorSummaryReceived) renderRun3ErrorBox(null, failed);
  }
  // "Errors" 박스 한 칸을 만든다 - 실행 중 화면과 지난 결과 상세 화면이 똑같이 재사용.
  function renderErrorCellsHtml(errorSummary) {
    if (!errorSummary || !errorSummary.length) {
      return '<div class="run3-error-placeholder">실행이 끝나면 실패 원인이 여기에 표시됩니다.</div>';
    }
    const sorted = [...errorSummary].sort((a, b) => (b.count || 0) - (a.count || 0));
    return sorted.map((e) => {
      const d = e.error_details || {};
      const codeType = [d.code, d.type].filter((v) => v != null && v !== "").join(" · ");
      const fullMsg = String(d.message || "(메시지 없음)");
      const msg = fullMsg.length > 500 ? fullMsg.slice(0, 500) + "…" : fullMsg;
      return `<div class="run3-error-cell">
        <div><span class="run3-error-cell-count">${e.count || 0}건</span>${codeType ? ` · ${escapeHtml(codeType)}` : ""}</div>
        <div class="run3-error-cell-msg" title="${escapeHtml(fullMsg)}">${escapeHtml(msg)}</div>
      </div>`;
    }).join("");
  }
  // errorSummary(완료 후 확정)가 있으면 그걸, 없으면 liveCount(실행 중 실시간 폴링값)만
  // 보여준다 - 실행 중엔 "몇 건 실패했는지"까지만 알 수 있고 "왜"는 완료돼야 나온다.
  // diagnosis(선택)는 diagnoseRun이 찾은 알려진 실패 패턴(포트 충돌, SSL 인증서 등) -
  // error_summary와 같은 "왜 실패했는지" 목적이라 같은 박스 위쪽에 같이 보여준다.
  function renderRun3ErrorBox(errorSummary, liveCount, diagnosis) {
    const box = document.getElementById("run3-error-box");
    const badge = document.getElementById("run3-error-count-badge");
    const grid = document.getElementById("run3-error-box-grid");
    if (!box) return;
    const hasDiagnosis = diagnosis && diagnosis.length;
    const total = (errorSummary && errorSummary.length)
      ? errorSummary.reduce((sum, e) => sum + (e.count || 0), 0)
      : (liveCount || 0);
    if (!total && !hasDiagnosis) { box.classList.add("hidden"); return; }
    box.classList.remove("hidden");
    if (badge) badge.textContent = total ? `${Math.round(total).toLocaleString()}건` : "";
    const diagHtml = hasDiagnosis ? diagnosis.map((d) => `
      <div class="run3-error-cell" style="grid-column:1/-1">
        <div><b>${d.level === "error" ? "✗" : "⚠"} ${escapeHtml(d.title)}</b></div>
        <div class="run3-error-cell-msg" style="max-height:none">${escapeHtml(d.explain)}${d.options && d.options.length ? ` (관련 옵션: ${d.options.map((o) => "--" + o).join(", ")})` : ""}</div>
      </div>`).join("") : "";
    if (grid) grid.innerHTML = diagHtml + renderErrorCellsHtml(errorSummary);
  }
  // "동시 사용자 겹쳐 보기" 오버레이 + 계단식(step) 렌더링 대상 - vuser 수(세션 기준)가
  // 실제 활성 사용자를 더 정확히 반영하므로(멀티턴 세션은 요청 수 기준 concurrency보다 낮게
  // 보일 수 있음) 오버레이 기준선은 이 값을 쓴다. 두 카드 다 자기 자신을 자기 위에 겹쳐
  // 그릴 필요는 없으니 오버레이에서는 제외한다.
  function isConcurrencyLikeKey(key) { return key === "vusers" || key === "concurrency"; }
  // 카드 그래프(과거 이력)에도 KPI와 같은 논리를 적용한다 - 워밍업 뒤 배치로 몰려온 점들은
  // 전부 같은(이른) 타임스탬프를 달고 있어도, "그 시각 기준 이론상 최대치"를 넘는 값은 어차피
  // 아직 왔을 리 없는 값이니 그 이상으로는 그리지 않는다.
  function clampConcurrencyPoints(pts, target, rampSec, profilingStartedAt) {
    if (!target || !rampSec || !profilingStartedAt) return pts;
    return pts.map((p) => {
      const elapsedSec = (p.t - profilingStartedAt) / 1000;
      const ceiling = estimateRampLevel(elapsedSec, target, rampSec);
      return p.v > ceiling ? { ...p, v: ceiling } : p;
    });
  }
  function metricsApplyData(payload) {
    metricsLatestPayload = payload;
    const metrics = payload.metrics || {};
    metricsUpdateKpiStrip(metrics);
    const runCfg = state.runConfig || state.config;
    const targetConc = Number(runCfg["concurrency"]) || null;
    const rampSec = Number(runCfg["concurrency-ramp-duration"]) || 0;
    const concPts = clampConcurrencyPoints(
      metricsFilterPoints(metrics.vusers || []), targetConc, rampSec, state.runProfilingStartedAt
    );
    for (const entry of METRICS_CATALOG) {
      const card = document.querySelector(`[data-metric-card="${entry.key}"]`);
      if (!card) continue;
      const rawPts = entry.derived
        ? metricsDeriveRate(metrics.completed || [])
        : (metrics[entry.key] || []);
      let pts = metricsFilterPoints(rawPts);
      if (isConcurrencyLikeKey(entry.key)) pts = clampConcurrencyPoints(pts, targetConc, rampSec, state.runProfilingStartedAt);
      const values = pts.map((p) => p.v * entry.scale);
      const stats = metricsStats(values);
      card.querySelector('[data-role="value"]').textContent = stats ? metricsFormatValueWithUnit(pts[pts.length - 1].v, entry) : "—";
      card.querySelector('[data-role="avg"]').textContent = stats ? metricsFormatValue(stats.avg / entry.scale, entry) : "—";
      card.querySelector('[data-role="min"]').textContent = stats ? metricsFormatValue(stats.min / entry.scale, entry) : "—";
      card.querySelector('[data-role="max"]').textContent = stats ? metricsFormatValue(stats.max / entry.scale, entry) : "—";
      card.querySelector('[data-role="p95"]').textContent = stats ? metricsFormatValue(stats.p95 / entry.scale, entry) : "—";
      const chartHost = card.querySelector('[data-role="chart"]');
      chartHost.innerHTML = metricsBuildChartSvg(pts, isConcurrencyLikeKey(entry.key) ? null : concPts, isConcurrencyLikeKey(entry.key), targetConc, entry, chartBoxFor(chartHost));
    }
    if (payload.mlflowTrackingUri) {
      const link = document.getElementById("metrics-mlflow-link");
      if (link) {
        // experiment_id까지 있으면 이 run의 상세 페이지로 바로 연결한다(MLflow UI
        // 경로: /#/experiments/{expId}/runs/{runId}) - 없으면 트래킹 서버 첫 화면으로만.
        link.href = (payload.mlflowRunId && payload.mlflowExperimentId)
          ? `${payload.mlflowTrackingUri.replace(/\/+$/, "")}/#/experiments/${payload.mlflowExperimentId}/runs/${payload.mlflowRunId}`
          : payload.mlflowTrackingUri;
      }
    }
    const runStatusEl = document.getElementById("metrics-run-status");
    if (runStatusEl && run3El("run3-progress-label")) runStatusEl.textContent = run3El("run3-progress-label").textContent;
    renderExpandedChart();
  }

  // ── 지표 카드 확장 보기 ──────────────────────────────────────────────────
  // 작은 카드 안 그래프는 그래프를 판단하기엔 너무 작다는 지적에 따라, 카드 제목 옆
  // 확장 버튼으로 같은 그래프를 큰 팝업에 다시 그려서 보여준다. metricsBuildChartSvg가
  // 이미 viewBox 기반이라(고정 픽셀이 아님) 컨테이너만 크게 주면 그대로 확대돼서 그려진다 -
  // 그래프 자체를 다시 설계할 필요 없이 더 큰 그릇에 얹기만 하면 된다.
  // 실행 중 화면(live)과 "테스트 수행 결과"(history) 둘 다 같은 팝업 하나를 같이 쓴다 -
  // expandMode로 지금 어느 쪽 데이터를 그려야 하는지만 구분한다.
  let expandMode = null; // "live" | "history"
  let expandedMetricKey = null;
  function metricsRenderExpandedLive() {
    if (!metricsLatestPayload) return;
    const entry = METRICS_CATALOG.find((m) => m.key === expandedMetricKey);
    if (!entry) return;
    const metrics = metricsLatestPayload.metrics || {};
    const runCfg = state.runConfig || state.config;
    const targetConc = Number(runCfg["concurrency"]) || null;
    const rampSec = Number(runCfg["concurrency-ramp-duration"]) || 0;
    const concPts = clampConcurrencyPoints(
      metricsFilterPoints(metrics.vusers || []), targetConc, rampSec, state.runProfilingStartedAt
    );
    const rawPts = entry.derived ? metricsDeriveRate(metrics.completed || []) : (metrics[entry.key] || []);
    let pts = metricsFilterPoints(rawPts);
    if (isConcurrencyLikeKey(entry.key)) pts = clampConcurrencyPoints(pts, targetConc, rampSec, state.runProfilingStartedAt);
    const values = pts.map((p) => p.v * entry.scale);
    const stats = metricsStats(values);
    const chartEl = document.getElementById("metric-expand-chart");
    if (chartEl) chartEl.innerHTML = metricsBuildChartSvg(pts, isConcurrencyLikeKey(entry.key) ? null : concPts, isConcurrencyLikeKey(entry.key), targetConc, entry, chartBoxFor(chartEl));
    const setText = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    setText("metric-expand-title", entry.label);
    setText("metric-expand-desc", entry.desc || "");
    setText("metric-expand-avg", stats ? metricsFormatValue(stats.avg / entry.scale, entry) : "—");
    setText("metric-expand-min", stats ? metricsFormatValue(stats.min / entry.scale, entry) : "—");
    setText("metric-expand-max", stats ? metricsFormatValue(stats.max / entry.scale, entry) : "—");
    setText("metric-expand-p95", stats ? metricsFormatValue(stats.p95 / entry.scale, entry) : "—");
  }
  function renderExpandedChart() {
    if (!expandedMetricKey) return;
    if (expandMode === "live") metricsRenderExpandedLive();
    else if (expandMode === "history") renderResultTsExpanded();
  }
  function openMetricExpand(key) {
    expandMode = "live";
    expandedMetricKey = key;
    document.getElementById("metric-expand-modal")?.classList.remove("hidden");
    renderExpandedChart();
  }
  function closeMetricExpand() {
    expandMode = null;
    expandedMetricKey = null;
    document.getElementById("metric-expand-modal")?.classList.add("hidden");
  }
  // 카드는 metricsRenderGrid()가 매번 innerHTML을 통째로 다시 그리므로, 개별 버튼에
  // 바로 리스너를 다는 대신 그리드 컨테이너 하나에 위임해서 다시 그려져도 계속 동작하게 한다.
  document.getElementById("metrics-grid")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-expand-metric]");
    if (btn) openMetricExpand(btn.dataset.expandMetric);
  });
  // 사용자가 팝업 박스 모서리를 드래그해서 크기를 바꾸면(resize:both, styles.css) 그
  // 순간의 실제 픽셀 크기로 그래프를 다시 그려야 세로로도 꽉 차게 커진다 - 네이티브
  // resize는 그 자체로 리렌더 이벤트를 안 주므로 ResizeObserver로 크기 변화를 감지한다.
  // 드래그 중 프레임마다 계속 불릴 수 있어 rAF로 한 프레임에 한 번만 다시 그리게 묶는다.
  let expandResizePending = false;
  const metricExpandChartEl = document.getElementById("metric-expand-chart");
  if (metricExpandChartEl && typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      if (expandResizePending) return;
      expandResizePending = true;
      requestAnimationFrame(() => {
        expandResizePending = false;
        renderExpandedChart();
      });
    }).observe(metricExpandChartEl);
  }
  document.getElementById("metric-expand-close")?.addEventListener("click", closeMetricExpand);
  document.getElementById("metric-expand-modal")?.addEventListener("click", (e) => {
    if (e.target.id === "metric-expand-modal") closeMetricExpand();
  });

  function metricsSetHeader(config) {
    const title = document.getElementById("metrics-title");
    if (title) title.textContent = ((config["model-names"] || "").split(/[,\n]/)[0] || "벤치마크 지표").trim();
    // aiperf 자체가 --streaming이 꺼진 실행은 TTFT/ITL을 아예 계산하지 않는다
    // (metrics/types/ttft_metric.py: MetricFlags.STREAMING_TOKENS_ONLY) - 이 실행의
    // 실제 설정을 보고, 해당 안 되는 카드는 체크리스트에서부터 막는다.
    metricsStreamingEnabled = config["streaming"] === "true" || config["streaming"] === true;
    metricsRenderChecklist();
    metricsRenderGrid();
  }
  document.getElementById("metrics-search")?.addEventListener("input", metricsRenderChecklist);
  document.querySelectorAll('input[name="metrics-window"]').forEach((r) => {
    r.addEventListener("change", () => {
      metricsWindowSec = r.value === "30" ? 30 : null;
      if (metricsLatestPayload) metricsApplyData(metricsLatestPayload);
    });
  });
  document.querySelectorAll('input[name="metrics-cols"]').forEach((r) => {
    r.addEventListener("change", () => {
      const grid = document.getElementById("metrics-grid");
      if (grid) grid.className = "metrics-grid cols-" + r.value;
    });
  });
  document.getElementById("metrics-overlay-concurrency")?.addEventListener("change", () => {
    if (metricsLatestPayload) metricsApplyData(metricsLatestPayload);
  });

  // 실행 로그(#run-log) 버퍼링/에러 배너 - 새로 실행을 시작할 때(클릭 핸들러, 아래)와
  // SSE에 재연결할 때(connectRunStream) 둘 다에서 써야 해서 두 스코프 모두가 볼 수 있게
  // 최상위에 둔다(예전엔 connectRunStream 안에만 있어서 클릭 핸들러의 clearRunErrorBanner()
  // 호출이 ReferenceError로 죽는 바람에 "실행"을 눌러도 아예 시작조차 안 되는 회귀가 있었다).
  const logEl = document.getElementById("run-log");
  // logEl.textContent += text 는 누적된 내용이 커질수록 매번 전체를 다시 직렬화해야 해서
  // O(n^2)로 느려진다 - 대시보드 모드처럼 몇 분간 계속 텍스트가 쌓이는 경우 실제로 이것
  // 때문에 브라우저 탭이 응답 없음 상태가 되는 게 재현됐다. appendChild + createTextNode로
  // 바꿔서 많이 개선됐지만(수십 초 -> 수 분), 노드 개수만 제한하는 걸로는 부족했다 - 총
  // 글자 수 자체가 계속 커지면 scrollHeight를 읽을 때마다(강제 동기 레이아웃) 브라우저가
  // 이 거대한 <pre> 블록 전체의 줄바꿈/레이아웃을 다시 계산해야 해서 그 비용도 같이 커진다.
  // 그래서 총 글자 수를 직접 추적해서 확실한 상한선 아래로 계속 잘라내고(최근 로그만
  // 유지 - 어차피 실시간 tail 용도라 오래된 건 결과 폴더의 콘솔 로그 파일에 그대로 남음),
  // 스크롤 강제 레이아웃도 rAF로 한 프레임에 한 번으로 묶는다.
  // 상한값은 일반 cmd.exe 기본 화면 버퍼(80열 x 300줄 ≈ 24,000자) 정도를 기준으로 삼아
  // 사양 낮은 PC에서도 안전하게 여유를 뒀다 - 화면에서 잘려나가도 실제 로그는 결과
  // 폴더의 콘솔 로그 파일에 그대로 남으므로 내용이 사라지는 건 아니다.
  const LOG_MAX_CHARS = 30000;
  const LOG_TRIM_TO_CHARS = 15000;
  let logCharCount = 0;
  let logScrollScheduled = false;
  // Error banner (replaces raw terminal validation error box)
  let _errBuf = "";
  let _errCapturing = false;
  function showRunErrorBanner(msg) {
    let banner = document.getElementById("run-error-banner");
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "run-error-banner";
      banner.style.cssText = "margin:0 0 10px;padding:11px 14px;border:1px solid var(--color-bad);border-left:3px solid var(--color-bad);background:color-mix(in srgb,var(--color-bad) 8%,transparent);font-size:12.5px;line-height:1.6;display:flex;gap:10px;align-items:flex-start";
      logEl.parentNode.insertBefore(banner, logEl);
    }
    // 로그 원문은 HTML로 해석하지 않는다(대상 서버가 돌려준 오류 본문에 태그가 섞여 있으면 그대로 실행될 수 있다).
    banner.innerHTML = `<span style="color:var(--color-bad);flex:none;font-weight:700">✕</span><div><strong style="display:block;margin-bottom:3px">실행 오류</strong><span data-role="msg" style="color:color-mix(in srgb,var(--color-text) 70%,transparent);white-space:pre-wrap"></span></div>`;
    banner.querySelector('[data-role="msg"]').textContent = String(msg);
    banner.style.display = "flex";
  }
  function clearRunErrorBanner() {
    const b = document.getElementById("run-error-banner");
    if (b) b.style.display = "none";
  }
  function appendLog(text) {
    // Intercept validation error box-drawing block and show as styled banner
    _errBuf += text;
    if (_errBuf.includes("Error Running AIPerf System") || _errCapturing) {
      _errCapturing = true;
      // Wait until we have the closing line
      if (_errBuf.includes("└") || _errBuf.includes("https://errors.pydantic.dev")) {
        // Extract meaningful lines (strip box chars)
        const lines = _errBuf.split("\n")
          .map(l => l.replace(/^[│┌└─\s]+/, "").replace(/[│\s]+$/, "").trim())
          .filter(l => l && !l.startsWith("Error Running") && !l.startsWith("─") && !l.startsWith("http"));
        showRunErrorBanner(lines.join("\n"));
        _errBuf = "";
        _errCapturing = false;
        return; // suppress from raw log
      }
      if (_errBuf.length > 2000) { _errBuf = ""; _errCapturing = false; } // safety
      return; // still accumulating
    }
    _errBuf = "";
    logEl.appendChild(document.createTextNode(text));
    logCharCount += text.length;
    if (logCharCount > LOG_MAX_CHARS) {
      while (logCharCount > LOG_TRIM_TO_CHARS && logEl.firstChild) {
        logCharCount -= logEl.firstChild.textContent.length;
        logEl.removeChild(logEl.firstChild);
      }
    }
    if (!logScrollScheduled) {
      logScrollScheduled = true;
      requestAnimationFrame(() => {
        logScrollScheduled = false;
        logEl.scrollTop = logEl.scrollHeight;
      });
    }
  }

  document.getElementById("btn-run").addEventListener("click", async () => {
    document.getElementById("run-log").textContent = "";
    clearRunErrorBanner();
    stopRunProgress();
    document.getElementById("run-progress-graph").innerHTML = '<p class="hint">AIPerf 시스템 준비 중... (모델/데이터셋 로딩, 포트 바인딩 등) 실제 요청 전송이 시작되면 진행 그래프가 나타납니다.</p>';
    document.getElementById("run-diagnosis").innerHTML = "";
    setStatus("running");
    run3Reset();
    run3SetHeader(state.config);

    const wantDashboard = getUseDashboard();
    const termWrap = document.getElementById("run-terminal-wrap");
    let ptySize;
    if (wantDashboard) {
      termWrap.classList.remove("hidden");
      const t = ensureTerminal();
      t.reset();
      try { fitAddon.fit(); } catch {}
      ptySize = { cols: t.cols, rows: t.rows };
    } else {
      termWrap.classList.add("hidden");
    }

    // 홈 화면 "오늘 배포로 느려졌나?"(재실행) 카드가 startRegressionRerun()에서 이 값을
    // 미리 세팅해두고 이 버튼을 대신 눌러준다 - 서버가 그 실행의 저장된 스냅샷(run_config.json)
    // 으로 config/args를 통째로 대체하므로 여기서 보내는 config/commandOverride는 무시된다.
    const rerunFromDir = state.rerunFromDir || undefined;
    state.rerunFromDir = null;
    const res = await fetch("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config: state.config, autoTimestampFolder: getAutoTimestampFolder(), useDashboard: wantDashboard, ptySize, commandOverride: state.commandOverride, rerunFromDir }),
    });
    const data = await res.json();
    if (!res.ok) {
      setStatus("error");
      document.getElementById("run-log").textContent = data.error || "실행 요청이 거부됐습니다.";
      return;
    }
    state.currentRunId = data.runId;
    document.getElementById("run-command").textContent = data.command;
    state.lastRunCommand = data.command;
    if (document.getElementById("run3-cmd-text")) document.getElementById("run3-cmd-text").textContent = data.command;

    // "MLflow에서 열기" 링크는 metricsApplyData()가 실시간 지표 SSE 이벤트를 받아야만
    // href를 채운다 - 그 이벤트가 한 번도 안 오면(라이브 스트리밍이 안 걸렸거나 아직
    // 도착 전이면) 기본 href="#"가 그대로 남아서, target="_blank"로 열어도 "현재 페이지
    // 그 자체"(즉 제어판 자기 자신, 여기서는 4500번 포트)가 새 탭으로 열리는 것처럼
    // 보인다 - 실제 보고된 증상과 일치. 최소한 설정된 MLflow 서버 주소로는 바로
    // 연결되도록, 실행 시작 시점에 --mlflow-tracking-uri 값으로 미리 채워둔다(나중에
    // 실시간 데이터가 오면 metricsApplyData가 특정 run 페이지로 다시 덮어씀).
    const mlflowLinkEl = document.getElementById("metrics-mlflow-link");
    if (mlflowLinkEl) {
      const trackingUri = state.config["mlflow-tracking-uri"];
      mlflowLinkEl.href = trackingUri || "#";
    }

    connectRunStream(data.runId);
  });

  // btn-run 클릭 직후(새로 실행 시작) 뿐 아니라, 진행 중이던 실행 화면에서 F5로
  // 새로고침했을 때(아래 init()의 /api/active-run 확인)도 이 함수 하나로 재연결한다 -
  // 서버의 SSE "init" 이벤트가 backlog/현재 상태/config를 그대로 다시 보내주므로 새로
  // 시작하든 재접속이든 처리 로직이 동일하다.
  function connectRunStream(runId) {
    if (state.es) state.es.close();
    const es = new EventSource(`/api/run/${runId}/stream`);
    state.es = es;
    const termWrap = document.getElementById("run-terminal-wrap");
    // 이 실행 전용으로 로그 버퍼 상태를 초기화한다 - logEl/appendLog/showRunErrorBanner 등은
    // 클릭 핸들러와 공유해야 해서 최상위로 옮겨졌다(위 주석 참고).
    logCharCount = 0;
    logScrollScheduled = false;
    _errBuf = "";
    _errCapturing = false;
    clearRunErrorBanner();
    let runConfig = null;
    // 프로세스가 뜬 시각(startedAt)이 아니라, 실제로 요청 전송이 시작된 시각
    // ("AIPerf System is PROFILING" 로그 기준, 서버가 "phase" 이벤트로 알려줌)을
    // 진행률 그래프의 t=0으로 쓴다 - CONFIGURING 단계(모델/데이터셋 로딩, 포트 재시도 등)는
    // 부하 프로파일과 무관한 대기 시간이라 여기 포함시키면 그래프가 실제와 어긋난다.
    let runProfilingStartedAt = null;
    es.addEventListener("init", (e) => {
      const payload = JSON.parse(e.data);
      // "결과 폴더 열기"는 이제 이 값(서버가 실제로 spawn한 args에서 뽑은 절대경로)만
      // 쓴다 - config["output-artifact-dir"]는 사용자가 직접 지정 안 했으면 애초에 비어
      // 있고(자동 기본 경로는 command-builder.js buildArgs 안에서만 계산되고 반환되는 args
      // 배열에만 반영될 뿐 그 결과가 config 객체로 다시 채워지지 않음), state.runConfig로
      // 바꿔도 여전히 못 찾는 게 당연했다 - 진짜 원인은 "어느 config를 볼까"가 아니라
      // 애초에 output-artifact-dir이 config 어디에도 없었다는 것(사용자가 계속 같은 에러를
      // 재현해서 재조사 후 확인).
      if (payload.artifactDir) state.runArtifactDir = payload.artifactDir;
      // 새로고침 등으로 "실행 중이던" 화면에 재접속하는 경우, 아래 분기 중 status==="running"
      // 쪽은 setStatus()를 안 부르므로(기존 로직 - 재접속 시엔 배지를 새로 세팅할 필요가 없다고
      // 봤던 부분) 사이드바 "실행" 메뉴 표시 여부만 별도로 여기서 확실히 맞춰준다.
      const navRunLink = document.getElementById("nav-run-link");
      if (navRunLink) navRunLink.classList.toggle("hidden", payload.status !== "running");
      if (payload.command) {
        state.lastRunCommand = payload.command;
        document.getElementById("run-command").textContent = payload.command;
        if (document.getElementById("run3-cmd-text")) document.getElementById("run3-cmd-text").textContent = payload.command;
      }
      const backlog = payload.backlog || "";
      // Filter error box from backlog too
      if (backlog.includes("Error Running AIPerf System")) {
        const lines = backlog.split("\n")
          .map(l => l.replace(/^[│┌└─\s]+/, "").replace(/[│\s]+$/, "").trim())
          .filter(l => l && !l.startsWith("Error Running") && !l.startsWith("─") && !l.startsWith("http"));
        showRunErrorBanner(lines.join("\n"));
        logEl.textContent = backlog.replace(/[\s\S]*?Error Running AIPerf System[\s\S]*?└[─]+┘?\n?/g, "");
      } else {
        logEl.textContent = backlog;
      }
      if (payload.config) { run3SetHeader(payload.config); metricsSetHeader(payload.config); }
      if (payload.gpuLatest && payload.gpuLatest.length) renderGpuTelemetry(payload.gpuLatest);
      // 서버가 실제로 PTY(대시보드)로 실행했는지 최종 판단한다 - docker 모드거나 pty 모듈이
      // 없으면 체크박스를 켰어도 서버가 평문 방식으로 대체 실행했을 수 있어 이 값을 믿는다.
      // run3IngestLogChunk가 이 플래그를 보고 원본 텍스트를 버릴지 정하므로 그 호출보다 먼저 정한다.
      run3PtyMode = !!payload.usePty;
      if (backlog) run3IngestLogChunk(backlog); // 진행률/타이머는 renderRunProgressOnce가 별도로 맡는다(아래 참고)
      renderRunDiagnosis(payload.diagnosis, payload.errorSummary);
      if (payload.usePty) {
        termWrap.classList.remove("hidden");
        const t = ensureTerminal();
        if (payload.termBacklog) t.write(payload.termBacklog);
      } else {
        termWrap.classList.add("hidden");
      }
      run3UpdateLogVisibility();
      // state.runConfig는 "결과 폴더 열기"를 비롯해 여러 곳이 state.config보다 우선해서 쓰는
      // "이 실행 실제 설정" 값이다(위 주석 참고) - payload.config가 있으면 아래 분기가 뭘
      // 고르든(멀티런 스윕 진행 복원이든, 단일 실행 진행률 그래프든) 상관없이 항상 채워야
      // 한다. 예전엔 멀티런 스윕 분기(if (payload.multiRunTotal))가 완전히 별도 분기라서,
      // 스윕(동시성 램프/그리드 탐색 등) 도중이나 끝난 뒤 새로고침으로 재접속하면 이 분기만
      // 타고 state.runConfig를 설정하는 다른 두 분기는 아예 실행이 안 돼 "결과 폴더 경로를
      // 알 수 없습니다"가 그대로 재현됐다(사용자가 2명/3명 동시성 비교 스윕에서 재보고).
      if (payload.config) {
        runConfig = payload.config;
        state.runConfig = runConfig;
      }
      if (payload.multiRunTotal) {
        // 재접속(새로고침 등) 시에도 진행 중이던 스윕 진행 상태를 바로 복원한다.
        run3ApplyMultiRunProgress(payload.multiRunCurrent || 1, payload.multiRunTotal, payload.multiRunCurrentValue);
      } else if (payload.status !== "running") {
        setStatus(payload.status);
        if (payload.config && payload.profilingStartedAt) {
          runProfilingStartedAt = payload.profilingStartedAt;
          state.runProfilingStartedAt = runProfilingStartedAt;
          renderRunProgressOnce(runConfig, runProfilingStartedAt, { atMs: payload.endedAt || Date.now() });
        }
      } else if (payload.config) {
        if (payload.profilingStartedAt) {
          runProfilingStartedAt = payload.profilingStartedAt;
          state.runProfilingStartedAt = runProfilingStartedAt;
          startRunProgress(runConfig, runProfilingStartedAt);
        }
      }
    });
    es.addEventListener("phase", (e) => {
      const payload = JSON.parse(e.data);
      if (payload.phase === "profiling") {
        if (payload.multiRunTotal) {
          run3ApplyMultiRunProgress(payload.multiRunCurrent, payload.multiRunTotal, payload.multiRunCurrentValue);
        } else if (runConfig) {
          runProfilingStartedAt = payload.at;
          state.runProfilingStartedAt = runProfilingStartedAt;
          startRunProgress(runConfig, runProfilingStartedAt);
        }
      }
    });
    es.addEventListener("term", (e) => {
      const payload = JSON.parse(e.data);
      if (term) term.write(payload.data);
    });
    es.addEventListener("log", (e) => {
      const payload = JSON.parse(e.data);
      appendLog(payload.text);
      run3IngestLogChunk(payload.text); // 진행률/타이머는 여기서 텍스트로 안 뽑는다 - renderRunProgressOnce가 맡음
    });
    es.addEventListener("metrics", (e) => {
      const payload = JSON.parse(e.data);
      run3UpdateStatusListFromMetrics(payload.metrics || {});
      metricsApplyData(payload);
    });
    // GPU 텔레메트리는 MLflow 실시간 스트리밍에는 안 실린다(aiperf otel_streaming_fanout.py
    // 확인 결과 gpu 관련 코드가 아예 없음) - 서버가 gpu_telemetry_export.jsonl을 직접 폴링해서
    // 스냅샷만 뽑아 이 이벤트로 보내준다(server.js startGpuTelemetryWatcher 참고).
    es.addEventListener("gpu", (e) => {
      const payload = JSON.parse(e.data);
      renderGpuTelemetry(payload.gpus);
    });
    es.addEventListener("aiperflog", (e) => {
      const payload = JSON.parse(e.data);
      appendActivityLogLines(payload.items || []);
    });
    es.addEventListener("status", (e) => {
      const payload = JSON.parse(e.data);
      if (payload.artifactDir) state.runArtifactDir = payload.artifactDir;
      setStatus(payload.status);
      renderRunDiagnosis(payload.diagnosis, payload.errorSummary);
      stopRunProgress();
      if (runConfig && runProfilingStartedAt) {
        // 실제로 걸린 시간(끝난 시각 - 프로파일링 시작 시각)까지만 그린다 - 중간에 죽었으면
        // 그 지점에서 멈추고, 성공했으면 실측 종료 시점(대개 계획된 총 시간 근처)에서 멈춘다.
        renderRunProgressOnce(runConfig, runProfilingStartedAt, { atMs: payload.endedAt || Date.now() });
      } else {
        document.getElementById("run-progress-graph").innerHTML =
          '<p class="hint">프로파일링(실제 요청 전송)이 시작되기 전에 종료됐습니다 - 아래 진단을 확인하세요.</p>';
      }
      if (run3El("run3-progress-fill")) run3El("run3-progress-fill").style.width = (payload.status === "success" ? "100" : run3El("run3-progress-fill").style.width || "0") + "%";
      run3SetStatusText({ success: "완료", failed: "실패", error: "오류" }[payload.status] || payload.status);
      // 예전엔 여기서 "종료됨"이라는 한글 문구로 덮어썼는데, .run3-timer는 남은 시간을
      // 보여주는 자리라 monospace 숫자 폰트로 스타일이 잡혀 있다 - 한글 문구를 그 폰트로
      // 억지로 보여주니 옆 제목/메타 텍스트와 폰트가 달라 보였다(스크린샷으로 지적받음).
      // "종료 = 남은 시간 0"이 의미상으로도 더 정확해서 그냥 0:00으로 맞춘다.
      if (run3El("run3-timer")) run3El("run3-timer").textContent = "0:00";
      // 오른쪽 레일의 "현재 상태"(#run3-status-list)는 run3UpdateStatusListFromMetrics가
      // 라이브 "metrics" SSE 이벤트를 받을 때만 채워진다 - 실행이 짧게 끝나서 그 이벤트가
      // 한 번도(또는 의미 있는 값 없이) 안 왔으면 초기 안내문("측정 데이터 대기 중...")에
      // 그대로 멈춰 있었다(스크린샷으로 확인된 버그, run3-progress-label과 같은 종류).
      // 실행이 끝나면 무조건 실제 결과(성공/실패)로 덮어써서 "끝났는데도 대기 중"이라고
      // 나오는 일이 없게 한다.
      if (run3El("run3-status-list")) {
        const ok = payload.status === "success";
        run3El("run3-status-list").innerHTML = `
          <div style="display:flex;align-items:center;gap:6px;font-size:12.5px;padding:3px 0">
            <span style="color:${ok ? "var(--color-ok)" : "var(--color-bad)"}">${ok ? "✓" : "✕"}</span>
            <span>실행 ${ok ? "완료" : payload.status === "stopped" ? "중단됨 (지금까지의 결과 저장)" : payload.status === "failed" ? "실패" : "오류로 종료"}</span>
          </div>`;
      }
      // 홈 화면 "오늘 배포로 느려졌나?"로 시작한 재실행이면, 끝나자마자 직전 실행과
      // 비교해서 보여준다 - 방금 끝난 실행의 폴더 경로는 여기서 직접 모르므로(서버가
      // freshenOutputArtifactDir로 새로 정함) /api/home-summary를 다시 불러 가장 최근
      // 실행(=방금 끝난 이 실행)을 가져와 비교한다.
      if (payload.status === "success" && state.regressionBaseline) {
        const baseline = state.regressionBaseline;
        state.regressionBaseline = null;
        fetch("/api/home-summary").then((r) => r.json()).then((d) => {
          const current = (d.recentRuns || [])[0];
          if (current) showRegressionComparison(baseline, current);
        }).catch(() => {});
      }
      // 한계점 탐색(max-concurrency-under-sla 적응형 탐색, 또는 직접 명령어를 고쳐서 쓴
      // 예전 concurrency-ramp 그리드 스윕) 실행이 끝났으면, 방금 끝난 실행 폴더에서 결과를
      // 찾아 보여준다. 위저드는 이제 search_history.json(적응형)만 만들지만, "최종 명령어"를
      // 직접 고쳐 concurrency-ramp를 쓴 경우를 위해 sweep_aggregate/degradation_knee.json도
      // 폴백으로 시도한다.
      if (payload.status === "success" && run3IsMultiRun) {
        run3IsMultiRun = false;
        fetch("/api/home-summary").then((r) => r.json()).then((d) => {
          const current = (d.recentRuns || []).find((r) => r.isSweep) || (d.recentRuns || [])[0];
          if (!current) return null;
          return fetch(`/api/search-result?dir=${encodeURIComponent(current.dir)}`).then((res) => {
            if (res && res.ok) return res.json().then((data) => ({ kind: "search", data }));
            return fetch(`/api/sweep-knee?dir=${encodeURIComponent(current.dir)}`).then((r2) =>
              r2.ok ? r2.json().then((data) => ({ kind: "knee", data })) : null
            );
          });
        }).then((result) => {
          if (!result) return;
          if (result.kind === "search") showSearchResult(result.data);
          else if (result.kind === "knee") showSweepKneeResults(result.data);
        }).catch(() => {});
      }
      // 홈 화면 "어느 서버 구성을 골라야 하나?" - 서버 A 실행이 끝나면 자동으로 서버 B를
      // 이어서 실행하고, B까지 끝나면 둘을 나란히 비교해서 보여준다.
      if (state.compareQueue) {
        const q = state.compareQueue;
        if (payload.status !== "success") {
          toast(`서버 ${q.phase} 테스트가 실패해서 비교를 중단합니다.`);
          state.compareQueue = null;
        } else {
          fetch("/api/home-summary").then((r) => r.json()).then((d) => {
            const current = (d.recentRuns || [])[0];
            if (q.phase === "A") {
              q.resultA = current;
              q.phase = "B";
              setTimeout(() => startCompareRun(q.urlB, "B"), 800);
            } else if (q.resultA) {
              showCompareComparison(q.resultA, current, q.urlA, q.urlB);
              state.compareQueue = null;
            }
          }).catch(() => { state.compareQueue = null; });
        }
      }
      // "사용자 몇 명까지 받을 수 있나?" 계단식 램프 - 한 단계(하나의 독립 실행)가 끝날
      // 때마다 결과를 누적하고, 자동 중단 조건에 걸렸거나 사용자가 "여기서 그만"을 눌렀거나
      // 상한에 도달했으면 멈추고, 아니면 다음 단계(동시성 +스텝)를 이어서 시작한다.
      if (state.rampQueue) {
        const q = state.rampQueue;
        if (payload.status !== "success") {
          toast(`동시성 ${q.values[q.idx]}명 단계가 실패해서 램프 테스트를 중단합니다.`);
          finalizeRampQueue(`${q.values[q.idx]}명 단계 실패`);
        } else {
          fetch("/api/home-summary").then((r) => r.json()).then((d) => {
            const current = (d.recentRuns || [])[0];
            let stopReason = null;
            if (current) {
              const point = {
                concurrency: q.values[q.idx],
                ttftP95Ms: current.ttftP95Ms,
                tokensPerSec: current.tokensPerSec,
                requestLatencyP95Ms: current.requestLatencyP95Ms,
              };
              q.results.push(point);
              updateRampQueueChart(q, false);

              // 자동 중단 ①: 응답시간(요청 전체 지연 p95)이 기준을 넘으면 중단.
              if (q.baseConfig["_ramp-stop-latency-enable"] === "true" && point.requestLatencyP95Ms != null) {
                const thresholdMs = clampPos(q.baseConfig["_ramp-stop-latency-sec"], 3) * 1000;
                if (point.requestLatencyP95Ms >= thresholdMs) {
                  stopReason = `응답시간이 기준(${q.baseConfig["_ramp-stop-latency-sec"]}초)을 넘음 (${Math.round(point.requestLatencyP95Ms)}ms)`;
                }
              }
              // 자동 중단 ②: 직전 단계 대비 처리량 증가율이 기준보다 작으면(정체) 중단.
              // 첫 단계는 비교 대상이 없으니 건너뛴다.
              if (!stopReason && q.baseConfig["_ramp-stop-plateau-enable"] === "true" && q.results.length >= 2) {
                const prev = q.results[q.results.length - 2];
                if (prev.tokensPerSec != null && point.tokensPerSec != null && prev.tokensPerSec > 0) {
                  const growthPct = ((point.tokensPerSec - prev.tokensPerSec) / prev.tokensPerSec) * 100;
                  const minGrowthPct = clampPos(q.baseConfig["_ramp-stop-plateau-pct"], 5);
                  if (growthPct < minGrowthPct) {
                    stopReason = `처리량 증가율(${growthPct.toFixed(1)}%)이 기준(${minGrowthPct}%) 미만 - 정체로 판단`;
                  }
                }
              }
            }
            if (stopReason) {
              finalizeRampQueue(stopReason);
            } else if (q.stopRequested) {
              finalizeRampQueue("사용자가 중단함");
            } else if (q.idx + 1 >= q.values.length) {
              finalizeRampQueue("최대 사용자(상한) 도달");
            } else {
              setTimeout(() => startRampQueueStep(q.idx + 1), 800);
            }
          }).catch(() => { finalizeRampQueue("결과 조회 실패"); });
        }
      }
      es.close();
    });
    es.onerror = () => { /* stream closed by server on completion - normal */ };
  }

  document.getElementById("btn-stop").addEventListener("click", async () => {
    if (!state.currentRunId) return;
    await fetch(`/api/run/${state.currentRunId}/stop`, { method: "POST" });
  });

  // ---------- results ----------
  // 예전엔 이 목록이 그냥 원본 폴더 경로("recorded-target-model-concurrency2\run_2026...")를
  // 그대로 한 줄 텍스트로 보여줘서 뭐가 뭔지 한눈에 안 들어왔다("허접하다"는 지적) -
  // 폴더명 규칙(startRun/freshenOutputArtifactDir이 만드는 "<모델>-concurrencyN\run_
  // YYYYMMDD_HHMMSS")에서 모델명·동시성·날짜를 뽑아 카드 형태로 보여준다. 이 규칙과 안
  // 맞는 폴더(사용자가 직접 --output-artifact-dir을 지정한 경우 등)는 그냥 원본 이름을
  // 그대로 보여주는 것으로 안전하게 대체된다.
  function formatRunListItem(run) {
    const segments = String(run.dir).split(/[\\/]/).filter(Boolean);
    const last = segments[segments.length - 1] || run.dir;
    const parent = segments.length > 1 ? segments[segments.length - 2] : null;
    const dm = last.match(/run_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/);
    const dateText = dm ? `${dm[1]}-${dm[2]}-${dm[3]} ${dm[4]}:${dm[5]}` : homeTimeAgo(run.mtime) || last;
    let title = parent || last;
    let concText = null;
    const cm = title.match(/^(.*)-concurrency(\d+)$/);
    if (cm) { title = cm[1]; concText = "c=" + cm[2]; }
    return { title, dateText, concText };
  }
  // 체크박스로 여러 개를 골라 한 번에 지우는 기능(사용자 요청) - Set에 상대경로(dir)를
  // 담아두고, 목록을 다시 그려도(새로고침/검색) 같은 dir가 다시 나오면 체크 상태가
  // 유지되게 한다.
  const resultsSelectedDirs = new Set();
  function updateDeleteSelectedButton() {
    const btn = document.getElementById("btn-delete-selected");
    const label = document.getElementById("btn-delete-selected-label");
    if (!btn) return;
    const n = resultsSelectedDirs.size;
    btn.disabled = n === 0;
    if (label) label.textContent = n > 0 ? `선택 삭제 (${n})` : "선택 삭제";
  }
  function resetResultDetailToEmpty() {
    const detail = document.getElementById("result-detail");
    if (!detail) return;
    delete detail.dataset.currentDir;
    detail.innerHTML = `<div class="results-empty">
      <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M9 17V9m3 8V5m3 12v-4M4 4h16v16H4z"/></svg>
      <p>왼쪽에서 실행을 선택하면<br>상세 분석이 여기 표시됩니다.</p>
    </div>`;
  }
  async function loadRunList() {
    const ul = document.getElementById("run-list");
    ul.innerHTML = '<li class="hint" style="cursor:default">불러오는 중...</li>';
    const res = await fetch("/api/runs");
    const list = await res.json();
    ul.innerHTML = "";
    // 새로고침 사이에 실제로 없어진 dir은 Set에서도 정리한다(체크된 채로 영영 안 지워지는 걸 방지).
    const liveDirs = new Set(list.map((r) => r.dir));
    for (const d of [...resultsSelectedDirs]) if (!liveDirs.has(d)) resultsSelectedDirs.delete(d);
    if (list.length === 0) {
      ul.innerHTML = '<li class="hint" style="cursor:default">아직 결과가 없습니다 - 벤치마크를 실행하면 여기 쌓입니다.</li>';
      updateDeleteSelectedButton();
      return;
    }
    for (const run of list) {
      const li = document.createElement("li");
      const { title, dateText, concText } = formatRunListItem(run);
      const metaParts = [escapeHtml(title)];
      if (concText) metaParts.push(`<span class="mono">${escapeHtml(concText)}</span>`);
      if (run.isSweep) metaParts.push('<span class="tag tag-accent">스윕</span>');
      li.innerHTML = `<input type="checkbox" class="run-list-check" data-dir="${escapeHtml(run.dir)}" ${resultsSelectedDirs.has(run.dir) ? "checked" : ""} />
        <span class="run-list-body">
          <span class="run-list-date">${escapeHtml(dateText)}</span>
          <span class="run-list-meta">${metaParts.join(" · ")}</span>
        </span>`;
      li.title = `${run.dir} · ${run.csvFile || ""} · ${new Date(run.mtime).toLocaleString()}`;
      li.dataset.searchText = `${title} ${run.dir}`.toLowerCase();
      const checkbox = li.querySelector(".run-list-check");
      checkbox.addEventListener("click", (e) => {
        e.stopPropagation(); // 체크박스 클릭이 li의 "결과 보기" 클릭으로 안 번지게 한다
        if (checkbox.checked) resultsSelectedDirs.add(run.dir);
        else resultsSelectedDirs.delete(run.dir);
        updateDeleteSelectedButton();
      });
      li.addEventListener("click", () => {
        document.querySelectorAll("#run-list li").forEach((el) => el.classList.remove("selected"));
        li.classList.add("selected");
        document.getElementById("result-detail").dataset.currentDir = run.dir;
        loadResultDetail(run.dir, run.csvFile, { title, dateText });
      });
      ul.appendChild(li);
    }
    updateDeleteSelectedButton();
    const searchInput = document.getElementById("results-search");
    if (searchInput) searchInput.dispatchEvent(new Event("input"));
  }
  document.getElementById("btn-refresh-runs").addEventListener("click", loadRunList);
  document.getElementById("run-list-select-all-checkbox")?.addEventListener("change", (e) => {
    // 검색으로 걸러서 안 보이는(display:none) 항목은 "전체 선택"에서 빼준다 - 화면에
    // 안 보이는 걸 무더기로 골라놓으면 사용자가 뭘 지우려는지 파악하기 어렵다.
    // 체크박스에 가짜 클릭 이벤트를 흘려보내면 브라우저가 checked를 한 번 더 뒤집어버려서
    // (직접 checked를 세팅한 직후라 결과적으로 원래대로 되돌아가는) 문제가 있어서, Set을
    // 직접 조작한다.
    document.querySelectorAll("#run-list li").forEach((li) => {
      if (li.style.display === "none") return;
      const checkbox = li.querySelector(".run-list-check");
      if (!checkbox) return;
      checkbox.checked = e.target.checked;
      const dir = checkbox.dataset.dir;
      if (!dir) return;
      if (checkbox.checked) resultsSelectedDirs.add(dir);
      else resultsSelectedDirs.delete(dir);
    });
    updateDeleteSelectedButton();
  });
  document.getElementById("btn-delete-selected")?.addEventListener("click", async () => {
    const dirs = [...resultsSelectedDirs];
    if (!dirs.length) return;
    const preview = dirs.slice(0, 10).join("\n") + (dirs.length > 10 ? `\n... 외 ${dirs.length - 10}개` : "");
    if (!confirm(`선택한 ${dirs.length}개 실행 결과를 삭제할까요? 이 작업은 되돌릴 수 없습니다.\n\n${preview}`)) return;
    try {
      const res = await fetch("/api/delete-results", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ dirs }),
      });
      const data = await res.json();
      if (!res.ok) { toast(data.error || "삭제 요청이 거부됐습니다."); return; }
      const failedTxt = data.failed && data.failed.length ? ` (${data.failed.length}개 실패)` : "";
      toast(`${data.deletedCount}개 삭제, ${homeFormatBytes(data.freedBytes)} 확보했습니다.${failedTxt}`);
      const detail = document.getElementById("result-detail");
      if (detail && detail.dataset.currentDir && dirs.includes(detail.dataset.currentDir)) resetResultDetailToEmpty();
      resultsSelectedDirs.clear();
      loadRunList();
      window.refreshHomeSummary?.();
    } catch (e) {
      toast("삭제 중 오류: " + (e.message || e));
    }
  });
  document.getElementById("results-search")?.addEventListener("input", (e) => {
    const q = e.target.value.trim().toLowerCase();
    document.querySelectorAll("#run-list li").forEach((li) => {
      if (!li.dataset.searchText) return; // "불러오는 중"/"결과 없음" 안내줄은 항상 보여준다
      li.style.display = !q || li.dataset.searchText.includes(q) ? "" : "none";
    });
  });
  window.loadRunList = loadRunList;

  // 값이 있으면(대부분 0이 아니면) 우선순위 순서대로 최대 6개까지 차트에 보여준다.
  // 하드코딩된 4개만 보던 이전 방식과 달리, 이 실행에서 실제로 의미 있는 지연 지표를
  // (스트리밍이 아니라서 TTFT/ITL이 안 잡히는 실행이면 다른 지표로) 알아서 골라준다.
  const LATENCY_METRIC_PRIORITY = [
    ["Time to First Token (ms)", "TTFT"],
    ["Inter Token Latency (ms)", "ITL"],
    ["Request Latency (ms)", "요청 지연시간"],
    ["HTTP Waiting (TTFB) (ms)", "TTFB"],
    ["Effective Latency (CO-aware) (ms)", "Effective Latency"],
    ["HTTP Duration (excl. conn) (ms)", "HTTP Duration"],
  ];

  function indexMetrics(metrics) {
    const idx = {};
    metrics.header.forEach((h, i) => (idx[h] = i));
    return idx;
  }
  function findMetric(metrics, name) {
    if (!metrics) return null;
    const idx = indexMetrics(metrics);
    const row = metrics.rows.find((r) => r[idx["Metric"]] === name);
    if (!row) return null;
    const get = (col) => parseFloat(row[idx[col]]);
    return { avg: get("avg"), p50: get("p50"), p90: get("p90"), p99: get("p99"), min: get("min"), max: get("max") };
  }
  function findSummaryValue(summary, name) {
    if (!summary) return null;
    const row = summary.rows.find((r) => r[0] === name);
    return row ? row[1] : null;
  }
  // Rich가 그리는 "Error Summary" 표는 줄바꿈이 셀 안에서 일어나 파싱이 까다로우니,
  // 정확한 표 구조 대신 "...Error" 형태의 예외 클래스 이름만 뽑아서 존재 여부/종류만 알려준다.
  function detectErrorTypes(consoleText) {
    if (!consoleText || !/Error Summary/i.test(consoleText)) return null;
    return [...new Set(consoleText.match(/\b[A-Za-z]+Error\b/g) || [])];
  }

  // 숫자들을 보고 "무슨 뜻인지" 한글 문장 몇 개를 자동으로 만들어준다 - 표/그래프를
  // 하나하나 안 읽어도 이 실행이 어땠는지 바로 감이 오게 하는 게 목적.
  function generateAnalysis(data) {
    const insights = [];

    // 홈 화면 "오늘 배포로 느려졌나?"로 시작한 재실행이면 서버가 run_config.json에 남겨둔
    // 비교 대상(comparedAgainst)/이 실행 자신의 같은 방식 수치(selfEnriched)를 같이
    // 내려준다 - "지난 결과"에서 나중에 다시 열어봐도 "이건 비교용 재실행이었다"가 종합
    // 분석에 안 보이던 문제(사용자 제보)를 여기서 고친다.
    if (data.comparedAgainst && data.selfEnriched) {
      const b = data.comparedAgainst, c = data.selfEnriched;
      const deltaTxt = (oldV, newV, unit, higherIsWorse) => {
        if (oldV == null || newV == null) return `${newV != null ? newV.toFixed(1) : "—"} ${unit} (직전 데이터 없음)`;
        const d = ((newV - oldV) / oldV) * 100;
        const worse = higherIsWorse ? d > 5 : d < -5;
        const better = higherIsWorse ? d < -5 : d > 5;
        const arrow = d > 0.5 ? "▲" : d < -0.5 ? "▼" : "→";
        const tag = worse ? "저하" : better ? "개선" : "변화 없음";
        return `${arrow} ${Math.abs(d).toFixed(1)}% ${tag} (${oldV.toFixed(1)} → ${newV.toFixed(1)} ${unit})`;
      };
      const anyWorse = (b.ttftP95Ms != null && c.ttftP95Ms != null && (c.ttftP95Ms - b.ttftP95Ms) / b.ttftP95Ms > 0.05)
        || (b.tokensPerSec != null && c.tokensPerSec != null && (c.tokensPerSec - b.tokensPerSec) / b.tokensPerSec < -0.05);
      insights.push({
        level: anyWorse ? "warn" : "ok",
        text: `이 실행은 직전 실행(${b.dir})과 비교하기 위한 재실행입니다 — TTFT p95: ${deltaTxt(b.ttftP95Ms, c.ttftP95Ms, "ms", true)}, 처리량: ${deltaTxt(b.tokensPerSec, c.tokensPerSec, "tok/s", false)}.`,
      });
    }

    const errorTypes = detectErrorTypes(data.consoleText);
    if (errorTypes && errorTypes.length) {
      insights.push({ level: "error", text: `실행 중 오류가 발생했습니다: ${errorTypes.join(", ")}. 아래 "콘솔 원본 보기"에서 Error Summary 표를 확인하세요.` });
    }

    const reqCount = findSummaryValue(data.summary, "Request Count");
    const duration = findSummaryValue(data.summary, "Benchmark Duration (sec)");
    const outTput = findSummaryValue(data.summary, "Output Token Throughput (tokens/sec)");
    const reqTput = findSummaryValue(data.summary, "Request Throughput (requests/sec)");
    if (reqCount && duration) {
      insights.push({ level: "info", text: `${duration}초 동안 요청 ${reqCount}건 처리(초당 ${reqTput ?? "?"}건), 출력 처리량 평균 ${outTput ?? "?"} tokens/sec.` });
    }

    const lat = findMetric(data.metrics, "Request Latency (ms)");
    if (lat && lat.p50 > 0) {
      const ratio = lat.p99 / lat.p50;
      if (ratio >= 3) {
        insights.push({ level: "warn", text: `요청 지연 시간 편차가 큽니다 — p99(${lat.p99.toFixed(0)}ms)가 p50(${lat.p50.toFixed(0)}ms)의 ${ratio.toFixed(1)}배입니다. 일부 요청이 유독 오래 걸렸습니다(tail latency).` });
      } else {
        insights.push({ level: "ok", text: `요청 지연 시간이 비교적 안정적입니다 (p50 ${lat.p50.toFixed(0)}ms, p99 ${lat.p99.toFixed(0)}ms).` });
      }
    }

    const ttft = findMetric(data.metrics, "Time to First Token (ms)");
    if (ttft && ttft.p50 > 0) {
      insights.push({ level: "info", text: `첫 토큰까지 걸린 시간(TTFT) p50 ${ttft.p50.toFixed(0)}ms, p99 ${ttft.p99.toFixed(0)}ms.` });
    }

    const conc = findMetric(data.metrics, "Effective Concurrency");
    if (conc) {
      insights.push({ level: "info", text: `평균 동시 처리 수(Effective Concurrency) ${conc.avg.toFixed(2)} (최대 ${conc.max.toFixed(2)}).` });
    }

    return insights;
  }

  const ANALYSIS_ICON = { error: "✗", warn: "⚠", ok: "✓", info: "ℹ" };

  // "종합 분석 + 요약 그리드 + 막대그래프 + 표" - 처음엔 서버가 최종 CSV로 계산해준 값을
  // 그대로 보여주고, 사용자가 시간 구간을 좁히면 buildResultDataForWindow가 원시 기록에서
  // 다시 만든 같은 모양의 data로 이 함수를 다시 불러서 통째로 새로 그린다(container를
  // 매번 비우고 다시 채우는 단순한 방식 - 데이터가 바뀌면 그냥 다 다시 그리는 게 부분
  // 갱신보다 훨씬 덜 헷갈린다).
  function renderResultStatsSections(container, data) {
    container.innerHTML = "";
    const insights = generateAnalysis(data);
    if (insights.length) {
      const box = document.createElement("div");
      box.className = "analysis-box";
      box.innerHTML = `<h4>종합 분석</h4>` + insights.map((it) =>
        `<div class="analysis-item level-${it.level}"><span class="analysis-icon">${ANALYSIS_ICON[it.level]}</span>${escapeHtml(it.text)}</div>`
      ).join("");
      container.appendChild(box);
    }

    if (data.summary) {
      const grid = document.createElement("div");
      grid.className = "results-summary-grid";
      for (const row of data.summary.rows) {
        // "Benchmark Duration (sec)" 같은 라벨에서 단위를 따로 떼어내 작게 보여준다
        // (results-metric-box/rm-* - 이전엔 라벨에 그대로 섞여 있어 값이 잘 안 읽혔다).
        const labelMatch = String(row[0]).match(/^(.*?)\s*\(([^)]+)\)\s*$/);
        const label = labelMatch ? labelMatch[1] : row[0];
        const unit = labelMatch ? labelMatch[2] : "";
        const card = document.createElement("div");
        card.className = "results-metric-box";
        card.innerHTML = `<div class="rm-label">${escapeHtml(label)}</div><div class="rm-value">${escapeHtml(row[1] ?? "—")}</div>${unit ? `<div class="rm-unit">${escapeHtml(unit)}</div>` : ""}`;
        grid.appendChild(card);
      }
      container.appendChild(grid);
    }

    if (data.metrics) {
      const chartMetrics = LATENCY_METRIC_PRIORITY
        .map(([name, label]) => ({ name, label, m: findMetric(data.metrics, name) }))
        .filter((x) => x.m && x.m.p99 > 0)
        .slice(0, 6);
      if (chartMetrics.length) {
        const chart = document.createElement("div");
        chart.className = "bar-chart";
        const maxP99 = Math.max(arrMax(chartMetrics.map((x) => x.m.p99)), 1);
        for (const { label, m } of chartMetrics) {
          const p50Pct = (m.p50 / maxP99 * 100).toFixed(1);
          const p90Pct = (m.p90 / maxP99 * 100).toFixed(1);
          const p99Pct = (m.p99 / maxP99 * 100).toFixed(1);
          const row = document.createElement("div");
          row.className = "bar-row";
          row.innerHTML = `<span>${escapeHtml(label)}</span>
            <div class="bar-track">
              <div class="bar-fill-p99" style="width:${p99Pct}%"></div>
              <div class="bar-fill-p50" style="width:${p50Pct}%"></div>
              <div class="bar-tick-p90" style="left:${p90Pct}%" title="p90 ${m.p90.toFixed(0)}"></div>
            </div>
            <span class="bar-values">p50 ${m.p50.toFixed(0)} · p90 ${m.p90.toFixed(0)} · p99 ${m.p99.toFixed(0)}</span>`;
          chart.appendChild(row);
        }
        container.appendChild(chart);
      }

      // 통계 컬럼(avg/min/max/p50/p90/p99/std...)이 많아서 화면보다 넓어질 수 있다 -
      // 옆으로 스크롤되는 자기만의 컨테이너에 넣어서, 화면 밖으로 잘리거나 튀어나가지
      // 않게 한다(위 result-detail-head 오버플로 버그와 같은 종류의 문제 방지).
      const tableWrap = document.createElement("div");
      tableWrap.className = "results-table-scroll";
      const table = document.createElement("table");
      table.className = "metrics-table";
      table.innerHTML = "<thead><tr>" + data.metrics.header.map((h) => `<th>${escapeHtml(h)}</th>`).join("") + "</tr></thead>" +
        "<tbody>" + data.metrics.rows.map((r) => "<tr>" + r.map((c) => `<td>${escapeHtml(c)}</td>`).join("") + "</tr>").join("") + "</tbody>";
      tableWrap.appendChild(table);
      container.appendChild(tableWrap);
    }
  }

  async function loadResultDetail(dir, csvFile, meta) {
    const detail = document.getElementById("result-detail");
    detail.innerHTML = '<p class="hint">불러오는 중...</p>';
    const res = await fetch(`/api/results?dir=${encodeURIComponent(dir)}&csv=${encodeURIComponent(csvFile)}`);
    const data = await res.json();
    if (data.error) { detail.innerHTML = `<p class="hint">${escapeHtml(data.error)}</p>`; return; }

    detail.innerHTML = "";

    // 예전엔 상세 화면에 "지금 어떤 실행을 보고 있는지"가 안 나오고 바로 종합 분석부터
    // 시작해서, 목록에서 클릭한 항목과 여기 내용이 잘 연결되지 않았다("허접하다"는
    // 지적) - 제목(모델명)과 폴더 경로/시각을 헤더로 먼저 보여준다.
    const head = document.createElement("div");
    head.className = "result-detail-head";
    head.innerHTML = `<h3>${escapeHtml((meta && meta.title) || dir)}</h3>
      <span class="mono">${escapeHtml(dir)}${meta && meta.dateText ? " · " + escapeHtml(meta.dateText) : ""}</span>`;
    detail.appendChild(head);

    // 실행 중 화면의 "실패 원인 요약"과 같은 데이터(profile_export_aiperf.json의
    // error_summary) - 지난 결과를 다시 열어봐도 왜 실패했는지 바로 보이게 한다.
    if (data.errorSummary && data.errorSummary.length) {
      const errHost = document.createElement("div");
      errHost.innerHTML = renderErrorSummaryBoxHtml(data.errorSummary);
      detail.appendChild(errHost);
    }

    // 시간 구간 필터 - 헤더 바로 아래(맨 위) - 원시 기록이 로딩되면(비동기, 아래)
    // loadResultRawRecords가 이 자리를 채운다. 그때까지는 비어 있다가 채워진다.
    const filterHost = document.createElement("div");
    filterHost.id = "results-ts-filter-host";
    detail.appendChild(filterHost);

    // 종합분석/요약/막대그래프/표 - 처음엔 서버가 최종 CSV로 계산해준 값(전체 구간)을
    // 그대로 보여준다. 시간 필터를 움직이면 이 자리를 통째로 다시 그린다.
    const statsHost = document.createElement("div");
    statsHost.id = "results-stats-host";
    detail.appendChild(statsHost);
    renderResultStatsSections(statsHost, data);

    // 시간대별 그래프 카드 - 최종 CSV/요약 표에는 시계열이 전혀 없어서(집계된 통계뿐),
    // 서버가 원시 per-request 기록(profile_export.jsonl)에서 새로 뽑아준다. 내보내기
    // 레벨이 summary였던 실행처럼 그 파일이 없으면 loadResultRawRecords가 조용히
    // 필터 UI/이 섹션을 생략한다(기존 CSV 기반 표시만 그대로 남는다).
    const tsGridHost = document.createElement("div");
    tsGridHost.id = "results-ts-section";
    detail.appendChild(tsGridHost);

    if (data.consoleText) {
      const det = document.createElement("details");
      det.className = "console-raw";
      det.innerHTML = `<summary>콘솔 원본 보기</summary><pre>${escapeHtml(data.consoleText)}</pre>`;
      detail.appendChild(det);
    }

    loadResultRawRecords(dir, filterHost, statsHost, tsGridHost);
  }

  // ── "테스트 수행 결과" 시간 구간 필터 + 시간대별 그래프 ──────────────────────
  // 최종 CSV/JSON 요약은 이미 집계된 통계뿐이라 구간을 못 자른다 - 저장된 원시
  // per-request 기록(server.js /api/results/timeseries, profile_export.jsonl 기반)을
  // 통째로 받아서, 사용자가 시간 구간을 고를 때마다 그 안에서(브라우저에서) 통계를
  // 다시 계산한다. result-merger.js(분산 실행 결과 취합)가 쓰는 것과 정확히 같은
  // 알고리즘(percentile/statsFor)을 그대로 재현해서 - "종합 분석/요약/막대그래프/표"
  // 전부(최종 집계 수치뿐 아니라)가 선택한 구간 기준으로 다시 계산되게 한다.
  const HIST_STAT_KEYS = ["avg", "min", "max", "sum", "p1", "p5", "p10", "p25", "p50", "p75", "p90", "p95", "p99", "std"];
  const HIST_METRIC_DISPLAY_NAMES = {
    request_latency: "Request Latency (ms)",
    time_to_first_token: "Time to First Token (ms)",
    time_to_second_token: "Time to Second Token (ms)",
    inter_token_latency: "Inter Token Latency (ms)",
    output_sequence_length: "Output Sequence Length (tokens)",
    input_sequence_length: "Input Sequence Length (tokens)",
    output_token_count: "Output Token Count (tokens)",
    http_req_blocked: "HTTP Request Blocked (ms)",
    // aiperf 0.14에서 요청별 기록에 추가된 지표
    full_decode_duration: "Full Decode Duration (ms)",
    full_response_inter_token_latency: "Full Response Inter Token Latency (ms)",
    full_response_output_token_throughput_per_user: "Full Response Output Token Throughput Per User (tokens/sec/user)",
  };
  function histTitleCaseFallback(key, unit) {
    const words = key.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1));
    return words.join(" ") + (unit ? ` (${unit})` : "");
  }
  // result-merger.js의 percentile()과 정확히 같은 알고리즘(numpy 기본 방식 - 정렬 후 선형보간).
  function histPercentile(sortedArr, q) {
    const n = sortedArr.length;
    if (n === 0) return 0;
    if (n === 1) return sortedArr[0];
    const idx = (q / 100) * (n - 1);
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    if (lo === hi) return sortedArr[lo];
    const frac = idx - lo;
    return sortedArr[lo] + (sortedArr[hi] - sortedArr[lo]) * frac;
  }
  function histStatsFor(values) {
    if (!values || values.length === 0) return null;
    const sorted = Float64Array.from(values).sort(); // 숫자 비교 함수 정렬보다 훨씬 빠르다
    const n = sorted.length;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += sorted[i];
    const avg = sum / n;
    let sq = 0;
    for (let i = 0; i < n; i++) sq += (sorted[i] - avg) * (sorted[i] - avg);
    const variance = sq / n;
    const row = { avg, min: sorted[0], max: sorted[n - 1], sum, std: Math.sqrt(variance) };
    [1, 5, 10, 25, 50, 75, 90, 95, 99].forEach((p) => { row["p" + p] = histPercentile(sorted, p); });
    return row;
  }
  // E2E Normalized Interactivity (aiperf 0.14+): 프리필 대기까지 포함해 사용자 한 명이 실제로
  // 초당 받는 토큰 수. aiperf(metrics/e2e_normalized_interactivity_analyzer.py)와 똑같이
  // "요청별 (request_latency 초 / OSL)의 백분위를 구한 뒤 역수"로 계산한다 - 1/p(x) != p(1/x)라
  // 요청별 속도의 백분위를 바로 구하면 값이 달라진다. p90 = 느린 쪽 90번째 요청의 체감 속도.
  // 필터도 같다: latency·OSL이 양수인 요청만, TTFT·ISL 열이 있으면 그것도 양수여야 한다.
  const HIST_LATENCY_TO_SEC = { ns: 1e-9, us: 1e-6, ms: 1e-3, s: 1, sec: 1 };
  function histE2eNormalizedInteractivity(records, units) {
    const toSec = HIST_LATENCY_TO_SEC[units.request_latency || "ms"];
    if (!toSec) return null;
    const hasTtft = records.some((r) => "time_to_first_token" in r.metrics);
    const hasIsl = records.some((r) => "input_sequence_length" in r.metrics);
    const positive = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
    const ratios = [];
    for (const r of records) {
      const m = r.metrics;
      if (!positive(m.request_latency) || !positive(m.output_sequence_length)) continue;
      if (hasTtft && !positive(m.time_to_first_token)) continue;
      if (hasIsl && !positive(m.input_sequence_length)) continue;
      ratios.push((m.request_latency * toSec) / m.output_sequence_length);
    }
    if (!ratios.length) return null;
    ratios.sort((a, b) => a - b);
    return { p75: 1 / histPercentile(ratios, 75), p90: 1 / histPercentile(ratios, 90) };
  }
  // 선택한 시간 구간의 레코드만으로 "요약"/"메트릭 표"를 다시 만든다 - /api/results가
  // 원래 주는 것과 완전히 같은 모양({summary,metrics})이라 generateAnalysis/막대그래프/
  // 표 렌더링을 손 안 대고 그대로 재사용할 수 있다.
  // 선택한 시간 구간의 레코드만으로 "요약"/"메트릭 표"를 다시 만든다 - /api/results가 주는 것과 같은
  // 모양({summary,metrics})이라 종합분석/막대그래프/표 렌더링을 그대로 재사용한다.
  // 지표 정의는 aiperf 0.14.0과 같다(result-merger.js 상단 설명과 동일):
  //   Output Token Throughput = Σ output_sequence_length / 관측 시간, Total = (Σ ISL + Σ OSL) / 관측 시간
  //   관측 시간 = 구간을 지정했으면 구간 길이(aiperf observation_duration의 window_end - window_start),
  //              단 실제 기록 범위 밖은 잘라낸다. 전체 범위면 첫 요청 시작 ~ 마지막 응답.
  // 요청 기록이 십수만 건이어도 화면이 멈추지 않게 지표 하나 처리할 때마다 브라우저에 양보한다(async).
  function histYield() { return new Promise((r) => setTimeout(r, 0)); }
  async function buildResultDataForWindowAsync(records, units, startMs, endMs, isCancelled) {
    const filtered = [];
    let minStart = Infinity, maxEnd = -Infinity;
    for (const r of records) {
      if (r.startMs < startMs || r.startMs > endMs) continue;
      filtered.push(r);
      if (r.startMs < minStart) minStart = r.startMs;
      if (r.endMs > maxEnd) maxEnd = r.endMs;
    }
    const pools = {};
    for (const r of filtered) {
      for (const key in r.metrics) (pools[key] || (pools[key] = [])).push(r.metrics[key]);
    }
    const metricRows = [];
    for (const key of Object.keys(pools)) {
      if (isCancelled && isCancelled()) return null;
      const stats = histStatsFor(pools[key]);
      if (stats) {
        const displayName = HIST_METRIC_DISPLAY_NAMES[key] || histTitleCaseFallback(key, units[key]);
        metricRows.push([displayName, ...HIST_STAT_KEYS.map((k) => stats[k].toFixed(4))]);
      }
      await histYield();
    }
    let durationSec = 0;
    if (filtered.length && maxEnd > minStart) {
      const fullRange = state.resultRaw && startMs <= state.resultRaw.rangeStartMs && endMs >= state.resultRaw.rangeEndMs;
      const lo = fullRange ? minStart : Math.max(startMs, minStart);
      const hi = fullRange ? maxEnd : Math.min(endMs, maxEnd);
      durationSec = (hi > lo ? hi - lo : maxEnd - minStart) / 1000;
    }
    const requestCount = filtered.length;
    const sumOf = (key) => { let t = 0; for (const v of pools[key] || []) t += v; return t; };
    const totalOutputTokens = sumOf("output_token_count");
    const totalInputTokens = sumOf("input_sequence_length");
    const totalOsl = pools.output_sequence_length ? sumOf("output_sequence_length") : totalOutputTokens;
    const safeDiv = (a, b) => (b > 0 ? a / b : 0);
    const summaryRows = [
      ["Request Count", requestCount.toFixed(2)],
      ["Benchmark Duration (sec)", durationSec.toFixed(2)],
      ["Request Throughput (requests/sec)", safeDiv(requestCount, durationSec).toFixed(2)],
      ["Output Token Throughput (tokens/sec)", safeDiv(totalOsl, durationSec).toFixed(2)],
      ["Input Token Throughput (tokens/sec)", safeDiv(totalInputTokens, durationSec).toFixed(2)],
      ["Total Token Throughput (tokens/sec)", safeDiv(totalInputTokens + totalOsl, durationSec).toFixed(2)],
      ["Total Input Sequence Length (tokens)", totalInputTokens.toFixed(2)],
      ["Total Output Sequence Length (tokens)", totalOsl.toFixed(2)],
      ["Total Output Tokens (tokens)", totalOutputTokens.toFixed(2)],
    ];
    const interactivity = histE2eNormalizedInteractivity(filtered, units);
    if (interactivity) {
      summaryRows.push(
        ["E2E Normalized Interactivity P75 (tokens/sec/user)", interactivity.p75.toFixed(2)],
        ["E2E Normalized Interactivity P90 (tokens/sec/user)", interactivity.p90.toFixed(2)],
      );
    }
    return {
      metrics: { header: ["Metric", ...HIST_STAT_KEYS], rows: metricRows },
      summary: { header: ["Metric", "Value"], rows: summaryRows },
    };
  }

  // ── 시간대별 그래프 카드 (실행 화면 지표 카드와 같은 부품 재사용) ──────────────
  const HIST_METRIC_CATALOG = [
    { key: "time_to_first_token", label: "TTFT", sub: "첫 토큰까지" },
    { key: "inter_token_latency", label: "토큰 간 지연 (ITL)", sub: "스트리밍 매끄러움" },
    { key: "request_latency", label: "요청 전체 지연", sub: "종단 간" },
    { key: "output_token_count", label: "출력 토큰 수", sub: "요청당" },
  ];
  function historyMetricCardShellHtml(entry) {
    return `
      <div class="metric-card" data-hist-metric-card="${entry.key}">
        <div class="metric-card-head">
          <span class="metric-card-title">${escapeHtml(entry.label)}</span>
          <span class="metric-card-sub">${escapeHtml(entry.sub || "")}</span>
          <button type="button" class="btn btn-ghost btn-icon" data-expand-hist-metric="${entry.key}" title="크게 보기" style="width:22px;height:22px;flex:none;align-self:center">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
          </button>
          <span class="metric-card-value" data-role="value">—</span>
        </div>
        <div class="metric-card-chart" data-role="chart"></div>
        <div class="metric-card-stats">
          <div><span class="metric-card-stat-label">평균</span><span class="metric-card-stat-value" data-role="avg">—</span></div>
          <div><span class="metric-card-stat-label">최소</span><span class="metric-card-stat-value" data-role="min">—</span></div>
          <div><span class="metric-card-stat-label">최대</span><span class="metric-card-stat-value" data-role="max">—</span></div>
          <div><span class="metric-card-stat-label">p95</span><span class="metric-card-stat-value" data-role="p95">—</span></div>
        </div>
      </div>`;
  }
  // unit이 "ms"면 metricsFormatValue가 KPI와 같은 분/초/ms 표기를 자동으로 써준다 - scale은
  // 항상 1이다(원시 기록의 값이 이미 그 단위 그대로다. 실시간 카드처럼 초->ms 환산이 필요 없음).
  function histFormatEntry(unit) {
    return { unit: unit || "", scale: 1 };
  }
  function resultRecordsInWindow() {
    const raw = state.resultRaw, filter = state.resultTsFilter;
    if (!raw || !filter) return [];
    return raw.records.filter((r) => r.startMs >= filter.startMs && r.startMs <= filter.endMs);
  }
  function renderResultTsCharts() {
    const raw = state.resultRaw;
    if (!raw) return;
    const inWindow = resultRecordsInWindow();
    for (const entry of HIST_METRIC_CATALOG) {
      const card = document.querySelector(`[data-hist-metric-card="${entry.key}"]`);
      if (!card) continue;
      const pts = inWindow.filter((r) => entry.key in r.metrics).map((r) => ({ t: r.startMs, v: r.metrics[entry.key] }));
      const unit = raw.units[entry.key] || "";
      const fmtEntry = histFormatEntry(unit);
      const stats = metricsStats(pts.map((p) => p.v));
      card.querySelector('[data-role="value"]').textContent = stats ? metricsFormatValueWithUnit(pts[pts.length - 1].v, fmtEntry) : "—";
      card.querySelector('[data-role="avg"]').textContent = stats ? metricsFormatValue(stats.avg, fmtEntry) : "—";
      card.querySelector('[data-role="min"]').textContent = stats ? metricsFormatValue(stats.min, fmtEntry) : "—";
      card.querySelector('[data-role="max"]').textContent = stats ? metricsFormatValue(stats.max, fmtEntry) : "—";
      card.querySelector('[data-role="p95"]').textContent = stats ? metricsFormatValue(stats.p95, fmtEntry) : "—";
      const chartHost = card.querySelector('[data-role="chart"]');
      chartHost.innerHTML = pts.length
        ? metricsBuildChartSvg(pts, null, false, null, fmtEntry, chartBoxFor(chartHost))
        : '<p class="hint" style="margin:0;font-size:11px">이 구간엔 데이터가 없습니다</p>';
    }
    renderExpandedChart(); // 확대 팝업이 이 실행의 그래프를 보고 있었으면 그것도 같이 갱신
  }
  function renderResultTsExpanded() {
    const raw = state.resultRaw;
    const entry = HIST_METRIC_CATALOG.find((m) => m.key === expandedMetricKey);
    if (!raw || !entry) return;
    const inWindow = resultRecordsInWindow();
    const pts = inWindow.filter((r) => entry.key in r.metrics).map((r) => ({ t: r.startMs, v: r.metrics[entry.key] }));
    const unit = raw.units[entry.key] || "";
    const fmtEntry = histFormatEntry(unit);
    const stats = metricsStats(pts.map((p) => p.v));
    const chartEl = document.getElementById("metric-expand-chart");
    if (chartEl) {
      chartEl.innerHTML = pts.length
        ? metricsBuildChartSvg(pts, null, false, null, fmtEntry, chartBoxFor(chartEl))
        : '<p class="hint">이 구간엔 데이터가 없습니다</p>';
    }
    const setText = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    setText("metric-expand-title", entry.label);
    setText("metric-expand-desc", entry.sub || "");
    setText("metric-expand-avg", stats ? metricsFormatValue(stats.avg, fmtEntry) : "—");
    setText("metric-expand-min", stats ? metricsFormatValue(stats.min, fmtEntry) : "—");
    setText("metric-expand-max", stats ? metricsFormatValue(stats.max, fmtEntry) : "—");
    setText("metric-expand-p95", stats ? metricsFormatValue(stats.p95, fmtEntry) : "—");
  }
  function openHistoryMetricExpand(key) {
    expandMode = "history";
    expandedMetricKey = key;
    document.getElementById("metric-expand-modal")?.classList.remove("hidden");
    renderExpandedChart();
  }
  // #results-ts-grid/[data-expand-hist-metric]는 loadResultDetail이 실행을 고를 때마다
  // 새로 만드는 동적 요소라 스크립트 로딩 시점엔 아직 없다 - 항상 존재하는 상위 컨테이너
  // (#result-detail)에 위임해서 어떤 실행을 열어도 계속 동작하게 한다.
  document.getElementById("result-detail")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-expand-hist-metric]");
    if (btn) openHistoryMetricExpand(btn.dataset.expandHistMetric);
  });

  // ── 시간 구간 필터 UI (듀얼 핸들 슬라이더 + 직접 시간 입력) ────────────────────
  // 네이티브 <input type=range>는 핸들이 하나뿐이라, 같은 트랙 위에 슬라이더 두 개를
  // 투명하게 겹쳐서(각각 손잡이만 클릭 가능하게 CSS로 처리, styles.css의 .range-dual*)
  // 마치 핸들 두 개짜리 슬라이더 하나처럼 보이게 만든다 - 새로 그리기(canvas 등) 없이
  // 표준 HTML 폼 요소만으로 동작.
  function buildResultTimeFilterHtml() {
    return `
      <div class="results-time-filter">
        <div class="results-time-filter-head">
          <span>표시할 시간 구간</span>
          <button type="button" class="btn btn-ghost" id="results-ts-reset" style="font-size:12px">전체 구간</button>
        </div>
        <div class="range-dual">
          <div class="range-dual-track"></div>
          <div class="range-dual-fill" id="results-ts-fill"></div>
          <input type="range" id="results-ts-start" class="range-dual-input" min="0" value="0" />
          <input type="range" id="results-ts-end" class="range-dual-input" min="0" value="0" />
        </div>
        <div class="results-time-filter-inputs">
          <label>시작 <input type="time" step="1" id="results-ts-start-time" class="input mono" /></label>
          <label>끝 <input type="time" step="1" id="results-ts-end-time" class="input mono" /></label>
        </div>
      </div>`;
  }
  function wireResultTimeFilterControls(filterHost, onChange) {
    const raw = state.resultRaw;
    const totalSec = Math.max(1, Math.round((raw.rangeEndMs - raw.rangeStartMs) / 1000));
    const startSlider = filterHost.querySelector("#results-ts-start");
    const endSlider = filterHost.querySelector("#results-ts-end");
    const startTime = filterHost.querySelector("#results-ts-start-time");
    const endTime = filterHost.querySelector("#results-ts-end-time");
    const fill = filterHost.querySelector("#results-ts-fill");
    const resetBtn = filterHost.querySelector("#results-ts-reset");
    if (!startSlider || !endSlider) return;
    startSlider.max = totalSec;
    endSlider.max = totalSec;
    endSlider.value = totalSec;

    const secToTimeStr = (sec) => new Date(raw.rangeStartMs + sec * 1000).toTimeString().slice(0, 8);
    // "HH:MM:SS" 문자열을 실행 시작 "날짜" 기준의 절대 시각으로 되돌려서 경과초를 구한다
    // (input[type=time]은 시:분:초만 주므로 날짜는 실행 시작일을 그대로 가정 - 자정을
    // 넘겨 진행되는 실행은 흔치 않으니 이 단순한 가정으로 충분하다).
    const timeStrToSec = (str) => {
      const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(str || "");
      if (!m) return null;
      const base = new Date(raw.rangeStartMs);
      const d = new Date(base.getFullYear(), base.getMonth(), base.getDate(), +m[1], +m[2], +m[3]);
      return Math.round((d.getTime() - raw.rangeStartMs) / 1000);
    };
    function updateFill(loSec, hiSec) {
      if (!fill) return;
      fill.style.left = ((loSec / totalSec) * 100).toFixed(2) + "%";
      fill.style.width = (((hiSec - loSec) / totalSec) * 100).toFixed(2) + "%";
    }
    function applyFilter() {
      const a = parseInt(startSlider.value, 10) || 0;
      const b = parseInt(endSlider.value, 10) || 0;
      const loSec = Math.min(a, b), hiSec = Math.max(a, b);
      const startMs = raw.rangeStartMs + loSec * 1000;
      const endMs = raw.rangeStartMs + hiSec * 1000;
      state.resultTsFilter = { startMs, endMs };
      if (startTime) startTime.value = secToTimeStr(loSec);
      if (endTime) endTime.value = secToTimeStr(hiSec);
      updateFill(loSec, hiSec);
      onChange();
    }
    startSlider.addEventListener("input", applyFilter);
    endSlider.addEventListener("input", applyFilter);
    startTime?.addEventListener("change", () => {
      const sec = timeStrToSec(startTime.value);
      if (sec == null) return;
      startSlider.value = Math.max(0, Math.min(totalSec, sec));
      applyFilter();
    });
    endTime?.addEventListener("change", () => {
      const sec = timeStrToSec(endTime.value);
      if (sec == null) return;
      endSlider.value = Math.max(0, Math.min(totalSec, sec));
      applyFilter();
    });
    resetBtn?.addEventListener("click", () => {
      startSlider.value = 0;
      endSlider.value = totalSec;
      applyFilter();
    });
    applyFilter();
  }
  // 원시 기록을 불러와서 (1) 시간 구간 필터 UI를 채우고 (2) 시간대별 그래프 카드를 만들고
  // (3) 필터를 바꿀 때마다 종합분석/요약/막대그래프/표(statsHost)까지 같이 다시 그리게
  // 묶는다. 이 파일이 없는 옛날 실행(--export-level summary 등)은 조용히 생략하고 처음에
  // 보여준 CSV 기반 표시(originalData)를 그대로 둔다.
  async function loadResultRawRecords(dir, filterHost, statsHost, tsGridHost) {
    let data;
    try {
      const res = await fetch(`/api/results/timeseries?dir=${encodeURIComponent(dir)}`);
      data = await res.json();
    } catch {
      return;
    }
    // #result-detail이 이미 다른 실행으로 바뀌었으면(사용자가 응답 오기 전에 목록에서
    // 다른 항목을 클릭한 경우) 이 오래된 응답으로 화면을 덮어쓰지 않는다.
    if (!filterHost.isConnected) return;
    if (data.error || !data.rangeStartMs || !data.records || !data.records.length) return;

    state.resultRaw = data;
    state.resultTsFilter = { startMs: data.rangeStartMs, endMs: data.rangeEndMs };

    filterHost.innerHTML = buildResultTimeFilterHtml();
    const cards = HIST_METRIC_CATALOG.filter((m) => data.records.some((r) => m.key in r.metrics));
    tsGridHost.innerHTML = cards.length
      ? `<h4 style="margin:22px 0 10px">시간대별 그래프</h4><div class="metrics-grid cols-2">${cards.map(historyMetricCardShellHtml).join("")}</div>`
      : "";

    // 슬라이더를 끄는 동안 계속 다시 계산하지 않게 잠깐 모았다가(150ms) 한 번만, 그것도 비동기로 계산한다.
    // 계산 중에 구간이 또 바뀌면 이전 계산은 버린다(generation).
    let recomputeTimer = null, generation = 0;
    wireResultTimeFilterControls(filterHost, () => {
      clearTimeout(recomputeTimer);
      recomputeTimer = setTimeout(async () => {
        const myGen = ++generation;
        const raw = state.resultRaw;
        if (!raw) return;
        const recomputed = await buildResultDataForWindowAsync(
          raw.records, raw.units, state.resultTsFilter.startMs, state.resultTsFilter.endMs, () => myGen !== generation
        );
        if (!recomputed || myGen !== generation || !statsHost.isConnected) return;
        renderResultStatsSections(statsHost, recomputed);
        renderResultTsCharts();
      }, 150);
    });
  }

  // ---------- settings ----------
  function toggleModeFields() {
    const mode = document.getElementById("set-mode").value;
    document.querySelectorAll(".setting-field[data-mode]").forEach((el) => {
      el.classList.toggle("hidden", el.dataset.mode !== mode);
    });
  }
  document.getElementById("set-mode")?.addEventListener("change", toggleModeFields);

  async function loadSettingsForm() {
    const res = await fetch("/api/settings");
    const s = await res.json();
    const form = document.getElementById("settings-form");
    if (!form) return;
    form.querySelector('[name="runner.mode"]').value = s.runner.mode;
    form.querySelector('[name="runner.pythonPath"]').value = s.runner.pythonPath;
    form.querySelector('[name="runner.dockerComposeFile"]').value = s.runner.dockerComposeFile;
    form.querySelector('[name="runner.dockerService"]').value = s.runner.dockerService;
    form.querySelector('[name="mlflowUrl"]').value = s.mlflowUrl;
    form.querySelector('[name="artifactRoot"]').value = s.artifactRoot;
    form.querySelector('[name="smoketestLogDir"]').value = s.smoketestLogDir || "";
    form.querySelector('[name="tokenizerMap"]').value = tokenizerMapToText(s.tokenizerMap || {});
    toggleModeFields();
    loadBundledPythonStatus();
  }

  // "granite4:350m=ibm-granite/granite-4.0-350m" 형태 텍스트 <-> {키:값} 객체 변환.
  function tokenizerMapToText(map) {
    return Object.entries(map).map(([k, v]) => `${k}=${v}`).join("\n");
  }
  function textToTokenizerMap(text) {
    const map = {};
    for (const line of text.split("\n")) {
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      if (key && val) map[key] = val;
    }
    return map;
  }

  // 오프라인 실행이 기본 목표이므로, "이 control-panel과 나란히 번들된 runtime/"부터 먼저 확인해서
  // 보여준다 - 시스템 전체 Python을 뒤지는 것보다 이게 항상 우선이어야 한다 (start.ps1/start.sh와
  // 정확히 같은 경로 기준).
  async function loadBundledPythonStatus() {
    const box = document.getElementById("bundled-python-box");
    const manualRow = document.getElementById("manual-python-row");
    if (!box) return;
    box.className = "bundled-python-box";
    box.textContent = "번들 내장 Python 확인 중...";
    try {
      const res = await fetch("/api/bundled-python");
      const info = await res.json();
      if (!info.exists) {
        box.className = "bundled-python-box not-found";
        box.innerHTML = `번들 내장 Python을 찾지 못했습니다 (<code>${escapeHtml(info.path)}</code>). 개발 환경이거나 아직 오프라인 번들로 빌드되지 않은 상태로 보입니다. 아래에서 직접 경로를 지정하거나 "고급" 메뉴로 시스템 Python을 찾으세요.`;
        if (manualRow) manualRow.classList.remove("hidden");
        return;
      }
      if (!info.hasAiperf) {
        box.className = "bundled-python-box missing-aiperf";
        box.innerHTML = `번들 폴더에 Python은 있는데 aiperf가 설치되어 있지 않습니다 (<code>${escapeHtml(info.path)}</code>, ${escapeHtml(info.version || "")}). 빌드가 덜 되었거나 손상된 것 같습니다 - build-windows.ps1/build-linux.sh를 다시 실행해서 번들을 새로 만들어야 합니다.`;
        if (manualRow) manualRow.classList.remove("hidden");
        return;
      }
      // 번들이 정상이면 경로를 고를 필요 자체가 없다 - 서버가 항상 이 경로를 우선 사용하므로
      // 수동 입력란은 숨기고 확인 메시지만 보여준다.
      box.className = "bundled-python-box found";
      box.innerHTML = `✓ Python과 aiperf/mlflow가 모두 번들에 내장되어 있어 별도 설정 없이 바로 실행됩니다.<br/>
        <code>${escapeHtml(info.path)}</code> (${escapeHtml(info.version)})`;
      if (manualRow) manualRow.classList.add("hidden");
    } catch (e) {
      box.className = "bundled-python-box not-found";
      box.textContent = `확인 실패: ${e.message}`;
      if (manualRow) manualRow.classList.remove("hidden");
    }
  }

  // 자동 감지: 이 컴퓨터에 설치된 python 인터프리터들을 찾아 클릭으로 고를 수 있게 목록으로 보여줌
  document.getElementById("btn-detect-python")?.addEventListener("click", async () => {
    const container = document.getElementById("python-candidates");
    if (!container) return;
    container.innerHTML = '<p class="hint">찾는 중...</p>';
    try {
      const res = await fetch("/api/detect-python");
      const candidates = await res.json();
      container.innerHTML = "";
      if (candidates.length === 0) {
        container.innerHTML = '<p class="hint">설치된 Python을 찾지 못했습니다. 찾아보기로 직접 지정해 주세요.</p>';
        return;
      }
      const noneHaveAiperf = candidates.every((c) => !c.hasAiperf);
      if (noneHaveAiperf) {
        const warn = document.createElement("p");
        warn.className = "hint";
        warn.style.color = "var(--warn)";
        warn.textContent = "찾은 Python 중 aiperf가 설치된 것이 없습니다. 아래 목록은 '실행 가능한 Python'일 뿐이고, 고르신 후에는 그 환경에 pip install -r requirements-lock.txt로 aiperf/mlflow를 설치해야 실행됩니다 (오프라인 번들의 runtime/python.exe를 쓰면 이미 다 설치되어 있습니다).";
        container.appendChild(warn);
      }
      for (const c of candidates) {
        const item = document.createElement("div");
        item.className = "candidate-item";
        const badge = c.hasAiperf
          ? '<span class="pkg-badge ok">✓ aiperf 설치됨</span>'
          : '<span class="pkg-badge missing">✗ aiperf 없음</span>';
        item.innerHTML = `<span>${escapeHtml(c.path)}</span><span class="cver">${escapeHtml(c.version)} ${badge}</span>`;
        item.addEventListener("click", () => {
          const setPy = document.getElementById("set-python");
          if (setPy) setPy.value = c.path;
          container.innerHTML = c.hasAiperf
            ? ""
            : '<p class="hint" style="color:var(--warn)">이 Python에는 aiperf가 없습니다. 이대로 "저장"을 누르면 실행/검증 시 "No module named aiperf" 오류가 납니다.</p>';
        });
        container.appendChild(item);
      }
    } catch (e) {
      container.innerHTML = `<p class="hint">감지 실패: ${escapeHtml(e.message)}</p>`;
    }
  });

  // ---------- 폴더/파일 찾아보기 모달 (Universal File Browser) ----------
  window.openFileBrowser = function({ mode = "file", initialPath = "", targetInput = null, onSelect } = {}) {
    let modal = document.getElementById("universal-file-browser-modal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "universal-file-browser-modal";
      modal.className = "modal-overlay";
      modal.innerHTML = `
        <div class="file-browser-box">
          <div class="file-browser-header">
            <div style="font-size:14px;font-weight:700;display:flex;align-items:center;gap:6px">
              <span id="ufb-title">📁 파일 / 폴더 찾아보기</span>
            </div>
            <button type="button" class="btn btn-icon" id="ufb-close" style="font-size:16px;line-height:1;padding:4px 8px">✕</button>
          </div>
          <div class="file-browser-path-bar">
            <button type="button" class="btn btn-secondary" id="ufb-up-btn" style="padding:4px 10px;font-size:12px">⬆ 상위 폴더</button>
            <input type="text" class="input mono" id="ufb-current-path" style="flex:1;font-size:12px;padding:4px 8px" readonly />
          </div>
          <div class="file-browser-list" id="ufb-list"></div>
          <div class="file-browser-footer">
            <div style="font-size:12px;opacity:0.7;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:360px" id="ufb-selected-text">선택된 항목 없음</div>
            <div style="display:flex;gap:8px">
              <button type="button" class="btn btn-secondary" id="ufb-cancel">취소</button>
              <button type="button" class="btn btn-primary" id="ufb-select" disabled>선택</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(modal);
    }

    const titleEl = modal.querySelector("#ufb-title");
    const pathEl = modal.querySelector("#ufb-current-path");
    const listEl = modal.querySelector("#ufb-list");
    const selTextEl = modal.querySelector("#ufb-selected-text");
    const upBtn = modal.querySelector("#ufb-up-btn");
    const closeBtn = modal.querySelector("#ufb-close");
    const cancelBtn = modal.querySelector("#ufb-cancel");
    const selectBtn = modal.querySelector("#ufb-select");

    titleEl.textContent = mode === "folder" ? "📁 폴더 선택" : "📄 파일 선택";
    modal.style.display = "flex";

    let currentDir = "";
    let parentDir = null;
    let selectedItem = null;

    const targetEl = typeof targetInput === "string" ? document.getElementById(targetInput) : targetInput;

    async function loadDirectory(dir) {
      listEl.innerHTML = `<div style="padding:20px;text-align:center;opacity:.6">불러오는 중...</div>`;
      selectedItem = null;
      selectBtn.disabled = (mode === "file");
      selTextEl.textContent = mode === "folder" ? `현재 위치: ${dir || "(드라이브)"}` : "선택된 파일 없음";

      try {
        const res = await fetch(`/api/browse?dir=${encodeURIComponent(dir || "")}`);
        const data = await res.json();
        if (data.error) {
          listEl.innerHTML = `<div style="padding:20px;color:var(--color-error);text-align:center">${escapeHtml(data.error)}</div>`;
          return;
        }

        currentDir = data.current || "";
        parentDir = data.parent;
        pathEl.value = currentDir || "(드라이브 목록)";
        upBtn.disabled = parentDir === null;

        listEl.innerHTML = "";
        if (!data.entries || data.entries.length === 0) {
          listEl.innerHTML = `<div style="padding:20px;text-align:center;opacity:.5">항목이 없습니다.</div>`;
          return;
        }

        data.entries.forEach(entry => {
          if (mode === "folder" && !entry.isDirectory) return;
          const itemEl = document.createElement("div");
          itemEl.className = "file-browser-item";
          itemEl.innerHTML = `<span>${entry.isDirectory ? "📁" : "📄"}</span> <span style="flex:1">${escapeHtml(entry.name)}</span>`;
          
          itemEl.addEventListener("click", () => {
            listEl.querySelectorAll(".file-browser-item").forEach(i => i.classList.remove("active"));
            itemEl.classList.add("active");
            selectedItem = entry;
            selTextEl.textContent = `선택: ${entry.name}`;
            selectBtn.disabled = false;
          });

          itemEl.addEventListener("dblclick", () => {
            if (entry.isDirectory) {
              loadDirectory(entry.path);
            } else if (mode === "file") {
              confirmSelection(entry.path);
            }
          });

          listEl.appendChild(itemEl);
        });
      } catch (e) {
        listEl.innerHTML = `<div style="padding:20px;color:var(--color-error);text-align:center">오류: ${escapeHtml(e.message)}</div>`;
      }
    }

    function confirmSelection(path) {
      const finalPath = path || (selectedItem ? selectedItem.path : (mode === "folder" ? currentDir : ""));
      if (!finalPath) return;
      modal.style.display = "none";
      if (targetEl) {
        targetEl.value = finalPath;
        targetEl.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (typeof onSelect === "function") {
        onSelect(finalPath);
      }
    }

    function closeModal() {
      modal.style.display = "none";
    }

    upBtn.onclick = () => {
      if (parentDir !== null) {
        loadDirectory(parentDir);
      }
    };
    closeBtn.onclick = closeModal;
    cancelBtn.onclick = closeModal;
    selectBtn.onclick = () => confirmSelection();

    modal.onclick = (e) => {
      if (e.target === modal) closeModal();
    };

    const startDir = initialPath || (targetEl && targetEl.value) || "";
    loadDirectory(startDir);
  };

  function openBrowseModal(targetInput, mode) {
    window.openFileBrowser({ targetInput, mode });
  }
  window.openBrowseModal = openBrowseModal;

  document.getElementById("btn-browse-python")?.addEventListener("click", () => openBrowseModal("set-python", "file"));
  document.querySelectorAll(".btn-browse").forEach((btn) => {
    btn.addEventListener("click", () => openBrowseModal(btn.dataset.target, btn.dataset.mode));
  });
  document.getElementById("settings-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target;
    const body = {
      runner: {
        mode: form.querySelector('[name="runner.mode"]').value,
        pythonPath: form.querySelector('[name="runner.pythonPath"]').value,
        dockerComposeFile: form.querySelector('[name="runner.dockerComposeFile"]').value,
        dockerService: form.querySelector('[name="runner.dockerService"]').value,
      },
      mlflowUrl: form.querySelector('[name="mlflowUrl"]').value,
      artifactRoot: form.querySelector('[name="artifactRoot"]').value,
      smoketestLogDir: form.querySelector('[name="smoketestLogDir"]').value.trim() || null,
      tokenizerMap: textToTokenizerMap(form.querySelector('[name="tokenizerMap"]').value),
    };
    await fetch("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    document.getElementById("settings-saved").textContent = "저장됨 ✓";
    setTimeout(() => (document.getElementById("settings-saved").textContent = ""), 2000);
    applyMlflowDefault();
    applyTokenizerDefault();
  });

  // ---------- init ----------
  // 설정 탭의 MLflow 서버 URL을 명령어 폼의 --mlflow-tracking-uri 기본값으로 채워준다.
  // 사용자가 이 필드를 직접 다른 값으로 바꾼 적이 있으면 (마지막으로 자동 채운 값과 다르면) 건드리지 않는다.
  let lastAutoMlflowUrl = null;
  function setMlflowTrackingUri(url) {
    const key = "mlflow-tracking-uri";
    state.config[key] = url;
    lastAutoMlflowUrl = url;
    document.querySelectorAll(`#opt-${CSS.escape(key)}`).forEach((el) => (el.value = url));
    schedulePreview();
  }
  async function applyMlflowDefault() {
    const key = "mlflow-tracking-uri";
    const res = await fetch("/api/settings");
    const s = await res.json();
    if (!s.mlflowUrl) return;
    if (key in state.config && state.config[key] !== lastAutoMlflowUrl) return; // 사용자가 직접 수정함
    setMlflowTrackingUri(s.mlflowUrl);
  }

  // --model-names 값이 설정 탭의 "모델 -> 토크나이저 매핑"에 등록돼 있으면 --tokenizer를
  // 자동으로 채워준다 (Ollama 태그는 HF repo id가 아니라서 aiperf가 자동으로 못 찾는다).
  // --model-names가 바뀔 때마다(onFieldChange) 다시 호출된다.
  let lastAutoTokenizer = null;
  async function applyTokenizerDefault() {
    const modelKey = "model-names";
    const tokenizerKey = "tokenizer";
    const rawModel = state.config[modelKey];
    if (!rawModel) return;
    const firstModel = String(rawModel).split(/[\n,]/)[0].trim();
    const res = await fetch("/api/settings");
    const s = await res.json();
    const mapped = s.tokenizerMap && s.tokenizerMap[firstModel];
    if (!mapped) return;
    if (tokenizerKey in state.config && state.config[tokenizerKey] !== lastAutoTokenizer) return; // 사용자가 직접 수정함
    state.config[tokenizerKey] = mapped;
    lastAutoTokenizer = mapped;
    document.querySelectorAll(`#opt-${CSS.escape(tokenizerKey)}`).forEach((el) => (el.value = mapped));
    schedulePreview();
  }

  // --model-names 입력창(들)에 연결된 <datalist>를 이 오프라인 번들이 토크나이저까지
  // 미리 알고 있는 모델(tokenizerMap 키) 목록으로 채운다. ":latest" 별칭은 목록에 중복으로
  // 안 보이게 대표 이름 하나만 남긴다. input은 datalist가 있어도 자유 입력이 막히지 않는다 -
  // 목록에 없는 모델도 그대로 직접 타이핑해서 쓸 수 있다.
  async function populateModelDatalist() {
    const dl = document.getElementById("model-names-datalist");
    if (!dl) return;
    try {
      const res = await fetch("/api/settings");
      const s = await res.json();
      const names = Object.keys(s.tokenizerMap || {}).filter((n) => !n.endsWith(":latest"));
      dl.innerHTML = names.map((n) => `<option value="${escapeHtml(n)}"></option>`).join("");
    } catch {}
  }

  // ── 부하발생기 관리 (원격 윈도우 노드 등록 · 헬스체크 · 오프라인 번들 배포) ──────────
  const GEN_STATUS_LABEL = {
    unknown: { text: "미확인", cls: "tag-neutral" },
    unreachable: { text: "연결 안 됨", cls: "tag-bad" },
    reachable_no_runtime: { text: "설치 필요", cls: "tag-warn" },
    ready: { text: "준비됨", cls: "tag-ok" },
    error: { text: "오류", cls: "tag-bad" },
  };

  function renderGeneratorList(nodes) {
    const ul = document.getElementById("generator-list");
    if (!ul) return;
    if (!nodes || nodes.length === 0) {
      ul.innerHTML = '<li class="generator-empty-row" style="border:none;cursor:default"><p class="hint" style="padding:12px 4px">등록된 부하발생기가 없습니다.</p></li>';
      return;
    }
    ul.innerHTML = nodes.map((n) => {
      const st = GEN_STATUS_LABEL[n.status] || GEN_STATUS_LABEL.unknown;
      return `
      <li data-node-id="${escapeHtml(n.id)}" style="cursor:default;flex-direction:column;align-items:stretch">
        <div style="display:flex;align-items:flex-start;gap:8px;width:100%">
          <div class="run-list-body" style="flex:1">
            <div class="run-list-date">${escapeHtml(n.label || n.host)}</div>
            <div class="run-list-meta">
              <span class="mono">${escapeHtml(n.sshUser)}@${escapeHtml(n.host)}:${escapeHtml(String(n.port || 22))}</span>
              <span class="tag ${st.cls}">${st.text}</span>
            </div>
            ${n.detail ? `<div style="font-size:11px;opacity:.65;margin-top:3px">${escapeHtml(n.detail)}</div>` : ""}
          </div>
          <div style="display:flex;gap:6px;flex-shrink:0">
            <button type="button" class="btn btn-secondary" data-gen-action="check" data-id="${escapeHtml(n.id)}" style="font-size:12px">연결 테스트</button>
            <button type="button" class="btn btn-secondary" data-gen-action="deploy" data-id="${escapeHtml(n.id)}" style="font-size:12px">배포</button>
            <button type="button" class="btn btn-ghost" data-gen-action="delete" data-id="${escapeHtml(n.id)}" style="font-size:12px">삭제</button>
          </div>
        </div>
        <div class="log-view" id="gen-log-${escapeHtml(n.id)}" style="display:none;max-height:160px;margin-top:8px;font-size:11px"></div>
      </li>`;
    }).join("");

    ul.querySelectorAll("[data-gen-action]").forEach((btn) => {
      btn.addEventListener("click", () => handleGeneratorAction(btn.dataset.genAction, btn.dataset.id));
    });
  }

  window.loadRemoteNodes = async function() {
    try {
      const res = await fetch("/api/remote-nodes");
      const nodes = await res.json();
      renderGeneratorList(nodes);
    } catch (e) {
      toast("부하발생기 목록을 불러오지 못했습니다: " + (e.message || e));
    }
  };

  async function handleGeneratorAction(action, id) {
    if (action === "delete") {
      if (!confirm("이 부하발생기를 삭제할까요?")) return;
      await fetch(`/api/remote-nodes/${id}`, { method: "DELETE" });
      window.loadRemoteNodes();
      return;
    }
    if (action === "check") {
      const btn = document.querySelector(`[data-gen-action="check"][data-id="${CSS.escape(id)}"]`);
      if (btn) { btn.disabled = true; btn.textContent = "확인 중…"; }
      try {
        await fetch(`/api/remote-nodes/${id}/check`, { method: "POST" });
      } catch {}
      window.loadRemoteNodes();
      return;
    }
    if (action === "deploy") {
      const logEl = document.getElementById(`gen-log-${id}`);
      const btn = document.querySelector(`[data-gen-action="deploy"][data-id="${CSS.escape(id)}"]`);
      if (logEl) { logEl.style.display = "block"; logEl.textContent = "배포 시작 중…\n"; }
      if (btn) { btn.disabled = true; btn.textContent = "배포 중…"; }
      try {
        const res = await fetch(`/api/remote-nodes/${id}/deploy`, { method: "POST" });
        const data = await res.json();
        if (!res.ok || !data.deployId) {
          if (logEl) logEl.textContent += `시작 실패: ${data.error || res.status}\n`;
          if (btn) { btn.disabled = false; btn.textContent = "배포"; }
          return;
        }
        // 776MB/25,473개 파일 tar 스트림 전송이라 수십 초~수 분 걸릴 수 있다 - /api/run과
        // 같은 SSE 패턴(POST로 시작 → GET .../stream 구독)으로 진행 로그를 실시간 표시한다.
        const es = new EventSource(`/api/remote-deploy/${data.deployId}/stream`);
        const finish = (statusPayload) => {
          es.close();
          if (btn) { btn.disabled = false; btn.textContent = "배포"; }
          if (statusPayload) toast(statusPayload.status === "success" ? "배포 완료" : `배포 실패: ${statusPayload.error || ""}`);
          window.loadRemoteNodes();
        };
        es.addEventListener("init", (ev) => {
          const payload = JSON.parse(ev.data);
          if (logEl && payload.backlog) logEl.textContent = payload.backlog;
          if (logEl) logEl.scrollTop = logEl.scrollHeight;
          if (payload.status !== "running") finish(null);
        });
        es.addEventListener("log", (ev) => {
          const payload = JSON.parse(ev.data);
          if (logEl) { logEl.textContent += payload.text; logEl.scrollTop = logEl.scrollHeight; }
        });
        es.addEventListener("status", (ev) => finish(JSON.parse(ev.data)));
        es.onerror = () => finish(null);
      } catch (e) {
        if (logEl) logEl.textContent += `오류: ${e.message || e}\n`;
        if (btn) { btn.disabled = false; btn.textContent = "배포"; }
      }
    }
  }

  const btnAddGenerator = document.getElementById("btn-add-generator");
  if (btnAddGenerator) {
    btnAddGenerator.addEventListener("click", async () => {
      const errEl = document.getElementById("generator-add-error");
      if (errEl) errEl.textContent = "";
      const body = {
        label: document.getElementById("gen-label").value.trim(),
        host: document.getElementById("gen-host").value.trim(),
        port: document.getElementById("gen-port").value.trim() || "22",
        sshUser: document.getElementById("gen-user").value.trim(),
        sshKeyPath: document.getElementById("gen-keypath").value.trim(),
        remoteDir: document.getElementById("gen-remotedir").value.trim(),
      };
      if (!body.host || !body.sshUser || !body.sshKeyPath || !body.remoteDir) {
        if (errEl) errEl.textContent = "호스트/사용자/키 경로/원격 폴더는 필수입니다.";
        return;
      }
      try {
        const res = await fetch("/api/remote-nodes", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        const data = await res.json();
        if (!res.ok) { if (errEl) errEl.textContent = data.error || "추가 실패"; return; }
        ["gen-label", "gen-host", "gen-user", "gen-keypath", "gen-remotedir"].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.value = "";
        });
        const portEl = document.getElementById("gen-port");
        if (portEl) portEl.value = "22";
        window.loadRemoteNodes();
      } catch (e) {
        if (errEl) errEl.textContent = "추가 실패: " + (e.message || e);
      }
    });
  }

  // ── A2A(Agent-to-Agent) 에이전트 - 마법사 "서버 연결 설정" 탭에 완전히 인라인으로 흡수됨 ──
  // 배경: SendMessage는 답변 대신 작업 id만 돌려주고, GetTask를 완료될 때까지 반복
  // 호출해야 실제 답변이 나오는 비동기 프로토콜이라 aiperf의 "요청 1개 -> 응답 1개" 모델과
  // 안 맞는다 - server.js의 /api/a2a-proxy/:id가 그 폴링을 대신 해주는 로컬 프록시 역할을
  // 한다. 예전엔 "설정 → A2A 에이전트"라는 별도 화면에 미리 등록해두고 "이 에이전트로
  // 마법사 열기" 버튼으로 우회해야 했는데, 사용자가 "일반 구성 흐름과 분리돼 있는 게
  // 이상하다"고 지적 - 레코딩 탭과 완전히 동일한 방식(등록 목록 없이, 그때그때 입력하고
  // 재사용은 프리셋으로만)으로 renderWizard()의 "w3-conn-tab-a2a" 패널 안에 흡수했다.
  // wireA2aPanel(panel)이 이 패널의 입력/버튼을 전부 담당한다 - renderWizard() 참고.

  // SendMessage/GetTask 왕복 한 단계(step)를 사람이 읽기 쉬운 텍스트로 펼쳐 보여준다 -
  // 필드 경로 설정이 맞는지 "테스트 메시지 보내기" 결과에서 그 자리에서 확인할 수 있게.
  function formatA2aStep(step, idx) {
    const title = step.phase === "send" ? `#${idx + 1} SendMessage 요청/응답` : `#${idx + 1} GetTask 폴링 ${step.pollCount}회차`;
    // 실제로 나간 그대로의 URL/헤더(키 마스킹 없이)/바디를 전부 보여준다 - 순수 HTML
    // 404(nginx 등) 응답은 앱 에러가 아니라 요청이 라우팅 단계에서 막혔다는 뜻인데, 재구성한
    // 값이 아니라 진짜 나간 요청을 그대로 봐야 URL이 틀렸는지 키/헤더가 안 실렸는지 로그만
    // 보고 바로 판단할 수 있다(사용자 요청으로 헤더/바디 전체 노출, 키도 감추지 않음).
    const urlLine = step.url ? `요청 URL: ${step.url}\n` : "";
    const headersLine = step.headers ? `요청 헤더: ${JSON.stringify(step.headers)}\n` : "";
    const bodyLine = step.body ? `요청 바디: ${JSON.stringify(step.body, null, 1)}\n` : "";
    const respJson = step.response && step.response.json;
    const respText = respJson ? JSON.stringify(respJson, null, 1) : (step.response ? step.response.rawText : "(응답 없음)");
    return `── ${title} ──\n${urlLine}${headersLine}${bodyLine}응답: ${respText}`;
  }

  // 마법사 "서버 연결 설정" 탭 안의 A2A 패널을 담당한다(레코딩 탭을 담당하는
  // wireRecordingPanel과 완전히 같은 역할 분담 - renderWizard()가 매번 이 패널 HTML을
  // 새로 그린 뒤 호출한다). 등록 목록/수정/삭제 개념이 없다 - 필드는 전부 state.a2a.draft에
  // 바로 반영되고, "이 설정 사용하기"를 누른 순간에만 서버에 저장(POST/PUT)된다. 여러
  // 에이전트를 오가며 쓰고 싶으면 "프리셋"으로 저장/불러오면 된다(레코딩 설정도 동일).
  function wireA2aPanel(panel) {
    const d = state.a2a.draft;
    const FIELD_MAP = {
      "w3-a2a-label": "label", "w3-a2a-url": "url", "w3-a2a-apikey": "apiKey", "w3-a2a-cardurl": "agentCardUrl",
      "w3-a2a-method": "method", "w3-a2a-gettask-method": "getTaskMethod", "w3-a2a-message-role": "messageRole",
      "w3-a2a-taskid-path": "taskIdPath", "w3-a2a-status-path": "statusPath",
      "w3-a2a-done-values": "doneStatusValues", "w3-a2a-failed-values": "failedStatusValues",
      "w3-a2a-answer-path": "answerPath", "w3-a2a-poll-interval": "pollIntervalMs", "w3-a2a-timeout": "timeoutMs",
      "w3-a2a-retry-interval": "retryIntervalMs", "w3-a2a-max-retries": "maxRetries", "w3-a2a-request-script": "requestScript",
    };
    Object.entries(FIELD_MAP).forEach(([id, key]) => {
      const el = panel.querySelector("#" + id);
      if (!el) return;
      el.addEventListener("input", () => { d[key] = el.value; });
    });

    function buildAgentFromDraft() {
      const splitCsv = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);
      const maxRetries = Number(d.maxRetries);
      return {
        label: (d.label || "").trim(),
        url: (d.url || "").trim(),
        apiKey: (d.apiKey || "").trim(),
        agentCardUrl: (d.agentCardUrl || "").trim(),
        method: (d.method || "").trim() || "SendMessage",
        getTaskMethod: (d.getTaskMethod || "").trim() || "GetTask",
        messageRole: (d.messageRole || "").trim() || "user",
        taskIdPath: (d.taskIdPath || "").trim() || "result.task.id",
        statusPath: (d.statusPath || "").trim() || "result.status.state",
        doneStatusValues: splitCsv(d.doneStatusValues || "TASK_STATE_COMPLETED"),
        failedStatusValues: splitCsv(d.failedStatusValues || "TASK_STATE_FAILED,TASK_STATE_CANCELED,TASK_STATE_REJECTED"),
        answerPath: (d.answerPath || "").trim() || "result.status.message.parts[0].text",
        pollIntervalMs: Number(d.pollIntervalMs) || 1000,
        timeoutMs: Number(d.timeoutMs) || 60000,
        retryIntervalMs: Number(d.retryIntervalMs) || 2000,
        maxRetries: Number.isFinite(maxRetries) && maxRetries >= 0 ? maxRetries : 2,
        requestScript: d.requestScript || "",
      };
    }

    const logEl = panel.querySelector("#w3-a2a-log");
    function setLog(text) { if (logEl) { logEl.style.display = "block"; logEl.textContent = text; } }

    const testBtn = panel.querySelector("#w3-a2a-test");
    if (testBtn) {
      testBtn.addEventListener("click", async () => {
        const agent = buildAgentFromDraft();
        if (!agent.url) { toast("URL을 먼저 입력하세요."); return; }
        const text = prompt("보낼 테스트 메시지:", "테스트 메시지입니다.");
        if (text === null) return;
        // 요청 스크립트가 ctx.requestBody를 참조할 수 있으므로(예: aiperf의 --extra-inputs로
        // 덧붙는 필드에서 첨부파일 경로를 읽는 경우), 실제 부하테스트 전에 그 경로까지
        // 여기서 시뮬레이션해볼 수 있게 테스트용 JSON 본문을 추가로 물어본다 - 스크립트가
        // 없으면 물어볼 필요가 없으니 기존처럼 메시지 하나만으로 끝난다.
        let requestBody = null;
        if (agent.requestScript) {
          const raw = prompt("스크립트의 ctx.requestBody로 넘길 테스트용 요청 본문(JSON, 선택 - 비워두면 null):", "");
          if (raw) {
            try { requestBody = JSON.parse(raw); }
            catch (e) { toast("요청 본문 JSON 파싱 실패: " + e.message); return; }
          }
        }
        setLog("전송 중… (SendMessage → GetTask 폴링)\n");
        testBtn.disabled = true; testBtn.textContent = "테스트 중…";
        try {
          const res = await fetch("/api/a2a-test", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ agent, text, requestBody, agentId: state.a2a.savedAgentId || null }),
          });
          const data = await res.json();
          const stepsText = (data.steps || []).map(formatA2aStep).join("\n\n");
          if (data.ok) {
            setLog(`✓ 성공 (폴링 ${data.pollCount}회)\n\n최종 답변:\n${data.answer}\n\n${stepsText}`);
            toast("테스트 성공 - 최종 답변을 받았습니다.");
          } else {
            setLog(`✗ 실패: ${data.error}\n\n${stepsText}`);
            toast("테스트 실패: " + data.error);
          }
        } catch (e) {
          setLog(`✗ 요청 자체가 실패했습니다: ${e.message || e}`);
        } finally {
          testBtn.disabled = false; testBtn.textContent = "테스트 메시지 보내기";
        }
      });
    }

    const cardBtn = panel.querySelector("#w3-a2a-card");
    if (cardBtn) {
      cardBtn.addEventListener("click", async () => {
        const agentCardUrl = (d.agentCardUrl || "").trim();
        if (!agentCardUrl) { toast("Agent Card URL을 먼저 입력하세요."); return; }
        setLog("에이전트 카드 가져오는 중…\n");
        cardBtn.disabled = true; cardBtn.textContent = "확인 중…";
        try {
          const res = await fetch("/api/a2a-card", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ agentCardUrl, apiKey: (d.apiKey || "").trim(), agentId: state.a2a.savedAgentId || null }),
          });
          const data = await res.json();
          if (data.error) {
            setLog(`✗ ${data.error}`);
          } else if (data.ok) {
            const body = data.json ? JSON.stringify(data.json, null, 1) : data.rawText;
            setLog(`✓ 카드 응답 (HTTP ${data.status})\n입력한 URL과 아래 카드가 선언한 실제 호출 주소(보통 "url" 필드)가 같은지 비교해보세요.\n\n${body}`);
          } else {
            setLog(`✗ 카드 요청 실패 (HTTP ${data.status || "?"}): ${data.rawText || data.error || ""}`);
          }
        } catch (e) {
          setLog(`✗ 요청 자체가 실패했습니다: ${e.message || e}`);
        } finally {
          cardBtn.disabled = false; cardBtn.textContent = "에이전트 카드 확인";
        }
      });
    }

    const applyBtn = panel.querySelector("#w3-a2a-apply");
    const applyStatus = panel.querySelector("#w3-a2a-apply-status");
    if (applyBtn) {
      applyBtn.addEventListener("click", async () => {
        const agent = buildAgentFromDraft();
        if (!agent.url) {
          if (applyStatus) applyStatus.textContent = "URL을 먼저 입력하세요.";
          return;
        }
        if (applyStatus) applyStatus.textContent = "저장 중…";
        applyBtn.disabled = true;
        try {
          // 이미 이 세션에서 한 번 적용해서 id가 있으면(필드를 고쳐서 재적용하는 경우)
          // 새 레코드를 또 만들지 않고 그 id를 PUT으로 갱신한다 - 레코딩 기능의
          // existingPath와 같은 이유(재적용할 때마다 서버에 고아 레코드가 쌓이는 것 방지).
          const existingId = state.a2a.savedAgentId;
          const res = await fetch(existingId ? `/api/a2a-agents/${existingId}` : "/api/a2a-agents", {
            method: existingId ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(agent),
          });
          const data = await res.json();
          if (!res.ok) {
            if (applyStatus) applyStatus.textContent = data.error || "저장에 실패했습니다.";
            return;
          }
          state.a2a.savedAgentId = data.id;
          // A2A와 레코딩(--config)은 둘 다 결국 url/custom-endpoint를 정하는 서로 배타적인
          // 방법이다 - 하나를 적용하면 다른 하나는 반드시 꺼야 뒤섞이지 않는다(레코딩 쪽
          // "이 설정 사용하기"도 대칭적으로 이 A2A 마커를 지운다 - wireRecordingPanel 참고).
          delete state.config["config"];
          state.recording.appliedDisplay = null;
          state.config["url"] = window.location.origin;
          state.config["custom-endpoint"] = `/api/a2a-proxy/${data.id}`;
          state.config["endpoint-type"] = "chat";
          state.config["streaming"] = "false";
          // aiperf 입장에서 실제 --url은 이 프록시(로컬 주소)가 맞지만, "무슨 서버를
          // 테스트하는가"를 사람이 보는 요약/헤더에는 진짜 최종 대상을 보여줘야 한다 -
          // 실제 CLI 인자로는 안 나가는 내부 표시 전용 키(effectiveDisplayUrl이 사용,
          // command-builder.js의 schema 옵션에 없는 키라 buildArgs가 그냥 무시함).
          state.config["_a2a-real-target-url"] = agent.url;
          document.querySelectorAll("#opt-config").forEach((el) => { el.value = ""; });
          document.querySelectorAll("#opt-url").forEach((el) => { el.value = state.config["url"]; });
          document.querySelectorAll("#opt-custom-endpoint").forEach((el) => { el.value = state.config["custom-endpoint"]; });
          document.querySelectorAll("#opt-endpoint-type").forEach((el) => { el.value = "chat"; });
          if (applyStatus) applyStatus.textContent = "적용됨";
          toast(`A2A 에이전트 설정을 적용했습니다: ${agent.label || agent.url}`);
          recomputeRequiredFields();
          schedulePreview();
          updateCommandPreview();
          renderWizard(); // 배너/탭 잠금 상태를 반영해 단계 패널을 다시 그림
        } catch (e) {
          if (applyStatus) applyStatus.textContent = "오류: " + (e.message || e);
        } finally {
          applyBtn.disabled = false;
        }
      });
    }

    const clearBtn = panel.querySelector("#w3-a2a-clear");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        delete state.config["url"];
        delete state.config["custom-endpoint"];
        delete state.config["endpoint-type"];
        delete state.config["streaming"];
        delete state.config["_a2a-real-target-url"];
        document.querySelectorAll("#opt-url,#opt-custom-endpoint,#opt-endpoint-type").forEach((el) => { el.value = ""; });
        toast("A2A 에이전트 설정을 해제했습니다 - 수동 설정으로 돌아갑니다.");
        recomputeRequiredFields();
        schedulePreview();
        updateCommandPreview();
        renderWizard();
      });
    }

    // 프리셋을 불러왔거나 새로고침으로 이 세션의 state.a2a.draft가 비어있는 채로, 이미
    // 적용된 A2A 설정(state.config["_a2a-real-target-url"] + custom-endpoint)만 남아있는
    // 경우 - custom-endpoint에 박힌 agent id로 서버에 저장된 실제 필드값을 다시 읽어와
    // 폼을 채운다(레코딩 기능의 loadRecordedConfigSummary와 같은 이유 - 재실행 자체는
    // --config/custom-endpoint가 그대로 있어 이미 잘 되지만, 그 설정을 다시 열어 고치려면
    // 화면에도 값이 보여야 한다).
    const customEndpoint = state.config["custom-endpoint"] || "";
    const proxyIdMatch = /^\/api\/a2a-proxy\/([\w-]+)$/.exec(customEndpoint);
    if (proxyIdMatch && !state.a2a.savedAgentId && state.a2a._pendingFetchFor !== proxyIdMatch[1]) {
      state.a2a._pendingFetchFor = proxyIdMatch[1];
      (async () => {
        try {
          const res = await fetch("/api/a2a-agents");
          const agents = await res.json();
          const found = Array.isArray(agents) ? agents.find((a) => a.id === proxyIdMatch[1]) : null;
          if (!found) return; // 서버에서 지워졌거나 다른 인스턴스의 프리셋 - 조용히 포기, 재실행 자체엔 지장 없음
          state.a2a.savedAgentId = found.id;
          state.a2a.draft = {
            label: found.label || "", url: found.url || "", apiKey: found.apiKey || "", agentCardUrl: found.agentCardUrl || "",
            method: found.method || "SendMessage", getTaskMethod: found.getTaskMethod || "GetTask", messageRole: found.messageRole || "user",
            taskIdPath: found.taskIdPath || "result.task.id", statusPath: found.statusPath || "result.status.state",
            doneStatusValues: (found.doneStatusValues || ["TASK_STATE_COMPLETED"]).join(","),
            failedStatusValues: (found.failedStatusValues || ["TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"]).join(","),
            answerPath: found.answerPath || "result.status.message.parts[0].text",
            pollIntervalMs: found.pollIntervalMs || 1000, timeoutMs: found.timeoutMs || 60000,
            retryIntervalMs: found.retryIntervalMs || 2000, maxRetries: found.maxRetries != null ? found.maxRetries : 2,
            requestScript: found.requestScript || "",
          };
          const stepBeforeReload = state.wizardStep;
          renderWizard();
          showWizardStep(stepBeforeReload);
        } catch (e) {
          console.warn("[a2a] 기존 설정 재조회 실패:", e);
        } finally {
          state.a2a._pendingFetchFor = null;
        }
      })();
    }
  }

  // ── 스케줄 (저장된 프리셋을 정해진 시간에 자동 실행) ────────────────────────
  // 예전엔 사이드바 라벨이 "프리셋 · 스케줄"이었지만 실제로는 프리셋 관리 화면 하나뿐이고
  // 스케줄 기능 자체는 없었다 - 요청대로 별도 화면으로 분리하고 실제로 구현한다. 프리셋은
  // 브라우저 localStorage에만 있어서(loadPresets) 서버는 그 목록을 모른다 - 그래서 스케줄을
  // 만들 때 그 프리셋의 config를 통째로 서버에 같이 보내서 스케줄 자체에 저장해둔다(서버
  // server.js startScheduleChecker 참고 - 이 컨트롤패널 프로세스가 켜져 있는 동안만 동작).
  function scheduleTypeText(s) {
    if (s.type === "once") return s.runAtMs ? `한 번만 · ${new Date(s.runAtMs).toLocaleString()}` : "한 번만";
    if (s.type === "daily") return `매일 · ${s.timeOfDay}`;
    if (s.type === "interval") return `${s.intervalMinutes}분마다 반복`;
    return s.type;
  }
  function scheduleConfigSummary(cfg) {
    const parts = [];
    if (cfg && cfg["model-names"]) parts.push(String(cfg["model-names"]).split(/[,\n]/)[0].trim());
    if (cfg && cfg["concurrency"]) parts.push(`c=${cfg["concurrency"]}`);
    else if (cfg && cfg["request-rate"]) parts.push(`${cfg["request-rate"]} req/s`);
    return parts.join(" · ") || "설정 정보 없음";
  }
  function renderScheduleRow(s) {
    // overdueWaiting: 목표 시각은 지났지만 다른 실행이 진행 중이라 겹치지 않게 일부러
    // 대기 중인 상태(server.js GET /api/schedules에서 매번 다시 계산) - 이걸 안 알려주면
    // 그냥 지나간 "다음 실행 [과거 시각]"만 계속 보여서 "시간이 됐는데 안 됐다"는 오해를
    // 산다(사용자 보고로 확인) - 실제로는 정상 대기 중이라는 걸 명확히 알려준다.
    const nextText = s.enabled
      ? (s.overdueWaiting
          ? `실행 대기 중 (다른 실행이 끝나면 자동 시작 · 예정 ${new Date(s.nextRunAt).toLocaleString()})`
          : (s.nextRunAt ? `다음 실행 ${new Date(s.nextRunAt).toLocaleString()}` : "다음 실행 시각 계산 중"))
      : "비활성화됨";
    const isErr = s.lastRunStatus && String(s.lastRunStatus).startsWith("오류");
    const lastText = s.lastRunAt
      ? `마지막 실행 ${new Date(s.lastRunAt).toLocaleString()}${isErr ? " (" + escapeHtml(s.lastRunStatus) + ")" : ""}`
      : "아직 실행된 적 없음";
    // 행 전체를 흐리게 하는 .disabled는 opacity라 부모에 걸리면 자식(버튼)이 자기
    // opacity를 1로 줘도 못 이긴다 - "한 번만" 스케줄이 실행되고 나면 enabled=false가 돼서
    // 행 전체가 흐려지는데, 그 실행이 지금 실제로 돌고 있어서 "실행 화면 보기"가 버젓이
    // 클릭 가능한 상태여도 흐려진 행 안에서는 마치 비활성화된 것처럼 보였다(사용자 보고로
    // 확인됨 - 서버 데이터는 계속 lastRunRunning:true로 정확했다). 지금 도는 실행이 있으면
    // "이 행은 죽은 게 아니다"로 보고 흐림 처리를 걸지 않는다.
    const rowDisabled = !s.enabled && !s.lastRunRunning;
    // "실행 화면 보기" 버튼 하나로 뭉뚱그리지 않고, 지금 상태에 맞는 배지+버튼으로 갈아
    // 끼운다(요청 반영) - 실행 중이면 "실행 중"+화면 보기(그 실행 화면으로), 끝났으면
    // "실행 완료"+결과 보기(그 실행의 "테스트 수행 결과" 상세로). 아직 한 번도 안 돌았으면
    // 아무 것도 안 보여준다(보여줄 실행/결과 자체가 없음).
    let runActionHtml = "";
    if (s.lastRunRunning) {
      runActionHtml = `<span class="badge running">실행 중</span>` +
        `<button type="button" class="btn btn-primary" data-sched-goto-run="${escapeHtml(s.lastRunId)}" style="font-size:12px">화면 보기</button>`;
    } else if (s.lastRunId) {
      const hasResult = !!s.lastRunCsvFile;
      runActionHtml = `<span class="badge success">실행 완료</span>` +
        `<button type="button" class="btn btn-primary" data-sched-view-result="${hasResult ? escapeHtml(s.lastRunDir) : ""}" data-sched-view-csv="${hasResult ? escapeHtml(s.lastRunCsvFile) : ""}" style="font-size:12px"${hasResult ? "" : " disabled"}>결과 보기</button>`;
    }
    return `
      <div class="schedule-row${rowDisabled ? " disabled" : ""}" data-schedule-id="${s.id}">
        <div class="schedule-row-main">
          <div class="schedule-row-title">${escapeHtml(s.label || scheduleConfigSummary(s.config))}</div>
          <div class="schedule-row-sub mono">${escapeHtml(scheduleConfigSummary(s.config))} · ${escapeHtml(scheduleTypeText(s))}</div>
          <div class="schedule-row-meta${isErr ? " err" : ""}${s.overdueWaiting ? " waiting" : ""}">${escapeHtml(nextText)} · ${escapeHtml(lastText)}</div>
        </div>
        <div class="schedule-row-actions">
          ${runActionHtml}
          <button type="button" class="btn btn-secondary" data-sched-edit="${s.id}" style="font-size:12px">수정</button>
          <button type="button" class="btn btn-secondary" data-sched-toggle="${s.id}" style="font-size:12px">${s.enabled ? "비활성화" : "활성화"}</button>
          <button type="button" class="btn btn-ghost" data-sched-delete="${s.id}" style="font-size:12px">삭제</button>
        </div>
      </div>`;
  }
  let scheduleCache = []; // 최근 목록 - "수정" 버튼이 id로 원본 스케줄을 다시 찾을 때 쓴다
  // silent:true는 화면에 이미 목록이 떠 있는 상태에서 백그라운드로 최신 상태만 다시
  // 받아오는 용도(아래 폴링) - 매번 "불러오는 중..."으로 깜빡이면 거슬리므로 그 표시는
  // 최초 진입/수동 새로고침 때만 보여준다.
  window.loadSchedules = async function(opts) {
    const silent = !!(opts && opts.silent);
    const listEl = document.getElementById("schedule-list");
    if (!listEl) return;
    if (!silent) listEl.innerHTML = '<p class="hint" style="padding:24px">불러오는 중...</p>';
    let data;
    try {
      const res = await fetch("/api/schedules");
      data = await res.json();
    } catch (e) {
      if (!silent) listEl.innerHTML = `<p class="hint" style="padding:24px">스케줄을 불러오지 못했습니다: ${escapeHtml(e.message || String(e))}</p>`;
      return;
    }
    scheduleCache = data.schedules || [];
    listEl.innerHTML = scheduleCache.length
      ? scheduleCache.map(renderScheduleRow).join("")
      : '<p class="hint" style="padding:24px">등록된 스케줄이 없습니다.</p>';
  };
  // 스케줄은 서버 백그라운드 타이머(15초 간격 체크)가 브라우저와 무관하게 실행시키므로,
  // 사용자가 다른 화면을 보고 있어도 "방금 실행됐다"는 걸 알아야 한다(요청 반영) - 화면에
  // 상관없이 10초마다 서버에 물어봐서 각 스케줄의 lastRunAt이 바뀌었으면(=새로 실행됨)
  // 토스트를 띄운다. 처음 한 번은 기준선만 세우고 알리지 않는다(그래야 페이지를 막 열었을
  // 때 과거에 이미 실행됐던 것들까지 전부 "방금 실행됨"으로 잘못 뜨지 않는다). 스케줄
  // 화면을 보고 있으면 "실행 화면 보기" 버튼 활성화 여부(lastRunRunning)도 같이 최신화한다.
  let scheduleKnownLastRun = null; // Map<id, lastRunAt> - null이면 아직 기준선을 못 세운 상태
  async function scheduleCheckForFirings() {
    let data;
    try {
      const res = await fetch("/api/schedules");
      data = await res.json();
    } catch { return; }
    const schedules = data.schedules || [];
    if (scheduleKnownLastRun) {
      for (const s of schedules) {
        if (!s.lastRunAt) continue;
        const prev = scheduleKnownLastRun.get(s.id);
        if (prev !== undefined && s.lastRunAt !== prev) {
          const isErr = s.lastRunStatus && String(s.lastRunStatus).startsWith("오류");
          const name = s.label || scheduleConfigSummary(s.config);
          toast(isErr ? `"${name}" 스케줄 실행에 실패했습니다: ${s.lastRunStatus}` : `"${name}" 스케줄이 실행되었습니다.`);
        }
      }
    }
    scheduleKnownLastRun = new Map(schedules.map((s) => [s.id, s.lastRunAt || null]));
    const screen = document.getElementById("screen-schedule");
    if (screen && !screen.classList.contains("hidden")) {
      scheduleCache = schedules;
      const listEl = document.getElementById("schedule-list");
      if (listEl) {
        listEl.innerHTML = schedules.length
          ? schedules.map(renderScheduleRow).join("")
          : '<p class="hint" style="padding:24px">등록된 스케줄이 없습니다.</p>';
      }
    }
  }
  setInterval(scheduleCheckForFirings, 10000);
  document.getElementById("schedule-list")?.addEventListener("click", async (e) => {
    // 스케줄이 최소 한 번 실행돼서 lastRunId가 생기면 버튼이 활성화된다(그 전엔 disabled).
    // connectRunStream/run3Reset은 위쪽 실행 화면 코드(F5 재접속 로직)와 완전히 같은 함수를
    // 재사용한다 - 실행 중이면 실시간으로 이어붙고, 이미 끝난 실행이면 그 결과 화면 그대로.
    const gotoRunBtn = e.target.closest("[data-sched-goto-run]");
    if (gotoRunBtn) {
      const runId = gotoRunBtn.dataset.schedGotoRun;
      if (!runId) return;
      state.currentRunId = runId;
      run3Reset();
      window.showScreen("run");
      connectRunStream(runId);
      return;
    }
    // "결과 보기" - 이 스케줄이 마지막으로 만든(이미 끝난) 실행의 "테스트 수행 결과" 상세를
    // 바로 연다 - #run-list의 항목 클릭과 완전히 같은 방식(loadResultDetail)을 그대로 쓴다.
    const viewResultBtn = e.target.closest("[data-sched-view-result]");
    if (viewResultBtn) {
      const dir = viewResultBtn.dataset.schedViewResult;
      const csvFile = viewResultBtn.dataset.schedViewCsv;
      if (!dir || !csvFile) return;
      const sched = scheduleCache.find((s) => s.lastRunDir === dir);
      const meta = {
        title: (sched && (sched.label || scheduleConfigSummary(sched.config))) || dir,
        dateText: sched && sched.lastRunAt ? new Date(sched.lastRunAt).toLocaleString() : "",
      };
      window.showScreen("results");
      if (typeof window.loadRunList === "function") window.loadRunList();
      const detailEl = document.getElementById("result-detail");
      if (detailEl) detailEl.dataset.currentDir = dir;
      loadResultDetail(dir, csvFile, meta);
      return;
    }
    const editBtn = e.target.closest("[data-sched-edit]");
    if (editBtn) {
      const sched = scheduleCache.find((s) => s.id === editBtn.dataset.schedEdit);
      if (sched) openScheduleForm(sched);
      return;
    }
    // fetch 자체가 실패하면(서버 재시작 중이라 연결이 끊기는 등) try/catch가 없으면 아무
    // 반응 없이 조용히 묻혀서 "안 됌" 처럼 보인다 - 반드시 사용자에게 뭔가 보여준다.
    const toggleBtn = e.target.closest("[data-sched-toggle]");
    if (toggleBtn) {
      toggleBtn.disabled = true;
      try {
        const res = await fetch(`/api/schedules/${toggleBtn.dataset.schedToggle}/toggle`, { method: "POST" });
        if (!res.ok) { const d = await res.json().catch(() => ({})); toast(d.error || "상태 변경 실패"); return; }
        window.loadSchedules();
      } catch (e2) {
        toast("상태 변경 실패: " + (e2.message || String(e2)));
      } finally {
        toggleBtn.disabled = false;
      }
      return;
    }
    const delBtn = e.target.closest("[data-sched-delete]");
    if (delBtn) {
      // 삭제하면 서버가 이 스케줄이 지금 돌리고 있는 실행도 같이 중지한다(요청 반영 -
      // "스케줄은 지웠는데 실행은 계속 돈다"는 유령 실행 방지) - 미리 알려준다.
      const sched = scheduleCache.find((s) => s.id === delBtn.dataset.schedDelete);
      const runningWarning = sched && sched.lastRunRunning ? "\n\n지금 이 스케줄이 실행 중입니다 - 삭제하면 그 실행도 같이 중지됩니다." : "";
      if (!confirm(`이 스케줄을 삭제할까요?${runningWarning}`)) return;
      delBtn.disabled = true;
      try {
        const res = await fetch(`/api/schedules/${delBtn.dataset.schedDelete}`, { method: "DELETE" });
        if (!res.ok) { const d = await res.json().catch(() => ({})); toast(d.error || "삭제 실패"); return; }
        window.loadSchedules();
      } catch (e2) {
        toast("삭제 실패: " + (e2.message || String(e2)));
        delBtn.disabled = false;
      }
    }
  });
  function scheduleShowTypeFields(type) {
    document.getElementById("sched-field-once")?.classList.toggle("hidden", type !== "once");
    document.getElementById("sched-field-daily")?.classList.toggle("hidden", type !== "daily");
    document.getElementById("sched-field-interval")?.classList.toggle("hidden", type !== "interval");
  }
  // "한 번만" 실행 일시는 네이티브 datetime-local 대신 년/월/일/시/분을 각각 입력받고
  // "확인"을 눌러야 값이 확정되는 방식으로 바꿨다(요청 반영 - 브라우저/OS마다 네이티브
  // 달력 위젯 표시가 달라 혼란스럽다는 지적). 확정된 값만 onceConfirmedMs에 담기고,
  // 저장 시에도 이 값만 쓴다(필드를 만지고 확인을 안 누르면 저장이 막힌다).
  let onceConfirmedMs = null;
  function scheduleFillOnceFields(ms) {
    const d = new Date(ms);
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    set("sched-once-year", d.getFullYear());
    set("sched-once-month", d.getMonth() + 1);
    set("sched-once-day", d.getDate());
    set("sched-once-hour", d.getHours());
    set("sched-once-minute", d.getMinutes());
    set("sched-once-second", d.getSeconds());
  }
  function scheduleConfirmOnce() {
    const y = parseInt(document.getElementById("sched-once-year")?.value, 10);
    const mo = parseInt(document.getElementById("sched-once-month")?.value, 10);
    const da = parseInt(document.getElementById("sched-once-day")?.value, 10);
    const h = parseInt(document.getElementById("sched-once-hour")?.value, 10);
    const mi = parseInt(document.getElementById("sched-once-minute")?.value, 10);
    // 초는 안 채워도(빈칸) 0으로 봐준다 - 분 단위까지만 정해도 충분한 경우가 대부분이라
    // 필수로 강제하면 매번 "0"을 타이핑해야 해서 번거롭다.
    const secRaw = document.getElementById("sched-once-second")?.value;
    const se = secRaw === "" || secRaw == null ? 0 : parseInt(secRaw, 10);
    const label = document.getElementById("sched-once-confirmed-label");
    if (![y, mo, da, h, mi, se].every((n) => Number.isFinite(n)) || mo < 1 || mo > 12 || da < 1 || da > 31 || h < 0 || h > 23 || mi < 0 || mi > 59 || se < 0 || se > 59) {
      onceConfirmedMs = null;
      if (label) { label.textContent = "값이 올바르지 않습니다 - 년/월/일/시/분을 모두 입력하세요(초는 비워두면 0)."; label.style.color = "var(--color-bad)"; }
      return;
    }
    const d = new Date(y, mo - 1, da, h, mi, se, 0);
    onceConfirmedMs = d.getTime();
    if (label) { label.textContent = `${d.toLocaleString()}(으)로 확인됨`; label.style.color = ""; }
  }
  document.getElementById("sched-once-confirm")?.addEventListener("click", scheduleConfirmOnce);
  // 필드를 다시 만지면 이전 확인 값은 무효화한다 - 확인 안 누른 새 값이 그대로 저장되는 걸 방지.
  // 월/일/시/분/초는 <select>라 "change"가 기본이지만, HTML 표준상 select도 값이 바뀌면
  // "input"을 같이 쏴주므로(년 입력칸과 동일하게) 이벤트 하나로 통일해서 걸어둔다.
  ["sched-once-year", "sched-once-month", "sched-once-day", "sched-once-hour", "sched-once-minute", "sched-once-second"].forEach((id) => {
    const invalidate = () => {
      onceConfirmedMs = null;
      const label = document.getElementById("sched-once-confirmed-label");
      if (label) { label.textContent = '값을 바꿨습니다 - 다시 "확인"을 눌러주세요.'; label.style.color = ""; }
    };
    const el = document.getElementById(id);
    el?.addEventListener("input", invalidate);
    el?.addEventListener("change", invalidate); // select는 표준상 input도 같이 쏘지만 안전하게 change도 같이 건다
  });
  // null이면 "새 스케줄" 만들기, 스케줄 객체면 그 스케줄을 고쳐서 저장(수정) 모드로 연다.
  let editingScheduleId = null;
  let editingScheduleConfig = null; // 수정 모드에서 프리셋을 다시 안 골라도 기존 config를 유지하기 위한 값
  function openScheduleForm(existing) {
    const box = document.getElementById("schedule-form-box");
    if (!box) return;
    box.classList.remove("hidden");
    editingScheduleId = existing ? existing.id : null;
    editingScheduleConfig = existing ? existing.config : null;
    const title = document.getElementById("schedule-form-title");
    if (title) title.textContent = existing ? "스케줄 수정" : "새 스케줄";

    const sel = document.getElementById("sched-preset-select");
    if (sel) {
      const presets = loadPresets();
      const names = Object.keys(presets);
      sel.innerHTML = '<option value="">' + (existing ? "— 기존 설정 유지 —" : "— 프리셋 선택 —") + "</option>" +
        names.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join("");
      if (!existing && !names.length) toast("저장된 프리셋이 없습니다 - 먼저 '프리셋 관리'에서 프리셋을 저장하세요.");
    }
    document.getElementById("sched-label").value = existing ? (existing.label || "") : "";

    const type = existing ? existing.type : "once";
    const typeRadio = document.querySelector(`input[name="sched-type"][value="${type}"]`);
    if (typeRadio) typeRadio.checked = true;
    scheduleShowTypeFields(type);

    if (existing && existing.type === "once" && existing.runAtMs) {
      scheduleFillOnceFields(existing.runAtMs);
      scheduleConfirmOnce();
    } else {
      // 새 스케줄의 기본값 - 지금부터 1시간 뒤, 분 단위는 0으로 맞춰 보기 편하게 한다.
      const d = new Date(Date.now() + 3600000);
      d.setSeconds(0, 0);
      scheduleFillOnceFields(d.getTime());
      onceConfirmedMs = null;
      const label = document.getElementById("sched-once-confirmed-label");
      if (label) { label.textContent = '아직 확인하지 않았습니다 - 값을 확인하고 "확인"을 눌러주세요.'; label.style.color = ""; }
    }
    document.getElementById("sched-daily-time").value = existing && existing.type === "daily" ? existing.timeOfDay : "09:00";
    document.getElementById("sched-interval-min").value = existing && existing.type === "interval" ? existing.intervalMinutes : 60;
  }
  document.getElementById("btn-new-schedule")?.addEventListener("click", () => openScheduleForm(null));
  document.getElementById("sched-cancel")?.addEventListener("click", () => {
    document.getElementById("schedule-form-box")?.classList.add("hidden");
  });
  document.querySelectorAll('input[name="sched-type"]').forEach((r) => {
    r.addEventListener("change", () => scheduleShowTypeFields(r.value));
  });
  const schedSaveBtn = document.getElementById("sched-save");
  schedSaveBtn?.addEventListener("click", async () => {
    const presetName = document.getElementById("sched-preset-select")?.value;
    const config = presetName ? loadPresets()[presetName] : editingScheduleConfig;
    if (!config) { toast("실행할 프리셋을 선택하세요."); return; }
    const type = document.querySelector('input[name="sched-type"]:checked')?.value || "once";
    const body = { label: (document.getElementById("sched-label")?.value || "").trim(), config, type };
    if (type === "once") {
      if (onceConfirmedMs == null) { toast('실행 일시를 입력하고 "확인"을 눌러주세요.'); return; }
      if (onceConfirmedMs <= Date.now()) { toast("실행 일시는 미래여야 합니다."); return; }
      body.runAtMs = onceConfirmedMs;
    } else if (type === "daily") {
      body.timeOfDay = document.getElementById("sched-daily-time")?.value || "09:00";
    } else if (type === "interval") {
      body.intervalMinutes = Math.max(1, Number(document.getElementById("sched-interval-min")?.value) || 60);
    }
    const url = editingScheduleId ? `/api/schedules/${editingScheduleId}` : "/api/schedules";
    const method = editingScheduleId ? "PUT" : "POST";
    // 버튼을 누르는 즉시 비활성화 - 안 하면 저장 요청이 응답하기 전에(네트워크가 느리거나
    // 서버가 막 재시작된 직후 등) "반응이 없다"고 느낀 사용자가 다시 눌러서 같은 스케줄이
    // 중복 생성되는 문제가 실제로 있었다(data/schedules.json에 동일 라벨이 18초 간격으로
    // 두 번 저장된 사례로 확인). 그리고 fetch 자체가 실패하는 경우(서버 다운/재시작 중)
    // try/catch 없이는 아무 반응도 없이 조용히 묻혀서 "저장이 안 된다"처럼 보인다 -
    // 반드시 토스트로 성공/실패를 알려준다.
    schedSaveBtn.disabled = true;
    try {
      const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      let data = {};
      try { data = await res.json(); } catch { /* 본문이 JSON이 아니면 아래에서 상태코드로만 판단 */ }
      if (!res.ok) { toast(data.error || `스케줄 저장 실패 (HTTP ${res.status})`); return; }
      document.getElementById("schedule-form-box")?.classList.add("hidden");
      toast(editingScheduleId ? "스케줄을 수정했습니다." : "스케줄을 저장했습니다.");
      window.loadSchedules();
    } catch (e) {
      toast("스케줄 저장 실패: " + (e.message || String(e)) + " - 컨트롤패널 서버 연결을 확인하세요.");
    } finally {
      schedSaveBtn.disabled = false;
    }
  });

  // 클릭으로 고정(pinned)해 둔 툴팁은 문서 아무 곳이나 클릭하면 다시 닫히게 한다.
  document.addEventListener("click", () => {
    document.querySelectorAll(".field-compact-help.pinned").forEach((el) => {
      el.classList.remove("pinned");
      el.classList.add("hidden");
    });
  });

  // GPU Telemetry 기본값 - aiperf의 실제 기본 동작은 DCGM Exporter(localhost:9400/9401)에
  // HTTP로 접속하는 방식인데, 이건 별도로 DCGM Exporter를 띄워둔 데이터센터 환경 전용이라
  // 일반 PC에는 그런 게 없어서 매번 "not reachable" 경고만 찍힌다.
  // pynvml로 바꾸면 경고는 없어지지만, 그건 "이 컴퓨터의" 로컬 GPU를 보여주는 것이다 -
  // 테스트 대상이 이 컴퓨터가 아니라 원격 서버인 일반적인 경우엔 대상 서버와 무관한 값을
  // 아무 경고 없이 보여주게 되어, 오히려 "not reachable" 경고보다 더 위험하다(틀린 데이터를
  // 맞는 것처럼 보여줌). 그래서 기본값은 --no-gpu-telemetry로 아예 꺼서 경고 자체가 안 뜨게
  // 한다 - 실제 GPU 데이터를 보고 싶으면(테스트 대상이 이 컴퓨터일 때 pynvml, 원격 서버일
  // 때 그 서버의 DCGM URL) 사용자가 의도를 가지고 직접 켜야 한다.
  let lastAutoGpuTelemetry = null;
  function applyGpuTelemetryDefault() {
    const key = "no-gpu-telemetry";
    if (key in state.config && state.config[key] !== lastAutoGpuTelemetry) return; // 사용자가 직접 수정함
    const value = "true";
    state.config[key] = value;
    lastAutoGpuTelemetry = value;
    document.querySelectorAll(`#opt-${CSS.escape(key)}`).forEach((el) => (el.value = value));
    schedulePreview();
  }

  // 대상 API 다수가 사내망 자체서명 인증서를 쓰다보니 "SSLCertVerificationError"를 겪는
  // 경우가 흔해서, 기본값을 체크된 상태로 시작한다(껐다 켰다는 계속 사용자 선택으로 남음 -
  // "_ssl_insecure"는 스키마에 없는 임시 키라 no-gpu-telemetry처럼 lastAuto 비교로 재적용
  // 하지 않고, 딱 한 번(init 시점)만 아직 아무 값도 없을 때 기본값을 넣는다).
  function applySslInsecureDefault() {
    const key = "_ssl_insecure";
    if (key in state.config) return; // 사용자가 이미 체크박스를 조작해서 값이 있음(체크 해제 시 delete됨)
    state.config[key] = "true";
  }

  // "① 서버 연결 설정" 아래 "③ 트래픽 종류" 카드는 "채팅"이 기본으로 시각적으로 active
  // 표시되지만(대상 모델이 대부분 채팅형이라), 실제 state.config["streaming"]/["endpoint-type"]는
  // 사용자가 그 카드를 직접 "클릭"해야만 채워지는 클릭 핸들러 안에만 있었다(app.js의
  // ".w3-traffic-card" 클릭 리스너). 그래서 카드를 안 건드리고 바로 실행하면 --streaming이
  // 아예 안 붙어서 aiperf 자체 기본값(False)으로 조용히 넘어가고, 화면엔 "채팅"이 골라진
  //것처럼 보이는데 실제로는 TTFT/ITL이 통째로 비활성화된 채(비스트리밍) 실행되는 실제
  // 버그가 있었다(실행 화면에서 "스트리밍 아님"으로 회색 처리되는 것으로 확인). 시각적
  // 기본값과 실제 값을 일치시킨다.
  function applyTrafficTypeDefault() {
    if ("endpoint-type" in state.config) return; // 사용자가 카드를 이미 클릭했음(완성형 포함)
    state.config["endpoint-type"] = "chat";
    state.config["streaming"] = "true";
  }

  // 사이드바에 제어판 버전을 표시하고, 번들이면 포함된 aiperf/mlflow 버전을 툴팁으로 보여준다 -
  // 문의를 받을 때 "어느 버전 번들인가"를 화면에서 바로 확인할 수 있게.
  async function loadAppVersion() {
    const el = document.getElementById("app-version");
    if (!el) return;
    try {
      const v = await (await fetch("/api/version")).json();
      el.textContent = v.version === "dev" ? "dev" : "v" + v.version;
      const b = v.bundle || {};
      el.title = [
        "제어판 " + (v.version === "dev" ? "개발 버전" : "v" + v.version),
        b.aiperf ? "aiperf " + b.aiperf : null,
        b.mlflow ? "MLflow " + b.mlflow : null,
        b.built_at ? "빌드 " + b.built_at : null,
      ].filter(Boolean).join("\n");
    } catch { /* 버전 표시는 부가 정보라 실패해도 조용히 넘어간다 */ }
  }

  async function init() {
    loadAppVersion();
    const [schemaRes, i18nRes] = await Promise.all([fetch("/api/schema"), fetch("/api/i18n")]);
    state.schema = await schemaRes.json();
    state.i18n = await i18nRes.json();
    renderForm(state.schema);
    recomputeRequiredFields();
    refreshAllPresetUi();
    renderQuickPresets();
    initWizardNav();
    initModeToggle();
    initAutoTimestampFolderToggle();
    initDashboardToggle();
    updatePreview();
    runEnvCheck();
    loadSettingsForm();
    applyMlflowDefault();
    applyTokenizerDefault();
    applyGpuTelemetryDefault();
    applySslInsecureDefault();
    applyTrafficTypeDefault();
    populateModelDatalist();
    renderLoadProfileGraph();
    metricsRenderChecklist();
    metricsRenderGrid();
    window.refreshHomeSummary(); // 홈 화면이 첫 로딩부터 이미 active라 showScreen("home") 훅이 안 걸림

    // F5로 새로고침해도 진행 중이던 실행 화면으로 돌아갈 수 있어야 한다(사용자 제보:
    // "새로고침하면 진행 중인 화면으로 못 돌아간다") - 실행 상태는 이 탭의 메모리(state)에만
    // 있어서 새로고침하면 그냥 날아갔었다. 서버는 프로세스가 살아있는 한 실행 상태를 계속
    // 들고 있으므로, 지금 도는 실행이 있는지 먼저 물어보고 있으면 그 화면으로 재연결한다.
    // connectRunStream이 요청하는 SSE "init" 이벤트가 backlog/현재 상태/config를 전부
    // 다시 보내주므로 새로 시작할 때와 똑같은 방식으로 화면이 복원된다.
    try {
      const activeRes = await fetch("/api/active-run");
      const active = await activeRes.json();
      if (active && active.runId) {
        state.currentRunId = active.runId;
        run3Reset();
        if (window.showScreen) window.showScreen("run");
        connectRunStream(active.runId);
      }
    } catch {} // 이 확인 하나가 실패해도 나머지 초기화(홈 화면 등)엔 지장 없어야 한다
  }
  init();
})();

// ── New UI bridge ────────────────────────────────────────────────
// Route to run screen when execution starts
(function() {
  const _origSetRunStatus = window._origSetRunStatus;
  // Patch btn-run to also show run screen
  const btnRun = document.getElementById("btn-run");
  if (btnRun) {
    btnRun.addEventListener("click", function() {
      setTimeout(function() {
        if (window.showScreen) window.showScreen("run");
      }, 200);
    }, true);
  }

  // Wire results screen navigation
  const navLinks = document.querySelectorAll('.top-nav-link[data-screen="results"]');
  navLinks.forEach(function(a) {
    a.addEventListener("click", function() {
      // loadRunList는 별개의 IIFE(메인 앱 스코프) 안에 있어 여기서는 직접 보이지 않으므로
      // window에 노출된 참조로 호출한다.
      if (typeof window.loadRunList === "function") window.loadRunList();
    });
  });

  // Wire settings nav link
  document.querySelectorAll('[data-screen="settings"]').forEach(function(el) {
    el.addEventListener("click", function(e) {
      e.preventDefault();
      if (window.showScreen) window.showScreen("settings");
    });
  });

  // Home "마법사로 직접 구성" is wired in HTML already
})();
