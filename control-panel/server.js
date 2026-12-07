const http = require("http");
const fs = require("fs");
const readline = require("readline");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync, execFile } = require("child_process");
const { buildArgs, buildCommandPreview, configFromArgs, reserveUniqueDir, timestampNow } = require("./command-builder");
const { analyzeRecording, tokenizeCurl } = require("./recording-analyzer");
const { RecordingSession, findBrowserExecutable, makeTempUserDataDir } = require("./cdp-recorder");
const remoteRunner = require("./remote-runner");
const resultMerger = require("./result-merger");
const a2aProxy = require("./a2a-proxy");
const thinkTime = require("./think-time-dataset");
const configRamp = require("./config-ramp");
const security = require("./security");
const processTree = require("./process-tree");

// aiperf는 stdout이 진짜 터미널(TTY)인지 자동 감지해서, 파이프로 캡처되는 상황(우리가
// child_process.spawn으로 하던 방식)이면 --ui-type을 자동으로 "none"으로 낮춰버려서
// 실제 CLI에서 보이는 대시보드(진행률 바 + 실시간 메트릭 표)가 아예 안 나온다. 가짜
// 터미널(PTY)에 붙여서 실행하면 aiperf 입장에서는 진짜 터미널과 구분이 안 되어 대시보드를
// 그대로 그리고, 그 화면(ANSI 이스케이프 포함 원본 바이트)을 그대로 캡처해서 브라우저의
// xterm.js에 재생하면 실제 화면과 100% 동일하게 보여줄 수 있다. 모듈이 없거나 이 플랫폼에
// 맞는 prebuild가 없으면 조용히 비활성화(기존 파이프 방식으로만 동작)한다.
let ptyModule = null;
try {
  ptyModule = require("@homebridge/node-pty-prebuilt-multiarch");
} catch {
  ptyModule = null;
}

// Textual/rich가 그리는 ANSI 이스케이프(커서 이동, 화면 지우기, 색상 등)를 걷어내서
// 일반 로그 탭/에러 진단 정규식이 예전처럼 평문 기준으로 계속 동작하게 한다. 완벽하진
// 않지만(일부 OSC 시퀀스 등) 로그 판독/패턴 매칭에는 충분하다.
const ANSI_REGEX = /\x1B\[[0-9;?]*[A-Za-z]|\x1B\][\s\S]*?\x07|\x1B[@-Z\\^_]/g;
function stripAnsi(str) {
  return str.replace(ANSI_REGEX, "");
}

const PORT = Number(process.env.CONTROL_PANEL_PORT) || 4500;
// 기본은 이 PC에서만 접속(루프백). 다른 PC에서 접속하려면 CONTROL_PANEL_HOST=0.0.0.0(또는 특정 IP)으로
// 명시적으로 켜야 하고, 그때는 토큰 인증(CONTROL_PANEL_TOKEN, 없으면 data/access-token.txt 자동 생성)과
// 역할 검사(security.js createAccessControl)를 거친다.
const HOST = process.env.CONTROL_PANEL_HOST || "127.0.0.1";
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const accessControl = security.createAccessControl({ bindHost: HOST, dataDir: path.join(__dirname, "data") });
// 재실행에 필요한 API 키·인증 헤더 원본값 - 실행 스냅샷(run_config.json)에는 참조만 남긴다.
const credentialStore = new security.CredentialStore(path.join(__dirname, "data", "credentials.json"));
// 요청 본문 크기 상한 - 레코딩 분석(SSE 응답 원문 포함)만 크게 허용한다.
const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024;
const MAX_RECORDING_BODY_BYTES = 50 * 1024 * 1024;
// 끝난 실행을 메모리에 남겨 두는 한도 - 결과는 디스크에 있으므로 오래된 실행의 로그 버퍼만 비운다.
const MAX_FINISHED_RUNS_IN_MEMORY = 30;
const FINISHED_RUN_TTL_MS = 6 * 60 * 60 * 1000;
// 실행 하나가 메모리에 들고 있는 로그/터미널 원문 상한(바이트).
const RUN_LOG_MAX_BYTES = 8 * 1024 * 1024;
// SSE 클라이언트 하나에 쌓여 있는(아직 못 보낸) 데이터 상한 - 넘으면 느린 클라이언트로 보고 끊는다.
const SSE_MAX_PENDING_BYTES = 16 * 1024 * 1024;
const SETTINGS_PATH = path.join(DATA_DIR, "runtime-settings.json");
const SCHEDULES_PATH = path.join(DATA_DIR, "schedules.json");
const SCHEMA_PATH = path.join(DATA_DIR, "options-schema.json");
const PUBLIC_DIR = path.join(ROOT, "public");
// "레코딩으로 설정 만들기"(cURL + SSE 샘플 -> template 엔드포인트 YAML)가 저장하는 위치.
// options-schema.json에 이미 있는 --config/-f 플래그를 그대로 태워 보내면 되므로, 여기 쓴
// 파일의 절대경로를 state.config["config"]에 넣어주기만 하면 기존 실행 파이프라인이 그대로 동작한다.
const RECORDED_CONFIGS_DIR = path.join(DATA_DIR, "recorded-configs");

const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, "utf8"));
const I18N_PATH = path.join(DATA_DIR, "i18n-ko.json");
const i18nKo = fs.existsSync(I18N_PATH) ? JSON.parse(fs.readFileSync(I18N_PATH, "utf8")) : { categoryNotes: {}, options: {} };

// settings.artifactRoot는 상대/절대 경로 둘 다 올 수 있어서(기본값은 상대, start.ps1은
// 절대), 실제로 쓰는 곳(실행, 미리보기, 결과 스캔, 환경 체크)에서 항상 같은 방식으로
// 절대경로로 바꿔써야 서로 다른 위치를 보는 일이 없다.
function resolveArtifactRoot(settings) {
  return path.resolve(ROOT, settings.artifactRoot);
}

// 저장소에 같이 들어 있는 docker/docker-compose.yml. 예전 기본값(E:\docker\aiperf\...)은 개발 PC 전용 경로였다.
const DEFAULT_DOCKER_COMPOSE_FILE = path.join(__dirname, "..", "docker", "docker-compose.yml");
// docker-compose.yml이 저장소의 artifacts 폴더(= 기본 artifactRoot "../artifacts")를 컨테이너의 이 경로에 연결한다.
const DOCKER_ARTIFACT_MOUNT = "/workspace/artifacts";

// 도커 모드에서는 aiperf가 컨테이너 안에서 돈다 - 호스트 결과 폴더 경로를 그대로 넘기면 컨테이너에는 없는
// 경로라 결과가 엉뚱한 곳(또는 실패)에 생긴다. artifactRoot 아래 경로는 컨테이너 마운트 경로로 바꾼다.
function toContainerArtifactArgs(args, artifactRootAbs) {
  const out = args.slice();
  for (let i = 0; i < out.length - 1; i++) {
    if (out[i] !== "--output-artifact-dir") continue;
    const hostDir = path.resolve(ROOT, out[i + 1]);
    if (security.isWithin(artifactRootAbs, hostDir)) {
      const rel = path.relative(artifactRootAbs, hostDir).split(path.sep).join("/");
      out[i + 1] = rel ? `${DOCKER_ARTIFACT_MOUNT}/${rel}` : DOCKER_ARTIFACT_MOUNT;
    }
  }
  return out;
}

function loadSettings() {
  const defaults = {
    runner: {
      mode: "local", // "local" | "docker"
      pythonPath: "python",
      dockerComposeFile: DEFAULT_DOCKER_COMPOSE_FILE,
      dockerService: "aiperf",
    },
    mlflowUrl: "http://localhost:5000",
    artifactRoot: "../artifacts",
    // 비워두면 OS 임시 폴더(재부팅/정리 시 사라짐, 경로도 매번 찾기 번거로움)를 그대로 씀.
    // 지정하면 "1회 테스트 실행"(스모크테스트) 아티팩트·로그가 여기 고정 경로에 남는다.
    smoketestLogDir: null,
    // savedEndpoints(홈 화면 "엔드포인트" 레일)는 예전엔 여기 저장했으나, 오프라인 번들을
    // 재배포/재설치할 때마다 이 파일(data/runtime-settings.json)만 새로 생기면서 통째로
    // 사라지는 문제가 있어(프리셋은 브라우저 localStorage라 안 사라짐 - 사용자 확인) 프리셋과
    // 같은 방식(localStorage, app.js의 SAVED_ENDPOINTS_KEY)으로 옮겼다. 여기 기본값을 더
    // 두지 않아도 되지만, 이 파일에 예전 값이 남아있는 사용자를 위해 GET /api/settings는
    // 여전히 있으면 그대로 돌려준다(app.js가 최초 1회 그 값을 localStorage로 이관한 뒤
    // 더는 안 씀).
    // 부하발생기 관리 화면에 등록한 원격(윈도우) 머신들 - remote-runner.js가 SSH로 접속해서
    // 헬스체크/오프라인 번들 배포를 한다. status/detail/lastCheckedAt은 /check 호출 때마다
    // 갱신되는 캐시값이고, 매번 재확인하지 않는 한 실행 시점 기준으로 최신이 아닐 수 있다.
    remoteNodes: [], // [{ id, label, host, port, sshUser, sshKeyPath, remoteDir, status, detail, lastCheckedAt }]
    // A2A(Agent-to-Agent) 프로토콜 에이전트 등록 목록 - SendMessage로 작업을 제출하면 task id만
    // 오고 실제 답변은 GetTask를 완료될 때까지 반복 폴링해야 나오는 비동기 프로토콜이라, aiperf가
    // 기본으로 가정하는 "요청 1개 -> 응답 1개" 모델과 안 맞는다. a2a-proxy.js가 이 설정을 갖고
    // SendMessage->폴링->답변추출을 대신 해주는 로컬 프록시(POST /api/a2a-proxy/:id) 역할을 한다.
    a2aAgents: [], // [{ id, label, url, apiKey, method, getTaskMethod, taskIdPath, statusPath, doneStatusValues, failedStatusValues, answerPath, messageRole, pollIntervalMs, timeoutMs, retryIntervalMs, maxRetries }]
    // Ollama 태그(예: granite4:350m)는 HuggingFace repo id 형식이 아니라서 aiperf가
    // --tokenizer 없이는 자동으로 토크나이저를 못 찾는다. --model-names에 이 맵의 키가
    // 매칭되면 값(HF repo id)을 --tokenizer 기본값으로 채워준다 (applyTokenizerDefault, app.js).
    // 시중 대표적인 최신 오픈 모델들 - 전부 huggingface_hub로 실제 접근 가능한지(gated
    // 아닌지) 직접 테스트하고 등록했다. Llama/Gemma/CodeLlama의 meta-llama·google 공식
    // 저장소는 전부 gated(승인 필요)라 오프라인 번들 자동 다운로드에 안 맞아서, 인증 없이
    // 받을 수 있는 동일 토크나이저 미러(unsloth 등)를 대신 썼다.
    tokenizerMap: {
      "granite4:350m": "ibm-granite/granite-4.0-350m",
      "llama3.2": "unsloth/Llama-3.2-3B-Instruct",
      "llama3.2:latest": "unsloth/Llama-3.2-3B-Instruct",
      "llama3.1": "unsloth/Meta-Llama-3.1-8B-Instruct",
      "llama3": "unsloth/llama-3-8b-Instruct",
      "qwen2.5": "Qwen/Qwen2.5-7B-Instruct",
      "qwen3": "Qwen/Qwen3-8B",
      "mistral": "mistralai/Mistral-7B-Instruct-v0.3",
      "gemma2": "unsloth/gemma-2-9b-it",
      "gemma3": "unsloth/gemma-3-4b-it",
      "phi3": "microsoft/Phi-3-mini-4k-instruct",
      "phi4": "microsoft/phi-4",
      "deepseek-r1": "deepseek-ai/DeepSeek-R1-Distill-Qwen-7B",
      "codellama": "unsloth/codellama-7b",
      // OpenAI는 gpt-4o 토크나이저를 HuggingFace에 올리지 않는다(tiktoken 전용) - 대신
      // 실제 gpt-4o의 o200k_base 인코딩을 그대로 이식한 커뮤니티 미러(Xenova)를 쓴다.
      // gpt-4o-mini도 gpt-4o와 동일한 o200k_base 인코딩을 쓰므로 같은 저장소로 매핑한다.
      "gpt-4o": "Xenova/gpt-4o",
      "gpt-4o-mini": "Xenova/gpt-4o",
    },
  };
  try {
    // Windows PowerShell 5.1의 `Set-Content -Encoding utf8`(start.ps1이 씀)은 항상
    // UTF-8 BOM을 붙이는데, JSON.parse는 BOM을 안 걷어내고 그냥 던진다 - 이 catch가
    // 조용히 삼켜서 저장된 값(mode/pythonPath/artifactRoot/tokenizerMap 전부)이
    // 매번 무시되고 하드코딩된 기본값으로 돌아가는 버그가 있었다.
    let raw = fs.readFileSync(SETTINGS_PATH, "utf8");
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const saved = JSON.parse(raw);
    const savedRunner = { ...(saved.runner || {}) };
    // 예전 기본값(개발 PC 전용 경로)이 저장돼 있고 그 파일이 이 PC에 없으면 저장소 기본 경로로 바로잡는다.
    if (savedRunner.dockerComposeFile && !fs.existsSync(path.resolve(ROOT, savedRunner.dockerComposeFile))) {
      delete savedRunner.dockerComposeFile;
    }
    return {
      ...defaults,
      ...saved,
      runner: { ...defaults.runner, ...savedRunner },
      tokenizerMap: { ...defaults.tokenizerMap, ...(saved.tokenizerMap || {}) },
    };
  } catch {
    return defaults;
  }
}

function saveSettings(settings) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // 임시 파일에 쓰고 바꿔치기 - 쓰는 도중 꺼져도 설정 파일이 반쯤 잘린 채 남지 않게.
  const tmp = SETTINGS_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), "utf8");
  fs.renameSync(tmp, SETTINGS_PATH);
}

// 설정 화면(POST /api/settings)이 바꿀 수 있는 필드.
const SETTINGS_WRITABLE_KEYS = ["mlflowUrl", "artifactRoot", "smoketestLogDir", "tokenizerMap", "a2aAttachmentDir"];

// API 응답용 - 저장된 비밀값(A2A API 키)은 가린다. 설정이 있다는 사실(hasApiKey)만 알려 준다.
function publicA2aAgent(agent) {
  return { ...agent, apiKey: agent.apiKey ? security.SECRET_MASK : "", hasApiKey: !!agent.apiKey };
}
function publicSettings(settings) {
  return { ...settings, a2aAgents: (settings.a2aAgents || []).map(publicA2aAgent) };
}
// "테스트 메시지 보내기" 응답에 실린 요청 헤더의 키를 가린다.
// 단계 기록에는 요청 헤더가 여러 겹(step.headers, step.response.request.headers ...)으로 들어 있다 - 어느 깊이의
// headers 객체든 인증 헤더를 가리고, 마지막으로 실제 키 값 문자열 자체도 지운다(바디/URL에 실린 경우 대비).
function maskA2aStep(step, secretValues = []) {
  if (!step || typeof step !== "object") return step;
  const walk = (v, key) => {
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (!v || typeof v !== "object") return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      out[k] = key === "headers" && security.isSecretHeaderName(k) ? security.SECRET_MASK : walk(x, k);
    }
    return out;
  };
  let masked = walk(step);
  const secrets = secretValues.filter((s) => typeof s === "string" && s.length >= 4);
  if (secrets.length) {
    try { masked = JSON.parse(security.maskText(JSON.stringify(masked), secrets)); } catch {}
  }
  return masked;
}
// A2A 요청 스크립트의 ctx.readFileBase64()가 읽을 수 있는 유일한 폴더. 설정(a2aAttachmentDir)이 없으면
// control-panel/data/a2a-attachments. 상대경로는 그 폴더 기준으로 풀고, 밖은 거부한다(a2a-script-runner.js).
function resolveA2aAttachmentDir() {
  const configured = loadSettings().a2aAttachmentDir;
  const dir = configured ? path.resolve(ROOT, configured) : path.join(DATA_DIR, "a2a-attachments");
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

// ---- 스케줄 (저장된 프리셋을 정해진 시간에 자동 실행) ----
function loadSchedules() {
  try {
    let raw = fs.readFileSync(SCHEDULES_PATH, "utf8");
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1); // saveSettings 주석 참고 - PowerShell BOM 대비
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function saveSchedules(list) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SCHEDULES_PATH, JSON.stringify(list, null, 2), "utf8");
}
function computeScheduleNextRunAt(sched, fromMs) {
  if (sched.type === "once") {
    return typeof sched.runAtMs === "number" && sched.runAtMs > 0 ? sched.runAtMs : null;
  }
  if (sched.type === "daily") {
    const m = /^(\d{1,2}):(\d{2})$/.exec(sched.timeOfDay || "");
    if (!m) return null;
    const d = new Date(fromMs);
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (d.getTime() <= fromMs) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  if (sched.type === "interval") {
    const mins = Math.max(1, Number(sched.intervalMinutes) || 60);
    const base = sched.lastRunAt || sched.createdAt || fromMs;
    const next = base + mins * 60000;
    // 컨트롤패널이 한동안 꺼져 있다가 다시 켜졌으면(next가 이미 과거) 그 사이 몇 번
    // 걸렀는지 계산해서 몰아서 실행하지 않고, "지금부터 한 간격 뒤"로 다시 잡는다.
    return next > fromMs ? next : fromMs + mins * 60000;
  }
  return null;
}
// 실행 하나가 끝날 때까지 컨트롤패널을 계속 켜두고 있어야만 동작한다(브라우저 탭과는
// 무관 - 이 node 프로세스 자체가 스케줄러다) - 화면에도 이 제약을 그대로 안내한다.
// 원래 15초였는데, 목표 시각과 최대 15초까지 어긋나 보이는 게 "정확한 시간에 실행되지
// 않는다"는 지적을 받았다 - JSON 파일 하나 읽고 배열 스캔하는 정도라 비용이 거의 없으므로
// 2초로 줄여서 최대 지연을 확 낮췄다(완전히 0으로는 못 없앤다 - setInterval 자체가 폴링
// 방식이라는 근본 구조는 그대로임).
const SCHEDULE_CHECK_INTERVAL_MS = 2000;
function startScheduleChecker() {
  setInterval(() => {
    const schedules = loadSchedules();
    if (!schedules.length) return;
    const now = Date.now();
    let changed = false;
    for (const sched of schedules) {
      if (!sched.enabled) continue;
      if (sched.nextRunAt == null) {
        sched.nextRunAt = computeScheduleNextRunAt(sched, now);
        changed = true;
        continue;
      }
      if (now < sched.nextRunAt) continue;
      // 이미 실행 중인 게(수동이든 다른 스케줄이든) 있으면 겹치지 않게 이번 틱은
      // 건너뛰고 다음 체크(최대 SCHEDULE_CHECK_INTERVAL_MS 뒤) 때 다시 시도한다.
      const alreadyRunning = [...runs.values()].some((r) => r.status === "running");
      if (alreadyRunning) continue;
      try {
        const settings = loadSettings();
        console.log(`[control-panel] 스케줄 "${sched.label || sched.id}" 실행 시작 (목표 ${new Date(sched.nextRunAt).toLocaleString()})`);
        const artifactRootAbs = resolveArtifactRoot(settings);
        const run = startRun(sched.config, resolveRunner(settings), artifactRootAbs, true, false, undefined, null, null, `schedule:${sched.id}`);
        sched.lastRunStatus = "started";
        // 화면에서 "화면 보기"(실행 중)/"결과 보기"(완료 후) 버튼이 이 값들로 각각
        // /api/run/:id/stream에 붙거나 "테스트 수행 결과" 상세를 바로 열 수 있게 해둔다.
        // lastRunDir은 findArtifactRuns/결과 화면이 쓰는 것과 같은, artifactRoot 기준
        // 상대경로다 - run.artifactDir(절대경로)은 실행 시작 시점에 이미 확정돼 있다.
        sched.lastRunId = run.id;
        sched.lastRunDir = run.artifactDir ? path.relative(artifactRootAbs, run.artifactDir) : null;
      } catch (e) {
        sched.lastRunStatus = `오류: ${e.message}`;
      }
      sched.lastRunAt = now;
      sched.nextRunAt = sched.type === "once" ? null : computeScheduleNextRunAt(sched, now);
      if (sched.type === "once") sched.enabled = false;
      changed = true;
    }
    if (changed) saveSchedules(schedules);
  }, SCHEDULE_CHECK_INTERVAL_MS);
}

// ---- run registry ----
const runs = new Map(); // runId -> { proc, lines, status, clients:Set<res>, args, startedAt, endedAt, config }

// SSE 한 건을 보낸다. 받는 쪽이 못 따라와서(탭이 멈춤/느린 네트워크) 보내지 못한 데이터가 상한을 넘으면
// 그 클라이언트를 끊는다 - 안 그러면 Node가 그 소켓 버퍼를 끝없이 키워 서버 메모리가 바닥난다.
// 브라우저 EventSource는 끊기면 자동 재연결하고, 재연결 시 init 이벤트로 최신 상태를 다시 받는다.
function sseWrite(clients, res, payload) {
  try {
    if (res.writableLength > SSE_MAX_PENDING_BYTES) {
      clients.delete(res);
      res.destroy();
      return;
    }
    res.write(payload);
  } catch {
    clients.delete(res);
  }
}

function broadcast(run, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of [...run.clients]) sseWrite(run.clients, res, payload);
}

// 실행 하나가 메모리에 들고 있는 원문(로그/터미널)을 바이트 상한 안으로 자른다.
function pushCapped(run, listKey, bytesKey, text) {
  run[listKey].push(text);
  run[bytesKey] = (run[bytesKey] || 0) + text.length;
  while (run[bytesKey] > RUN_LOG_MAX_BYTES && run[listKey].length > 1) {
    run[bytesKey] -= run[listKey].shift().length;
  }
}

// 끝난 실행이 runs Map에 무한히 쌓이지 않게 정리한다 - 최근 MAX_FINISHED_RUNS_IN_MEMORY개는 그대로
// 두고(실행 화면 재접속/분산 취합에 필요), 그보다 오래됐거나 TTL이 지난 것은 지운다. 분산 실행이
// 아직 참조하는(취합 전) 실행은 남긴다. 결과 자체는 디스크(결과 폴더)에 있어 영향이 없다.
function pruneFinishedRuns() {
  const pinned = new Set();
  for (const dist of distributedRuns.values()) {
    if (!dist.finalized) for (const nr of dist.nodeRuns) pinned.add(nr.runId);
  }
  const finished = [...runs.values()]
    .filter((r) => r.status !== "running" && r.status !== "stopping" && !pinned.has(r.id))
    .sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0));
  const now = Date.now();
  finished.forEach((r, i) => {
    if (i >= MAX_FINISHED_RUNS_IN_MEMORY || (r.endedAt && now - r.endedAt > FINISHED_RUN_TTL_MS)) {
      for (const c of r.clients) { try { c.end(); } catch {} }
      runs.delete(r.id);
    }
  });
  for (const [id, dist] of distributedRuns) {
    if (dist.finalized && now - (dist.finalizedAt || dist.createdAt) > FINISHED_RUN_TTL_MS) distributedRuns.delete(id);
  }
  for (const [id, job] of remoteDeployJobs) {
    if (job.status !== "running" && now - (job.endedAt || 0) > FINISHED_RUN_TTL_MS) remoteDeployJobs.delete(id);
  }
}
setInterval(pruneFinishedRuns, 60 * 1000).unref();

// ---- 부하발생기 배포 작업 registry (원격 노드에 오프라인 번들 tar 스트리밍) ----
const remoteDeployJobs = new Map(); // deployId -> { nodeId, lines, status, clients:Set<res> }

// ---- 분산 실행 registry (노드별 run은 그대로 runs Map에 각자 등록되고, 이건 그 run들을
// 하나의 "논리적 실행"으로 묶어주는 얇은 색인일 뿐이다) ----
const distributedRuns = new Map(); // distId -> { id, nodeRuns:[{nodeId,runId,label,isLocal}], parentArtifactDir, createdAt }

function broadcastDeploy(job, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of [...job.clients]) sseWrite(job.clients, res, payload);
}

// ---- 크롬 실시간 녹화 세션 registry (LoadRunner 스타일 "녹화" 기능) ----
// runs와 별개의 레지스트리: 브라우저 창을 띄워 사용자가 직접 조작하는 동안 발생하는
// 네트워크 요청/응답을 CDP로 캡처한다(cdp-recorder.js). 여기서는 SSE로 캡처 결과를
// 실시간으로 화면에 흘려보내는 배관만 담당한다.
const recordingSessions = new Map(); // id -> RecordingSession

function broadcastRecording(session, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of [...session.clients]) sseWrite(session.clients, res, payload);
}

// 라이브 목록엔 본문(SSE 응답 전체)까지 매번 실어보낼 필요가 없다 - 사용자가 실제로
// 항목을 선택했을 때만 /api/recording/:id/analyze로 본문을 가져온다.
function summarizeEntry(entry) {
  return {
    requestId: entry.requestId,
    url: entry.url,
    method: entry.method,
    status: entry.status,
    resourceType: entry.resourceType,
    mimeType: entry.mimeType,
    hasBody: !!entry.body,
    bodyError: entry.bodyError,
    complete: entry.complete,
    capturedAt: entry.capturedAt,
  };
}

// PTY/로그 원본 출력을 이 간격만큼 모았다가 한 번에 내보낸다 - 대시보드의 스피너/경과시간
// 애니메이션이 훨씬 짧은 주기로 계속 다시 그리기 때문에, 조각마다 그대로 이벤트를 쐈다간
// 몇 분짜리 실제 부하테스트에서 이벤트 수가 누적되어 브라우저가 못 따라간다.
const FLUSH_INTERVAL_MS = 100;
function flushBuffers(run) {
  clearTimeout(run.flushTimer);
  run.flushTimer = null;
  if (run.usePty && run.termBuffer) {
    const data = security.maskText(run.termBuffer, run.secretValues);
    run.termBuffer = "";
    broadcast(run, "term", { data });
    pushCapped(run, "termLines", "termBytes", data);
  }
  if (run.logBuffer) {
    const text = security.maskText(run.logBuffer, run.secretValues);
    run.logBuffer = "";
    broadcast(run, "log", { text });
  }
}

// output-artifact-dir / profile-export-prefix는 실제로 폴더/파일 이름의 일부가 된다.
// aiperf 자체 옵션 검증(--help 파싱 기반)은 "문자열인가"만 보기 때문에 통과하지만,
// 실제 실행 시 폴더 생성 단계에서 Windows가 거부한다 (예: 모델 이름 "granite4:350m"을
// 그대로 옮겨써서 콜론이 들어간 경우 -> WinError 267, 실행 도중에야 알아채고 에러 메시지도
// 콘솔 인코딩 때문에 알아보기 힘들다). 그래서 실행 전에 여기서 미리 걸러서 바로 알려준다.
const WINDOWS_PATH_FIELDS = ["output-artifact-dir", "profile-export-prefix"];
function checkWindowsPathChars(key, raw) {
  if (!raw) return null;
  // 드라이브 문자(C:\, D:/) 뒤의 콜론만 허용하고 나머지는 검사한다.
  const rest = /^[a-zA-Z]:[\\/]/.test(raw) ? raw.slice(2) : raw;
  const bad = rest.match(/[<>:"|?*]/);
  if (!bad) return null;
  return `--${key} 값 "${raw}"에 Windows 경로/파일 이름에 쓸 수 없는 문자 '${bad[0]}'가 들어 있습니다. ` +
    `(모델 이름의 콜론처럼 그대로 옮겨쓰면 안 되는 경우가 많습니다. 예: granite4:350m -> granite4-350m)`;
}
function findWindowsPathViolation(config) {
  if (process.platform !== "win32") return null;
  for (const key of WINDOWS_PATH_FIELDS) {
    const violation = checkWindowsPathChars(key, config[key]);
    if (violation) return violation;
  }
  return null;
}
// "최종 명령어"를 사용자가 직접 고쳐서 argv 배열(argsOverride)로 실행할 때도 위와 동일한
// 검사가 필요하다 - config 객체가 아니라 배열에서 값을 꺼내는 것만 다르다.
function findWindowsPathViolationInArgs(args) {
  if (process.platform !== "win32") return null;
  for (const key of WINDOWS_PATH_FIELDS) {
    const violation = checkWindowsPathChars(key, extractArgValue(args, `--${key}`));
    if (violation) return violation;
  }
  return null;
}
// argv 배열에서 특정 플래그의 값을 꺼낸다(내부 판단용 - 실행에 쓸 최종 배열 자체를
// 만들 때는 쓰면 안 됨, 바로 아래 stripArgFlags 설명 참고). 같은 플래그가 여러 번
// 있으면 마지막 값을 우선한다.
function extractArgValue(args, flagName) {
  const idx = args.lastIndexOf(flagName);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : null;
}
// aiperf 자체가 "Dashboard UI is incompatible with parameter sweeps; sweep results would
// overwrite each other in the live console. Use --ui simple or --ui none..."로 하드 실패한다
// (실제 재현됨 - 위저드 2단계 "한계점 찾기(Ramp)" 모드나 --variant를 2번 이상 쓰는 스윕,
// 또는 --concurrency에 콤마로 여러 값을 준 경우 전부 해당). 대시보드(PTY)를 켤지 말지는
// 이 서버가 정하므로, 스윕 설정이 감지되면 사용자가 체크박스를 켰어도 조용히 평문 로그
// 모드로 낮춰서 이 검증 오류 자체가 안 나게 막는다.
// 값에 콤마를 넣으면 그 수만큼 실행을 반복하는(스윕) 플래그들 - aiperf sweep/expand.py MAGIC_LIST_FIELDS 중
// CLI 플래그가 있는 것 전부. --concurrency만 보던 시절엔 예를 들어 "--request-count 10,20"으로 스윕하면서
// 대시보드 모드로 실행하면, 서버가 --ui-type dashboard를 붙이고 aiperf가 "대시보드는 스윕과 같이 못 쓴다"며
// 시작을 거부했다(옵션 상관관계 점검을 만들면서 발견).
const SWEEP_LIST_FLAGS = [
  "--concurrency", "--request-count", "--benchmark-duration", "--conversation-num", "--num-users",
  "--prefill-concurrency", "--request-rate", "--prompt-input-tokens-mean", "--prompt-input-tokens-stddev",
  "--prompt-output-tokens-mean", "--prompt-output-tokens-stddev", "--conversation-turn-mean",
];
function argsHaveSweep(args) {
  if (args.includes("--search-recipe")) return true;
  if (args.includes("--search-space")) return true;
  if (args.filter((a) => a === "--variant").length >= 2) return true;
  for (const flag of SWEEP_LIST_FLAGS) {
    const v = extractArgValue(args, flag);
    if (v && v.includes(",")) return true;
  }
  return false;
}
// "직전 실행과 같은 설정으로 재실행"(홈 화면 회귀 카드)에서 그 실행 당시의 args를 그대로
// 재사용하면 --output-artifact-dir도 원본 그대로라서, 새 실행이 그 폴더에 다시 쓰면서
// 원본 CSV/로그/mlflow_export.json을 덮어써버린다(비교하려던 "직전" 데이터 자체가 사라짐).
// 원본 경로가 자동 타임스탬프 폴더(run_YYYYMMDD_HHMMSS)로 끝나면 그 부모 아래에, 아니면
// 그 경로 바로 아래에 항상 새 타임스탬프 하위 폴더를 만들어 절대 안 겹치게 한다.
function freshenOutputArtifactDir(args) {
  const idx = args.lastIndexOf("--output-artifact-dir");
  if (idx === -1 || idx + 1 >= args.length) return args;
  const orig = args[idx + 1];
  const parent = /^run_\d{8}_\d{6}(_\d+)?$/.test(path.basename(orig)) ? path.dirname(orig) : orig;
  const next = args.slice();
  // 같은 초에 재실행을 두 번 눌러도 서로 다른 폴더가 되게 예약한다(command-builder.js reserveUniqueDir).
  next[idx + 1] = reserveUniqueDir(path.join(parent, `run_${timestampNow()}`));
  return next;
}
// aiperf 자체 CLI 파서는 같은 플래그가 두 번 오면(설령 뒤엣 값으로 덮어쓸 셈이었어도)
// "Parameter --concurrency specified multiple times" 에러를 내고 그냥 죽는다 - 흔한
// argparse의 "마지막 값이 이긴다" 관용이 안 통한다(실제로 스모크테스트 강제 오버라이드를
// 뒤에 덧붙이기만 했다가 이 에러로 재현/확인했다). 그래서 강제 오버라이드를 붙이기 전에
// 사용자가 고친 명령어에 이미 있던 같은 플래그(및 그 값)를 먼저 제거해야 한다. 아래
// flagNames는 전부 값 하나를 받는 단순 플래그들이라 "플래그 발견 시 플래그+다음 토큰
// 둘 다 건너뛰기"만으로 충분하다.
function stripArgFlags(args, flagNames) {
  const flagSet = new Set(flagNames);
  const result = [];
  for (let i = 0; i < args.length; i++) {
    if (flagSet.has(args[i])) { i++; continue; }
    result.push(args[i]);
  }
  return result;
}
// 사용자가 "최종 명령어" 텍스트를 직접 고쳤을 때, 그 원문을 다시 실행 가능한 argv
// 배열로 되돌린다. 셸 토큰화(줄 연속 문자 처리 포함)는 recording-analyzer.js의
// tokenizeCurl이 이미 구현해 둔 걸 그대로 재사용한다 - curl 전용이 아니라 범용 셸
// 토크나이저라 여기서도 맞는다. "profile" 토큰 이후만 실제 aiperf 인자로 취급하고
// 그 앞부분(python 경로/도커 래핑 등)은 무시한다 - 실행 파일 자체는 항상 서버의 runner
// 설정을 그대로 신뢰해서 쓴다(사용자가 임의 실행 파일을 지정하게 두지 않기 위함).
function parseArgsFromCommandText(text) {
  const tokens = tokenizeCurl(text);
  const idx = tokens.indexOf("profile");
  if (idx === -1) return null;
  return tokens.slice(idx + 1);
}

// aiperf 내부 프로세스 간 통신(ZMQ)이 무작위 고포트를 골라 쓰는데, 이 컴퓨터처럼
// Docker Desktop/WSL2(Hyper-V)가 설치돼 있으면 Windows가 넓은 포트 대역을 자기 것으로
// 예약해 둬서(netsh int ipv4 show excludedportrange) 그 범위와 우연히 겹치면
// "Permission denied"로 시작 자체가 실패한다. 옵션 설정과는 무관한, 이 머신의 포트 예약
// 특성 때문에 생기는 일이라 사람이 뭘 고칠 방법이 없다 - 그냥 다른 무작위 포트로 다시
// 시도하면 대부분 바로 성공하므로, 사용자에게 보여주기 전에 몇 번 자동으로 재시도한다.
const ZMQ_PORT_CONFLICT_PATTERN = /Failed to initialize ZMQ socket: Permission denied/;
const MAX_STARTUP_RETRIES = 3;
// 대시보드 없이(비-PTY) 실행하면 이 포트 충돌 오류는 화면(stdout)에 안 나오고 로그 파일에만 남는다 - 종료 코드도 0일 수
// 있어서(서비스가 "정상 종료"로 죽음) stdout 검사만으로는 재시도가 안 걸리고 실패한 실행이 "성공"으로 표시된 적이 있다.
function logShowsZmqPortConflict(artifactDir, sinceMs) {
  if (!artifactDir) return false;
  try {
    const logPath = path.join(artifactDir, "logs", "aiperf.log");
    if (sinceMs && fs.statSync(logPath).mtimeMs < sinceMs - 2000) return false; // 같은 출력 폴더를 재사용할 때 옛 실행의 로그에 속지 않게
    return ZMQ_PORT_CONFLICT_PATTERN.test(fs.readFileSync(logPath, "utf8"));
  } catch { return false; }
}

// 실행 로그에서 자주 보는 실패 패턴을 찾아 "무슨 뜻인지 + 어떤 옵션을 고쳐야 하는지"를
// 사람이 읽을 수 있는 한글로 번역해준다. 전부 이 프로젝트에서 실제로 재현/확인했던
// 실패들을 근거로 만들었다 (추측성 항목 없음). 새로운 실패 패턴을 만나면 여기에 추가한다.
const KNOWN_ERROR_PATTERNS = [
  {
    test: /Failed to initialize ZMQ socket: Permission denied/,
    level: "warn",
    title: "내부 통신 포트 충돌 (자동 재시도로 대부분 해결됨)",
    explain: "aiperf 내부 프로세스 간 통신 포트가 Windows/Docker/WSL2가 예약해 둔 포트 대역과 우연히 겹쳤습니다. 옵션 문제가 아니라 이 컴퓨터의 포트 예약 특성 때문이며, 자동 재시도로 대부분 해결됩니다. 이 메시지가 재시도 후에도 보인다면 다시 실행해보세요.",
    options: [],
  },
  {
    test: /'cp949' codec can't decode byte/,
    level: "error",
    title: "입력 파일 인코딩 문제",
    explain: "--input-file로 지정한 파일이 UTF-8이 아니거나 한글이 깨진 상태로 읽혔습니다. 메모장 등에서 \"다른 이름으로 저장 → UTF-8\"로 다시 저장해보세요.",
    options: ["input-file"],
  },
  {
    // aiperf 0.13+는 --config YAML의 dataset(records:)과 CLI --input-file(path)을 동시에 받으면 거부한다
    // (0.12는 조용히 받아들였다). 위저드는 --config가 있으면 --input-file을 빼고 보내지만, 마지막 단계에서
    // 명령어를 직접 고쳐 둘을 같이 넣으면 이 오류가 난다(rt014 재현).
    test: /FileDataset requires exactly one source/,
    level: "error",
    title: "데이터 출처가 두 군데 지정됨 (설정 파일 + --input-file)",
    explain: "설정 파일(--config) 안에 이미 보낼 데이터(records)가 들어 있는데 --input-file로 파일을 또 지정했습니다. aiperf 0.13부터는 둘 중 하나만 허용합니다. 실제 질문 파일을 쓰려면 레코딩 화면에서 ‘내 파일 사용’을 골라 설정 파일을 다시 저장하세요. 그러면 파일 경로가 설정 파일 안에 들어갑니다. 아니면 명령어에서 --input-file을 빼세요.",
    options: ["input-file", "config"],
  },
  {
    test: /is not present in the HuggingFace cache/,
    level: "error",
    title: "토크나이저가 오프라인 캐시에 없음",
    explain: "--tokenizer로 지정한 모델이 이 오프라인 번들에 미리 받아져 있지 않습니다. 인터넷이 되는 곳에서 한 번 온라인으로 실행해 캐시를 만들거나, build-windows.ps1의 -Tokenizers 목록에 추가해서 번들을 다시 빌드해야 합니다.",
    options: ["tokenizer"],
  },
  {
    test: /WinError 267/,
    level: "error",
    title: "출력 폴더 이름에 Windows가 허용하지 않는 문자",
    explain: "--output-artifact-dir 또는 --profile-export-prefix 값에 콜론(:) 등 Windows 파일/폴더 이름에 못 쓰는 문자가 있습니다 (모델 이름을 그대로 옮겨 쓴 경우가 많습니다). 대시(-) 등으로 바꿔주세요.",
    options: ["output-artifact-dir", "profile-export-prefix"],
  },
  {
    test: /All \d+ inference request\(s\) failed|InvalidInferenceResultError/,
    level: "error",
    title: "서버가 유효한 응답을 하나도 안 보냄",
    explain: "요청은 나갔지만 서버가 실제 내용이 있는 응답을 하나도 주지 않았습니다. 흔한 원인: (1) --url/--custom-endpoint 경로가 실제 API가 아닌 다른 페이지를 가리킴, (2) --header에 필요한 인증 값이 빠짐, (3) 서버가 기대하는 추가 필드(--extra-inputs 등)가 빠짐. 실행 로그 초반의 개별 요청 에러 메시지를 확인하세요.",
    options: ["url", "custom-endpoint", "header", "extra-inputs"],
  },
  {
    test: /SSLCertVerificationError|CERTIFICATE_VERIFY_FAILED|self-signed certificate/i,
    level: "error",
    title: "SSL 인증서 검증 실패 (사내망 자체서명 인증서로 추정)",
    explain: "대상 서버(사내망 내부 API 등)가 공인 인증기관이 아니라 자체서명/사내 CA 인증서를 쓰고 있어서, 번들 Python이 신뢰하지 못해 요청을 거부했습니다. 브라우저는 Windows가 그 인증서를 이미 신뢰해서 잘 열리는데, aiperf(Python)는 별도의 신뢰 목록을 써서 안 열리는 경우입니다. 인증/커스텀 헤더 영역의 \"SSL 인증서 검증 건너뛰기\"를 체크하고 다시 시도하세요 (사내망 등 신뢰할 수 있는 환경에서만 켜세요).",
    options: [],
  },
  {
    test: /ECONNREFUSED|Connection refused|Cannot connect to host|ClientConnectorError/i,
    level: "error",
    title: "서버에 연결할 수 없음",
    explain: "--url로 지정한 주소/포트에 연결할 수 없습니다. 서버가 켜져 있는지, 포트 번호가 맞는지 확인하세요.",
    options: ["url"],
  },
  {
    // 짧은 --benchmark-duration(수 초)에서 실제로 재현: 워커가 내부 설정을 받기 전에
    // 프로파일링 단계로 넘어가버려서 5분(300s) 타임아웃까지 그냥 멈춰있다 실패한다.
    // 목표 서버 URL/네트워크와는 무관한, aiperf 자체의 타이밍 이슈로 보인다.
    test: /Dataset configuration not received after/,
    level: "error",
    title: "내부 초기화 지연으로 5분 뒤 자동 중단",
    explain: "워커가 내부 설정을 제때 받지 못해 5분 뒤 자동으로 중단됐습니다. --benchmark-duration이 아주 짧을 때(수 초) 간헐적으로 나타나는 aiperf 자체의 타이밍 이슈로 보이며, 서버 URL 문제가 아닙니다. --benchmark-duration을 조금 더 길게(예: 10초 이상) 잡고 다시 시도해보세요.",
    options: ["benchmark-duration"],
  },
  {
    test: /Failed to parse JSON string[\s\S]*?<!DOCTYPE html/i,
    level: "error",
    title: "API가 아니라 웹페이지(HTML)가 반환됨",
    explain: "--url과 --custom-endpoint 조합이 실제 API 엔드포인트가 아니라 브라우저용 웹페이지를 가리키고 있습니다. 경로를 다시 확인하세요.",
    options: ["url", "custom-endpoint"],
  },
];

function diagnoseText(text) {
  const matches = [];
  for (const p of KNOWN_ERROR_PATTERNS) {
    if (p.test.test(text)) matches.push({ title: p.title, explain: p.explain, options: p.options, level: p.level });
  }
  return matches;
}
function diagnoseRun(run) {
  return diagnoseText(run.lines.join(""));
}

// aiperf 프로세스가 정상 종료(exit code 0)해도 개별 요청은 다수 실패할 수 있다(예: A2A
// 프록시 URL이 틀려서 응답마다 404) - 그런 경우 위 diagnoseRun은 알려진 패턴이 하나도
// 안 걸려서 아무 진단도 안 보여주고, 사용자는 "몇 건 실패"라는 숫자만 보고 왜/무엇이
// 실패했는지 알 방법이 없었다(사용자 보고로 확인). aiperf 자신이 이미 각 실패 요청의
// 실제 응답 본문(우리 A2A 프록시가 502로 돌려준 에러 메시지 등)까지 포함해서 고유
// 에러별로 묶어 개수까지 센 결과를 profile_export_aiperf.json의 error_summary에 그대로
// 내보내고 있다(aiperf/exporters/metrics_json_exporter.py 직접 확인) - 그 파일을 읽어
// 그대로 돌려주기만 하면 되고, 우리가 직접 원본 로그를 다시 파싱/추측할 필요가 없다.
//
// 다만 요청이 "전부" 실패한 실행(예: 인증 헤더가 없어 매번 401)은 aiperf가 결과 내보내기 단계에서
// "All N inference request(s) failed"로 죽으면서 이 요약 JSON 자체를 만들지 않는다(실제 재현으로 확인).
// 가장 원인을 알고 싶은 바로 그 경우에 화면에는 로그 끝부분("failed; no successful responses")만 보여서
// 서버가 실제로 뭐라고 답했는지(401/404 응답 본문 등) 알 방법이 없었다 - 요약 JSON이 없으면 aiperf가
// 요청마다 남기는 원시 기록(profile_export.jsonl 등)의 error 필드를 직접 읽어 같은 모양으로 묶어준다.
function readErrorSummary(artifactDir) {
  if (!artifactDir) return [];
  try {
    const jsonPath = path.join(artifactDir, "profile_export_aiperf.json");
    if (fs.existsSync(jsonPath)) {
      const data = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
      if (Array.isArray(data.error_summary) && data.error_summary.length) return data.error_summary;
    }
  } catch { /* 형식이 다르거나 쓰는 중이면 아래 원시 기록 fallback으로 */ }
  return readRequestErrorsFromRecords(artifactDir);
}

// 요청 기록 파일이 매우 클 수 있어(장시간 실행) 앞부분만 훑는다 - 이 fallback은 "요약 JSON이 없는" 경우
// (대개 전부 실패한 실행이라 앞쪽 기록만으로도 원인이 충분히 드러남)에만 쓰인다.
const REQUEST_RECORD_SCAN_MAX_BYTES = 64 * 1024 * 1024;
const REQUEST_ERROR_MAX_DISTINCT = 20;
function readRequestErrorsFromRecords(artifactDir) {
  try {
    const file = resolveRequestFlowFile(artifactDir);
    if (!file) return [];
    const stat = fs.statSync(file);
    const readBytes = Math.min(stat.size, REQUEST_RECORD_SCAN_MAX_BYTES);
    const buf = Buffer.alloc(readBytes);
    const fd = fs.openSync(file, "r");
    try { fs.readSync(fd, buf, 0, readBytes, 0); } finally { fs.closeSync(fd); }
    let lines = buf.toString("utf8").split(/\r?\n/);
    if (stat.size > readBytes) lines = lines.slice(0, -1); // 잘린 마지막 줄 버림
    const groups = new Map();
    for (const line of lines) {
      if (!line.trim()) continue;
      // 성공한 요청 줄(대부분)은 "error":null이라 파싱하지 않고 건너뛴다 - 기록 수십만 건에서도 빠르게 끝나게.
      if (!line.includes('"error":{') && !line.includes('"error": {')) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const err = rec && rec.error;
      if (!err || (rec.metadata && rec.metadata.was_cancelled)) continue; // 종료 시점 취소는 "실패"가 아니다
      const key = JSON.stringify([err.code ?? null, err.type ?? null, err.message ?? null]);
      const g = groups.get(key);
      if (g) g.count++;
      else if (groups.size < REQUEST_ERROR_MAX_DISTINCT) {
        const details = {};
        if (err.code != null) details.code = err.code;
        if (err.type != null) details.type = err.type;
        if (err.message != null) details.message = err.message;
        groups.set(key, { error_details: details, count: 1 });
      }
    }
    return [...groups.values()];
  } catch {
    return [];
  }
}

// 요청별 실제 오류(HTTP 상태코드/서버 응답 본문/aiperf 예외)를 보고 "무엇을 고쳐야 하는지"를 알려준다 - 위
// KNOWN_ERROR_PATTERNS는 로그 텍스트 패턴이라 "서버가 401을 줬다" 같은 가장 흔한 실패는 못 잡는다. 항목
// 모양은 diagnoseText와 같아서(title/explain/options/level) 화면이 그대로 렌더한다.
function diagnoseFromErrorSummary(errorSummary) {
  const out = [];
  const seen = new Set();
  const add = (d) => { if (!seen.has(d.title)) { seen.add(d.title); out.push(d); } };
  for (const item of errorSummary || []) {
    const d = item.error_details || {};
    const code = Number(d.code);
    const msg = String(d.message || "");
    if (code === 401 || code === 403) {
      add({ level: "error", options: ["header", "api-key"], title: `인증 실패 (HTTP ${code}) - 서버가 요청을 거부함`,
        explain: "서버까지는 도달했지만 인증 정보가 없거나 유효하지 않아 거부했습니다. 브라우저에서는 로그인된 상태(쿠키/토큰)라서 되는데 여기서는 그 인증 정보가 요청에 안 실리는 경우가 가장 흔합니다 - 녹화로 만든 설정(YAML)의 headers에 Cookie / Authorization / X-API-Key 같은 인증 헤더가 있는지, 로그인 후 채팅까지 마친 상태에서 녹화했는지, 값이 만료되지 않았는지 확인하세요(직접 입력 방식이면 인증/커스텀 헤더 칸에 넣으세요). 아래 '서버가 돌려준 실제 오류'의 응답 본문에 이유가 적혀 있는 경우가 많습니다." });
    } else if (code === 404) {
      add({ level: "error", options: ["url", "custom-endpoint"], title: "요청 주소를 서버가 못 찾음 (HTTP 404)",
        explain: "서버에는 연결됐지만 그 경로에 API가 없습니다. 서버 주소(호스트/포트)와 경로(예: /api/chat/stream)가 실제 API와 정확히 같은지 확인하세요 - 경로 대소문자, 앞뒤 슬래시, 사내 게이트웨이 경유 여부도 확인 대상입니다. 응답 본문이 HTML(nginx 등)이면 애플리케이션까지 못 가고 게이트웨이에서 막힌 것입니다." });
    } else if (code === 400 || code === 405 || code === 415 || code === 422) {
      add({ level: "error", options: ["header", "extra-inputs"], title: `서버가 요청 형식을 거부함 (HTTP ${code})`,
        explain: "요청이 서버가 기대하는 모양과 다릅니다. 요청 본문 템플릿(필드 이름/필수값), Content-Type 헤더, HTTP 메서드가 실제 API와 맞는지 확인하세요. 아래 서버 응답 본문에 어떤 필드가 문제인지 나오는 경우가 많습니다." });
    } else if (code === 429) {
      add({ level: "warn", options: ["concurrency", "request-rate"], title: "요청이 너무 많아 서버가 제한함 (HTTP 429)",
        explain: "서버(또는 게이트웨이)의 요청 수 제한에 걸렸습니다. 동시 사용자 수/요청 속도를 낮추거나 Think Time을 늘려보세요." });
    } else if (code >= 500 && code <= 599) {
      add({ level: "error", options: [], title: `서버 내부 오류 (HTTP ${code})`,
        explain: "서버가 요청을 처리하다 실패했습니다. 요청 내용이 서버가 다루지 못하는 형태이거나(이 경우 아래 응답 본문 확인) 서버 자체 문제일 수 있습니다. 브라우저에서 같은 질문이 되는지 확인해보세요." });
    } else if (/InvalidInferenceResultError|No responses with actual content/i.test(String(d.type) + " " + msg)) {
      add({ level: "error", options: ["custom-endpoint", "extra-inputs"], title: "응답은 왔지만 답변 텍스트를 못 찾음",
        explain: "서버가 응답을 보냈지만 설정한 '응답 필드'(녹화 설정의 response_field)에서 답변 내용을 하나도 읽어내지 못했습니다. 녹화 분석 결과에서 실제 답변 텍스트가 담긴 필드(값이 매번 바뀌는 긴 문자열)를 골랐는지, 스트리밍 여부가 실제와 같은지 확인하세요." });
    }
  }
  return out;
}

function mergeDiagnoses(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) for (const d of list || []) { if (!seen.has(d.title)) { seen.add(d.title); out.push(d); } }
  return out;
}

// ---- MLflow live metrics (3a 실행 중 화면의 TTFT/ITL/처리량 카드 + 추세 그래프) ----
// aiperf는 --mlflow-tracking-uri가 있으면 실행 시작과 거의 동시에 자기가 MLflow run을
// 만들고, 매 ~2초 개별 요청 지표를 그 run에 계속 log_batch로 흘려보낸다(공식 요약
// 리포트는 끝나야 나오지만 이 스트림은 실행 도중에도 진짜 최신 값). 그 run_id를 알아내는
// 가장 확실한 방법은 MLflow REST 검색이 아니라, aiperf 자신이 실행 시작 직후 아티팩트
// 폴더에 써두는 mlflow_export.json을 읽는 것 - run_name은 안 겹치는 보장이 없어서
// REST 검색으로는 "방금 내가 띄운 그 run"을 확정할 수 없다.
const MLFLOW_META_FILE = "mlflow_export.json";
const MLFLOW_POLL_INTERVAL_MS = 2000;
// startRun()이 실행 시작 시점에 그 실행의 config/args를 그대로 남겨두는 파일 - 홈 화면
// "오늘 배포로 느려졌나?"의 "직전 실행과 같은 설정으로 재실행"에 쓰인다.
const RUN_CONFIG_SNAPSHOT_FILE = "run_config.json";
// 키 이름은 aiperf 소스(otel_streaming_fanout.py, timing_results.py, genai_semconv.py)를
// 직접 확인해서 맞춘 값이다 - 값 단위는 초(TTFT/ITL) 또는 개수(동시성/에러)다.
const MLFLOW_LIVE_METRIC_KEYS = {
  ttftSec: "live.gen_ai.client.operation.time_to_first_chunk",
  itlSec: "live.gen_ai.client.operation.time_per_output_chunk",
  e2eSec: "live.gen_ai.client.operation.duration",
  tps: "live.aiperf.e2e_output_token_throughput",
  concurrency: "live.aiperf.timing.requests.in_flight.profiling",
  // "동시 처리 중 요청"(위)은 개별 HTTP 요청 단위라 세션 하나가 순차 대화(멀티턴)를 하면
  // 실제 활성 가상 사용자 수보다 낮게 보일 수 있다. aiperf가 세션 단위로도 따로 값을 주므로
  // (post_processors/strategies/timing_results.py의 _GAUGE_FIELDS: "aiperf.timing.sessions.in_flight"
  // -> in_flight_sessions) 진짜 "지금 실행 중인 vuser 수"는 이 세션 기준 값을 써야 정확하다.
  vusers: "live.aiperf.timing.sessions.in_flight.profiling",
  // 이 값(프로파일링 "단계" 자신이 self-report하는 경과초) 자체를 카드로 보여주진 않는다 -
  // pollMlflowMetrics의 profilingStartedAt 보정에만 쓴다(아래 주석 참고).
  phaseElapsedSec: "live.aiperf.timing.phase.elapsed_sec.profiling",
  completed: "live.aiperf.timing.requests.completed.profiling",
  errors: "live.aiperf.timing.requests.errors.profiling",
};
// 4a(MLflow 지표 보드)는 "전체 구간" 추세를 보여줘야 해서 3a의 작은 카드(최근 60개면
// 충분)보다 더 긴 히스토리가 필요하다 - 그래도 SSE 이벤트가 무한정 커지지 않게 상한은 둔다.
const MLFLOW_HISTORY_MAX_POINTS = 400;

async function mlflowGetJson(baseUrl, apiPath) {
  try {
    const res = await fetch(baseUrl.replace(/\/+$/, "") + apiPath);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null; // MLflow 서버가 잠깐 안 떠 있거나 네트워크 끊김 - 다음 폴링에서 다시 시도
  }
}

async function pollMlflowMetrics(run) {
  const out = {};
  for (const [name, key] of Object.entries(MLFLOW_LIVE_METRIC_KEYS)) {
    const data = await mlflowGetJson(
      run.mlflowTrackingUri,
      `/api/2.0/mlflow/metrics/get-history?run_id=${run.mlflowRunId}&metric_key=${encodeURIComponent(key)}`
    );
    const points = (data && data.metrics) || [];
    // SSE로 매번 전체 히스토리를 보내면 실행이 길어질수록 이벤트가 계속 커지니 꼬리만 자른다.
    out[name] = points.slice(-MLFLOW_HISTORY_MAX_POINTS).map((p) => ({ t: p.timestamp, v: p.value, step: p.step }));
  }
  // --ui-type dashboard는 로그를 stdout이 아니라 대시보드 내부 큐로 보내서(aiperf
  // common/logging.py 확인) "AIPerf System is PROFILING" 문자열이 이 프로세스 stdout에
  // 전혀 안 올라온다 - 멀티런/스윕 때와 같은 부류의 버그라 GPU/실제 트래픽은 흐르는데
  // 화면은 "준비 중..."에 멈춘다. 이미 실제 지표 값이 찍히기 시작했다는 건 프로파일링이
  // 시작됐다는 확실한 증거이므로, 이 신호가 아직 없으면 대신 진행 신호로 쓴다.
  if (!run.profilingStartedAt && Object.values(out).some((points) => points.length > 0)) {
    run.profilingStartedAt = Date.now();
    broadcast(run, "phase", { phase: "profiling", at: run.profilingStartedAt });
  }
  // 위 신호("AIPerf System is PROFILING" 문자열 매치, 또는 방금 위 폴백)는 워밍업 단계가
  // 있는 실행에서는 최대 초 단위가 아니라 수십 초씩 틀릴 수 있다 - 이 문자열은 시스템
  // 전체가 CONFIGURING을 벗어나는 순간(워밍업 "시작 전"!) 딱 한 번만 찍히지, 워밍업이
  // 끝나고 진짜 concurrency-ramp가 도는 "프로파일링 단계"가 시작되는 순간을 가리키지
  // 않는다(직접 재현: 워밍업 15건에 44초가 걸렸는데, 그동안 진행률 그래프는 이미 프로파일링
  // 램프가 시작된 것처럼 그려짐 - 그래서 화면은 "7% 진행"인데 실측 동시성은 이미 목표치에
  // 도달해 있었다). aiperf가 프로파일링 단계 자신의 경과 시간을 self-report하는 값이
  // 있으므로(live...phase.elapsed_sec.profiling), "그 점의 타임스탬프 - 그 점이 보고한
  // 경과초" = 이 단계가 실제로 시작된 시각을 역산할 수 있다 - 로그 버퍼링/파싱과 무관한
  // 훨씬 정확한 기준이다. 스윕/멀티런은 이 "단계" 개념 자체가 안 맞고 이미 별도 진행률
  // 로직(multiRunTotal)을 쓰므로 건드리지 않는다. 사소한 폴링 지연(수백 ms) 정도의
  // 차이로 매번 재보정하며 흔들리지 않도록 문턱값을 둔다.
  if (!run.multiRunTotal) {
    const elapsedPts = out.phaseElapsedSec;
    if (elapsedPts && elapsedPts.length) {
      const last = elapsedPts[elapsedPts.length - 1];
      const preciseStart = last.t - last.v * 1000;
      if (run.profilingStartedAt == null || Math.abs(run.profilingStartedAt - preciseStart) > 2000) {
        run.profilingStartedAt = preciseStart;
        broadcast(run, "phase", { phase: "profiling", at: run.profilingStartedAt });
      }
    }
  }
  broadcast(run, "metrics", {
    metrics: out,
    mlflowRunId: run.mlflowRunId,
    mlflowTrackingUri: run.mlflowTrackingUri,
    mlflowExperimentId: run.mlflowExperimentId,
  });
}

function startMlflowWatcher(run) {
  if (!run.mlflowTrackingUri || !run.artifactDir) return; // 이 실행은 MLflow를 안 씀
  const metaFile = path.join(run.artifactDir, MLFLOW_META_FILE);
  run.mlflowWatchTimer = setInterval(async () => {
    if (run.status !== "running") {
      clearInterval(run.mlflowWatchTimer);
      run.mlflowWatchTimer = null;
      return;
    }
    if (!run.mlflowRunId) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
        if (meta.run_id) run.mlflowRunId = meta.run_id;
      } catch {
        return; // 아직 파일이 안 생겼음 - 다음 틱에 다시 확인
      }
      if (!run.mlflowRunId) return;
      // "MLflow에서 열기"가 트래킹 서버 첫 화면이 아니라 이 run 상세 페이지로 바로
      // 가려면 experiment_id도 있어야 한다(MLflow UI 경로: /#/experiments/{expId}/runs/{runId}).
      // run_id를 막 알아낸 시점에 딱 한 번만 조회해서 캐싱한다.
      const info = await mlflowGetJson(run.mlflowTrackingUri, `/api/2.0/mlflow/runs/get?run_id=${run.mlflowRunId}`);
      run.mlflowExperimentId = info?.run?.info?.experiment_id || null;
    }
    await pollMlflowMetrics(run);
  }, MLFLOW_POLL_INTERVAL_MS);
}

// GPU 텔레메트리는 MLflow 실시간 스트리밍(live.*)에 안 실린다 - aiperf 소스
// (post_processors/otel_streaming_fanout.py)를 직접 확인한 결과 그 파일엔 gpu 관련 코드가
// 전혀 없다. 대신 --gpu-telemetry가 켜져 있으면 별도로 gpu_telemetry_export.jsonl(또는
// --profile-export-prefix를 쓴 경우 "<prefix>_gpu_telemetry.jsonl")에 최소 1초
// (aiperf의 EXPORT_FLUSH_INTERVAL 기본값)마다 이어써지므로, 그 파일을 직접 폴링해서
// 최신 스냅샷만 뽑아 SSE로 보낸다 - MLflow 워처와 같은 파일-폴링 패턴이다.
const GPU_TELEMETRY_POLL_INTERVAL_MS = 2000;
function resolveGpuTelemetryFile(artifactDir) {
  const defaultPath = path.join(artifactDir, "gpu_telemetry_export.jsonl");
  if (fs.existsSync(defaultPath)) return defaultPath;
  try {
    const entries = fs.readdirSync(artifactDir);
    const custom = entries.find((f) => f.endsWith("_gpu_telemetry.jsonl"));
    return custom ? path.join(artifactDir, custom) : null;
  } catch {
    return null; // 원격 노드 실행이면 run.artifactDir이 이 컴퓨터엔 없는 원격 경로 문자열이라
                 // 항상 여기로 빠진다 - 원격 GPU 실시간 표시는 아직 지원 안 함(로컬만).
  }
}

function startGpuTelemetryWatcher(run) {
  if (!run.artifactDir) return;
  let filePath = null;
  // 매 틱마다 파일 전체를 다시 읽으면(원래 구현) 장시간 실행일수록 이 텔레메트리 파일이
  // 계속 자라나서 매번 다시 읽는 비용도 같이 커진다(수 시간짜리 실행이면 수만 줄) - 대신
  // 마지막으로 읽은 바이트 위치(readPos)를 기억해 두고 그 이후로 늘어난 부분만 읽는다.
  // 마지막 줄은 아직 다 안 써졌을 수 있으므로(다음 배치 flush 대기 중) partialLine으로
  // 이월해서 다음 틱의 새 내용과 이어붙인 뒤에야 파싱한다.
  let readPos = 0;
  let partialLine = "";
  run.gpuTelemetryWatchTimer = setInterval(() => {
    if (run.status !== "running") {
      clearInterval(run.gpuTelemetryWatchTimer);
      run.gpuTelemetryWatchTimer = null;
      return;
    }
    if (!filePath) {
      filePath = resolveGpuTelemetryFile(run.artifactDir);
      if (!filePath) return; // --no-gpu-telemetry였거나 아직 첫 배치가 안 써짐 - 다음 틱에 재확인
    }
    let stat;
    try { stat = fs.statSync(filePath); } catch { return; }
    if (stat.size <= readPos) return; // 지난 폴링 이후 새로 추가된 내용 없음(파일이 줄어들면 그냥 대기)
    const chunkSize = stat.size - readPos;
    const buf = Buffer.alloc(chunkSize);
    let fd;
    try {
      fd = fs.openSync(filePath, "r");
      fs.readSync(fd, buf, 0, chunkSize, readPos);
    } catch {
      return;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
    readPos = stat.size;
    const lines = (partialLine + buf.toString("utf8")).split("\n");
    partialLine = lines.pop() || ""; // 끝줄은 아직 개행이 안 왔을 수 있으니 다음 틱으로 이월
    const latestByGpu = new Map(); // gpu_uuid(없으면 dcgm_url#index) -> 이번에 새로 온 레코드 중 가장 최근 것
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const key = rec.gpu_uuid || `${rec.dcgm_url}#${rec.gpu_index}`;
      const prev = latestByGpu.get(key);
      if (!prev || rec.timestamp_ns > prev.timestamp_ns) latestByGpu.set(key, rec);
    }
    if (latestByGpu.size === 0) return;
    // 멀티 GPU에서 이번 배치에 일부 GPU 샘플만 왔을 수 있다 - 그 GPU들은 지난 스냅샷을
    // 그대로 유지하고, 새로 온 것만 덮어써서 항상 "GPU별 마지막으로 알려진 값 전체"를 보낸다.
    const merged = new Map((run.lastGpuGpus || []).map((g) => [g.gpu_uuid || `${g.dcgm_url}#${g.gpu_index}`, g]));
    for (const [k, v] of latestByGpu) merged.set(k, v);
    run.lastGpuGpus = Array.from(merged.values());
    broadcast(run, "gpu", { gpus: run.lastGpuGpus });
  }, GPU_TELEMETRY_POLL_INTERVAL_MS);
}

// "테스트 수행 결과"의 시간 구간 필터(/api/results/timeseries)가 이 실행의 원시 요청
// 기록 파일을 찾을 때 쓴다 - 예전엔 실행 화면 상단의 실시간 "요청 흐름" 애니메이션도 이
// 파일을 폴링해서 썼는데, 그 애니메이션은 aiperf가 요청이 "완료된 뒤"에만 이 파일에
// 기록한다는 한계 때문에 실시간이 아니라 압축 재생일 뿐이었다 - 사용자가 "실시간이
// 아니면 의미 없다"고 판단해서 애니메이션 자체를 걷어냈다(startRequestFlowWatcher와
// 그 SSE "reqflow" 이벤트 전부 제거). 이 함수는 결과 화면 쪽에서 여전히 쓰이므로 남긴다.
function resolveRequestFlowFile(artifactDir, prefix) {
  // 접두어(--profile-export-prefix) 처리와 "요청 기록이 아닌 jsonl" 제외 규칙은 result-merger.js 한 곳에 둔다.
  return resultMerger.resolveRequestFlowFile(artifactDir, prefix);
}

const AIPERF_LOG_POLL_INTERVAL_MS = 500;
// 한 틱에 너무 많은 줄이 몰리면(파일이 이미 꽤 쌓인 뒤에 폴링을 시작한 경우 등) 화면
// 로그에도 SSE 페이로드에도 부담이니 최근 것 위주로만 추려 보낸다.
const AIPERF_LOG_MAX_LINES_PER_TICK = 60;
// aiperf 자신의 로깅 설정(common/logging.py setup_rich_logging/create_file_handler)이 쓰는
// 포맷과 정확히 맞아야 한다: "%(asctime)s.%(msecs)03d - %(name)s - %(levelname)s - %(message)s".
const AIPERF_LOG_LINE_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}) - (\S+) - (\w+) - (.*)$/;

// 실행 화면이 "준비 중..."에 멈춰 있는 동안(모델/데이터셋 로딩, 서비스 기동 등) 실제로는
// aiperf가 여러 단계를 거치고 있는데 그게 하나도 안 보인다는 지적(요청 반영) - logs/aiperf.log
// 파일은 --ui-type(일반/대시보드)과 무관하게 aiperf가 항상 빠짐없이 기록하므로(common/logging.py
// 확인 - 루트 로거에 파일 핸들러가 항상 붙음, 콘솔 핸들러와 별개), GPU 텔레메트리/예전
// 요청 흐름 애니메이션과 같은 파일-폴링 패턴으로 새로 추가된 줄을 그대로 실행 화면에
// 흘려보낸다. 대시보드 모드에서는 이 로그가 stdout에 전혀 안 나가므로(내부 큐로만 감) 이
// 폴링이 유일한 접근 경로이기도 하다.
function startAiperfLogWatcher(run) {
  if (!run.artifactDir) return;
  const filePath = path.join(run.artifactDir, "logs", "aiperf.log");
  let readPos = 0;
  let partialLine = "";
  run.aiperfLogWatchTimer = setInterval(() => {
    if (run.status !== "running") {
      clearInterval(run.aiperfLogWatchTimer);
      run.aiperfLogWatchTimer = null;
      return;
    }
    let stat;
    try { stat = fs.statSync(filePath); } catch { return; } // 아직 폴더/파일이 안 생겼을 수 있음 - 다음 틱에 재확인
    if (stat.size <= readPos) return;
    const chunkSize = stat.size - readPos;
    const buf = Buffer.alloc(chunkSize);
    let fd;
    try {
      fd = fs.openSync(filePath, "r");
      fs.readSync(fd, buf, 0, chunkSize, readPos);
    } catch { return; } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
    readPos = stat.size;
    const lines = (partialLine + buf.toString("utf8")).split("\n");
    partialLine = lines.pop() || "";
    const items = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      const m = AIPERF_LOG_LINE_RE.exec(line);
      if (m) items.push({ time: m[1], logger: m[2], level: m[3], message: m[4] });
      else items.push({ time: null, logger: null, level: null, message: line }); // 여러 줄 traceback 등 - 형식이 안 맞으면 그냥 원문
    }
    if (items.length === 0) return;
    broadcast(run, "aiperflog", {
      items: items.length > AIPERF_LOG_MAX_LINES_PER_TICK ? items.slice(-AIPERF_LOG_MAX_LINES_PER_TICK) : items,
    });
  }, AIPERF_LOG_POLL_INTERVAL_MS);
}

// /api/run/:id/stop 버튼, 스케줄 삭제, 분산 시작 실패 정리, 서버 종료가 쓰는 공통 중단 로직.
// 반환 Promise는 "실제로 끝났는지"를 확인한 결과다: { exited, alive:[살아남은 PID], remote:{...} }.
// - 로컬: 프로세스 트리(aiperf 워커 포함)를 찍어 두고 전부 종료한 뒤 PID가 남았는지 확인(process-tree.js).
//   proc.kill()만 하면 최상위 python만 죽고 워커가 남아 부하를 계속 보낼 수 있었다.
// - 도커: docker exec 클라이언트를 끊어도 컨테이너 안 aiperf는 계속 돈다 - 결과 폴더 경로로 찾아 pkill.
// - 원격: ssh를 끊어도 원격 aiperf는 계속 돈다 - 원격에서 결과 폴더 경로로 찾아 트리째 종료(remote-runner.js).
function stopRun(run) {
  if (run.stopPromise) return run.stopPromise;
  run.stopRequestedAt = Date.now();
  broadcast(run, "stopping", { at: run.stopRequestedAt });
  run.stopPromise = (async () => {
    const result = { exited: false, alive: [], remote: null, docker: null };
    const pid = run.proc && run.proc.pid;
    const remoteJob = run.isRemote && run.remoteNode && run.artifactDir
      ? remoteRunner.stopRemoteRun(run.remoteNode, run.artifactDir).catch((e) => ({ ok: false, confirmed: false, error: e.message }))
      : null;
    if (run.dockerStop) {
      const d = run.dockerStop;
      result.docker = await new Promise((resolve) => {
        execFile("docker", ["compose", "-f", d.composeFile, "exec", "-T", d.service, "pkill", "-TERM", "-f", d.marker], { windowsHide: true, timeout: 20000 },
          (err) => resolve({ ok: !err || err.code === 1, note: err && err.code === 1 ? "일치하는 프로세스 없음(이미 종료)" : (err ? err.message : null) }));
      });
    }
    if (pid) {
      const tree = await processTree.killTreeAndVerify(pid, 10000);
      result.alive = tree.alive;
      result.exited = tree.exited;
    } else {
      result.exited = true;
    }
    if (remoteJob) result.remote = await remoteJob;
    if (result.remote && !result.remote.ok) result.exited = false;
    run.stopResult = { ...result, checkedAt: Date.now() };
    broadcast(run, "stopresult", run.stopResult);
    return run.stopResult;
  })();
  return run.stopPromise;
}

// source: 이 실행을 누가/무엇이 시작시켰는지 남기는 진단용 태그(예: "manual", "schedule:<id>",
// "regression-rerun", "distributed"). "재시작만 했는데 왜 실행이 도나" 같은 문의를 다음에
// 또 받았을 때 추측 없이 run_config.json 스냅샷과 서버 콘솔 로그만 보고 바로 확인하기 위함
// - 실행 자체의 동작에는 전혀 영향 없다.
function startRun(config, runner, artifactRoot, autoTimestampFolder, useDashboard, ptySize, argsOverride, comparedAgainstDir, source) {
  const runId = crypto.randomUUID();
  source = source || "manual";
  // argsOverride가 있으면(사용자가 위저드 최종 단계에서 "최종 명령어"를 직접 고친 경우)
  // config로부터 다시 계산하지 않고 그 argv를 그대로 쓴다 - server.js /api/run 핸들러
  // 참고. 원본 배열을 그대로 참조하면 아래에서 --ui-type을 push할 때 호출자 쪽 배열까지
  // 같이 바뀌므로 복사해서 쓴다.
  const args = argsOverride ? argsOverride.slice() : buildArgs(schema, config, artifactRoot, autoTimestampFolder);
  // 같은 결과 폴더를 쓰는 실행이 이미 돌고 있으면(자동 타임스탬프 폴더를 끈 채 같은 설정으로 두 번 실행 등)
  // 두 aiperf가 같은 파일에 섞여 쓴다 - 새 실행은 번호를 붙인 다른 폴더로 보낸다.
  {
    const outIdx = args.lastIndexOf("--output-artifact-dir");
    if (outIdx !== -1 && outIdx + 1 < args.length) {
      const wanted = path.resolve(ROOT, args[outIdx + 1]);
      const busy = [...runs.values()].some((r) => r.status === "running" && r.artifactDir && path.resolve(r.artifactDir) === wanted);
      if (busy) args[outIdx + 1] = reserveUniqueDir(wanted);
    }
  }
  const isDocker = runner.mode === "docker";
  // 대시보드(PTY)는 로컬 모드에서만 지원한다 - docker exec는 -T(pty 미할당)를 쓰고 있고,
  // 여기서 -t로 바꿔도 "우리 프로세스 자체"가 아니라 "컨테이너 안 프로세스"에 pty가 필요해서
  // 훨씬 복잡해진다. 오프라인 번들의 주 사용 경로가 로컬 모드이므로 우선순위가 낮다.
  const usePty = !!(useDashboard && !isDocker && ptyModule && !argsHaveSweep(args));
  if (usePty && !extractArgValue(args, "--ui-type")) {
    args.push("--ui-type", "dashboard");
  }
  const composeAbsPath = path.resolve(ROOT, runner.dockerComposeFile || DEFAULT_DOCKER_COMPOSE_FILE);
  const cmd = isDocker ? "docker" : (runner.pythonPath || "python");

  // 홈 화면 "오늘 배포로 느려졌나?"(재실행+비교) 기능이 "직전 실행과 정확히 같은 설정으로
  // 다시 돌리기"를 하려면 그 실행에 실제로 쓰인 인자가 남아있어야 한다. run.config는
  // 이 서버 프로세스가 살아있는 동안만 메모리에 있고 재시작하면 사라지는데, 재실행은
  // 보통 하루/며칠 뒤에나 하므로 그때까지 서버가 안 꺼진다는 보장이 없다. --output-artifact-dir
  // 값은 buildArgs가 이미 결정해서 args 안에 들어있으니, 그 폴더가 실제로 생기는 시점에
  // (아래에서 aiperf 스스로 만들지만, 여기서 먼저 만들어 둬도 안전) 이 실행의 config/args를
  // 그대로 파일로 남긴다 - MLflow 파라미터는 일부만 기록돼서 부족하다(실제 확인: streaming,
  // tokenizer, header, synthetic-input-tokens-mean 등이 안 남음).
  const artifactDirForRun = extractArgValue(args, "--output-artifact-dir");
  if (artifactDirForRun) {
    try {
      fs.mkdirSync(artifactDirForRun, { recursive: true });
      fs.writeFileSync(
        path.join(artifactDirForRun, RUN_CONFIG_SNAPSHOT_FILE),
        // comparedAgainstDir: 홈 화면 "오늘 배포로 느려졌나?"로 시작한 재실행이면 그
        // 기준(직전) 실행의 폴더 경로를 같이 남겨둔다 - "지난 결과" 화면에서 이 실행을
        // 나중에 다시 열어봤을 때도 "이건 비교용 재실행이었다"는 걸 알 수 있어야
        // 종합 분석에 비교 내용을 넣을 수 있다(비교 배너는 실행 직후 그 세션에서만
        // 보이고, run_config.json에 안 남기면 나중엔 그냥 평범한 실행처럼 보였다).
        // API 키·인증 헤더 값은 결과 폴더에 그대로 남기지 않는다 - 결과 폴더는 공유·복사되기 쉽다.
        // 참조(secret-ref:...)로 바꿔 두고 실제 값은 data/credentials.json에만 둔다(재실행 시 되돌림).
        (() => {
          const refs = credentialStore.toRefs(args, config);
          return JSON.stringify({ config: refs.config, args: refs.args, savedAt: Date.now(), comparedAgainstDir: comparedAgainstDir || null, source }, null, 2);
        })(),
        "utf8"
      );
    } catch { /* 스냅샷 저장 실패해도 실행 자체는 막지 않는다 - "재실행" 기능만 못 쓰게 될 뿐 */ }
  }

  // Think Time + 파일 데이터셋(--input-file) 조합은 aiperf가 시작 자체를 거부하므로(think-time-dataset.js
  // 상단 설명) 실제로 spawn할 argv에서만 파생 데이터셋으로 바꿔치기한다 - 위 스냅샷(run_config.json)에는
  // 원본 args를 그대로 남겨서, 나중에 이 실행을 "재실행"하면 새 결과 폴더에 새로 변환된다(이전 실행 폴더의
  // 파생 파일에 묶이지 않음). 변환 실패(파일 없음/이미 세션 정보 있음 등)는 그대로 던져서 호출자가
  // 사용자에게 이유를 보여주게 한다 - 조용히 Think Time을 빼고 실행하면 의도보다 훨씬 센 부하가 나간다.
  // 도커 모드는 --input-file이 컨테이너 안 경로라 호스트에서 읽어 변환할 수 없어 건너뛴다(그대로 aiperf가
  // 자기 오류 메시지로 알려준다).
  const thinkTimeResult = isDocker
    ? { args, info: null }
    : thinkTime.applyThinkTimeToFileDataset(args, {
        rootDir: ROOT,
        artifactDir: artifactDirForRun ? path.resolve(ROOT, artifactDirForRun) : null,
      });
  // --config(녹화 YAML) 실행은 --concurrency-ramp-duration을 aiperf가 무시해서 전체 유저가 시작과 동시에 투입된다 -
  // 램프업을 YAML(phases.concurrency_ramp) 쪽에 넣은 복사본으로 바꿔 실제로 적용한다(config-ramp.js 상단 설명).
  // aiperf 0.13부터는 이 버그가 고쳐져(--config와 함께 준 CLI 플래그를 YAML의 프로파일링 단계에 덮어씀,
  // ai-dynamo/aiperf#1280, config/flags/resolver.py의 _apply_phase_ramp_overrides) 변환이 필요 없다.
  // 오히려 여러 단계(목록) 형식 YAML에서 "자동으로 고칠 수 없다"는 틀린 경고만 남기므로 건너뛴다.
  // 버전을 못 읽으면(다른 Python 환경 등) 예전처럼 변환한다 - 같은 초 값이라 0.13+에서도 결과는 같다.
  const rampHandledByAiperf = aiperfAtLeast(detectAiperfVersion(isDocker ? null : cmd), 0, 13);
  const rampResult = isDocker || rampHandledByAiperf
    ? { args: thinkTimeResult.args, info: null }
    : configRamp.applyRampToConfigYaml(thinkTimeResult.args, {
        rootDir: ROOT,
        artifactDir: artifactDirForRun ? path.resolve(ROOT, artifactDirForRun) : null,
      });
  const launchArgs = rampResult.args;
  const thinkTimeNote = (thinkTimeResult.info ? thinkTime.describeInfo(thinkTimeResult.info) : "")
    + (rampResult.info ? configRamp.describeInfo(rampResult.info) : "");
  const cmdArgs = isDocker
    ? ["compose", "-f", composeAbsPath, "exec", "-T",
       runner.dockerService || "aiperf", (runner.pythonPath || "python"), "-m", "aiperf", "profile",
       ...toContainerArtifactArgs(launchArgs, path.resolve(ROOT, artifactRoot || "../artifacts"))]
    : ["-m", "aiperf", "profile", ...launchArgs];

  console.log(`[control-panel] 실행 시작 (${source}): ${runId}`);
  const run = {
    id: runId,
    source,
    lines: thinkTimeNote ? [thinkTimeNote] : [],
    status: "running",
    clients: new Set(),
    // 화면에 보이는 명령어/로그에서 가릴 비밀값(API 키, 인증 헤더 값).
    secretValues: security.collectSecretValues(launchArgs, config),
    displayCmd: [cmd, ...security.maskArgs(cmdArgs)].join(" "),
    // 진행 상황 그래프(런 탭)가 "이 실행이 실제로 어떤 부하 프로파일로 도는지"를 알아야
    // 하는데, 그 사이 사용자가 설정 폼을 바꿨을 수도 있으니 실행 당시의 config 스냅샷을
    // 들고 있는다 (라이브 폼 상태를 참조하면 안 맞을 수 있음).
    config,
    startedAt: Date.now(),
    // 실제로 부하가 걸리기 시작한 시점(= "AIPerf System is PROFILING" 로그가 찍힌 시각).
    // startedAt(프로세스 spawn 시각)과는 CONFIGURING 단계(수 초, 포트 충돌 재시도 시 더 김)만큼
    // 차이가 나므로, 진행률 그래프는 이 값을 t=0으로 써야 실제 부하 프로파일과 맞아떨어진다.
    profilingStartedAt: null,
    endedAt: null,
    exitCode: null,
    diagnosis: [],
    errorSummary: [],
    usePty,
    ptyCols: (ptySize && ptySize.cols) || 120,
    ptyRows: (ptySize && ptySize.rows) || 40,
    // usePty일 때만 사용 - xterm.js가 재연결 시 화면을 그대로 재구성할 수 있도록 원본
    // ANSI 바이트를 그대로 보관한다 (평문 로그용 run.lines와는 별도).
    termLines: [],
    // 대시보드는 스피너/경과시간 애니메이션 때문에 짧은 주기로 계속 다시 그리는데, 매 조각을
    // 그때그때 개별 SSE 이벤트로 브라우저에 보내면 이벤트 수가 누적된다. 짧은 시간 동안 온
    // 조각들을 묶어서 한 번에 내보낸다(flushTimer) - 내용은 하나도 안 버리고 그대로 다
    // 보내되, 이벤트 개수만 줄인다.
    termBuffer: "",
    logBuffer: "",
    flushTimer: null,
    // 3a(실행 중) 화면의 TTFT/ITL/처리량 실시간 카드 + 추세 그래프용 - aiperf가
    // --mlflow-tracking-uri로 라이브 스트리밍하는 MLflow run을 찾아서 폴링한다.
    // args에서 실제로 쓰인 --output-artifact-dir 값을 그대로 읽어야 aiperf가 진짜 쓰는
    // 경로와 일치한다(빈 값이면 자동 계산되는데 그 계산 결과가 이 배열에 이미 반영돼 있음).
    // config["mlflow-tracking-uri"]가 아니라 실제 쓰인 args에서 읽는다 - "최종 명령어"를
    // 직접 고친 경우(argsOverride) config는 그 수정 내용을 모르기 때문에 args만이 진실이다.
    mlflowTrackingUri: extractArgValue(args, "--mlflow-tracking-uri"),
    artifactDir: (() => {
      const idx = args.indexOf("--output-artifact-dir");
      return idx !== -1 ? path.resolve(ROOT, args[idx + 1]) : null;
    })(),
    mlflowRunId: null,
    mlflowWatchTimer: null,
    gpuTelemetryWatchTimer: null,
    lastGpuGpus: null,
    aiperfLogWatchTimer: null,
    // 도커 모드 중단용 - 컨테이너 안 aiperf를 이 실행의 결과 폴더(컨테이너 경로)로 찾아 끈다.
    dockerStop: isDocker ? {
      composeFile: composeAbsPath,
      service: runner.dockerService || "aiperf",
      marker: extractArgValue(cmdArgs, "--output-artifact-dir") || "aiperf profile",
    } : null,
  };
  runs.set(runId, run);

  spawnAttempt(run, cmd, cmdArgs, ROOT, 0);
  startMlflowWatcher(run);
  startGpuTelemetryWatcher(run);
  startAiperfLogWatcher(run);
  return run;
}

function spawnAttempt(run, cmd, cmdArgs, cwd, attempt) {
  const usePty = run.usePty;
  let proc;
  // PYTHONUTF8: 한글 Windows에서 Python이 파일을 open()할 때 기본 인코딩이 시스템
  // 코드페이지(cp949)라, --input-file로 준 UTF-8 데이터셋(한글 프롬프트 등)을 읽다가
  // "'cp949' codec can't decode byte ..."로 죽는 걸 막아준다. start.ps1도 이미
  // 설정하지만(그러면 process.env에 이미 있음), 다른 방식으로 control-panel을 띄운
  // 경우까지 대비해 여기서도 명시한다.
  // PYTHONIOENCODING: PYTHONUTF8은 파일 열기 기본 인코딩만 바꾸고 이미 cp949로 열린
  // 콘솔 stdout/stderr 인코딩은 안 바꾼다. mlflow가 실행 완료 후 "🏃 View run..."처럼
  // 이모지 포함 링크를 콘솔에 찍을 때 UnicodeEncodeError로 죽는 걸 막으려면 이것도 필요.
  const env = { ...process.env, PYTHONUNBUFFERED: "1", PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
  // 사내망 내부 서버가 자체서명/사내 CA 인증서를 쓰면(공인 CA가 아니라 번들 Python의
  // certifi 신뢰 목록에 없음) aiohttp가 SSLCertVerificationError로 매 요청을 거부한다 -
  // 브라우저는 Windows가 그 CA를 이미 신뢰해서 잘 열리는데 aiperf는 안 되는 게 바로 이 경우다.
  // "_ssl_insecure"는 우리 스키마에 없는 control-panel 전용 임시 키라 buildArgs는 무시하고
  // (options-schema.json에 없는 키는 그냥 안 읽힘), 여기서만 aiperf 자신의 검증 끄기
  // 옵션(AIPERF_HTTP_SSL_VERIFY, --http.ssl-verify 대응 env)으로 변환한다.
  if (run.config && run.config["_ssl_insecure"]) {
    env.AIPERF_HTTP_SSL_VERIFY = "false";
  }
  try {
    if (usePty) {
      // 가짜 터미널에 붙여서 실행 - aiperf가 진짜 인터랙티브 터미널로 착각해서
      // (기본값 그대로) Textual 대시보드 UI를 그린다.
      // TERM: 이 서버(node.exe)가 물려받은 환경에 TERM=dumb이 들어있으면(실제로 이 환경에서
      // 그랬다) Rich/Textual이 "색상/커서제어를 지원 안 하는 터미널"로 보고 컬러를 전부 꺼버린다
      // - pty.spawn의 name(xterm-256color)은 pty 자체의 터미널 타입일 뿐 자식 프로세스
      // 환경변수 TERM을 자동으로 안 바꿔주므로 여기서 직접 덮어써야 한다.
      // COLUMNS/LINES: 부모 콘솔에서 물려받은 값(흔히 80x24 기본값)이 남아있으면, Textual이
      // 실제 pty 크기를 ioctl로 확인하기 전에 이 환경변수부터 먼저 읽어서 잘못된(작은)
      // 크기로 첫 프레임을 그려버린다. 그 직후 진짜 크기로 다시 그리면서 첫 프레임이
      // 안 지워진 채 겹쳐 보이는 이중 렌더 현상이 실제로 이걸로 재현/확인됐다.
      // FORCE_COLOR: 일부 라이브러리가 TERM만으로는 color_system을 못 정하는 경우를 대비한 보험.
      proc = ptyModule.spawn(cmd, cmdArgs, {
        name: "xterm-256color",
        cols: run.ptyCols,
        rows: run.ptyRows,
        cwd,
        env: {
          ...env,
          TERM: "xterm-256color",
          FORCE_COLOR: "1",
          COLUMNS: String(run.ptyCols),
          LINES: String(run.ptyRows),
        },
      });
    } else {
      proc = spawn(cmd, cmdArgs, { cwd, shell: false, env });
    }
  } catch (e) {
    run.status = "error";
    run.lines.push(`[control-panel] spawn failed: ${e.message}`);
    broadcast(run, "status", { status: "error" });
    return;
  }
  run.proc = proc;

  let retried = false;
  let reachedProfiling = false;
  // rich 콘솔은 한 줄을 스타일 코드/본문 등 여러 번의 write()로 나눠 쓰는 경우가 있어서,
  // Node 쪽 stdout 'data' 이벤트가 한 로그 줄 중간에서 끊겨 올 수 있다(청크 경계가 줄 경계와
  // 무관함). 그 상태로 chunk 하나만 정규식 검사하면 "Failed to initialize ZMQ socket:
  // Permission denied"처럼 패턴이 청크 경계에 걸쳐 쪼개졌을 때 재시도 로직이 안 걸리는
  // 사고가 난다(실제로 재현됨) - 최근 수신분을 이어붙인 롤링 버퍼에 대고 검사한다.
  let recentText = "";

  const handleChunk = (rawText) => {
    // PTY 모드는 대시보드가 그리는 ANSI 이스케이프(커서 이동, 화면 지우기 등)가 원문에
    // 섞여 있어서, 평문 기준 정규식(진행 상태 감지/재시도/진단)은 걷어낸 사본에 대해 돌린다.
    // xterm.js 쪽으로는 원본(rawText)을 그대로 보내야 화면이 실제와 동일하게 재현된다.
    const text = usePty ? stripAnsi(rawText) : rawText;
    recentText = (recentText + text).slice(-2000);
    if (!reachedProfiling && /AIPerf System is PROFILING/.test(recentText)) {
      reachedProfiling = true;
      run.profilingStartedAt = Date.now();
      broadcast(run, "phase", { phase: "profiling", at: run.profilingStartedAt });
    }

    // 한계점 탐색(--search-recipe concurrency-ramp) 같은 멀티런/스윕 실행은 "AIPerf System is
    // PROFILING"이 이 프로세스의 stdout으로 전혀 안 올라온다 - 각 변형(variation)의 상세
    // 로그는 그 변형 전용 폴더(concurrency_N/logs/aiperf.log)에만 따로 찍히고, 이 최상위
    // stdout에는 오케스트레이터의 요약 줄("[v0 t0] Executing run_0001...")만 나온다(직접
    // 재현/확인함). 그래서 이 신호만 기다리면 GPU가 100% 돌고 있어도 화면은 "준비 중..."에
    // 영원히 멈춰 있는 버그가 있었다 - 이 요약 줄을 대신 진행 신호로 쓴다.
    //
    // max-concurrency-under-sla(적응형 탐색)는 "Total runs: N"이 항상 1로 찍힌다(aiperf
    // 소스 _banner.py 확인 - 그리드 스윕은 시작 시점에 전체 변형이 이미 정해져 있어서
    // total_runs가 정확하지만, 적응형 탐색은 다음 반복이 이전 결과를 보고 정해지므로 시작
    // 시점엔 1개만 안다). 대신 곧이어 찍히는 "Adaptive search active: ... max_iterations=N"
    // 줄(직접 실행해서 stdout에 그대로 찍히는 걸 확인함)이 실제 상한이다 - 이 줄을 만나면
    // "Total runs: 1"보다 우선해서 덮어쓴다(먼저 온 값이 이겨버리는 기존 가드를 무시).
    const adaptiveMatch = /Adaptive search active:.*?max_iterations=(\d+)/.exec(recentText);
    if (adaptiveMatch) {
      run.multiRunTotal = Number(adaptiveMatch[1]);
    } else if (!run.multiRunTotal) {
      const totalMatch = /Total runs:\s*(\d+)/.exec(recentText);
      if (totalMatch) run.multiRunTotal = Number(totalMatch[1]);
    }
    // 적응형 탐색은 어떤 동시성 값을 시도하는지가 매 반복 달라져서(그리드처럼 미리 정해진
    // 목록이 아님), "[search iter N] proposing {'...concurrency': X}"에서 X를 뽑아 진행
    // 라벨에 같이 보여준다 - 있으면 쓰고 없으면(그리드 모드) undefined로 무시된다.
    const proposingMatches = [...recentText.matchAll(/\[search iter \d+\] proposing \{[^}]*?:\s*(\d+)\}/g)];
    if (proposingMatches.length) {
      run.multiRunCurrentValue = Number(proposingMatches[proposingMatches.length - 1][1]);
    }
    const execMatches = [...recentText.matchAll(/\[v(\d+)\s+t\d+\]\s+Executing run_\d+/g)];
    if (execMatches.length) {
      const newCurrent = Number(execMatches[execMatches.length - 1][1]) + 1;
      if (newCurrent !== run.multiRunCurrent) {
        run.multiRunCurrent = newCurrent;
        if (!reachedProfiling) {
          reachedProfiling = true;
          run.profilingStartedAt = Date.now();
        }
        broadcast(run, "phase", {
          phase: "profiling", at: run.profilingStartedAt,
          multiRunTotal: run.multiRunTotal || null, multiRunCurrent: run.multiRunCurrent,
          multiRunCurrentValue: run.multiRunCurrentValue || null,
        });
      }
    }

    // 포트 충돌은 항상 PROFILING 상태에 들어가기 전, 시작 단계에서만 일어난다. 이미 실제
    // 프로파일링이 진행 중인데 이 문자열이 로그에 (다른 맥락으로) 섞여 들어올 가능성을
    // 차단하기 위해 reachedProfiling 이후에는 재시도 로직을 아예 타지 않는다.
    if (!retried && !reachedProfiling && attempt < MAX_STARTUP_RETRIES && ZMQ_PORT_CONFLICT_PATTERN.test(recentText)) {
      retried = true;
      const msg = `[control-panel] 내부 통신 포트가 이 컴퓨터에 예약된 포트 대역과 겹쳤습니다 (Docker/WSL2 관련, 흔한 현상 - 옵션 문제 아님). 자동으로 다시 시도합니다... (${attempt + 1}/${MAX_STARTUP_RETRIES})\n`;
      run.lines.push(msg);
      broadcast(run, "log", { text: msg });
      try { proc.kill(usePty ? undefined : "SIGKILL"); } catch {}
      setTimeout(() => spawnAttempt(run, cmd, cmdArgs, cwd, attempt + 1), 500);
      return;
    }

    if (usePty) run.termBuffer += rawText;
    pushCapped(run, "lines", "linesBytes", text);
    run.logBuffer += text;
    if (!run.flushTimer) {
      run.flushTimer = setTimeout(() => flushBuffers(run), FLUSH_INTERVAL_MS);
    }
  };

  // "중단하고 현재까지 결과 저장"(run3-abort, 실제로는 btn-stop과 동일)으로 강제 종료하면
  // aiperf가 마지막 집계/CSV 저장 단계까지 못 가고 죽는다 - findArtifactRuns는 폴더에
  // .csv가 있어야만 그 실행을 "결과"로 인식하므로(server.js 상단 findArtifactRuns 참고),
  // 지금까지는 "저장"이라는 이름과 달리 중단한 실행이 "테스트 수행 결과" 목록에 아예
  // 나타나지 않았다(사용자 보고로 확인된 실제 버그). profile_export.jsonl(요청별 원시
  // 기록)은 실행 도중에도 최소 1초 간격으로 계속 flush되므로(GPU 텔레메트리와 동일한
  // 폴링 방식 - resolveRequestFlowFile 참고), CSV가 없을 때 그 원시 기록만으로 같은
  // 포맷의 요약 CSV를 합성해서 남겨준다 - 분산 실행 결과 취합(result-merger.js)에 이미
  // 있던 로직을 로컬 노드 1개짜리로 그대로 재사용한 것뿐이라 새 알고리즘이 아니다.
  async function synthesizeCsvIfMissing(artifactDir) {
    if (!artifactDir) return;
    try {
      if (!fs.existsSync(artifactDir)) return;
      const hasCsv = fs.readdirSync(artifactDir).some((f) => f.toLowerCase().endsWith(".csv"));
      if (hasCsv) return;
      const prefix = extractArgValue(cmdArgs, "--profile-export-prefix");
      const merged = await resultMerger.mergeNodeResultsAsync([{ label: "local", dir: artifactDir, prefix }]);
      if (!merged.recordCount) return; // 요청이 하나도 안 끝났으면(예: 시작하자마자 중단) 합성할 데이터 자체가 없다
      fs.writeFileSync(path.join(artifactDir, "profile_export_aiperf.csv"), resultMerger.toCsvText(merged), "utf8");
    } catch { /* 합성 실패해도 실행 종료 처리는 계속 진행 - "저장"이 안 됐을 뿐 실행 자체엔 지장 없어야 한다 */ }
  }

  const handleExit = async (code) => {
    if (retried) return; // 재시도로 죽인 이전 시도의 종료 이벤트 - 새 attempt가 이어받으므로 무시
    if (!reachedProfiling && attempt < MAX_STARTUP_RETRIES && logShowsZmqPortConflict(run.artifactDir, run.startedAt)) {
      retried = true;
      const msg = `[control-panel] 내부 통신 포트가 이 컴퓨터에 예약된 포트 대역과 겹쳤습니다 (Docker/WSL2 관련, 흔한 현상 - 옵션 문제 아님). 자동으로 다시 시도합니다... (${attempt + 1}/${MAX_STARTUP_RETRIES})
`;
      run.lines.push(msg);
      broadcast(run, "log", { text: msg });
      try { fs.rmSync(path.join(run.artifactDir, "logs"), { recursive: true, force: true }); } catch {} // 다음 시도의 종료 판정이 옛 로그에 속지 않게
      setTimeout(() => spawnAttempt(run, cmd, cmdArgs, cwd, attempt + 1), 500);
      return;
    }
    flushBuffers(run); // 종료 시점에 아직 안 보낸 마지막 조각이 남아있지 않게 한다
    // 사용자가 중단한 실행은 "stopped"로 구분한다(실패와 다름 - 지금까지의 결과를 저장한 정상 중단).
    run.status = run.stopRequestedAt ? "stopped" : (code === 0 ? "success" : "failed");
    run.exitCode = code;
    run.endedAt = Date.now();
    if (code !== 0 || run.stopRequestedAt) await synthesizeCsvIfMissing(run.artifactDir);
    run.errorSummary = readErrorSummary(run.artifactDir);
    // 로그 패턴 진단 + 요청별 실제 오류(HTTP 코드/서버 응답)에서 뽑은 진단을 합친다 - 인증 실패(401) 같은 가장
    // 흔한 실패는 로그 텍스트에 특징적인 문구가 없어서 로그 패턴만으로는 아무 안내가 안 나왔다.
    run.diagnosis = mergeDiagnoses(diagnoseRun(run), diagnoseFromErrorSummary(run.errorSummary));
    broadcast(run, "status", { status: run.status, exitCode: code, diagnosis: run.diagnosis, errorSummary: run.errorSummary, artifactDir: run.artifactDir, endedAt: run.endedAt });
    for (const res of run.clients) { try { res.end(); } catch {} }
    run.clients.clear();
  };

  if (usePty) {
    proc.onData((data) => handleChunk(data));
    proc.onExit(({ exitCode }) => handleExit(exitCode));
  } else {
    proc.stdout.on("data", (chunk) => handleChunk(chunk.toString("utf8")));
    proc.stderr.on("data", (chunk) => handleChunk(chunk.toString("utf8")));
    proc.on("close", handleExit);
    proc.on("error", (e) => {
      if (retried) return;
      run.lines.push(`[control-panel] process error: ${e.message}`);
      run.status = "error";
      run.endedAt = Date.now();
      run.diagnosis = diagnoseRun(run);
      run.errorSummary = readErrorSummary(run.artifactDir);
      broadcast(run, "status", { status: "error", diagnosis: run.diagnosis, errorSummary: run.errorSummary, artifactDir: run.artifactDir, endedAt: run.endedAt });
    });
  }
}

// ---- 분산 실행 (여러 부하발생기에 나눠서 동시 실행) ----
// cmd.exe(원격 윈도우 머신의 기본 SSH 쉘)로 넘길 명령 문자열 하나에 인자를 안전하게
// 합치기 위한 최소한의 따옴표 처리 - 영숫자/경로에 흔한 문자만 있으면 그대로 두고,
// 공백/특수문자가 섞이면 큰따옴표로 감싸고 내부 큰따옴표는 두 번 써서 이스케이프한다
// (cmd.exe의 온전한 인자 파싱 규칙은 매우 지저분하지만, aiperf 인자는 대부분 URL/숫자/
// 모델명처럼 단순해서 이 정도로 실용적으로 충분하다).
function quoteForRemoteShell(value) {
  const s = String(value);
  if (/^[A-Za-z0-9_./:\\@=,-]+$/.test(s)) return s;
  return '"' + s.replace(/"/g, '""') + '"';
}

// 로컬 실행(startRun/spawnAttempt)과 똑같은 run 레지스트리·SSE 스트리밍을 그대로 재사용한다 -
// spawnAttempt는 cmd/cmdArgs가 뭐든(로컬 python이든 ssh든) 그냥 spawn해서 stdout/stderr를
// run.lines에 모으고 broadcast할 뿐이라 원격 실행에도 수정 없이 그대로 쓸 수 있다. 다만
// PTY 대시보드(원격 텍스트 스트림에 무의미)와 MLflow 실시간 폴링(run.artifactDir가 이
// 컨트롤판넬 로컬 디스크 경로를 가정하는데, 원격 노드의 아티팩트는 그 노드의 디스크에만
// 있어서 로컬에서 못 읽음 - 4단계 결과 취합 때 scp로 회수한 뒤에나 접근 가능)은 이번
// 1차 구현 범위에서 뺐다 - 로그 스트리밍과 성공/실패 상태만 실시간으로 본다.
function startRemoteRun(node, args) {
  const runId = crypto.randomUUID();
  const remotePython = remoteRunner.remotePythonExe(node);
  const remoteCommand = [
    quoteForRemoteShell(remotePython), "-m", "aiperf", "profile",
    ...args.map(quoteForRemoteShell),
  ].join(" ");
  const cmd = "ssh";
  const cmdArgs = [...remoteRunner.sshArgsFor(node), remoteCommand];

  const run = {
    id: runId,
    lines: [],
    status: "running",
    clients: new Set(),
    displayCmd: `[${node.label || node.host}] ${[quoteForRemoteShell(remotePython), "-m", "aiperf", "profile", ...security.maskArgs(args).map(quoteForRemoteShell)].join(" ")}`,
    secretValues: security.collectSecretValues(args, null),
    config: null,
    startedAt: Date.now(),
    profilingStartedAt: null,
    endedAt: null,
    exitCode: null,
    diagnosis: [],
    usePty: false,
    ptyCols: 120,
    ptyRows: 40,
    termLines: [],
    termBuffer: "",
    logBuffer: "",
    flushTimer: null,
    mlflowTrackingUri: null,
    artifactDir: extractArgValue(args, "--output-artifact-dir"), // 원격 노드 기준 경로 - 로컬 fs로는 못 읽음(참고용으로만 보관)
    mlflowRunId: null,
    mlflowWatchTimer: null,
    gpuTelemetryWatchTimer: null,
    lastGpuGpus: null,
    isRemote: true,
    remoteNode: node, // 중단 시 원격에서 이 실행의 프로세스를 찾아 끄는 데 쓴다(stopRun)
    nodeId: node.id,
    nodeLabel: node.label || node.host,
  };
  runs.set(runId, run);
  spawnAttempt(run, cmd, cmdArgs, ROOT, 0);
  return run;
}

// ---- command syntax validation ----
// aiperf에는 --dry-run이 없다. 예전에는 실제 CLI를 띄우고 2.5초 안에 안 죽으면 "통과"로 보고 kill했는데,
// (1) 그 사이 실제 추론 요청이 나갈 수 있고 (2) 느린 PC에서 파싱이 2.5초를 넘기면 오류를 통과로 오판했다.
// 이제는 aiperf profile 명령의 설정 해석/검증(resolve_config + build_benchmark_plan)까지만 실행하고,
// 벤치마크 실행부(aiperf.cli_runner.run_benchmark)를 no-op으로 바꿔치기해서 요청을 절대 보내지 않는다.
// 통과 판정은 "no-op에 도달했다는 표식 출력 + 종료코드 0"일 때만이며, 타임아웃은 실패로 처리한다.
const VALIDATE_TIMEOUT_MS = 60000;
const VALIDATE_OK_MARKER = "__AIPERF_CP_VALIDATE_OK__";
const VALIDATE_PY = [
  "import sys",
  "try:",
  "    import aiperf.cli_runner as _r",
  "except Exception as e:",
  "    print('__AIPERF_CP_VALIDATE_UNSUPPORTED__ ' + repr(e)); sys.exit(3)",
  "def _noop(*a, **k):",
  "    print('" + "__AIPERF_CP_VALIDATE_OK__" + "', flush=True)",
  "_r.run_benchmark = _noop",
  "from aiperf.cli import app",
  "sys.argv = ['aiperf', 'profile'] + sys.argv[1:]",
  "app()",
].join("\n");


// primary CLI flag(--input-file) <-> pydantic 필드명(input_file) 매핑
const FLAG_BY_SNAKE_NAME = new Map();
for (const cat of schema) {
  for (const opt of cat.options) {
    FLAG_BY_SNAKE_NAME.set(opt.primary.replace(/^--/, "").replace(/-/g, "_"), opt.primary);
  }
}

function translatePydanticMessage(rawMessage) {
  // "For further information visit ..." 꼬리를 먼저 제거해야 [type=...] 꼬리표가 문자열 끝에 오게 되어 정확히 매칭된다.
  const withoutUrl = rawMessage.replace(/\s*For further information.*$/is, "").trim();
  // "[type=enum, input_value='x', input_type=str]" 꼬리표를 분리해서 타입별로 한글 메시지를 만든다.
  const tagMatch = withoutUrl.match(/\[type=([a-z_]+),\s*input_value=(.*?),\s*input_type=\w+\]\s*$/i);
  let body = tagMatch ? withoutUrl.slice(0, tagMatch.index).trim() : withoutUrl;
  body = body.replace(/^Value error,\s*/i, "").trim();
  const type = tagMatch ? tagMatch[1] : null;
  const inputValue = tagMatch ? tagMatch[2].replace(/^'|'$/g, "") : null;

  if (/is not a valid file or directory/i.test(body)) {
    return `지정한 경로를 찾을 수 없습니다${inputValue ? `: ${inputValue}` : ""}. 파일/폴더 경로가 정확한지, 이 파일을 실행하는 쪽(로컬 python 또는 도커 컨테이너)에서 실제로 접근 가능한 경로인지 확인하세요.`;
  }
  switch (type) {
    case "enum":
      return `'${inputValue}'은(는) 허용되지 않는 값입니다. 드롭다운에 나오는 값 중에서 선택하세요.`;
    case "int_parsing":
      return `'${inputValue}'은(는) 정수가 아닙니다. 숫자만 입력하세요.`;
    case "float_parsing":
      return `'${inputValue}'은(는) 숫자가 아닙니다.`;
    case "bool_parsing":
      return `'${inputValue}'은(는) true/false 값이 아닙니다.`;
    case "missing":
      return "필수 입력값입니다.";
    default:
      return body || rawMessage.trim();
  }
}

// Rich가 그리는 박스(╭─ Error ─╮ ... │ ... │ ... ╰─╯)를 걷어내고,
// "필드명 한 줄 + 그 아래 들여쓴 메시지" 구조를 다시 필드별로 묶어낸다.
function parsePydanticErrors(rawText) {
  const noAnsi = rawText.replace(/\x1b\[[0-9;]*m/g, "");
  const lines = noAnsi.split(/\r?\n/)
    .filter((l) => !/^[\s│╭╮╰╯─]*$/.test(l)) // 테두리만 있는 줄 제거
    .map((l) => l.replace(/^[│\s]*/, "").replace(/[│\s]*$/, "")); // 좌우 테두리 문자 제거

  if (!lines.some((l) => /validation error/i.test(l))) return null;

  const blocks = []; // { field, lines: [] }
  let current = null;
  for (const line of lines) {
    if (/validation error/i.test(line)) continue; // "N validation error(s) for CLIConfig" 헤더
    const isFieldNameLine = /^[a-zA-Z_][a-zA-Z0-9_.]{0,60}$/.test(line) && FLAG_BY_SNAKE_NAME.has(line.split(".")[0]);
    if (isFieldNameLine) {
      current = { field: line.split(".")[0], lines: [] };
      blocks.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }

  if (blocks.length === 0) return null;
  return blocks.map((b) => {
    const flag = FLAG_BY_SNAKE_NAME.get(b.field);
    const rawMessage = b.lines.join(" ").replace(/\s+/g, " ").trim();
    return { field: b.field, flag, rawMessage, message: translatePydanticMessage(rawMessage) };
  });
}

let validateCounter = 0;
function validateCommand(config, runner) {
  return new Promise((resolve) => {
    const isDocker = runner.mode === "docker";
    // 검증은 실제로 dataset/tokenizer 준비까지는 진행되므로, 사용자가 지정한 진짜
    // --output-artifact-dir을 그대로 쓰면 매 검증마다 결과 폴더에 흔적이 남는다.
    // 격리된 임시 경로로 덮어써서 실제 아티팩트 폴더를 건드리지 않는다.
    const validateSeq = `${process.pid}_${++validateCounter}`; // 동시에 여러 검증이 돌아도 서로의 임시 폴더를 지우지 않게
    const validateArtifactDir = isDocker ? `/tmp/aiperf-control-panel-validate-${validateSeq}` : path.join(os.tmpdir(), `aiperf-control-panel-validate-${validateSeq}`);
    // buildArgs가 (모델 이름에 콜론이 있을 때) --output-artifact-dir을 스스로 채워 넣을 수
    // 있으므로, config 자체에 덮어써서 넘겨야 한다 - buildArgs 호출 뒤에 원본 배열에
    // 같은 플래그를 또 append하면 aiperf CLI가 "specified multiple times" 오류를 낸다.
    const validateConfig = {
      ...config,
      "output-artifact-dir": validateArtifactDir,
      "profile-export-prefix": "validate_probe",
    };
    let args = buildArgs(schema, validateConfig);
    // 실제 실행과 똑같이 Think Time + 파일 데이터셋 변환을 거쳐야 검증 결과가 실제와 일치한다(안 그러면
    // 검증은 aiperf의 "synthetic datasets only" 오류로 실패하는데 실행은 성공하는 식으로 어긋남).
    // 도커 모드는 --input-file이 컨테이너 안 경로라 호스트에서 읽어 변환할 수 없어서 건너뛴다.
    if (!isDocker) {
      try {
        args = thinkTime.applyThinkTimeToFileDataset(args, { rootDir: ROOT, artifactDir: validateArtifactDir }).args;
        args = configRamp.applyRampToConfigYaml(args, { rootDir: ROOT, artifactDir: validateArtifactDir }).args;
      } catch (e) {
        if (e && e.isThinkTimeError) return resolve({ valid: false, earlyExit: true, message: e.message });
        throw e;
      }
    }
    const composeAbsPath = path.resolve(ROOT, runner.dockerComposeFile || DEFAULT_DOCKER_COMPOSE_FILE);
    const cmd = isDocker ? "docker" : (runner.pythonPath || "python");
    const cmdArgs = isDocker
      ? ["compose", "-f", composeAbsPath, "exec", "-T", runner.dockerService || "aiperf",
         (runner.pythonPath || "python"), "-c", VALIDATE_PY, ...args]
      : ["-c", VALIDATE_PY, ...args];

    let output = "";
    let settled = false;
    let proc;
    try {
      const env = { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
      if (config["_ssl_insecure"]) env.AIPERF_HTTP_SSL_VERIFY = "false"; // spawnAttempt와 동일 - 사내망 자체서명 인증서 대응
      proc = spawn(cmd, cmdArgs, { cwd: ROOT, shell: false, env });
    } catch (e) {
      return resolve({ valid: false, earlyExit: true, message: e.message });
    }

    const cleanupLocalTempDir = () => {
      if (isDocker) return; // 도커 쪽은 컨테이너 내부 /tmp라 호스트를 건드리지 않음
      fs.rm(validateArtifactDir, { recursive: true, force: true }, () => {});
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupLocalTempDir();
      resolve(result);
    };

    proc.stdout.on("data", (d) => (output += d));
    proc.stderr.on("data", (d) => (output += d));
    proc.on("close", (code) => {
      const reachedRun = output.includes(VALIDATE_OK_MARKER);
      if (code === 0 && reachedRun) {
        return finish({ valid: true, earlyExit: false, exitCode: 0, message: "문법 검증 통과 — 설정 해석까지만 확인했고 추론 요청은 보내지 않았습니다." });
      }
      const trimmed = output.split(VALIDATE_OK_MARKER).join("").trim().slice(-4000);
      if (/__AIPERF_CP_VALIDATE_UNSUPPORTED__/.test(trimmed)) {
        return finish({ valid: false, earlyExit: true, exitCode: code,
          message: "설치된 aiperf가 이 제어판의 검증 방식(aiperf 0.14의 cli_runner)을 지원하지 않습니다. 번들 aiperf 버전을 확인하세요.\n" + trimmed });
      }
      finish({
        valid: false,
        earlyExit: true,
        exitCode: code,
        message: trimmed || `종료 코드 ${code}`,
        fieldErrors: parsePydanticErrors(trimmed),
      });
    });
    proc.on("error", (e) => finish({ valid: false, earlyExit: true, message: e.message }));

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill(); } catch {}
      cleanupLocalTempDir();
      resolve({ valid: false, earlyExit: false, timedOut: true,
        message: `문법 검증이 ${Math.round(VALIDATE_TIMEOUT_MS / 1000)}초 안에 끝나지 않았습니다 - 통과로 보지 않습니다. (토크나이저/데이터셋 준비가 오래 걸리는 설정이면 1회 테스트로 확인하세요.)` });
    }, VALIDATE_TIMEOUT_MS);
  });
}

// ---- pre-test (single real request smoke test) ----
// "문법 검증"(validateCommand)은 요청을 보내기 전에 끊어버리므로 대상 서버/인증/모델이
// 실제로 동작하는지는 확인해주지 않는다. 본 테스트(수십~수백 초)를 돌리고 나서야 "전부
// 실패"를 발견하는 걸 막기 위해, 같은 설정으로 실제 요청을 최소한으로(동시성 1, 짧은
// duration) 보내보고 진짜 완료/오류 여부를 확인한다.
const SMOKETEST_MAX_DURATION_SEC = 60; // 사전테스트는 본 테스트 duration과 무관하게 최대 이 시간 안에 결론
const SMOKETEST_GRACE_MS = 60000; // aiperf 자체 기동(~10초)/종료·집계 오버헤드 여유

function runSmokeTestOnce(config, runner, logDirSetting, argsOverride) {
  return new Promise((resolve) => {
    const isDocker = runner.mode === "docker";
    // 사용자가 설정 탭에서 지정한 경로가 있으면 그걸 쓰고, 없으면 예전처럼 임시 폴더.
    // (도커 모드는 컨테이너 안의 경로라 호스트 쪽 커스텀 경로를 못 쓰므로 그대로 둔다.)
    const smokeArtifactDir = isDocker
      ? "/tmp/aiperf-control-panel-smoketest"
      : (logDirSetting ? path.resolve(ROOT, logDirSetting) : path.join(os.tmpdir(), "aiperf-control-panel-smoketest"));
    // "최종 명령어"를 직접 고친 경우(argsOverride)에도 1회 테스트는 여전히 "동시성 1 ·
    // 요청 1건 · 짧은 타임아웃 · 전용 임시 폴더"라는 안전장치가 필요하다(진짜 실행과는
    // 다른 명령어일 수밖에 없음 - 아래 강제 오버라이드 주석 참고). config 기반일 때와
    // 동일한 로직을 argv 배열 위에서 반복하되, extractArgValue로 필요한 값만 꺼내 쓴다.
    // 뒤에 덧붙이는 값이 argparse에서 항상 이기므로(마지막 값 우선) 원본 배열에서 기존
    // --concurrency 등을 찾아 지울 필요가 없다.
    const requestedDuration = Number(
      argsOverride ? extractArgValue(argsOverride, "--benchmark-duration") : config["benchmark-duration"]
    ) || 30;
    // 강제로 씌우는 안전장치용 duration - args 생성과 아래 타임아웃(setTimeout) 계산이
    // 항상 같은 값을 봐야 하므로 분기 밖에서 한 번만 계산한다(예전엔 smokeConfig 안에서만
    // 계산해서 argsOverride 분기에선 참조할 게 없어 ReferenceError가 났었다).
    const smokeDurationSec = Math.min(requestedDuration, SMOKETEST_MAX_DURATION_SEC);
    let args;
    if (argsOverride) {
      // 강제로 씌울 6개 플래그는 먼저 원본에서 지운 뒤에 붙인다 - stripArgFlags 설명 참고
      // (안 지우고 그냥 뒤에 덧붙였다가 aiperf가 "specified multiple times" 에러로 죽는 걸
      // 실제로 재현/확인했다).
      const base = stripArgFlags(argsOverride, [
        "--concurrency", "--concurrency-ramp-duration", "--request-count",
        "--benchmark-duration", "--output-artifact-dir", "--profile-export-prefix",
      ]);
      args = [
        ...base,
        "--concurrency", "1",
        "--concurrency-ramp-duration", "1",
        "--request-count", "1",
        "--benchmark-duration", String(smokeDurationSec),
        "--output-artifact-dir", smokeArtifactDir,
        "--profile-export-prefix", "smoketest_probe",
      ];
    } else {
      const smokeConfig = {
        ...config,
        concurrency: "1",
        "concurrency-ramp-duration": "1",
        // request-count가 없으면 "요청 1건"이 아니라 "동시성 1로 duration 끝까지 계속
        // 쏘기"가 되어버린다 - 대상 서버가 매 요청을 즉시(연결 거부 등으로) 실패시키면
        // 그 몇 초/몇십 초 사이에 수천 건이 나갈 수 있다(실제로 재현됨: duration 안에서
        // 7000건 이상 실패). request-count 1을 강제해서 이름 그대로 "1건만" 보내게 하고,
        // benchmark-duration은 그 1건이 응답 없이 멈춰버렸을 때의 안전장치 타임아웃으로만 쓴다.
        "request-count": "1",
        "benchmark-duration": String(smokeDurationSec),
        "output-artifact-dir": smokeArtifactDir,
        "profile-export-prefix": "smoketest_probe",
      };
      args = buildArgs(schema, smokeConfig);
    }
    const composeAbsPath = path.resolve(ROOT, runner.dockerComposeFile || DEFAULT_DOCKER_COMPOSE_FILE);
    const cmd = isDocker ? "docker" : (runner.pythonPath || "python");

    // 이전 실행 흔적이 남아 있으면 이번 실행 결과와 섞여 헷갈리니, 시작 전에만 지운다.
    // (전에는 끝날 때마다 지웠는데, 그러면 실패해도 로그 파일이 이미 사라진 뒤라 사용자가
    // "로그 파일을 못 찾겠다"고 할 수밖에 없었다 - 이제 마지막 1회분은 항상 남겨둔다.)
    if (!isDocker) {
      try { fs.rmSync(smokeArtifactDir, { recursive: true, force: true }); } catch {}
    }

    // 본 실행과 똑같이 Think Time + 파일 데이터셋 변환을 거친다(안 그러면 사전테스트만 aiperf의
    // "synthetic datasets only" 오류로 실패한다). 위 rmSync 뒤에 해야 방금 만든 파생 파일이 안 지워진다.
    // 도커 모드는 컨테이너 안 경로라 호스트에서 변환할 수 없어 건너뛴다.
    let launchArgs = args;
    if (!isDocker) {
      try {
        launchArgs = thinkTime.applyThinkTimeToFileDataset(args, { rootDir: ROOT, artifactDir: smokeArtifactDir }).args;
      } catch (e) {
        if (e && e.isThinkTimeError) return resolve({ success: false, message: e.message, logDir: smokeArtifactDir });
        throw e;
      }
    }
    const cmdArgs = isDocker
      ? ["compose", "-f", composeAbsPath, "exec", "-T", runner.dockerService || "aiperf",
         (runner.pythonPath || "python"), "-m", "aiperf", "profile", ...launchArgs]
      : ["-m", "aiperf", "profile", ...launchArgs];

    let output = "";
    let settled = false;
    let proc;
    try {
      const env = { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
      if (config["_ssl_insecure"]) env.AIPERF_HTTP_SSL_VERIFY = "false"; // spawnAttempt와 동일 - 사내망 자체서명 인증서 대응
      proc = spawn(cmd, cmdArgs, { cwd: ROOT, shell: false, env });
    } catch (e) {
      return resolve({ success: false, message: e.message, logDir: isDocker ? null : smokeArtifactDir });
    }

    let portConflict = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      result.logDir = isDocker ? null : smokeArtifactDir;
      result.portConflict = portConflict;
      resolve(result);
    };

    proc.stdout.on("data", (d) => (output += d));
    proc.stderr.on("data", (d) => (output += d));
    proc.on("close", (code) => {
      const trimmed = stripAnsi(output);
      // "Processed N valid requests and M errors" 요약 줄은 aiperf 로거가 찍는데, stdout이
      // 파이프(TTY 아님)로 캡처되는 상황에선 이 줄이 콘솔에는 안 나오고 로그 파일에만
      // 남는다(대시보드용 최종 표는 콘솔에도 나오지만 이 줄은 그렇지 않음) - 로컬 모드에선
      // 로그 파일을 직접 읽어서 확인하고, 못 읽으면(도커 등) 캡처된 stdout으로 대체 시도.
      let logSource = trimmed;
      if (!isDocker) {
        try {
          logSource = fs.readFileSync(path.join(smokeArtifactDir, "logs", "aiperf.log"), "utf8") + "\n" + trimmed;
        } catch { /* 로그 파일이 없으면 stdout만으로 판단 */ }
      }
      portConflict = ZMQ_PORT_CONFLICT_PATTERN.test(logSource);
      const processedMatch = logSource.match(/Processed (\d+) valid requests? and (\d+) errors?/i);
      const fieldErrors = parsePydanticErrors(trimmed.slice(-4000));
      // 본 실행(diagnoseRun)과 같은 패턴 사전으로, 실패 원인을 "어떤 옵션을 봐야 하는지"까지
      // 짚어준다 - raw 로그만 던지면 사용자가 뭘 고쳐야 할지 알 방법이 없다는 피드백으로 추가.
      // 요청이 실패했다면 aiperf가 요청별 기록에 남긴 "서버가 실제로 돌려준 오류"(HTTP 코드+응답 본문 등)를
      // 읽어서 같이 돌려준다 - 로그 끝부분("All 1 inference request(s) failed")만으로는 401인지 404인지
      // 응답 필드 불일치인지 알 수 없었다. 도커 모드는 아티팩트가 컨테이너 안이라 호스트에서 못 읽는다.
      const requestErrors = isDocker ? [] : readErrorSummary(smokeArtifactDir);
      const diagnosis = mergeDiagnoses(diagnoseText(logSource), diagnoseFromErrorSummary(requestErrors));
      if (processedMatch) {
        const completed = Number(processedMatch[1]);
        const errors = Number(processedMatch[2]);
        const success = completed >= 1 && errors === 0;
        finish({
          success,
          completed,
          errors,
          // 오류가 1건 이상이면 "서버가 응답하지 않음/느림"이 아니다 - 요청은 실제로 나가서 끝났고 실패했을 뿐이라
          // (예전엔 이 경우도 "대상 서버가 응답하지 않거나 매우 느릴 수 있습니다"라고 안내해서, 서버가 401/404로
          // 분명히 응답한 경우에도 사용자가 "응답을 못 받았다"고 오해하게 만들었다). 진짜 미응답은 오류도 0건.
          message: success
            ? `실제 요청 ${completed}건이 오류 없이 정상 완료됐습니다. 본 테스트를 시작해도 좋습니다.`
            : completed === 0 && errors > 0
              ? `요청 ${errors}건이 모두 오류로 끝났습니다. 아래 "서버가 돌려준 실제 오류"에서 원인(인증 실패·주소 오류·응답 형식 불일치·연결 거부 등)을 확인하세요.`
              : completed === 0
                ? "제한 시간 안에 완료된 요청이 없습니다. 대상 서버가 응답하지 않거나 매우 느릴 수 있습니다."
                : `${completed}건 완료, ${errors}건 오류가 발생했습니다. 아래 진단을 확인하세요.`,
          diagnosis,
          requestErrors,
          logTail: trimmed.trim().slice(-4000),
        });
      } else if (fieldErrors) {
        finish({ success: false, message: "설정 오류로 사전테스트를 시작하지 못했습니다.", fieldErrors, diagnosis, logTail: trimmed.trim().slice(-4000) });
      } else {
        finish({ success: false, exitCode: code, message: `사전테스트 프로세스가 예기치 않게 종료됐습니다 (종료 코드 ${code}).`, diagnosis, logTail: trimmed.trim().slice(-4000) });
      }
    });
    proc.on("error", (e) => finish({ success: false, message: e.message }));

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // 대상 서버가 완전히 멈춰있으면 aiperf 워커(멀티프로세싱 자식)가 요청에 블록된 채
      // 남을 수 있다 - proc.kill()만으로는 자식까지 안 죽을 수 있어 taskkill /T로 트리 전체를 정리.
      if (process.platform === "win32" && proc.pid) {
        execFile("taskkill", ["/PID", String(proc.pid), "/T", "/F"], () => {});
      } else {
        try { proc.kill(); } catch {}
      }
      resolve({ success: false, message: "사전테스트가 제한 시간을 초과해 강제 종료됐습니다. 대상 서버가 응답하지 않는 것 같습니다.", logDir: isDocker ? null : smokeArtifactDir });
    }, smokeDurationSec * 1000 + SMOKETEST_GRACE_MS);
  });
}

// aiperf 내부 통신 포트가 Windows 예약 대역(Docker/WSL2)과 겹치면 요청을 보내기도 전에 죽는다 -
// 본 실행(spawnAttempt)은 이걸 자동 재시도하는데 1회 테스트만 그대로 실패로 보여서, 옵션/서버 문제가
// 아닌데도 "테스트 실패"처럼 보이고 다시 누를 때마다 결과가 달라졌다. 같은 정책으로 재시도한다.
async function runSmokeTest(config, runner, logDirSetting, argsOverride) {
  let result;
  for (let attempt = 0; attempt < MAX_STARTUP_RETRIES; attempt++) {
    result = await runSmokeTestOnce(config, runner, logDirSetting, argsOverride);
    const neverSentRequest = result.completed === undefined && result.errors === undefined;
    if (!(neverSentRequest && result.portConflict)) break;
  }
  delete result.portConflict;
  return result;
}

// ---- python auto-detect ----
function probeVersion(exePath) {
  return new Promise((resolve) => {
    let out = "";
    let proc;
    try {
      proc = spawn(exePath, ["--version"], { shell: false });
    } catch {
      return resolve(null);
    }
    proc.stdout.on("data", (d) => (out += d));
    proc.stderr.on("data", (d) => (out += d)); // 일부 파이썬은 버전을 stderr로 출력
    proc.on("close", (code) => resolve(code === 0 ? out.trim() : null));
    proc.on("error", () => resolve(null));
    setTimeout(() => { try { proc.kill(); } catch {} resolve(null); }, 4000);
  });
}

function runProbeCapture(cmd, args) {
  return new Promise((resolve) => {
    let out = "";
    let proc;
    try {
      // PYTHONUTF8/PYTHONIOENCODING 없이 그냥 spawn하면, 이 폴더 경로처럼 한글이 섞인
      // 문자열을 Python이 print()할 때 Windows 콘솔 코드페이지(cp949 등)로 인코딩해서
      // 내보낸다. Node는 stdout을 항상 UTF-8로 디코드하므로 그대로 두면 경로가 깨져 보인다
      // (실제 실행 경로인 spawnAttempt에는 이미 적용돼 있던 걸 여기 진단용 프로브들엔 빠뜨렸었음).
      proc = spawn(cmd, args, { shell: false, env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" } });
    } catch {
      return resolve("");
    }
    proc.stdout.on("data", (d) => (out += d));
    proc.on("close", () => resolve(out));
    proc.on("error", () => resolve(""));
    setTimeout(() => { try { proc.kill(); } catch {} resolve(out); }, 5000);
  });
}

// 오프라인 실행이 기본 목표이므로, "이 control-panel 폴더 기준으로 옆에 번들된 런타임이 있는가"를
// 시스템 전체 Python 탐색보다 먼저, 별도로 확인한다. start.ps1/start.sh도 정확히 이 경로
// (번들 루트 바로 아래 runtime/)를 사용하므로 두 곳의 기준이 항상 일치한다.
function getBundledPythonPath() {
  return process.platform === "win32"
    ? path.resolve(ROOT, "..", "runtime", "python.exe")
    : path.resolve(ROOT, "..", "runtime", "bin", "python3");
}

async function checkBundledPython() {
  const bundledPath = getBundledPythonPath();
  if (!fs.existsSync(bundledPath)) {
    return { exists: false, path: bundledPath };
  }
  const version = await probeVersion(bundledPath);
  const pkgs = await probePackages(bundledPath);
  return { exists: true, path: bundledPath, version: version || null, ...pkgs };
}

// 실제 실행에 쓸 인터프리터를 여기서 확정한다. 오프라인 번들이 기본 목표이므로, local 모드에서는
// 설정에 뭐가 저장돼 있든 번들 내장 python이 있으면 그걸 무조건 우선 사용한다 - 경로를 직접
// 지정/선택할 필요가 없어야 한다는 요구사항. 번들이 없을 때만(개발 환경 등) 저장된 값/기본값으로 대체한다.
// docker 모드는 컨테이너 안에 항상 python이 있으므로 호스트용 pythonPath와는 완전히 무관하게 고정값을
// 쓴다 - 예전엔 local용으로 저장된 pythonPath(예: 호스트의 C:\Python314\python.exe)를 docker exec에도
// 그대로 재사용해서 "executable file not found in $PATH"로 실패하는 버그가 있었다.
function resolveRunner(settings) {
  const runner = settings.runner || {};
  if (runner.mode === "docker") {
    return { ...runner, pythonPath: "python" };
  }
  const bundled = getBundledPythonPath();
  const pythonPath = fs.existsSync(bundled) ? bundled : (runner.pythonPath || "python");
  return { ...runner, pythonPath };
}

async function detectPythonCandidates() {
  const candidates = new Set();

  if (process.platform === "win32") {
    // py launcher: "py -0p" prints each installed version with its full path
    const pyList = await runProbeCapture("py", ["-0p"]);
    for (const line of pyList.split(/\r?\n/)) {
      const m = line.match(/(\S:\\[^\s].*python\.exe)/i);
      if (m) candidates.add(m[1]);
    }
    const whereOut = await runProbeCapture("where", ["python"]);
    for (const line of whereOut.split(/\r?\n/)) {
      const p = line.trim();
      if (p && p.toLowerCase().endsWith(".exe")) candidates.add(p);
    }
    // 흔한 설치 경로들 직접 스캔
    const bases = [
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Python"),
      "C:\\Python312", "C:\\Python311", "C:\\Python310", "C:\\Python39",
      "C:\\Program Files\\Python312", "C:\\Program Files\\Python311",
    ].filter(Boolean);
    for (const base of bases) {
      try {
        if (!fs.existsSync(base)) continue;
        const stat = fs.statSync(base);
        if (stat.isDirectory() && path.basename(base).match(/^Python\d+$/i)) {
          const exe = path.join(base, "python.exe");
          if (fs.existsSync(exe)) candidates.add(exe);
        } else if (stat.isDirectory()) {
          for (const entry of fs.readdirSync(base)) {
            const exe = path.join(base, entry, "python.exe");
            if (fs.existsSync(exe)) candidates.add(exe);
          }
        }
      } catch {}
    }
  } else {
    const whichOut = await runProbeCapture("sh", ["-c", "which -a python3 python 2>/dev/null"]);
    for (const line of whichOut.split(/\r?\n/)) {
      const p = line.trim();
      if (p) candidates.add(p);
    }
    const pyenvDir = path.join(process.env.HOME || "", ".pyenv", "versions");
    try {
      if (fs.existsSync(pyenvDir)) {
        for (const v of fs.readdirSync(pyenvDir)) {
          const exe = path.join(pyenvDir, v, "bin", "python");
          if (fs.existsSync(exe)) candidates.add(exe);
        }
      }
    } catch {}
  }

  const results = [];
  for (const c of candidates) {
    const version = await probeVersion(c);
    if (!version) continue;
    const pkgCheck = await probePackages(c);
    results.push({ path: c, version, ...pkgCheck });
  }
  // aiperf가 이미 설치된 인터프리터를 목록 맨 위로 - "자동 감지=바로 쓸 수 있는 것"이 되도록
  results.sort((a, b) => (b.hasAiperf ? 1 : 0) - (a.hasAiperf ? 1 : 0));
  return results;
}

// find_spec은 실제로 import하지 않고 설치 여부만 빠르게 확인한다 (무거운 패키지 로딩 없이).
function probePackages(exePath) {
  const snippet =
    "import importlib.util as u\n" +
    "print('AIPERF_OK' if u.find_spec('aiperf') else 'AIPERF_NO')\n" +
    "print('MLFLOW_OK' if u.find_spec('mlflow') else 'MLFLOW_NO')\n";
  return new Promise((resolve) => {
    let out = "";
    let proc;
    try {
      proc = spawn(exePath, ["-c", snippet], { shell: false });
    } catch {
      return resolve({ hasAiperf: false, hasMlflow: false });
    }
    proc.stdout.on("data", (d) => (out += d));
    proc.on("close", () => resolve({ hasAiperf: out.includes("AIPERF_OK"), hasMlflow: out.includes("MLFLOW_OK") }));
    proc.on("error", () => resolve({ hasAiperf: false, hasMlflow: false }));
    setTimeout(() => { try { proc.kill(); } catch {} resolve({ hasAiperf: false, hasMlflow: false }); }, 4000);
  });
}

// ---- filesystem browser (for picking python path / files locally) ----
function listDir(dirPath) {
  if (!dirPath) {
    if (process.platform === "win32") {
      const drives = [];
      for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
        const drive = `${letter}:\\`;
        if (fs.existsSync(drive)) drives.push({ name: drive, path: drive, isDirectory: true });
      }
      return { current: "", parent: null, entries: drives };
    }
    dirPath = "/";
  }
  // 찾아보기를 다시 열면 이전에 고른 값(예: python.exe 파일 경로, --input-file로 고른 파일)이
  // 그대로 넘어오는데, 그건 폴더가 아니라 파일이라서 readdirSync가 ENOTDIR로 죽는다.
  // 파일이면 그 파일이 들어있는 폴더를 대신 연다.
  try {
    if (fs.statSync(dirPath).isFile()) dirPath = path.dirname(dirPath);
  } catch {
    // 경로가 아예 없으면 원래 값 그대로 두고 아래 readdirSync에서 자연스럽게 에러가 나게 둔다.
  }
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    .map((e) => ({
      name: e.name,
      path: path.join(dirPath, e.name),
      isDirectory: e.isDirectory(),
    }))
    .sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
  const parent = path.dirname(dirPath);
  return { current: dirPath, parent: parent === dirPath ? null : parent, entries };
}

// 제어판/번들 버전. 버전의 유일한 기준은 VERSION 파일 하나다 - 저장소에서는 루트(control-panel/../VERSION),
// 오프라인 번들에서는 번들 루트(dist/control-panel/../VERSION, build-windows.ps1이 복사)라 같은 상대 경로로
// 둘 다 찾힌다. 번들이면 BUNDLE_INFO.txt(빌드 때 기록한 aiperf/mlflow/Python/Node 버전)도 같이 돌려준다.
function readAppVersion() {
  const read = (name) => {
    try { return fs.readFileSync(path.join(ROOT, "..", name), "utf8").replace(/^﻿/, "").trim(); } catch { return null; }
  };
  const info = {};
  for (const line of (read("BUNDLE_INFO.txt") || "").split(/\r?\n/)) {
    const m = /^([\w.-]+)\s*=\s*(.*)$/.exec(line.trim());
    if (m) info[m[1]] = m[2];
  }
  return { version: read("VERSION") || "dev", bundle: Object.keys(info).length ? info : null };
}

// 실행에 쓰일 Python에 설치된 aiperf 버전. 일부 우회 처리(config-ramp.js 등)는 특정 버전
// 이전의 aiperf 버그를 피하려는 것이라, 버그가 고쳐진 버전에서는 건너뛰어야 한다.
// `python -m aiperf --version`은 aiperf 전체를 import해서 수 초가 걸리므로, 설치 메타데이터만
// 읽는다(수백 ms). 실행 경로(pythonPath)별로 캐시한다 - 같은 경로의 aiperf를 업그레이드하면
// 제어판을 재시작해야 반영된다.
const aiperfVersionCache = new Map();
function detectAiperfVersion(pythonPath) {
  if (!pythonPath) return null;
  if (aiperfVersionCache.has(pythonPath)) return aiperfVersionCache.get(pythonPath);
  let version = null;
  try {
    const r = spawnSync(pythonPath, ["-c", "import importlib.metadata as m; print(m.version('aiperf'))"], {
      shell: false,
      timeout: 10000,
      encoding: "utf8",
      env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
    });
    const m = r.status === 0 && /^(\d+)\.(\d+)/.exec(String(r.stdout || "").trim());
    if (m) version = { major: Number(m[1]), minor: Number(m[2]), text: String(r.stdout).trim() };
  } catch { /* 못 읽으면 null - 호출자는 "구버전일 수 있음"으로 보고 안전한 쪽을 택한다 */ }
  aiperfVersionCache.set(pythonPath, version);
  return version;
}
function aiperfAtLeast(version, major, minor) {
  return !!version && (version.major > major || (version.major === major && version.minor >= minor));
}

// ---- env check ----
function runProbe(cmd, args) {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let proc;
    try {
      proc = spawn(cmd, args, { shell: false, env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" } });
    } catch (e) {
      return resolve({ ok: false, message: e.message });
    }
    proc.stdout.on("data", (d) => (out += d));
    proc.stderr.on("data", (d) => (err += d));
    proc.on("close", (code) => resolve({ ok: code === 0, message: (out + err).trim().slice(0, 500) }));
    proc.on("error", (e) => resolve({ ok: false, message: e.message }));
    setTimeout(() => { try { proc.kill(); } catch {} resolve({ ok: false, message: "timeout" }); }, 15000);
  });
}

function httpProbe(url) {
  return new Promise((resolve) => {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 4000);
    fetch(url, { signal: controller.signal })
      .then((r) => resolve({ ok: r.ok || r.status < 500, message: r.status < 500 ? `연결됨 (HTTP ${r.status})` : `HTTP ${r.status}` }))
      .catch((e) => resolve({ ok: false, message: e.message }))
      .finally(() => clearTimeout(t));
  });
}

// 패키지를 실제로 import하지 않고 어느 경로에서 로드될지만 빠르게 확인한다 (find_spec).
function findModuleOrigin(pythonPath, moduleName) {
  const snippet =
    "import importlib.util as u\n" +
    `spec = u.find_spec(${JSON.stringify(moduleName)})\n` +
    'print(spec.origin if spec and spec.origin else "")\n';
  return runProbeCapture(pythonPath, ["-c", snippet]).then((out) => {
    const line = out.trim();
    return line ? path.dirname(line) : null;
  });
}

async function envCheck(settings) {
  const results = {};
  const runner = resolveRunner(settings);
  const isDocker = runner.mode === "docker";

  if (isDocker) {
    results.docker = await runProbe("docker", ["--version"]);
    results.docker.path = runner.dockerComposeFile || "docker-compose.yml";
    results.aiperf = await runProbe("docker", [
      "compose", "-f", runner.dockerComposeFile || "docker-compose.yml",
      "exec", "-T", runner.dockerService || "aiperf",
      runner.pythonPath, "-m", "aiperf", "--version",
    ]);
    results.aiperf.path = `${runner.dockerService || "aiperf"} 컨테이너 (${runner.pythonPath})`;
  } else {
    results.python = await runProbe(runner.pythonPath, ["--version"]);
    results.python.path = runner.pythonPath;
    results.aiperf = await runProbe(runner.pythonPath, ["-m", "aiperf", "--version"]);
    results.aiperf.path = await findModuleOrigin(runner.pythonPath, "aiperf");
  }

  results.mlflow = await httpProbe(`${settings.mlflowUrl.replace(/\/$/, "")}/api/2.0/mlflow/experiments/search`);
  results.mlflow.path = settings.mlflowUrl;

  try {
    fs.mkdirSync(path.resolve(ROOT, settings.artifactRoot), { recursive: true });
    results.artifactDir = { ok: true, message: "쓰기 가능", path: path.resolve(ROOT, settings.artifactRoot) };
  } catch (e) {
    results.artifactDir = { ok: false, message: e.message };
  }

  return results;
}

// ---- results parsing ----
// RFC4180 한 줄 분리: "a,b" 같이 따옴표로 감싼 값 안의 쉼표는 구분자가 아니다.
function splitCsvLine(line) {
  const out = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else q = false;
      } else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

function parseSummaryCsv(csvText) {
  // aiperf's *_aiperf.csv has two tables separated by a blank line:
  // per-metric stats, then a flat "Metric,Value" summary table.
  const blocks = csvText.trim().split(/\r?\n\r?\n/);
  const parseTable = (block) => {
    const lines = block.trim().split(/\r?\n/);
    if (lines.length < 2) return { header: [], rows: [] };
    const header = splitCsvLine(lines[0]);
    const rows = lines.slice(1).map(splitCsvLine);
    return { header, rows };
  };
  return {
    metrics: blocks[0] ? parseTable(blocks[0]) : null,
    summary: blocks[1] ? parseTable(blocks[1]) : null,
  };
}

function findArtifactRuns(artifactRoot) {
  const abs = path.resolve(ROOT, artifactRoot);
  if (!fs.existsSync(abs)) return [];
  const walk = (dir, depth) => {
    let found = [];
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return found; }

    // 한계점 탐색(--search-recipe concurrency-ramp) 같은 멀티런/스윕은 이 폴더 아래에
    // concurrency_N(변형별)/aggregate/sweep_aggregate 하위 폴더를 여러 개 만들고, 그
    // 전부가 각자 CSV를 갖고 있다 - 그래서 그냥 재귀하면 스윕 하나가 "실행" 여러 개로
    // 쪼개져 보인다(실제 재현: 2단계 스윕 하나가 5개 항목으로 뜸 - 20단계면 40개 이상).
    // 홈 화면 "최근 실행" 표와 "오늘 배포로 느려졌나?" 재실행 카드 둘 다 이 함수 결과를
    // "하나 = 실행 하나"로 가정하고 쓰므로 영향이 크다. sweep_aggregate 폴더가 있으면
    // "여기가 스윕 최상위"라는 뜻이니, 스윕 요약 CSV 하나만 이 폴더의 대표 결과로 쓰고
    // 하위(concurrency_N 등)로는 더 내려가지 않는다.
    // max-concurrency-under-sla 같은 적응형 탐색(--search-recipe, 반복형)은 sweep_aggregate가
    // 아니라 최상위에 search_history.json을 남기고, 각 반복은 search_iter_NNNN/profile_runs/
    // run_0001/ 아래에 자기 CSV를 갖는다 - 위와 똑같은 이유로 그냥 재귀하면 반복마다(최대
    // --search-max-iterations, 기본 30) 별도 "실행"으로 쪼개져 보인다. 게다가 최상위
    // aggregate/profile_export_aiperf_aggregate.csv는 서로 다른 동시성 값들을 "반복 시행"인
    // 것처럼 신뢰구간 통계를 내버려(실제로 그런 CSV가 생기는 것까지 실행해서 확인함) 통계적으로
    // 의미가 없다 - 그래서 이 폴더를 발견하면 결과 CSV로 쓰지 않고 dir만 표시용으로 남긴다.
    const searchHistoryEntry = entries.find((e) => e.isFile() && e.name === "search_history.json");
    if (searchHistoryEntry) {
      const rel = path.relative(abs, dir);
      let mtime;
      try { mtime = fs.statSync(path.join(dir, "search_history.json")).mtimeMs; } catch { mtime = Date.now(); }
      found.push({
        dir: rel || ".", label: rel || ".",
        csvFile: null, mtime, isSweep: true, isAdaptiveSearch: true,
      });
      return found;
    }

    const sweepAggEntry = entries.find((e) => e.isDirectory() && e.name === "sweep_aggregate");
    if (sweepAggEntry) {
      const sweepDir = path.join(dir, "sweep_aggregate");
      let sweepEntries = [];
      try { sweepEntries = fs.readdirSync(sweepDir, { withFileTypes: true }); } catch {}
      const sweepCsv = sweepEntries.find((e) => e.isFile() && e.name.endsWith(".csv"));
      const rel = path.relative(abs, dir);
      let mtime;
      try { mtime = fs.statSync(sweepCsv ? path.join(sweepDir, sweepCsv.name) : dir).mtimeMs; } catch { mtime = Date.now(); }
      found.push({
        dir: rel || ".", label: rel || ".",
        csvFile: sweepCsv ? `sweep_aggregate/${sweepCsv.name}` : null,
        mtime, isSweep: true,
      });
      return found;
    }

    // 분산 실행(여러 부하발생기)의 부모 폴더는 자기 밑에 node_local/node_<id> 하위 폴더를
    // 두고 각각이 그 노드 자신의 진짜 CSV를 갖고 있다 - 위 스윕/적응형 탐색과 똑같은 이유로
    // 그냥 재귀하면 노드 수만큼 "실행"이 따로 잡혀 보인다(distributed-run/:id/finalize가
    // 이 폴더에 합성해 넣은 profile_export_aiperf.csv 하나만 대표 결과로 쓰고 내려가지 않는다).
    const distributedMetaEntry = entries.find((e) => e.isFile() && e.name === "distributed_run_meta.json");
    if (distributedMetaEntry) {
      const rel = path.relative(abs, dir);
      const mergedCsv = entries.find((e) => e.isFile() && e.name.endsWith(".csv") && !e.name.includes("timeslices"));
      let mtime;
      try { mtime = fs.statSync(path.join(dir, distributedMetaEntry.name)).mtimeMs; } catch { mtime = Date.now(); }
      found.push({
        dir: rel || ".", label: rel || ".",
        csvFile: mergedCsv ? mergedCsv.name : null,
        mtime, isDistributed: true,
      });
      return found;
    }

    const csv = entries.find((e) => e.isFile() && e.name.endsWith(".csv") && !e.name.includes("timeslices"));
    if (csv) {
      const rel = path.relative(abs, dir);
      // --profile-export-file로 이름을 직접 지정하면 하위 폴더 없이 아티팩트 루트에 바로
      // CSV가 생기는 경우가 있다 (예: Loadtest.csv). 이때 rel이 빈 문자열이 되는데, 그대로
      // "."을 이름으로 보여주면 사용자가 뭘 보고 있는지 알 수 없으니 CSV 파일명으로 대신한다.
      const label = rel || csv.name.replace(/\.csv$/i, "");
      found.push({ dir: rel || ".", label, csvFile: csv.name, mtime: fs.statSync(path.join(dir, csv.name)).mtimeMs });
    }
    if (depth < 4) {
      for (const e of entries) {
        if (e.isDirectory()) found = found.concat(walk(path.join(dir, e.name), depth + 1));
      }
    }
    return found;
  };
  return walk(abs, 0).sort((a, b) => b.mtime - a.mtime);
}

// 홈 화면 최근 실행 요약에 MLflow 지표(TTFT p95/토큰 처리량/완료 건수/성공 여부)를
// 덧붙인다 - mlflow_export.json에 적힌 run_id로 MLflow REST를 한 번 조회한다. 이 실행이
// MLflow 없이 돌았거나(예전 버전 등) MLflow 서버가 지금 꺼져 있으면 조용히 null로 채우고
// 실패하지 않는다 - 홈 화면이 그거 하나 때문에 통째로 안 뜨면 안 되므로.
async function enrichRunSummary(r, artifactRoot) {
  const abs = path.resolve(ROOT, artifactRoot, r.dir);
  const base = {
    dir: r.dir, label: r.label, mtime: r.mtime,
    model: null, url: null, status: null,
    ttftP95Ms: null, tokensPerSec: null, completedRequests: null, requestLatencyP95Ms: null,
    verdict: "unknown",
    isSweep: !!r.isSweep, // findArtifactRuns가 스윕 최상위로 판단한 항목 - 프론트가 TTFT/토큰초
    // 없이 "—"만 보이는 이유를 "스윕이라 단일 지표로 안 나옴"이라고 설명할 수 있게 표시만 해준다.
    isAdaptiveSearch: !!r.isAdaptiveSearch, // search_history.json 기반 적응형 탐색 - /api/search-result로 결과를 따로 봐야 한다.
  };
  // 스윕(멀티런) 최상위 폴더는 자기 것 mlflow_export.json이 없다(각 변형 하위 폴더에만
  // 따로 있음 - findArtifactRuns 주석 참고) - 그래도 run_config.json(startRun이 실행
  // 시작 시점에 남겨둔 스냅샷)에서 모델/URL 정도는 항상 뽑아낼 수 있어서, MLflow 조회가
  // 실패하거나 아예 없어도 최소한 "뭘 테스트했는지"는 홈 화면에 보이게 한다.
  try {
    const snapshotPath = path.join(abs, RUN_CONFIG_SNAPSHOT_FILE);
    if (fs.existsSync(snapshotPath)) {
      const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
      const cfg = snapshot.config || {};
      base.model = cfg["model-names"] || null;
      base.url = cfg["url"] || null;
    }
  } catch { /* 스냅샷이 없거나 손상됐어도 아래에서 MLflow 값으로 덮어쓸 기회가 있다 */ }
  try {
    const exportPath = path.join(abs, MLFLOW_META_FILE);
    if (!fs.existsSync(exportPath)) return base;
    const meta = JSON.parse(fs.readFileSync(exportPath, "utf8"));
    if (!meta.run_id || !meta.tracking_uri) return base;
    const data = await mlflowGetJson(meta.tracking_uri, `/api/2.0/mlflow/runs/get?run_id=${meta.run_id}`);
    if (!data || !data.run) return base;
    const metrics = {};
    for (const m of data.run.data.metrics || []) metrics[m.key] = m.value;
    const params = {};
    for (const p of data.run.data.params || []) params[p.key] = p.value;
    const status = data.run.info.status; // FINISHED | FAILED | RUNNING | ...
    base.model = params["endpoint.models"] || base.model;
    base.url = params["endpoint.urls"] || base.url;
    base.status = status;
    base.ttftP95Ms = typeof metrics["time_to_first_token.p95"] === "number" ? metrics["time_to_first_token.p95"] : null;
    base.tokensPerSec = typeof metrics["output_token_throughput"] === "number" ? metrics["output_token_throughput"] : null;
    base.completedRequests = typeof metrics["aiperf.completed_requests"] === "number" ? metrics["aiperf.completed_requests"] : null;
    // "사용자 몇 명까지" 계단식 램프의 "응답시간 기준 자동 중단" 조건이 쓰는 값 - TTFT가
    // 아니라 요청 전체(종단 간) 지연이다(aiperf 메트릭 태그 request_latency, MLflow 키
    // 네이밍은 exporters/mlflow_data_exporter.py의 "{tag}.{stat}" 규칙 확인).
    base.requestLatencyP95Ms = typeof metrics["request_latency.p95"] === "number" ? metrics["request_latency.p95"] : null;
    base.verdict = status === "FINISHED" ? "ok" : status === "FAILED" ? "error" : "unknown";
  } catch { /* 아래 base 그대로 반환 */ }
  return base;
}

// findArtifactRuns와 같은 방식(깊이 제한)으로 폴더 전체 용량을 더한다.
function dirSizeBytes(dir, maxDepth) {
  let total = 0;
  const walk = (d, depth) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < maxDepth) walk(full, depth + 1); }
      else { try { total += fs.statSync(full).size; } catch {} }
    }
  };
  walk(dir, 0);
  return total;
}

// statfsSync는 실제로 존재하는 경로가 있어야 한다 - 아직 한 번도 실행 안 한 새 설치라면
// results 폴더 자체가 없을 수 있으니, 존재하는 조상 폴더까지 거슬러 올라간다.
function nearestExistingDir(dir) {
  let d = dir;
  while (d && !fs.existsSync(d)) {
    const parent = path.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  return d;
}

// 홈 화면 "저장 공간" 카드 - 결과 폴더가 실제로 쓰고 있는 용량 + 그 드라이브의 남은 공간.
function getStorageSummary(artifactRoot) {
  const abs = path.resolve(ROOT, artifactRoot);
  const result = { path: abs, usedBytes: 0, freeBytes: null, totalBytes: null };
  try {
    result.usedBytes = fs.existsSync(abs) ? dirSizeBytes(abs, 6) : 0;
  } catch {}
  try {
    const stat = fs.statfsSync(nearestExistingDir(abs));
    result.freeBytes = stat.bavail * stat.bsize;
    result.totalBytes = stat.blocks * stat.bsize;
  } catch { /* Node가 너무 오래됐거나(statfsSync 없음) 등 - free/total은 null로 둔다 */ }
  return result;
}

// ---- tiny http framework ----
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

// 본문이 상한을 넘으면 413으로 끊는다 - 상한 없이 문자열에 계속 이어붙이면 큰 요청 하나로 서버 메모리가 바닥난다.
function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      const err = new Error(`요청 본문이 너무 큽니다(최대 ${Math.round(maxBytes / 1024 / 1024)}MB).`);
      err.statusCode = 413;
      req.resume();
      return reject(err);
    }
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on("data", (c) => {
      if (aborted) return;
      size += c.length;
      if (size > maxBytes) {
        aborted = true;
        const err = new Error(`요청 본문이 너무 큽니다(최대 ${Math.round(maxBytes / 1024 / 1024)}MB).`);
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (aborted) return;
      const data = Buffer.concat(chunks).toString("utf8");
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { e.statusCode = 400; reject(e); }
    });
    req.on("error", reject);
  });
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json" };

function serveStatic(req, res, urlPath) {
  const rel = urlPath === "/" ? "/index.html" : urlPath;
  // startsWith(PUBLIC_DIR)는 "public2" 같은 형제 폴더를 통과시킨다 - 실제 경로 기준으로 판정한다.
  const filePath = security.resolveInside(PUBLIC_DIR, "." + rel, { allowRoot: false });
  if (!filePath) return sendJson(res, 403, { error: "forbidden" });
  fs.readFile(filePath, (err, buf) => {
    if (err) return sendJson(res, 404, { error: "not found" });
    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-cache, must-revalidate" });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, "http://localhost"); } catch { return sendJson(res, 400, { error: "bad url" }); }
  const p = url.pathname;

  // 접근 제어 - 루프백 사용자는 그대로, 원격은 토큰·역할 검사(security.js).
  const who = accessControl.classify(req, url);
  const denied = accessControl.authorize(req, url, who);
  if (denied) return sendJson(res, denied.status, { error: denied.error });
  // 원격 사용자가 ?access_token=... 링크로 처음 들어오면 HttpOnly 쿠키로 바꿔 주고 주소창에서 토큰을 지운다
  // (EventSource/일반 fetch는 헤더를 못 붙여도 쿠키는 자동으로 실린다).
  if (who.viaQuery && req.method === "GET") {
    url.searchParams.delete("access_token");
    res.writeHead(302, {
      "Set-Cookie": `${accessControl.AUTH_COOKIE}=${encodeURIComponent(who.token)}; HttpOnly; SameSite=Strict; Path=/`,
      Location: url.pathname + (url.search || ""),
    });
    return res.end();
  }
  req.accessRole = who;

  try {
    if (req.method === "GET" && p === "/api/schema") {
      return sendJson(res, 200, schema);
    }

    // "고급 구성" 화면 - 사용자가 상단 명령어 미리보기를 직접 고치면, 그 텍스트를 다시
    // config 객체로 되돌려서 카드들이 그 값에 맞게 다시 그려지게 한다(요청 반영: "실행명령을
    // 직접 수정하면 해당 카드가 활성화 및 동기화"). tokenizeCurl/configFromArgs 둘 다
    // 이미 있던 걸 그대로 재사용 - commandOverride 실행 경로(위 config = configFromArgs(...))와
    // 완전히 같은 파싱이라 "화면에 보이는 카드 상태"와 "실제로 실행될 내용"이 항상 일치한다.
    if (req.method === "POST" && p === "/api/parse-command") {
      const body = await readJsonBody(req);
      const args = parseArgsFromCommandText(String(body.commandText || ""));
      if (!args) return sendJson(res, 400, { error: `명령어에서 "profile" 이후 부분을 찾지 못했습니다 - "aiperf profile --..." 형태를 유지해주세요.` });
      try {
        return sendJson(res, 200, { config: configFromArgs(schema, args) });
      } catch (e) {
        return sendJson(res, 400, { error: `명령어를 해석하지 못했습니다: ${e.message}` });
      }
    }

    if (req.method === "GET" && p === "/api/i18n") {
      return sendJson(res, 200, i18nKo);
    }

    if (req.method === "GET" && p === "/api/settings") {
      return sendJson(res, 200, publicSettings(loadSettings()));
    }

    if (req.method === "POST" && p === "/api/settings") {
      const body = await readJsonBody(req);
      const current = loadSettings();
      // 설정 화면이 다루는 필드만 받는다 - a2aAgents/remoteNodes 등은 각자의 API로만 바꾼다
      // (여기로 통째로 덮어쓰면 마스킹된 API 키가 실제 값을 덮어쓰거나 등록 목록이 사라질 수 있다).
      const allowed = {};
      for (const key of SETTINGS_WRITABLE_KEYS) if (body[key] !== undefined) allowed[key] = body[key];
      const merged = { ...current, ...allowed, runner: { ...current.runner, ...(body.runner || {}) } };
      saveSettings(merged);
      return sendJson(res, 200, publicSettings(merged));
    }

    // ── 부하발생기 관리 (원격 윈도우 머신 등록/헬스체크/오프라인 번들 배포) ────────────
    // ── 스케줄 (저장된 프리셋을 정해진 시간에 자동 실행) ──────────────────────────
    // 프리셋 자체는 브라우저 localStorage에만 있어서(loadPresets, app.js) 서버가 그 목록을
    // 알 방법이 없다 - 그래서 스케줄을 만드는 시점에 그 프리셋의 config를 그대로 복사해서
    // 스케줄 레코드에 통째로 넣어둔다(이름으로 나중에 다시 찾지 않는다). 그러면 나중에
    // 사용자가 그 프리셋을 지우거나 바꿔도 이미 만든 스케줄은 그대로 동작한다.
    if (req.method === "GET" && p === "/api/schedules") {
      // lastRunRunning/overdueWaiting 둘 다 디스크에 저장하지 않는 실시간 계산 값이다.
      // overdueWaiting: 목표 시각(nextRunAt)은 이미 지났는데 다른 실행이 진행 중이라
      // startScheduleChecker가 겹치지 않게 일부러 건너뛰고 있는 상태 - 이걸 안 알려주면
      // 화면엔 그냥 지나간 "다음 실행 [과거 시각]"만 계속 떠서 "시간이 됐는데도 실행이
      // 안 된다"는 오해를 산다(사용자 보고로 확인) - 실제로는 대기 중일 뿐 정상 동작이다.
      const now = Date.now();
      const anyRunning = [...runs.values()].some((r) => r.status === "running");
      const artifactRootAbs = resolveArtifactRoot(loadSettings());
      const schedules = loadSchedules().map((s) => {
        const running = !!(s.lastRunId && runs.get(s.lastRunId)?.status === "running");
        // 실행이 끝난(더 이상 안 도는) 스케줄만 결과 CSV를 찾아본다 - "실행 완료 · 결과
        // 보기" 버튼이 진짜 열어볼 결과가 있을 때만 활성화되게 하기 위함(findArtifactRuns가
        // 결과를 인식하는 기준과 동일하게 .csv 존재 여부로 판단).
        let lastRunCsvFile = null;
        if (!running && s.lastRunId && s.lastRunDir) {
          try {
            const absDir = security.resolveInside(artifactRootAbs, String(s.lastRunDir), { allowRoot: false });
            if (!absDir) throw new Error("outside");
            const entries = fs.readdirSync(absDir, { withFileTypes: true });
            const csv = entries.find((e) => e.isFile() && e.name.toLowerCase().endsWith(".csv") && !e.name.includes("timeslices"));
            if (csv) lastRunCsvFile = csv.name;
          } catch { /* 폴더가 없거나 아직 안 생겼으면 그냥 결과 없음으로 둔다 */ }
        }
        return {
          ...s,
          lastRunRunning: running,
          lastRunCsvFile,
          overdueWaiting: !!(s.enabled && s.nextRunAt != null && now >= s.nextRunAt && anyRunning),
        };
      });
      return sendJson(res, 200, { schedules });
    }
    if (req.method === "POST" && p === "/api/schedules") {
      const body = await readJsonBody(req);
      const { label, config, type } = body;
      if (!config || typeof config !== "object") return sendJson(res, 400, { error: "config가 필요합니다" });
      if (!["once", "daily", "interval"].includes(type)) return sendJson(res, 400, { error: "type은 once/daily/interval 중 하나여야 합니다" });
      const sched = {
        id: crypto.randomUUID(),
        label: label || "",
        config,
        type,
        runAtMs: type === "once" ? Number(body.runAtMs) || null : null,
        timeOfDay: type === "daily" ? String(body.timeOfDay || "09:00") : null,
        intervalMinutes: type === "interval" ? Math.max(1, Number(body.intervalMinutes) || 60) : null,
        enabled: true,
        createdAt: Date.now(),
        lastRunAt: null,
        lastRunStatus: null,
        nextRunAt: null,
      };
      sched.nextRunAt = computeScheduleNextRunAt(sched, Date.now());
      const schedules = loadSchedules();
      schedules.push(sched);
      saveSchedules(schedules);
      return sendJson(res, 200, sched);
    }
    // 수정 - id/createdAt은 그대로 두고 나머지 필드는 새 값으로 덮어쓴다. 시간 관련 값이
    // 바뀌었을 수 있으니 nextRunAt은 항상 다시 계산한다.
    // enabled는 항상 true로 되살린다 - "한 번만" 스케줄은 실행되고 나면 자동으로
    // enabled=false가 되는데(그래야 같은 실행이 반복되지 않는다), 그 뒤 수기로 시간을
    // 미래로 고쳐서 다시 예약하려 해도 enabled가 false로 남아있으면 nextRunAt이 계속
    // null로 계산돼서 "시간을 바꿨는데도 비활성화 상태 그대로"인 버그가 있었다. 끄고
    // 싶으면 목록의 별도 "비활성화" 버튼을 쓰면 되므로, 수정 폼으로 저장하는 행위 자체는
    // 항상 "이 설정대로 다시 예약해달라"는 의도로 본다.
    // lastRunAt/lastRunStatus/lastRunId도 같이 지운다 - 안 지우면 "한 번만" 스케줄을 실행
    // 직후에 다시 미래 시각으로 고쳐 저장했을 때, 화면에 "다음 실행 [새 미래 시각]"과
    // "마지막 실행 [방금 전, 바뀌기 전 시각]"이 나란히 떠서 마치 "설정 시간도 안 됐는데
    // 실행됐다"처럼 보이는 문제가 실제로 있었다(사용자 보고로 확인) - 수정 저장은 이
    // 스케줄을 "새로 예약"하는 행위로 보고 실행 이력도 같이 새로 시작한다. 지난 실행
    // 자체의 결과는 "테스트 수행 결과" 화면에 그대로 남아있으니 데이터가 사라지진 않는다.
    if (req.method === "PUT" && /^\/api\/schedules\/[\w-]+$/.test(p)) {
      const id = p.split("/")[3];
      const schedules = loadSchedules();
      const sched = schedules.find((s) => s.id === id);
      if (!sched) return sendJson(res, 404, { error: "unknown schedule" });
      const body = await readJsonBody(req);
      const { label, config, type } = body;
      if (!config || typeof config !== "object") return sendJson(res, 400, { error: "config가 필요합니다" });
      if (!["once", "daily", "interval"].includes(type)) return sendJson(res, 400, { error: "type은 once/daily/interval 중 하나여야 합니다" });
      sched.label = label || "";
      sched.config = config;
      sched.type = type;
      sched.runAtMs = type === "once" ? Number(body.runAtMs) || null : null;
      sched.timeOfDay = type === "daily" ? String(body.timeOfDay || "09:00") : null;
      sched.intervalMinutes = type === "interval" ? Math.max(1, Number(body.intervalMinutes) || 60) : null;
      sched.enabled = true;
      sched.lastRunAt = null;
      sched.lastRunStatus = null;
      sched.lastRunId = null;
      sched.lastRunDir = null;
      sched.nextRunAt = computeScheduleNextRunAt(sched, Date.now());
      saveSchedules(schedules);
      return sendJson(res, 200, sched);
    }
    if (req.method === "POST" && /^\/api\/schedules\/[\w-]+\/toggle$/.test(p)) {
      const id = p.split("/")[3];
      const schedules = loadSchedules();
      const sched = schedules.find((s) => s.id === id);
      if (!sched) return sendJson(res, 404, { error: "unknown schedule" });
      sched.enabled = !sched.enabled;
      sched.nextRunAt = sched.enabled ? computeScheduleNextRunAt(sched, Date.now()) : null;
      saveSchedules(schedules);
      return sendJson(res, 200, sched);
    }
    if (req.method === "DELETE" && /^\/api\/schedules\/[\w-]+$/.test(p)) {
      const id = p.split("/")[3];
      const schedules = loadSchedules();
      const before = schedules.length;
      const sched = schedules.find((s) => s.id === id);
      // 스케줄이 지금 막 실행시켜서 도는 중인 실행이 있으면 같이 멈춘다 - 안 그러면
      // "스케줄은 지웠는데 그게 만든 실행은 계속 돈다"는(사용자가 명확히 버그로 지적한)
      // 유령 실행이 생긴다. 스케줄 레코드와 실행(run) 자체는 원래 독립적인 객체라
      // (스케줄은 트리거일 뿐, 실행의 소유자가 아님) 삭제만으로는 실행이 안 끊기던 게
      // 기존 동작이었는데, 사용자 기대와 어긋나서 명시적으로 같이 끊어준다.
      if (sched && sched.lastRunId) {
        const run = runs.get(sched.lastRunId);
        if (run && run.status === "running") stopRun(run);
      }
      const filtered = schedules.filter((s) => s.id !== id);
      saveSchedules(filtered);
      return sendJson(res, 200, { ok: true, removed: before - filtered.length });
    }

    if (req.method === "GET" && p === "/api/remote-nodes") {
      return sendJson(res, 200, loadSettings().remoteNodes || []);
    }

    if (req.method === "POST" && p === "/api/remote-nodes") {
      const body = await readJsonBody(req);
      const { label, host, port, sshUser, sshKeyPath, remoteDir } = body;
      if (!host || !sshUser || !sshKeyPath || !remoteDir) {
        return sendJson(res, 400, { error: "host/sshUser/sshKeyPath/remoteDir는 필수입니다" });
      }
      const settings = loadSettings();
      const node = {
        id: crypto.randomUUID(),
        label: label || host,
        host, port: Number(port) || 22, sshUser, sshKeyPath, remoteDir,
        status: "unknown", detail: "", lastCheckedAt: null,
      };
      settings.remoteNodes = [...(settings.remoteNodes || []), node];
      saveSettings(settings);
      return sendJson(res, 200, node);
    }

    if (req.method === "DELETE" && /^\/api\/remote-nodes\/[\w-]+$/.test(p)) {
      const nodeId = p.split("/")[3];
      const settings = loadSettings();
      const before = (settings.remoteNodes || []).length;
      settings.remoteNodes = (settings.remoteNodes || []).filter((n) => n.id !== nodeId);
      saveSettings(settings);
      return sendJson(res, 200, { ok: true, removed: before - settings.remoteNodes.length });
    }

    if (req.method === "POST" && /^\/api\/remote-nodes\/[\w-]+\/check$/.test(p)) {
      const nodeId = p.split("/")[3];
      const settings = loadSettings();
      const node = (settings.remoteNodes || []).find((n) => n.id === nodeId);
      if (!node) return sendJson(res, 404, { error: "unknown node" });
      const result = await remoteRunner.checkNodeHealth(node);
      node.status = result.status;
      node.detail = result.detail;
      node.lastCheckedAt = new Date().toISOString();
      saveSettings(settings);
      return sendJson(res, 200, node);
    }

    // 배포는 776MB/25,473개 파일짜리 런타임을 tar로 스트리밍하므로(수십 초~수 분) POST로 바로
    // 끝내지 않고, /api/run과 같은 2단계 패턴(POST로 시작 → GET .../stream으로 SSE 구독)을 쓴다.
    if (req.method === "POST" && /^\/api\/remote-nodes\/[\w-]+\/deploy$/.test(p)) {
      const nodeId = p.split("/")[3];
      const settings = loadSettings();
      const node = (settings.remoteNodes || []).find((n) => n.id === nodeId);
      if (!node) return sendJson(res, 404, { error: "unknown node" });
      const deployId = crypto.randomUUID();
      const job = { id: deployId, nodeId, lines: [], status: "running", clients: new Set() };
      remoteDeployJobs.set(deployId, job);
      const localRuntimeDir = path.join(ROOT, "..", "runtime");
      remoteRunner.deployBundle(node, localRuntimeDir, (line) => {
        job.lines.push(line + "\n");
        broadcastDeploy(job, "log", { text: line + "\n" });
      }).then(async (result) => {
        job.status = result.ok ? "success" : "failed";
        if (!result.ok) job.lines.push(`\n오류: ${result.error}\n`);
        broadcastDeploy(job, "status", { status: job.status, error: result.ok ? null : result.error });
        if (result.ok) {
          const health = await remoteRunner.checkNodeHealth(node);
          const freshSettings = loadSettings();
          const freshNode = (freshSettings.remoteNodes || []).find((n) => n.id === nodeId);
          if (freshNode) {
            freshNode.status = health.status;
            freshNode.detail = health.detail;
            freshNode.lastCheckedAt = new Date().toISOString();
            saveSettings(freshSettings);
          }
        }
        for (const c of job.clients) { try { c.end(); } catch {} }
      });
      return sendJson(res, 200, { deployId });
    }

    if (req.method === "GET" && /^\/api\/remote-deploy\/[\w-]+\/stream$/.test(p)) {
      const deployId = p.split("/")[3];
      const job = remoteDeployJobs.get(deployId);
      if (!job) return sendJson(res, 404, { error: "unknown deploy job" });
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write(`event: init\ndata: ${JSON.stringify({ status: job.status, backlog: job.lines.join("") })}\n\n`);
      job.clients.add(res);
      req.on("close", () => job.clients.delete(res));
      if (job.status !== "running") res.end();
      return;
    }

    // ── A2A(Agent-to-Agent) 에이전트 등록/테스트/프록시 ──────────────────────────
    // a2a-proxy.js 위쪽 큰 주석에 배경 설명 - SendMessage+GetTask 폴링을 aiperf 대신
    // 여기서 처리해서, aiperf에게는 평범한 "요청 1개 -> 응답 1개" 엔드포인트로 보이게 한다.
    if (req.method === "GET" && p === "/api/a2a-agents") {
      return sendJson(res, 200, (loadSettings().a2aAgents || []).map(publicA2aAgent));
    }

    if (req.method === "POST" && p === "/api/a2a-agents") {
      const body = await readJsonBody(req);
      const { url } = body;
      if (!url) return sendJson(res, 400, { error: "url은 필수입니다" });
      // label은 이제 위저드 "A2A 에이전트" 탭에서 완전히 인라인으로(별도 등록 화면 없이)
      // 만들어지므로 필수 입력으로 요구하지 않는다 - 안 채웠으면 URL 호스트명을 자동으로 써서
      // /api/a2a-proxy 응답의 model 필드/로그가 그래도 알아볼 수 있는 값을 갖게 한다.
      let autoLabel = url;
      try { autoLabel = new URL(url).host || url; } catch { /* URL 파싱 실패해도 원본 문자열을 그대로 라벨로 씀 */ }
      const label = body.label || autoLabel;
      const settings = loadSettings();
      // 기본값은 실제 LoadRunner로 검증된 사내 A2A 에이전트 스크립트 그대로 - a2a-proxy.js
      // sendMessageAndPoll의 기본값 주석 참고 (method가 "SendMessage"인 점, task id/상태/
      // 답변 경로에 "task" 중첩이 SendMessage 응답과 GetTask 폴링 응답에서 다른 점 등).
      // requestScript(선택) - 사용자가 SendMessage 바디를 직접 만드는 JS 함수를 써두면
      // (LoadRunner의 커스텀 액션처럼) 고정된 {message:{...}} 모양 대신 그 결과를 그대로
      // 쓴다(a2a-proxy.js sendMessageAndPoll 참고) - 필드 추가/파일 첨부는 이걸로 처리한다.
      // 저장 시점에 미리 컴파일해봐서 문법 오류를 바로 알려준다(실제 부하테스트 도중에야
      // "요청 스크립트 문법 오류"를 발견하는 걸 막기 위함 - validateCommand와 같은 목적).
      const requestScript = typeof body.requestScript === "string" ? body.requestScript : "";
      if (requestScript.trim()) {
        try { a2aProxy.compileRequestScript(requestScript); }
        catch (e) { return sendJson(res, 400, { error: e.message }); }
      }
      const agent = {
        id: crypto.randomUUID(),
        label,
        url,
        apiKey: body.apiKey || "",
        agentCardUrl: body.agentCardUrl || "",
        method: body.method || "SendMessage",
        getTaskMethod: body.getTaskMethod || "GetTask",
        taskIdPath: body.taskIdPath || "result.task.id",
        statusPath: body.statusPath || "result.status.state",
        doneStatusValues: Array.isArray(body.doneStatusValues) ? body.doneStatusValues : ["TASK_STATE_COMPLETED"],
        failedStatusValues: Array.isArray(body.failedStatusValues) ? body.failedStatusValues : ["TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"],
        answerPath: body.answerPath || "result.status.message.parts[0].text",
        messageRole: body.messageRole || "user",
        pollIntervalMs: Number(body.pollIntervalMs) || 1000,
        timeoutMs: Number(body.timeoutMs) || 60000,
        // 전송 실패(네트워크 오류/타임아웃/비정상 응답)시 재시도 설정 - "아직 작업 중"이라
        // 다시 확인하는 폴링(pollIntervalMs)과는 별개(사용자 요청으로 추가).
        retryIntervalMs: Number(body.retryIntervalMs) || 2000,
        maxRetries: Number.isFinite(Number(body.maxRetries)) ? Number(body.maxRetries) : 2,
        requestScript,
      };
      settings.a2aAgents = [...(settings.a2aAgents || []), agent];
      saveSettings(settings);
      return sendJson(res, 200, publicA2aAgent(agent));
    }

    if (req.method === "PUT" && /^\/api\/a2a-agents\/[\w-]+$/.test(p)) {
      const agentId = p.split("/")[3];
      const body = await readJsonBody(req);
      const settings = loadSettings();
      const agent = (settings.a2aAgents || []).find((a) => a.id === agentId);
      if (!agent) return sendJson(res, 404, { error: "unknown agent" });
      // 위 POST와 동일하게 저장 전에 미리 컴파일해서 문법 오류를 바로 돌려준다.
      if (typeof body.requestScript === "string" && body.requestScript.trim()) {
        try { a2aProxy.compileRequestScript(body.requestScript); }
        catch (e) { return sendJson(res, 400, { error: e.message }); }
      }
      const fields = ["label", "url", "agentCardUrl", "method", "getTaskMethod", "taskIdPath",
        "statusPath", "doneStatusValues", "failedStatusValues", "answerPath", "messageRole",
        "pollIntervalMs", "timeoutMs", "retryIntervalMs", "maxRetries", "requestScript"];
      for (const f of fields) if (body[f] !== undefined) agent[f] = body[f];
      // 화면에는 가린 값(********)만 내려가므로, 그 값이 그대로 돌아오면 저장된 키를 유지한다.
      if (typeof body.apiKey === "string" && body.apiKey !== security.SECRET_MASK) agent.apiKey = body.apiKey;
      saveSettings(settings);
      return sendJson(res, 200, publicA2aAgent(agent));
    }

    if (req.method === "DELETE" && /^\/api\/a2a-agents\/[\w-]+$/.test(p)) {
      const agentId = p.split("/")[3];
      const settings = loadSettings();
      const before = (settings.a2aAgents || []).length;
      settings.a2aAgents = (settings.a2aAgents || []).filter((a) => a.id !== agentId);
      saveSettings(settings);
      return sendJson(res, 200, { ok: true, removed: before - settings.a2aAgents.length });
    }

    // "테스트 메시지 보내기" - 위저드 "A2A 에이전트" 탭에 완전히 인라인으로 흡수되면서(별도
    // 등록 화면 없음), 아직 "이 설정 사용하기"를 눌러 저장하기도 전인 입력 중인 값 그대로
    // 바로 왕복 테스트를 해볼 수 있어야 한다 - 그래서 agent id로 찾는 대신 폼 값(agent
    // 객체) 자체를 요청 바디로 받는다. 로직은 예전 /api/a2a-agents/:id/test와 완전히
    // 동일(실제로 SendMessage+GetTask 폴링 한 번을 그대로 실행) - 레코딩 기능의 "분석"
    // 버튼과 같은 목적이다.
    if (req.method === "POST" && p === "/api/a2a-test") {
      const body = await readJsonBody(req);
      const agent = body.agent && typeof body.agent === "object" ? { ...body.agent } : {};
      if (!agent.url) return sendJson(res, 400, { error: "agent.url이 필요합니다" });
      // 저장된 에이전트를 고쳐 보는 중이면 API 키 입력란에는 가린 값만 있다 - 저장된 실제 키로 바꿔 쓴다.
      if (agent.apiKey === security.SECRET_MASK) {
        const saved = (loadSettings().a2aAgents || []).find((a) => a.id === body.agentId);
        agent.apiKey = saved ? saved.apiKey : "";
      }
      // requestScript가 ctx.requestBody를 참조하는 경우(예: aiperf의 --extra-inputs로
      // 덧붙는 필드를 읽어서 첨부파일 경로를 고르는 스크립트), 실제 부하테스트 전에 그
      // 경로까지 여기서 미리 확인할 수 있게 테스트 화면에서 임의의 JSON 본문을 같이
      // 보낼 수 있게 한다 - 없으면 null(스크립트 쪽에서 없을 때를 알아서 처리해야 함).
      if (body.requestBody !== undefined && body.requestBody !== null && typeof body.requestBody !== "object") {
        return sendJson(res, 400, { error: "requestBody는 JSON 객체여야 합니다." });
      }
      const steps = [];
      try {
        const result = await a2aProxy.sendMessageAndPoll(agent, body.text || "테스트 메시지입니다.", {
          onStep: (step) => steps.push(maskA2aStep(step, [agent.apiKey])),
          requestBody: body.requestBody || null,
          attachmentDir: resolveA2aAttachmentDir(),
        });
        return sendJson(res, 200, { ok: true, steps, taskId: result.taskId, pollCount: result.pollCount, answer: result.answer });
      } catch (e) {
        return sendJson(res, 200, { ok: false, steps, error: e.message });
      }
    }

    // "에이전트 카드 확인" - 위와 같은 이유로 저장 전 초안 상태에서도 바로 확인할 수 있게
    // agentCardUrl/apiKey를 요청 바디로 직접 받는다(agent id 조회 없음). SendMessage가 순수
    // HTML 404(nginx 등)로 실패하면 요청이 그 A2A 애플리케이션까지 가지도 못하고 라우팅
    // 단계에서 막혔다는 뜻이라, JSON-RPC 필드 경로를 아무리 손봐도 소용없고 입력한 URL
    // 자체가 틀렸을 가능성이 크다(실제 사용자 사례로 확인) - A2A 에이전트 카드는 보통
    // 실제로 호출해야 할 정확한 주소를 스스로 선언하고 있으므로, 그 원문을 그대로 가져와
    // 보여준다(브라우저에서 직접 열면 CORS/사내망 인증서 문제로 막힐 수 있는 걸 서버가
    // 대신 가져와 우회 - 프록시 라우트들과 동일한 이유).
    if (req.method === "POST" && p === "/api/a2a-card") {
      const body = await readJsonBody(req);
      const agentCardUrl = body.agentCardUrl;
      if (!agentCardUrl) return sendJson(res, 400, { error: "agentCardUrl이 없습니다." });
      if (body.apiKey === security.SECRET_MASK) {
        const saved = (loadSettings().a2aAgents || []).find((x) => x.id === body.agentId);
        body.apiKey = saved ? saved.apiKey : "";
      }
      try {
        const cardRes = await fetch(agentCardUrl, {
          headers: body.apiKey ? { "X-API-Key": body.apiKey } : {},
          signal: AbortSignal.timeout(15000),
        });
        const rawText = await cardRes.text();
        let json = null;
        try { json = JSON.parse(rawText); } catch { /* 아래 rawText로 대체 표시 */ }
        return sendJson(res, 200, { ok: cardRes.ok, status: cardRes.status, json, rawText: rawText.slice(0, 4000) });
      } catch (e) {
        const isTimeout = e.name === "TimeoutError" || e.name === "AbortError";
        return sendJson(res, 200, { ok: false, status: 0, error: isTimeout ? "요청 시간 초과 (15000ms)" : (e.message || String(e)) });
      }
    }

    // aiperf가 실제로 호출하는 주소. --custom-endpoint로 이 경로를 가리키게 하면 aiperf
    // 입장에서는 평범한 OpenAI 호환 chat 엔드포인트로만 보인다 - 실제 SendMessage+GetTask
    // 폴링은 전부 여기서 대신 처리한다. 요청은 aiperf의 기본 --endpoint-type chat이 그대로
    // 보내는 표준 모양(`{"messages":[...], ...}`)을 받고, 응답도 aiperf의 openai_chat.py
    // (ChatEndpoint.parse_response/extract_chat_response_data)가 그대로 알아보는 표준
    // chat.completion 모양으로 돌려준다 - 이렇게 하면 사용자가 body 템플릿/response_field를
    // 따로 설정할 필요가 전혀 없이, "이 에이전트로 마법사 열기" 버튼 하나로 바로 동작한다.
    if (req.method === "POST" && /^\/api\/a2a-proxy\/[\w-]+$/.test(p)) {
      const agentId = p.split("/")[3];
      const body = await readJsonBody(req);
      const settings = loadSettings();
      const agent = (settings.a2aAgents || []).find((a) => a.id === agentId);
      if (!agent) return sendJson(res, 404, { error: `등록되지 않은 A2A 에이전트: ${agentId}` });
      const lastMessage = Array.isArray(body.messages) && body.messages.length ? body.messages[body.messages.length - 1] : null;
      const text = body.text || (lastMessage && lastMessage.content) || body.prompt || "";
      try {
        // body(aiperf가 이 프록시로 보낸 요청 전체 - --extra-inputs로 덧붙은 필드 등 포함)를
        // requestScript가 ctx.requestBody로 읽을 수 있게 그대로 넘긴다. requestScript가
        // 없는 기존 에이전트는 이 값을 아무도 안 읽으므로 동작에 영향이 없다.
        const result = await a2aProxy.sendMessageAndPoll(agent, text, { requestBody: body, attachmentDir: resolveA2aAttachmentDir() });
        return sendJson(res, 200, {
          id: `a2a-${result.taskId}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: agent.label,
          choices: [{ index: 0, message: { role: "assistant", content: result.answer }, finish_reason: "stop" }],
        });
      } catch (e) {
        // 상위(실제 A2A 서버)가 준 상태코드가 있으면(예: 503) 그대로 돌려준다 - 그래야
        // aiperf가 기록하는 에러 카드의 제목(HTTP 코드)과 그 안의 메시지 내용("HTTP 503")이
        // 서로 일치한다. 없으면(네트워크 오류/타임아웃처럼 상위가 아예 응답을 안 준 경우)
        // 502(Bad Gateway)로 - 이 프록시 자신이 상위로부터 유효한 응답을 못 받았다는 뜻.
        //
        // 메시지는 e.upstreamBody(있으면)를 쓴다 - "SendMessage 실패"/"GetTask 실패" 같은
        // 단계별 접두어가 없는, 상위 서버가 실제로 돌려준 응답 본문 그대로다. aiperf의
        // error_summary는 정확히 같은 응답 본문끼리만 하나로 묶어서 세는데, 접두어가 붙은
        // e.message를 그대로 쓰면 같은 503이라도 SendMessage 단계에서 났는지 GetTask
        // 단계에서 났는지에 따라 글자가 달라져서 서로 다른 카드로 쪼개져 보였다 - 사용자가
        // "같은 503인데 왜 따로 나오냐"고 직접 지적해서 확인/수정.
        return sendJson(res, e.upstreamStatus || 502, { error: e.upstreamBody || e.message });
      }
    }

    if (req.method === "POST" && p === "/api/validate") {
      const body = await readJsonBody(req);
      const config = body.config || {};
      // --output-artifact-dir는 검증 중엔 임시 경로로 덮어써서 돌기 때문에(validateCommand 참고)
      // 실제 값의 Windows 경로 위반은 여기서 따로 잡아줘야 검증 통과 후 실행이 뒤늦게 깨지지 않는다.
      const pathViolation = findWindowsPathViolation(config);
      if (pathViolation) {
        return sendJson(res, 200, { valid: false, earlyExit: true, message: pathViolation });
      }
      const settings = loadSettings();
      const result = await validateCommand(config, resolveRunner(settings));
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && p === "/api/probe-models") {
      const body = await readJsonBody(req);
      const baseUrl = (body.url || "").replace(/\/+$/, "");
      if (!baseUrl) return sendJson(res, 200, { ok: false, unreachable: true, error: "URL을 입력하세요" });
      // Merge caller-supplied headers (auth, custom) into every probe request
      const extraHeaders = (body.headers && typeof body.headers === "object") ? body.headers : {};
      const probePaths = [
        { path: "/v1/models", type: "openai" },
        { path: "/api/tags",  type: "ollama" },
        { path: "/models",    type: "generic" },
      ];
      // fetch가 예외 없이 끝났다는 것 자체가 서버가 실제로 응답했다는 뜻이다(상태코드/본문
      // 모양과 무관 - 401/404여도 reached). "서버 자체에 연결이 안 됨"과 "연결은 됐는데
      // 표준 모델 목록 API가 없거나(A2A 에이전트, 순수 커스텀 API 등) 인증이 안 맞음"을
      // 구분해야 한다 - 예전엔 둘 다 똑같이 "응답 없음"으로 보여서, 실제로는 멀쩡히 동작하는
      // 엔드포인트(예: 홈 화면 저장된 엔드포인트는 API 키를 아예 저장/전송하지 않으므로 인증이
      // 필요한 서버는 항상 이 경로를 탐 - "테스트 메시지 보내기"/실제 실행에선 잘 되는데 홈
      // 화면만 "응답 없음"이라고 잘못 알려주는 문의로 확인됨) 사용자가 "분명 잘 연결되는데 왜
      // 응답 없음이라고 나오냐"고 오해하게 만들었다.
      let reached = false;
      for (const probe of probePaths) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 4000);
          const r = await fetch(baseUrl + probe.path, {
            signal: controller.signal,
            headers: { "Accept": "application/json", ...extraHeaders },
          });
          clearTimeout(timer);
          reached = true;
          if (r.ok) {
            const data = await r.json();
            let models = [];
            if (probe.type === "openai" && Array.isArray(data.data))
              models = data.data.map(m => m.id);
            else if (probe.type === "ollama" && Array.isArray(data.models))
              models = data.models.map(m => m.name);
            else if (Array.isArray(data))
              models = data.map(m => m.id || m.name || String(m));
            if (models.length > 0)
              return sendJson(res, 200, { ok: true, models, serverType: probe.type, detectedPath: probe.path });
          }
        } catch (_) {}
      }
      if (!reached) {
        return sendJson(res, 200, { ok: false, unreachable: true, error: "서버에 연결할 수 없습니다. 주소/포트나 네트워크 상태를 확인하세요." });
      }
      return sendJson(res, 200, { ok: false, unreachable: false, error: "서버에 연결됐지만 모델 목록을 찾을 수 없습니다. A2A 에이전트나 순수 커스텀 API처럼 표준 모델 목록 API가 없거나, 인증 헤더가 필요한 경우일 수 있습니다 - 실제 요청과는 무관하니 모델명을 직접 입력하세요." });
    }

    // "레코딩으로 설정 만들기" - cURL(요청) + SSE 샘플(응답)을 분석해서 template 엔드포인트용
    // aiperf YAML 설정 초안을 만들어준다. 순수 계산이라 상태를 안 건드리므로 실패해도 400으로
    // 조용히 돌려주면 된다 (다른 라우트들의 에러 응답 관례를 따름).
    if (req.method === "POST" && p === "/api/analyze-recording") {
      const body = await readJsonBody(req, MAX_RECORDING_BODY_BYTES);
      try {
        // gpt-4o처럼 실제 HF 저장소 이름과 모델명이 다른 경우, 이미 tokenizerMap에
        // 등록해 둔 매핑(server.js 상단 defaults.tokenizerMap)을 그대로 재사용해서
        // --tokenizer를 명시한다 (안 하면 aiperf가 tiktoken 자동 다운로드를 시도하다
        // 오프라인 환경에서 실패함 - recording-analyzer.js의 assembleYaml 주석 참고).
        const settings = loadSettings();
        const tokenizerName = (settings.tokenizerMap && settings.tokenizerMap[body.model]) || null;
        const result = analyzeRecording({
          curl: body.curl || "",
          sse: body.sse || "",
          model: body.model || "",
          responseFieldOverride: body.responseFieldOverride || null,
          tokenizerName,
        });
        return sendJson(res, 200, result);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: `분석 중 오류: ${e.message}` });
      }
    }

    // 분석 결과(또는 사용자가 수정한 YAML)를 파일로 저장하고 절대경로를 돌려준다. 프런트가
    // 이 경로를 state.config["config"]에 넣으면, 이미 존재하는 --config/-f 플래그(options-schema.json)
    // 를 통해 기존 실행 파이프라인이 그대로 --config <경로>를 붙여 실행한다 - 별도 배관 불필요.
    if (req.method === "POST" && p === "/api/save-recorded-config") {
      const body = await readJsonBody(req, MAX_RECORDING_BODY_BYTES);
      const yamlText = body.yaml;
      if (!yamlText || typeof yamlText !== "string" || !yamlText.trim()) {
        return sendJson(res, 400, { error: "yaml 내용이 비어 있습니다." });
      }
      try {
        fs.mkdirSync(RECORDED_CONFIGS_DIR, { recursive: true });
        // "이 설정 사용하기"는 사용자가 파일/정렬 방식을 바꿀 때마다(위저드 app.js의
        // scheduleRecordedYamlRegenForFileMode) 배경에서 자동으로 다시 눌린다 - 매번 새
        // slug(Date.now() 기반)로 새 파일을 만들면 그때마다 recorded-configs/ 밑에 이전
        // 버전 파일이 고아로 남아 계속 쌓인다(디스크 정리 안 됨, 사용자 화면엔 안 보여서
        // 알아채기도 어려움). 같은 레코딩 세션 안에서 다시 저장하는 거라면(클라이언트가
        // 이미 적용된 경로를 existingPath로 보내줌) 새 파일을 만드는 대신 그 파일 자체를
        // 덮어쓴다 - 실제 사용자 액션(레코딩 새로 분석)당 파일 하나만 남는다.
        const existingPath = typeof body.existingPath === "string" ? body.existingPath : null;
        let filePath = null;
        if (existingPath) {
          const resolved = path.resolve(existingPath);
          const dirResolved = path.resolve(RECORDED_CONFIGS_DIR);
          if ((resolved === dirResolved || resolved.startsWith(dirResolved + path.sep)) && fs.existsSync(resolved)) {
            filePath = resolved;
          }
        }
        let fileName;
        if (filePath) {
          fileName = path.basename(filePath);
        } else {
          const base = String(body.name || "").trim().toLowerCase()
            .replace(/[^a-z0-9가-힣._-]+/g, "-")
            .replace(/^-+|-+$/g, "");
          const slug = (base || "recording") + "-" + Date.now().toString(36);
          fileName = `${slug}.yaml`;
          filePath = path.join(RECORDED_CONFIGS_DIR, fileName);
        }
        fs.writeFileSync(filePath, yamlText, "utf8");
        return sendJson(res, 200, { ok: true, path: filePath, fileName });
      } catch (e) {
        return sendJson(res, 500, { error: `저장 실패: ${e.message}` });
      }
    }

    // 레코딩(--config) 기반 실행을 프리셋으로 저장했다가 나중에 불러오거나, 새로고침 뒤
    // 재접속했을 때 - "감지된 서버 주소/모델" 같은 표시용 정보(state.recording.appliedDisplay)는
    // 브라우저 메모리에만 있던 값이라 그 세션이 끝나면 사라진다. 프리셋 자체엔 그 스냅샷을
    // 같이 저장해 두지만(app.js savePreset의 _recordingDisplay), 그 스냅샷 없이 저장된
    // (이 기능 추가 이전) 예전 프리셋이거나 새로고침으로 메모리가 날아간 경우엔 그마저도
    // 없다 - 그럴 때를 위해 실제 YAML 파일 자체에서 다시 읽어내는 방법을 둔다. 파일이야말로
    // 실제 실행에 쓰이는 유일한 진짜 출처이므로, 언제 어떻게 불러왔든 항상 정확하다.
    if (req.method === "GET" && p === "/api/recorded-config-summary") {
      const filePath = url.searchParams.get("path") || "";
      if (!filePath) return sendJson(res, 400, { error: "path가 비어 있습니다." });
      const resolved = path.resolve(filePath);
      const dirResolved = path.resolve(RECORDED_CONFIGS_DIR);
      if (!(resolved === dirResolved || resolved.startsWith(dirResolved + path.sep))) {
        return sendJson(res, 400, { error: "recorded-configs 폴더 밖의 파일은 읽을 수 없습니다." });
      }
      let yamlText;
      try {
        yamlText = fs.readFileSync(resolved, "utf8");
      } catch (e) {
        return sendJson(res, 404, { error: `파일을 열 수 없습니다: ${e.message}` });
      }
      // buildRecordedYamlClient/assembleYaml이 항상 만드는 고정 포맷(2칸 들여쓰기, 큰따옴표
      // 문자열)에만 맞춰 최소한으로 파싱한다 - 별도 yaml 라이브러리 없이 필요한 필드만
      // 정규식으로 뽑는다(recording-analyzer.js의 다른 파서들과 동일한 접근).
      function unescapeYamlDq(s) {
        return s == null ? "" : s.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      }
      function extractBlock(text, key, indent) {
        const re = new RegExp(`^${indent}${key}:\\n((?:${indent}  .*\\n?)*)`, "m");
        const m = text.match(re);
        return m ? m[1] : "";
      }
      const modelMatch = yamlText.match(/^\s+model:\s*"((?:[^"\\]|\\.)*)"/m);
      const endpointBlock = extractBlock(yamlText, "endpoint", "  ");
      const urlMatch = endpointBlock.match(/^\s*url:\s*"((?:[^"\\]|\\.)*)"/m);
      const pathMatch = endpointBlock.match(/^\s*path:\s*"((?:[^"\\]|\\.)*)"/m);
      const apiKeyMatch = endpointBlock.match(/^\s*api_key:\s*"((?:[^"\\]|\\.)*)"/m);
      const headers = {};
      const headersBlock = extractBlock(endpointBlock, "headers", "    ");
      const headerRe = /^\s*"((?:[^"\\]|\\.)*)":\s*"((?:[^"\\]|\\.)*)"/gm;
      let hm;
      while ((hm = headerRe.exec(headersBlock))) headers[unescapeYamlDq(hm[1])] = unescapeYamlDq(hm[2]);
      return sendJson(res, 200, {
        ok: true,
        model: unescapeYamlDq(modelMatch && modelMatch[1]),
        url: unescapeYamlDq(urlMatch && urlMatch[1]),
        path: unescapeYamlDq(pathMatch && pathMatch[1]),
        apiKey: unescapeYamlDq(apiKeyMatch && apiKeyMatch[1]),
        headers,
      });
    }

    // "녹화 시작" - 실제 크롬 창을 띄우고 CDP로 네트워크를 캡처하기 시작한다(로드러너 스타일).
    // 사용자는 그 창에서 로그인/채팅 등 평소처럼 조작하면 되고, 개발자도구를 열 필요가 없다.
    if (req.method === "POST" && p === "/api/recording/start") {
      const body = await readJsonBody(req);
      const browserPath = findBrowserExecutable();
      if (!browserPath) {
        return sendJson(res, 400, { error: "Chrome 또는 Edge 실행 파일을 찾을 수 없습니다. 설치돼 있는지 확인하세요." });
      }
      const id = crypto.randomUUID();
      const session = new RecordingSession({ browserPath, userDataDir: makeTempUserDataDir() });
      session.on("entry", (entry) => broadcastRecording(session, "entry", summarizeEntry(entry)));
      session.on("status", (status) => broadcastRecording(session, "status", { status }));
      recordingSessions.set(id, session);
      try {
        // 여러 녹화를 연달아 시작해도 방금 종료 중인 이전 세션의 포트와 겹치지 않도록 매번 임의로 고른다.
        const port = 9500 + crypto.randomInt(0, 400);
        await session.start(port, body.url || "about:blank");
      } catch (e) {
        recordingSessions.delete(id);
        return sendJson(res, 500, { error: `브라우저 시작 실패: ${e.message}` });
      }
      return sendJson(res, 200, { id });
    }

    // 녹화 중 캡처되는 네트워크 요청을 실시간으로 흘려보내는 SSE 스트림.
    if (req.method === "GET" && /^\/api\/recording\/[\w-]+\/stream$/.test(p)) {
      const id = p.split("/")[3];
      const session = recordingSessions.get(id);
      if (!session) return sendJson(res, 404, { error: "unknown recording" });
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`event: init\ndata: ${JSON.stringify({ status: session.status, entries: session.getEntries().map(summarizeEntry) })}\n\n`);
      session.clients.add(res);
      req.on("close", () => session.clients.delete(res));
      if (session.status === "stopped") res.end();
      return;
    }

    // "녹화 종료" - 브라우저는 닫지만, 사용자가 이어서 캡처된 요청 중 하나를 골라 분석할 수
    // 있도록 recordingSessions에서 바로 지우지는 않는다(서버 재시작 전까진 메모리에 남음).
    if (req.method === "POST" && /^\/api\/recording\/[\w-]+\/stop$/.test(p)) {
      const id = p.split("/")[3];
      const session = recordingSessions.get(id);
      if (!session) return sendJson(res, 404, { error: "unknown recording" });
      await session.stop();
      return sendJson(res, 200, { ok: true });
    }

    // 캡처 목록에서 사용자가 고른 항목을 기존 "레코딩으로 설정 만들기" 분석 입력({curl, sse})
    // 형태로 변환해서 돌려준다 - 프런트는 이 값을 기존 분석 흐름에 그대로 흘려보낸다.
    if (req.method === "POST" && /^\/api\/recording\/[\w-]+\/analyze$/.test(p)) {
      const id = p.split("/")[3];
      const session = recordingSessions.get(id);
      if (!session) return sendJson(res, 404, { error: "unknown recording" });
      const body = await readJsonBody(req);
      const result = session.buildCurlAndSse(body.requestId);
      if (!result) return sendJson(res, 400, { error: "해당 요청을 찾을 수 없습니다." });
      return sendJson(res, 200, result);
    }

    // 3a(실행 중) 화면의 "결과 폴더 열기" 버튼 - 탐색기(Windows)/Finder(mac)/기본 파일
    // 관리자(Linux)로 그 실행의 아티팩트 폴더를 띄운다. execFile로 실행해서(shell 미경유)
    // 경로에 특수문자가 있어도 셸 인젝션 걱정이 없다.
    if (req.method === "POST" && p === "/api/open-folder") {
      const body = await readJsonBody(req);
      const target = body.path;
      if (!target) return sendJson(res, 400, { error: "path가 없습니다." });
      const abs = path.resolve(ROOT, target);
      const opener = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
      execFile(opener, [abs], () => {}); // explorer.exe는 정상적으로 열어도 종료 코드가 0이 아닐 때가 있어 결과를 안 본다
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && p === "/api/smoketest") {
      const body = await readJsonBody(req);
      const config = body.config || {};
      const pathViolation = findWindowsPathViolation(config);
      if (pathViolation) {
        return sendJson(res, 200, { success: false, message: pathViolation });
      }
      // "최종 명령어"를 직접 고친 경우(commandOverride) 1회 테스트도 그 내용을 바탕으로
      // 돌린다 - runSmokeTest가 동시성 1/요청 1건 등 안전장치를 그 위에 덧붙인다.
      let argsOverride = null;
      if (body.commandOverride) {
        argsOverride = parseArgsFromCommandText(body.commandOverride);
        if (!argsOverride) {
          return sendJson(res, 200, { success: false, message: `명령어에서 "profile" 이후 부분을 찾지 못했습니다 - "aiperf profile --..." 형태를 유지해주세요.` });
        }
      }
      const settings = loadSettings();
      const result = await runSmokeTest(config, resolveRunner(settings), settings.smoketestLogDir, argsOverride);
      return sendJson(res, 200, result);
    }

    if (req.method === "GET" && p === "/api/bundled-python") {
      const result = await checkBundledPython();
      return sendJson(res, 200, result);
    }

    if (req.method === "GET" && p === "/api/version") {
      return sendJson(res, 200, readAppVersion());
    }

    if (req.method === "GET" && p === "/api/pty-available") {
      return sendJson(res, 200, { available: !!ptyModule });
    }

    if (req.method === "GET" && p === "/api/detect-python") {
      const candidates = await detectPythonCandidates();
      return sendJson(res, 200, candidates);
    }

    if (req.method === "GET" && p === "/api/browse") {
      const dir = url.searchParams.get("dir") || "";
      try {
        return sendJson(res, 200, listDir(dir));
      } catch (e) {
        return sendJson(res, 400, { error: `${dir} 를 열 수 없습니다: ${e.message}` });
      }
    }

    // 마법사 03단계 "내 파일 사용" 미리보기 - aiperf가 --input-file을 열 때와 똑같이
    // ROOT(=control-panel, 실제 실행 시 python 프로세스의 cwd) 기준 상대경로로 풀어서,
    // 파일의 첫 줄(JSONL 레코드 하나)만 읽어 돌려준다. 대용량 파일 전체를 읽지 않도록
    // 앞부분 64KB만 열어서 그 안에서 첫 줄을 찾는다.
    if (req.method === "GET" && p === "/api/file-preview") {
      // 예전엔 첫 줄(레코드) 하나만 보여줬는데, "선택한 파일의 전체 내용을 보고 싶다"는
      // 요청 반영 - 파일이 매우 클 수 있으니 바이트 상한(2MB)과 줄 수 상한(500줄) 둘 다
      // 걸어서, 그 안에서 찾은 레코드를 전부 배열로 내려준다. 어느 쪽이든 잘렸으면
      // truncatedBy*Cap으로 알려줘서 화면에 "더 있음"을 표시할 수 있게 한다.
      const filePath = url.searchParams.get("path") || "";
      if (!filePath) return sendJson(res, 400, { error: "path가 비어 있습니다." });
      const abs = path.resolve(ROOT, filePath);
      try {
        const stat = fs.statSync(abs);
        if (!stat.isFile()) return sendJson(res, 400, { error: "파일이 아니라 폴더입니다." });
        const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
        const MAX_PREVIEW_LINES = 500;
        const readBytes = Math.min(stat.size, MAX_PREVIEW_BYTES);
        const fd = fs.openSync(abs, "r");
        const buf = Buffer.alloc(readBytes);
        let bytesRead = 0;
        try {
          bytesRead = fs.readSync(fd, buf, 0, readBytes, 0);
        } finally {
          fs.closeSync(fd);
        }
        const chunk = buf.toString("utf8", 0, bytesRead);
        const truncatedByByteCap = bytesRead < stat.size;
        const rawLines = chunk.split(/\r?\n/);
        // 바이트 상한에 걸려 파일 전체를 못 읽었으면 마지막 줄은 중간에 잘렸을 수 있으니
        // (불완전한 JSON으로 파싱 에러만 남길 뿐이라) 버린다.
        const scannedLines = truncatedByByteCap ? rawLines.slice(0, -1) : rawLines;
        // lineNumber는 반드시 실제 파일의 줄 번호(1-based, 빈 줄도 포함해서 셈)여야 한다 -
        // aiperf 자신의 데이터셋 로더(dataset/loader/base_loader.py)가 정확히 이 방식으로
        // 세어서 "Invalid JSON in dataset file ... at line N" 에러를 낸다. 예전엔 빈 줄을
        // 먼저 걸러내고 나서 순서대로 번호를 매겨서, 파일에 빈 줄이 하나라도 있으면 여기
        // 미리보기가 보여주는 줄 번호와 실제 aiperf 에러의 줄 번호가 어긋나 사용자가 엉뚱한
        // 줄을 고치게 되는 문제가 있었다.
        const nonEmpty = [];
        scannedLines.forEach((line, idx) => {
          if (line.trim() !== "") nonEmpty.push({ line, lineNumber: idx + 1 });
        });
        if (!nonEmpty.length) return sendJson(res, 200, { ok: true, empty: true, sizeBytes: stat.size });
        const capped = nonEmpty.slice(0, MAX_PREVIEW_LINES);
        const entries = capped.map(({ line, lineNumber }) => {
          let parsed = null;
          let parseError = null;
          try { parsed = JSON.parse(line); } catch (e) { parseError = e.message; }
          return { raw: line, parsed, parseError, lineNumber };
        });
        // 미리보기 자체는 위처럼 2MB/500줄로 잘라서 보여주지만, "실행 전에 JSON 오류를 미리
        // 알려달라"는 요청은 미리보기 범위 밖(파일이 커서 화면엔 안 보이는 뒷부분)에 있는
        // 오류도 놓치면 의미가 없다 - 실제 실행은 파일 전체를 끝까지 읽으므로, 화면 표시와는
        // 별개로 파일 전체를 스트리밍으로 훑어서(전체를 메모리에 올리지 않음) 잘못된 줄
        // 번호를 전부 찾는다. 극단적으로 큰 파일에서 무한정 오래 걸리는 걸 막기 위해 스캔한
        // 줄 수 자체에도 상한을 둔다.
        const FULL_SCAN_LINE_CAP = 200000;
        const ERROR_LINES_REPORT_CAP = 50;
        const errorLines = [];
        let errorCount = 0;
        let scannedLineCount = 0;
        let fullScanCapped = false;
        await new Promise((resolve, reject) => {
          const rl = readline.createInterface({ input: fs.createReadStream(abs, { encoding: "utf8" }), crlfDelay: Infinity });
          rl.on("line", (line) => {
            scannedLineCount++;
            if (line.trim() !== "") {
              try { JSON.parse(line); } catch {
                errorCount++;
                if (errorLines.length < ERROR_LINES_REPORT_CAP) errorLines.push(scannedLineCount);
              }
            }
            if (scannedLineCount >= FULL_SCAN_LINE_CAP) { fullScanCapped = true; rl.close(); }
          });
          rl.on("close", resolve);
          rl.on("error", reject);
        });
        return sendJson(res, 200, {
          ok: true,
          entries,
          totalEntries: nonEmpty.length,
          truncatedByLineCap: nonEmpty.length > MAX_PREVIEW_LINES,
          truncatedByByteCap,
          sizeBytes: stat.size,
          errorLines, // 파일 전체(미리보기 범위 밖 포함)를 훑어서 찾은 줄 번호들 (최대 50개까지만 보고)
          errorCount, // 실제 오류 총 개수 (errorLines.length로 잘리기 전 진짜 총합)
          fullScanCapped, // 파일이 너무 커서(200,000줄 초과) 전체를 다 훑지 못했으면 true
        });
      } catch (e) {
        return sendJson(res, 404, { error: `파일을 열 수 없습니다: ${e.message}` });
      }
    }

    // "내 파일 사용"에 .txt(한 줄에 질문 하나)를 골랐을 때 자동으로 aiperf가 읽을 수 있는
    // JSONL(각 줄 {"text": "..."})로 변환해준다 - 매번 손으로 {"text": "..."}로 감싸는
    // 게 귀찮다는 요청 반영. 이미 유효한 JSON인 줄(잘못 .txt로 저장된 jsonl 등)은 그대로
    // 두고, 파싱이 안 되는 "순수 텍스트" 줄만 감싼다 - 실수로 이미 올바른 jsonl을 골라도
    // 이중으로 감싸지 않는다.
    if (req.method === "POST" && p === "/api/convert-txt-dataset") {
      const body = await readJsonBody(req);
      const filePath = body.path || "";
      if (!filePath) return sendJson(res, 400, { error: "path가 비어 있습니다." });
      const abs = path.resolve(ROOT, filePath);
      try {
        const raw = fs.readFileSync(abs, "utf8");
        const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        if (!lines.length) return sendJson(res, 400, { error: "파일에 내용이 없습니다(빈 줄만 있음)." });
        const converted = lines.map((line) => {
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === "object") return line; // 이미 올바른 JSONL 줄이면 그대로 둔다
          } catch { /* 순수 텍스트 줄 - 아래에서 감싼다 */ }
          return JSON.stringify({ text: line });
        });
        const dir = path.dirname(abs);
        const base = path.basename(abs).replace(/\.txt$/i, "");
        const outAbs = path.join(dir, `${base}.jsonl`);
        fs.writeFileSync(outAbs, converted.join("\n") + "\n", "utf8");
        // 원래 입력했던 경로와 같은 표기 방식(상대/절대)으로 돌려준다 - aiperf 자신도
        // --input-file을 이 서버(ROOT)와 같은 기준으로 상대경로를 풀기 때문에 어느 쪽이든
        // 정상 동작하지만, 사용자가 입력창에서 보던 형태를 그대로 유지하는 게 덜 혼란스럽다.
        const outDisplay = path.isAbsolute(filePath) ? outAbs : path.relative(ROOT, outAbs);
        return sendJson(res, 200, { convertedPath: outDisplay, lineCount: lines.length });
      } catch (e) {
        return sendJson(res, 404, { error: `파일을 변환할 수 없습니다: ${e.message}` });
      }
    }

    if (req.method === "GET" && p === "/api/env-check") {
      const settings = loadSettings();
      const results = await envCheck(settings);
      return sendJson(res, 200, results);
    }

    // 페이지를 새로고침(F5)해도 진행 중이던 실행 화면으로 돌아갈 수 있어야 한다 - 서버는
    // (재시작 전까지) 실행 상태를 계속 메모리에 들고 있으므로, 지금 이 순간 "running"
    // 상태인 실행이 있으면 그 id를 알려준다. 여러 개가 동시에 돌고 있으면(분산 실행 등)
    // 가장 최근에 시작한 것 하나만 알려준다 - 실행 화면 자체가 한 번에 하나만 보여주는 구조.
    if (req.method === "GET" && p === "/api/active-run") {
      let latest = null;
      for (const run of runs.values()) {
        if (run.status !== "running") continue;
        if (!latest || run.startedAt > latest.startedAt) latest = run;
      }
      return sendJson(res, 200, { runId: latest ? latest.id : null });
    }

    if (req.method === "POST" && p === "/api/preview") {
      const body = await readJsonBody(req);
      const settings = loadSettings();
      const cmd = buildCommandPreview(schema, body.config || {}, resolveRunner(settings), resolveArtifactRoot(settings), !!body.autoTimestampFolder);
      // 공백/따옴표가 든 인자는 따옴표로 감싼다 - 사용자가 이 텍스트를 고쳐 실행하면(commandOverride)
      // tokenizeCurl로 다시 나누는데, 감싸지 않으면 "X-Test: a, b" 같은 값이 여러 토큰으로 쪼개졌다.
      const quote = (a) => {
        const s = String(a);
        if (s !== "" && !/[\s"'\\`$^]/.test(s)) return s;
        if (!s.includes("'")) return `'${s}'`;
        return `"${s.replace(/(["\\$`])/g, "\\$1")}"`;
      };
      return sendJson(res, 200, { command: cmd.map(quote).join(" "), argv: cmd });
    }

    if (req.method === "POST" && p === "/api/run") {
      const body = await readJsonBody(req);
      let config = body.config || {};
      // 위저드 최종 단계에서 "최종 명령어"를 사용자가 직접 고쳤으면(commandOverride) 그
      // 텍스트를 그대로 argv로 되돌려서 실행에 쓴다 - startRun 주석 참고. config도 이
      // argv를 기준으로 다시 만든다(아래) - 실행 화면 그래프가 실제로 도는 값을 보여줘야 하므로.
      let argsOverride = null;
      if (body.commandOverride) {
        argsOverride = parseArgsFromCommandText(body.commandOverride);
        if (!argsOverride) {
          return sendJson(res, 400, { error: `명령어에서 "profile" 이후 부분을 찾지 못했습니다 - "aiperf profile --..." 형태를 유지해주세요.` });
        }
        // 실행 화면의 부하 프로파일 그래프(run.config 기준)가 사용자가 고친 명령어와
        // 어긋나지 않도록(예: 위저드 state.config엔 없던 --concurrency-ramp-duration을
        // 명령어에만 추가한 경우) config를 이 실제 argv 기준으로 다시 만든다 - body.config는
        // 더 이상 신뢰할 수 없다(수정 전 위저드 상태일 뿐, 실제로 실행되는 값이 아님).
        config = configFromArgs(schema, argsOverride);
      }
      // 홈 화면 "오늘 배포로 느려졌나?" - 직전 실행 폴더에 남겨둔 스냅샷(run_config.json,
      // startRun 주석 참고)을 그대로 불러와 "정확히 같은 설정"으로 재실행한다. 스냅샷의
      // --output-artifact-dir을 그대로 재사용하면 원본 실행 폴더를 덮어써버리므로
      // (findWindowsPathViolation 이전에) 반드시 새 타임스탬프 폴더로 바꿔치기한다.
      if (body.rerunFromDir) {
        const settingsForRerun = loadSettings();
        const artifactRootAbs = path.resolve(ROOT, resolveArtifactRoot(settingsForRerun));
        const snapshotDir = security.resolveInside(artifactRootAbs, String(body.rerunFromDir), { allowRoot: false });
        if (!snapshotDir) return sendJson(res, 403, { error: "forbidden" });
        const snapshotText = security.readFileInside(artifactRootAbs, path.join(snapshotDir, RUN_CONFIG_SNAPSHOT_FILE));
        if (snapshotText == null) {
          return sendJson(res, 404, { error: "이 실행에는 재실행용 설정 스냅샷이 없습니다(이 기능이 추가되기 전에 실행됨)." });
        }
        try {
          const snapshot = JSON.parse(snapshotText);
          // 스냅샷의 비밀값 참조(secret-ref:...)를 이 PC의 자격증명 저장소에서 실제 값으로 되돌린다.
          const restored = credentialStore.fromRefs(snapshot.args || [], snapshot.config || {});
          if (restored.missing.length) {
            return sendJson(res, 400, { error: "이 실행에 쓰인 인증 정보(API 키/인증 헤더)를 이 PC의 자격증명 저장소에서 찾지 못했습니다. 다른 PC에서 만든 결과이거나 data/credentials.json이 지워졌습니다 - 위저드에서 인증 정보를 다시 넣고 실행하세요." });
          }
          config = restored.config;
          argsOverride = freshenOutputArtifactDir(restored.args);
        } catch (e) {
          return sendJson(res, 500, { error: `설정 스냅샷을 읽는 중 오류: ${e.message}` });
        }
      }
      const pathViolation = argsOverride ? findWindowsPathViolationInArgs(argsOverride) : findWindowsPathViolation(config);
      if (pathViolation) {
        return sendJson(res, 400, { error: pathViolation });
      }
      const settings = loadSettings();
      let run;
      try {
        run = startRun(
          config,
          resolveRunner(settings),
          resolveArtifactRoot(settings),
          !!body.autoTimestampFolder,
          !!body.useDashboard,
          body.ptySize,
          argsOverride,
          body.rerunFromDir || null,
          body.rerunFromDir ? "regression-rerun" : "manual"
        );
      } catch (e) {
        // Think Time + 파일 데이터셋 변환 실패(파일 없음/이미 세션 정보가 있는 파일 등)는 서버 오류가
        // 아니라 사용자가 고칠 수 있는 입력 문제라 400으로 이유를 그대로 보여준다.
        if (e && e.isThinkTimeError) return sendJson(res, 400, { error: e.message });
        throw e;
      }
      return sendJson(res, 200, { runId: run.id, command: run.displayCmd, status: run.status, usePty: run.usePty });
    }

    if (req.method === "POST" && /^\/api\/run\/[\w-]+\/resize$/.test(p)) {
      const runId = p.split("/")[3];
      const run = runs.get(runId);
      if (!run) return sendJson(res, 404, { error: "unknown run" });
      const body = await readJsonBody(req);
      const cols = Math.max(20, Math.min(500, Number(body.cols) || run.ptyCols));
      const rows = Math.max(5, Math.min(200, Number(body.rows) || run.ptyRows));
      if (run.usePty && run.proc && typeof run.proc.resize === "function") {
        try { run.proc.resize(cols, rows); run.ptyCols = cols; run.ptyRows = rows; } catch {}
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "GET" && /^\/api\/run\/[\w-]+\/stream$/.test(p)) {
      const runId = p.split("/")[3];
      const run = runs.get(runId);
      if (!run) return sendJson(res, 404, { error: "unknown run" });
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`event: init\ndata: ${JSON.stringify({ command: run.displayCmd, status: run.status, backlog: security.maskText(run.lines.join(""), run.secretValues), config: security.maskConfig(run.config), artifactDir: run.artifactDir, startedAt: run.startedAt, profilingStartedAt: run.profilingStartedAt, endedAt: run.endedAt, diagnosis: run.diagnosis, errorSummary: run.errorSummary || [], usePty: run.usePty, termBacklog: run.usePty ? run.termLines.join("") + security.maskText(run.termBuffer, run.secretValues) : "", stopRequestedAt: run.stopRequestedAt || null, multiRunTotal: run.multiRunTotal || null, multiRunCurrent: run.multiRunCurrent || null, multiRunCurrentValue: run.multiRunCurrentValue || null, gpuLatest: run.lastGpuGpus || null })}\n\n`);
      run.clients.add(res);
      req.on("close", () => run.clients.delete(res));
      if (run.status !== "running") res.end();
      return;
    }

    // 실행 상태 + 중단 확인 결과(살아남은 프로세스 등) 조회.
    if (req.method === "GET" && /^\/api\/run\/[\w-]+\/status$/.test(p)) {
      const run = runs.get(p.split("/")[3]);
      if (!run) return sendJson(res, 404, { error: "unknown run" });
      const pid = run.proc && run.proc.pid;
      return sendJson(res, 200, {
        status: run.status, exitCode: run.exitCode, startedAt: run.startedAt, endedAt: run.endedAt,
        stopRequestedAt: run.stopRequestedAt || null, stopResult: run.stopResult || null,
        mainProcessAlive: pid ? processTree.isAlive(pid) : false,
      });
    }

    if (req.method === "POST" && /^\/api\/run\/[\w-]+\/stop$/.test(p)) {
      const runId = p.split("/")[3];
      const run = runs.get(runId);
      if (!run) return sendJson(res, 404, { error: "unknown run" });
      if (run.status !== "running") return sendJson(res, 200, { ok: true, alreadyEnded: true, status: run.status, stopResult: run.stopResult || null });
      const stopResult = await stopRun(run);
      return sendJson(res, 200, { ok: stopResult.exited, stopResult });
    }

    // ── 분산 실행 (여러 부하발생기에 나눠서 동시 실행) ──────────────────────────────
    // 노드마다 독립된 run으로 runs Map에 등록되고 기존 /api/run/:id/stream을 그대로
    // 쓴다 - 이 엔드포인트는 그 run들을 한 번에 만들어서 묶어주는 얇은 오케스트레이터일 뿐이다.
    if (req.method === "POST" && p === "/api/distributed-run") {
      const body = await readJsonBody(req);
      const plan = Array.isArray(body.distributedPlan) ? body.distributedPlan : [];
      if (plan.length === 0) return sendJson(res, 400, { error: "distributedPlan이 비어 있습니다" });
      const baseConfig = body.config || {};
      const targetKey = ("concurrency" in baseConfig) ? "concurrency" : (("request-rate" in baseConfig) ? "request-rate" : null);
      if (!targetKey) return sendJson(res, 400, { error: "concurrency 또는 request-rate 설정이 필요합니다 (지원하는 두 모드에서만 분산 실행이 가능합니다)" });

      const settings = loadSettings();
      const artifactRootAbs = path.resolve(ROOT, resolveArtifactRoot(settings));

      // 사전 검증 - 노드 하나라도 없거나 준비 상태(ready)가 아니면 아무것도 시작하지 않는다
      // (일부만 시작되고 나머지가 실패하는 어중간한 상태를 방지).
      const resolvedNodes = [];
      for (const entry of plan) {
        if (entry.nodeId === "local") { resolvedNodes.push({ entry, node: null }); continue; }
        const node = (settings.remoteNodes || []).find((n) => n.id === entry.nodeId);
        if (!node) return sendJson(res, 400, { error: `등록되지 않은 부하발생기: ${entry.nodeId}` });
        if (node.status !== "ready") {
          return sendJson(res, 400, { error: `"${node.label || node.host}"가 준비 상태가 아닙니다(${node.status}) - 부하발생기 화면에서 연결 테스트/배포를 먼저 완료하세요.` });
        }
        resolvedNodes.push({ entry, node });
      }

      const firstModel = String(baseConfig["model-names"] || "run").split(/[,\n]/)[0].trim();
      const safeModel = firstModel.replace(/[<>:"|?*]/g, "-");
      const total = plan.reduce((s, e) => s + (Number(e.concurrency) || 0), 0);
      // 같은 초에 같은 설정으로 두 번 시작해도 겹치지 않게 예약한다(reserveUniqueDir).
      const parentArtifactDir = reserveUniqueDir(path.join(artifactRootAbs,
        `${safeModel}-distributed-${targetKey === "concurrency" ? "concurrency" : "rate"}${total}_${timestampNow()}`));
      const folderName = path.basename(parentArtifactDir);
      // 사용자 지정 --profile-export-prefix - 노드 기록 파일 이름(<prefix>.jsonl)을 찾을 때 쓴다.
      const exportPrefix = baseConfig["profile-export-prefix"] ? String(baseConfig["profile-export-prefix"]) : null;
      try {
        fs.mkdirSync(parentArtifactDir, { recursive: true });
      } catch (e) {
        return sendJson(res, 500, { error: `결과 폴더 생성 실패: ${e.message}` });
      }

      const runner = resolveRunner(settings);
      const nodeRuns = [];
      try {
        for (const { entry, node } of resolvedNodes) {
          const cfg = { ...baseConfig, [targetKey]: String(entry.concurrency) };
          if (!node) {
            const localDir = path.join(parentArtifactDir, "node_local");
            cfg["output-artifact-dir"] = localDir;
            const args = buildArgs(schema, cfg, artifactRootAbs, false);
            const run = startRun(cfg, runner, artifactRootAbs, false, false, null, args, null, "distributed");
            nodeRuns.push({ nodeId: "local", runId: run.id, label: "로컬", isLocal: true, localDir, prefix: exportPrefix });
          } else {
            // 원격 노드의 아티팩트는 그 노드 자신의 디스크에 남는다 - remoteDir\artifacts 밑에
            // 이 분산 실행과 같은 폴더 이름으로 노드별 하위 폴더를 둬서, 4단계(결과 취합)에서
            // scp로 회수할 때 어느 실행의 어느 노드인지 헷갈리지 않게 한다. localDir은 그
            // scp 회수본이 로컬에 놓일 위치 - 취합(finalize) 전까지는 비어있다.
            const shortId = node.id.slice(0, 8);
            const remoteOutDir = path.win32.join(node.remoteDir, "artifacts", folderName, `node_${shortId}`);
            cfg["output-artifact-dir"] = remoteOutDir;
            const args = buildArgs(schema, cfg, null, false);
            const run = startRemoteRun(node, args);
            const localDir = path.join(parentArtifactDir, `node_${shortId}`);
            nodeRuns.push({ nodeId: node.id, runId: run.id, label: node.label || node.host, isLocal: false, localDir, remoteDir: remoteOutDir, prefix: exportPrefix });
          }
        }
      } catch (e) {
        // 일부 노드만 시작된 채로 두면 그 노드들은 아무도 안 보는 부하를 계속 보낸다 - 이미 시작한 로컬·원격
        // 실행을 모두 중단하고, 실제로 멈췄는지까지 확인해 응답에 담는다.
        const cleanup = await Promise.all(nodeRuns.map(async (nr) => {
          const r = runs.get(nr.runId);
          if (!r) return { label: nr.label, exited: true };
          const stop = await stopRun(r);
          return { label: nr.label, exited: stop.exited, alive: stop.alive, remote: stop.remote };
        }));
        const notStopped = cleanup.filter((c) => !c.exited);
        return sendJson(res, 500, {
          error: `실행 시작 중 오류: ${e.message} - 이미 시작한 노드 ${nodeRuns.length}개를 중단했습니다${notStopped.length ? ` (확인되지 않은 노드: ${notStopped.map((c) => c.label).join(", ")})` : ""}.`,
          cleanup,
        });
      }

      const distId = crypto.randomUUID();
      distributedRuns.set(distId, { id: distId, nodeRuns, parentArtifactDir, createdAt: Date.now() });
      return sendJson(res, 200, { distId, parentArtifactDir, nodeRuns });
    }

    if (req.method === "GET" && /^\/api\/distributed-run\/[\w-]+$/.test(p)) {
      const distId = p.split("/")[3];
      const dist = distributedRuns.get(distId);
      if (!dist) return sendJson(res, 404, { error: "unknown distributed run" });
      const nodeStatuses = dist.nodeRuns.map((nr) => {
        const run = runs.get(nr.runId);
        return { ...nr, status: run ? run.status : "unknown", exitCode: run ? run.exitCode : null };
      });
      const terminal = ["success", "failed", "error", "stopped"];
      const allDone = nodeStatuses.every((n) => terminal.includes(n.status));
      return sendJson(res, 200, { distId, parentArtifactDir: dist.parentArtifactDir, nodeRuns: nodeStatuses, allDone });
    }

    // 모든 노드가 끝난 뒤 호출 - 원격 노드 결과를 scp로 회수하고, 전 노드의 원시 기록을
    // 하나로 모아 percentile을 다시 계산해서 이 실행의 부모 폴더에 profile_export_aiperf.csv를
    // 합성해 넣는다. 이렇게 하면 기존 findArtifactRuns/enrichRunSummary/지난 결과 화면이
    // 코드 변경 없이 이 분산 실행을 일반 실행 폴더처럼 그대로 인식한다.
    if (req.method === "POST" && /^\/api\/distributed-run\/[\w-]+\/finalize$/.test(p)) {
      const distId = p.split("/")[3];
      const dist = distributedRuns.get(distId);
      if (!dist) return sendJson(res, 404, { error: "unknown distributed run" });
      if (dist.finalized) {
        return sendJson(res, 200, { ok: true, alreadyFinalized: true, parentArtifactDir: dist.parentArtifactDir });
      }

      const terminal = ["success", "failed", "error", "stopped"];
      const stillRunning = dist.nodeRuns.some((nr) => {
        const r = runs.get(nr.runId);
        return r && !terminal.includes(r.status);
      });
      if (stillRunning) return sendJson(res, 409, { error: "아직 실행 중인 노드가 있습니다" });

      const settings = loadSettings();
      const fetchErrors = [];
      for (const nr of dist.nodeRuns) {
        if (nr.isLocal) continue; // 로컬 노드 결과는 이미 parentArtifactDir 밑 제자리에 있음
        const node = (settings.remoteNodes || []).find((n) => n.id === nr.nodeId);
        if (!node) { fetchErrors.push(`${nr.label}: 등록된 노드 설정을 찾을 수 없음(그 사이 삭제됨?)`); continue; }
        const result = await remoteRunner.fetchRemoteDir(node, nr.remoteDir, nr.localDir);
        if (!result.ok) fetchErrors.push(`${nr.label}: ${result.error}`);
      }

      // 모든 노드를 넘긴다 - 기록이 없거나 실패한 노드도 결과(요약 표·메타)에 "빠짐"으로 남긴다.
      const nodeDirsForMerge = dist.nodeRuns.map((nr) => {
        const r = runs.get(nr.runId);
        const fetchError = fetchErrors.find((f) => f.startsWith(`${nr.label}:`));
        return {
          label: nr.label, dir: nr.localDir, prefix: nr.prefix || null,
          status: r ? r.status : "unknown",
          error: fetchError ? fetchError.slice(nr.label.length + 1).trim() : null,
        };
      });

      let merged;
      try {
        merged = await resultMerger.mergeNodeResultsAsync(nodeDirsForMerge);
        if (!merged.recordCount) {
          return sendJson(res, 500, { error: `취합할 결과가 하나도 없습니다. ${fetchErrors.join("; ")}`, nodes: merged.nodes });
        }
      } catch (e) {
        return sendJson(res, 500, { error: `결과 취합 중 오류: ${e.message}` });
      }

      try {
        fs.writeFileSync(path.join(dist.parentArtifactDir, "profile_export_aiperf.csv"), resultMerger.toCsvText(merged), "utf8");
        fs.writeFileSync(
          path.join(dist.parentArtifactDir, "distributed_run_meta.json"),
          JSON.stringify({
            nodeRuns: dist.nodeRuns.map((nr, i) => ({
              nodeId: nr.nodeId, label: nr.label, isLocal: nr.isLocal, dir: nr.localDir,
              status: merged.nodes[i].status, included: merged.nodes[i].included,
              recordCount: merged.nodes[i].recordCount, error: merged.nodes[i].error,
            })),
            mergedRecordCount: merged.recordCount,
            nodeCount: merged.nodeCount,
            includedNodeCount: merged.includedNodeCount,
            partial: merged.partial,
            createdAt: dist.createdAt,
            finalizedAt: Date.now(),
          }, null, 2),
          "utf8"
        );
      } catch (e) {
        return sendJson(res, 500, { error: `결과 저장 실패: ${e.message}` });
      }

      dist.finalized = true;
      dist.finalizedAt = Date.now();
      return sendJson(res, 200, {
        ok: true,
        parentArtifactDir: dist.parentArtifactDir,
        recordCount: merged.recordCount,
        nodeCount: merged.nodeCount,
        includedNodeCount: merged.includedNodeCount,
        partial: merged.partial,
        nodes: merged.nodes,
        warnings: fetchErrors.length ? fetchErrors : undefined,
      });
    }

    if (req.method === "GET" && p === "/api/runs") {
      const settings = loadSettings();
      return sendJson(res, 200, findArtifactRuns(settings.artifactRoot));
    }

    // 홈 화면 "지난번 이후"(최근 실행 요약)/"저장 공간" 카드용 - 예전엔 전부 화면에
    // 박혀있는 가짜 값이었다. 최근 실행 디렉터리들을 찾아서(findArtifactRuns) 각각의
    // mlflow_export.json에 적힌 run_id로 MLflow에서 TTFT p95/토큰 처리량/성공 여부까지
    // 같이 읽어온다. MLflow가 꺼져 있거나 그 실행이 MLflow 없이 돌았어도(예전 실행,
    // --mlflow-tracking-uri 미지정) 조용히 null로 채우고 죽지 않는다.
    if (req.method === "GET" && p === "/api/home-summary") {
      const settings = loadSettings();
      const allRuns = findArtifactRuns(settings.artifactRoot);
      const recentRuns = await Promise.all(allRuns.slice(0, 8).map((r) => enrichRunSummary(r, settings.artifactRoot)));
      const storage = getStorageSummary(settings.artifactRoot);
      return sendJson(res, 200, { recentRuns, storage });
    }

    // 홈 화면 "저장 공간" 카드의 "정리" 버튼 - 자동으로 조용히 지우면 사용자가 나중에
    // "내 결과 어디갔지"로 이어지니, 명시적으로 눌러야만(그리고 뭐가 지워질지 먼저 보여준
    // 뒤에만) 지운다. 부모 모델별 폴더(예: gpt-4o-concurrency10) 자체가 아니라 그 안의
    // 타임스탬프 실행 폴더(run_YYYYMMDD_HHMMSS)만 골라서 지운다 - findArtifactRuns가
    // 반환하는 dir이 바로 그 실행 폴더 상대경로다.
    if (req.method === "POST" && p === "/api/cleanup-old-results") {
      const body = await readJsonBody(req);
      // "> 0"으로 걸러내면 days=0("지금 이 순간보다 오래된 것 = 전부")을 유효하지 않은
      // 값으로 잘못 취급해 조용히 14로 돌아가는 버그가 있었다(실제 재현됨) - 0 이상이면
      // 그대로 받아들이고, 없거나(undefined) 숫자가 아닐 때만 기본값 14를 쓴다.
      const rawDays = Number(body.olderThanDays);
      const olderThanDays = Number.isFinite(rawDays) && rawDays >= 0 ? rawDays : 14;
      const settings = loadSettings();
      const abs = path.resolve(ROOT, settings.artifactRoot);
      const cutoff = Date.now() - olderThanDays * 24 * 60 * 60 * 1000;
      const runs = findArtifactRuns(settings.artifactRoot).filter((r) => r.mtime < cutoff);
      let freedBytes = 0;
      const deleted = [];
      for (const r of runs) {
        const runDir = security.resolveInside(abs, r.dir, { allowRoot: false });
        if (!runDir) continue; // 안전장치 - 아티팩트 루트 자체와 루트 밖(링크 포함)은 절대 안 지움
        try {
          freedBytes += dirSizeBytes(runDir, 6);
          fs.rmSync(runDir, { recursive: true, force: true });
          deleted.push(r.dir);
        } catch (e) { /* 하나 실패해도 나머지는 계속 시도 */ }
      }
      return sendJson(res, 200, { ok: true, deletedCount: deleted.length, deleted, freedBytes });
    }

    // 실제로 뭐가 지워질지 미리 보여주기 위한 미리보기(삭제 없이 목록만).
    if (req.method === "GET" && p === "/api/cleanup-preview") {
      // 쿼리스트링에 days가 아예 없으면 get()이 null을 주는데 Number(null)은 0이라
      // "명시적으로 0을 줬을 때"와 구분이 안 된다 - 있는지부터 먼저 확인해야 한다.
      const daysParam = url.searchParams.get("days");
      const rawDays = daysParam === null ? NaN : Number(daysParam);
      const olderThanDays = Number.isFinite(rawDays) && rawDays >= 0 ? rawDays : 14; // days=0 버그, 위 /api/cleanup-old-results와 동일
      const settings = loadSettings();
      const cutoff = Date.now() - olderThanDays * 24 * 60 * 60 * 1000;
      const runs = findArtifactRuns(settings.artifactRoot).filter((r) => r.mtime < cutoff);
      return sendJson(res, 200, { count: runs.length, runs: runs.map((r) => ({ dir: r.dir, mtime: r.mtime })) });
    }

    // "지난 결과" 화면에서 체크박스로 고른 실행들을 지운다 - 위 cleanup-old-results와
    // 같은 안전장치(경로가 반드시 artifactRoot 밑이어야 하고, artifactRoot 자체는 절대
    // 못 지움)를 그대로 쓰되, "N일 지난 것"이 아니라 사용자가 직접 고른 폴더 목록을
    // 받는다. 하나 실패해도 나머지는 계속 지운다(부분 성공 허용).
    if (req.method === "POST" && p === "/api/delete-results") {
      const body = await readJsonBody(req);
      const dirs = Array.isArray(body.dirs) ? body.dirs : [];
      if (!dirs.length) return sendJson(res, 400, { error: "삭제할 폴더가 없습니다." });
      const settings = loadSettings();
      const abs = path.resolve(ROOT, settings.artifactRoot);
      let freedBytes = 0;
      const deleted = [];
      const failed = [];
      for (const relDir of dirs) {
        if (typeof relDir !== "string" || !relDir) { failed.push(relDir); continue; }
        const runDir = security.resolveInside(abs, relDir, { allowRoot: false });
        if (!runDir) { failed.push(relDir); continue; }
        try {
          freedBytes += dirSizeBytes(runDir, 6);
          fs.rmSync(runDir, { recursive: true, force: true });
          deleted.push(relDir);
        } catch { failed.push(relDir); }
      }
      return sendJson(res, 200, { ok: true, deletedCount: deleted.length, deleted, failed, freedBytes });
    }

    // 한계점 탐색(--search-recipe concurrency-ramp) 실행이 끝나면 aiperf가
    // sweep_aggregate/degradation_knee.json에 "몇 명일 때 지연이 기준을 넘기 시작했는지"를
    // 이미 계산해서 남겨두는데(aiperf 소스 DegradationKneeDetect 확인), 예전엔 이 파일을
    // 아무도 읽지 않아서 30분 넘게 기다린 스윕 결과를 사용자가 결과 폴더를 직접 뒤져서
    // 찾아야 했다. 실행 화면에서 바로 보여주기 위한 조회 라우트.
    if (req.method === "GET" && p === "/api/sweep-knee") {
      const settings = loadSettings();
      const dir = url.searchParams.get("dir") || "";
      if (!dir) return sendJson(res, 400, { error: "dir이 필요합니다." });
      const artifactRootAbs = path.resolve(ROOT, resolveArtifactRoot(settings));
      const abs = security.resolveInside(artifactRootAbs, dir);
      if (!abs) return sendJson(res, 403, { error: "forbidden" });
      const kneePath = path.join(abs, "sweep_aggregate", "degradation_knee.json");
      if (!fs.existsSync(kneePath)) return sendJson(res, 404, { error: "degradation_knee.json이 없습니다 - 한계점 탐색이 아니었거나 아직 끝나지 않았습니다." });
      try {
        const kneeText = security.readFileInside(artifactRootAbs, kneePath);
        if (kneeText == null) return sendJson(res, 403, { error: "forbidden" });
        const knee = JSON.parse(kneeText);
        return sendJson(res, 200, knee);
      } catch (e) {
        return sendJson(res, 500, { error: `읽기 실패: ${e.message}` });
      }
    }

    // "사용자 몇 명까지 받을 수 있나?" 카드가 이제 쓰는 --search-recipe
    // max-concurrency-under-sla(적응형 탐색)는 sweep_aggregate가 아니라 최상위
    // search_history.json에 결과를 남긴다(직접 실행해서 스키마 확인함): 반복마다
    // {concurrency, throughput(objective), feasible(SLA 통과 여부)}와 최종
    // boundary_summary(feasible_max/infeasible_min), convergence_reason을 담고 있다.
    // 다만 이 파일 자체엔 실제 TTFT ms 값이 없고 "통과/실패" 불리언만 있어서, 반복마다
    // search_iter_NNNN/profile_runs/run_0001/profile_export_aiperf.json을 추가로 열어
    // config.sla_filters[0]이 가리키는 지표(예: time_to_first_token.p95)의 실측값을
    // 덧붙인다 - "몇 명일 때 몇 ms" 그래프를 그리려면 이 값이 필요하다.
    if (req.method === "GET" && p === "/api/search-result") {
      const settings = loadSettings();
      const dir = url.searchParams.get("dir") || "";
      if (!dir) return sendJson(res, 400, { error: "dir이 필요합니다." });
      const artifactRootAbs = path.resolve(ROOT, resolveArtifactRoot(settings));
      const abs = security.resolveInside(artifactRootAbs, dir);
      if (!abs) return sendJson(res, 403, { error: "forbidden" });
      const historyPath = path.join(abs, "search_history.json");
      if (!fs.existsSync(historyPath)) {
        return sendJson(res, 404, { error: "search_history.json이 없습니다 - 적응형 탐색(max-concurrency-under-sla)이 아니었거나 아직 첫 반복이 끝나지 않았습니다." });
      }
      let history;
      try {
        const historyText = security.readFileInside(artifactRootAbs, historyPath);
        if (historyText == null) return sendJson(res, 403, { error: "forbidden" });
        history = JSON.parse(historyText);
      } catch (e) {
        return sendJson(res, 500, { error: `읽기 실패: ${e.message}` });
      }
      const slaFilter = (history.config && Array.isArray(history.config.sla_filters) && history.config.sla_filters[0]) || null;
      const sweptPath = history.boundary_summary && history.boundary_summary.swept_dim_path;
      const points = (history.iterations || []).map((it) => {
        const point = {
          iteration: it.iteration_idx,
          concurrency: sweptPath && it.variation_values ? it.variation_values[sweptPath] : null,
          throughput: Array.isArray(it.objective_values) ? it.objective_values[0] : null,
          feasible: it.feasible,
          slaMetricValue: null,
        };
        if (slaFilter) {
          try {
            const iterJsonPath = path.join(
              abs, `search_iter_${String(it.iteration_idx).padStart(4, "0")}`,
              "profile_runs", "run_0001", "profile_export_aiperf.json"
            );
            const perIterText = security.readFileInside(artifactRootAbs, iterJsonPath);
            if (perIterText != null) {
              const perIter = JSON.parse(perIterText);
              const metricObj = perIter[slaFilter.metric_tag];
              if (metricObj && typeof metricObj[slaFilter.stat] === "number") {
                point.slaMetricValue = metricObj[slaFilter.stat];
              }
            }
          } catch { /* 반복 하나의 상세 지표를 못 읽어도 concurrency/feasible은 이미 있으니 무시 */ }
        }
        return point;
      });
      return sendJson(res, 200, {
        recipe: history.recipe || null,
        maxIterations: history.config ? history.config.max_iterations : null,
        convergenceReason: history.convergence_reason || null,
        slaFilter,
        feasibleMax: history.boundary_summary ? history.boundary_summary.feasible_max : null,
        infeasibleMin: history.boundary_summary ? history.boundary_summary.infeasible_min : null,
        points,
      });
    }

    if (req.method === "GET" && p === "/api/results") {
      const settings = loadSettings();
      const dir = url.searchParams.get("dir") || ".";
      const csvFile = url.searchParams.get("csv");
      // 결과 루트 밖(.., 이름이 비슷한 형제 폴더, 심볼릭 링크/정션)을 막고, CSV는 이 실행 폴더에 실제로
      // 속한 것(폴더 바로 아래 또는 sweep_aggregate/)만 읽는다 - security.js resolveInside/resolveRunCsv.
      const artifactRootAbs = path.resolve(ROOT, settings.artifactRoot);
      const abs = security.resolveInside(artifactRootAbs, dir);
      if (!abs) return sendJson(res, 403, { error: "forbidden" });
      if (!fs.existsSync(abs)) return sendJson(res, 404, { error: "결과 폴더가 없습니다." });
      let targetCsv = csvFile;
      if (!targetCsv) {
        targetCsv = security.listRunCsvFiles(abs).find((f) => !f.includes("/") && !f.includes("timeslices"));
      }
      if (!targetCsv) return sendJson(res, 404, { error: "no csv found" });
      const csvAbs = security.resolveRunCsv(abs, targetCsv);
      if (!csvAbs) return sendJson(res, 403, { error: "이 실행에 속한 CSV가 아닙니다." });
      const csvText = security.readFileInside(artifactRootAbs, csvAbs);
      if (csvText == null) return sendJson(res, 403, { error: "forbidden" });
      let consoleText = null;
      const consoleFile = fs.readdirSync(abs).find((f) => f.endsWith("_console.txt") || f === "profile_export_console.txt");
      if (consoleFile) consoleText = security.maskText(security.readFileInside(artifactRootAbs, path.join(abs, consoleFile)), []);
      // 홈 화면 "오늘 배포로 느려졌나?"로 시작한 실행은 run_config.json에 비교 대상
      // 폴더(comparedAgainstDir)가 남아있다(startRun 주석 참고) - "지난 결과"에서 이
      // 실행을 나중에 다시 열어봐도 종합 분석에 "이건 비교용 재실행이었다"는 걸 알 수
      // 있도록, 있으면 기준 실행의 TTFT/처리량도 같이 조회해서 얹어준다.
      let comparedAgainst = null;
      let selfEnriched = null;
      try {
        const snapshotText = security.readFileInside(artifactRootAbs, path.join(abs, RUN_CONFIG_SNAPSHOT_FILE));
        if (snapshotText != null) {
          const snapshot = JSON.parse(snapshotText);
          if (snapshot.comparedAgainstDir && security.resolveInside(artifactRootAbs, String(snapshot.comparedAgainstDir))) {
            // 두 실행 다 같은 방식(enrichRunSummary, MLflow 기반 p95)으로 뽑아야 서로
            // 비교가 맞는다 - 이 CSV 요약 표는 p50/p90/p99만 있고 p95가 없어서(파서
            // parseSummaryCsv 확인), 비교용 수치는 따로 조회한다.
            const [baseline, current] = await Promise.all([
              enrichRunSummary({ dir: snapshot.comparedAgainstDir, label: snapshot.comparedAgainstDir, mtime: 0 }, settings.artifactRoot),
              enrichRunSummary({ dir, label: dir, mtime: 0 }, settings.artifactRoot),
            ]);
            comparedAgainst = { dir: snapshot.comparedAgainstDir, ttftP95Ms: baseline.ttftP95Ms, tokensPerSec: baseline.tokensPerSec };
            selfEnriched = { ttftP95Ms: current.ttftP95Ms, tokensPerSec: current.tokensPerSec };
          }
        }
      } catch { /* 비교 정보를 못 읽어도 결과 화면 자체는 그대로 보여줘야 한다 */ }
      // 실행 중 화면과 똑같은 이유로(위 readErrorSummary 주석 참고) 지난 결과를 다시 열어봐도
      // 실패 원인이 안 보이면 똑같이 답답하다 - 같은 폴더의 profile_export_aiperf.json을
      // 그대로 재사용한다(라이브 화면과 소스가 동일하니 값도 항상 일치).
      const errorSummary = readErrorSummary(abs);
      return sendJson(res, 200, { ...parseSummaryCsv(csvText), consoleText, comparedAgainst, selfEnriched, errorSummary });
    }

    // "테스트 수행 결과"에서 시간대별 그래프 + 원하는 구간만 잘라보기(그 구간 기준으로
    // 평균/최소/최대 등 통계도 다시 계산)를 지원한다 - 최종 CSV/JSON 요약에는 이미 집계된
    // 통계만 있어서 구간을 못 자르므로, 저장돼 있는 원시 per-request 기록
    // (profile_export.jsonl)을 레코드 단위 그대로 내려준다. 구간 필터링/통계 재계산은
    // 매번 다시 요청할 필요 없이 클라이언트가 이 전체 기록을 한 번 받아서 그 안에서
    // 잘라 다시 계산하게 한다(요청 개수만큼의 레코드라 실행 하나 분량은 충분히 작다).
    if (req.method === "GET" && p === "/api/results/timeseries") {
      const settings = loadSettings();
      const dir = url.searchParams.get("dir") || ".";
      const artifactRootAbs = path.resolve(ROOT, settings.artifactRoot);
      const abs = security.resolveInside(artifactRootAbs, dir);
      if (!abs) return sendJson(res, 403, { error: "forbidden" });
      const jsonlPath = resolveRequestFlowFile(abs);
      if (jsonlPath && !security.resolveInside(artifactRootAbs, path.relative(artifactRootAbs, jsonlPath), { allowRoot: false })) {
        return sendJson(res, 403, { error: "forbidden" });
      }
      if (!jsonlPath) {
        return sendJson(res, 404, { error: "요청 단위 원시 기록(profile_export.jsonl)을 찾을 수 없습니다 - --export-level summary로 실행됐으면 시계열을 재구성할 수 없습니다." });
      }
      // 요청 기록이 십수만 건(수백 MB)이어도 서버가 멈추지 않게: 파일은 스트림으로 한 줄씩 읽고(중간중간
      // 이벤트 루프에 양보), 응답 JSON도 통째로 만들지 않고 레코드 묶음 단위로 나눠 쓴다.
      const units = {};
      const records = [];
      let rangeStartMs = null, rangeEndMs = null;
      try {
        await resultMerger.forEachJsonlRecord(jsonlPath, (r) => {
          if (!resultMerger.isCountedRecord(r)) return;
          const meta = r.metadata || {};
          const startNs = meta.request_start_ns;
          if (typeof startNs !== "number") return;
          const startMs = startNs / 1e6;
          const endNs = meta.request_end_ns;
          const endMs = typeof endNs === "number" ? endNs / 1e6 : startMs;
          if (rangeStartMs == null || startMs < rangeStartMs) rangeStartMs = startMs;
          if (rangeEndMs == null || endMs > rangeEndMs) rangeEndMs = endMs;
          const metricsIn = r.metrics || {};
          const metricsOut = {};
          for (const key of Object.keys(metricsIn)) {
            const m = metricsIn[key];
            if (!m || typeof m.value !== "number") continue;
            metricsOut[key] = m.value;
            if (!(key in units)) units[key] = m.unit || "";
          }
          records.push({ startMs, endMs, metrics: metricsOut });
        });
      } catch (e) {
        return sendJson(res, 500, { error: `기록 파일을 읽는 중 오류: ${e.message}` });
      }
      records.sort((a, b) => a.startMs - b.startMs);
      await resultMerger.yieldToEventLoop();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.write(`{"rangeStartMs":${JSON.stringify(rangeStartMs)},"rangeEndMs":${JSON.stringify(rangeEndMs)},"units":${JSON.stringify(units)},"recordCount":${records.length},"records":[`);
      const CHUNK = 2000;
      for (let k = 0; k < records.length; k += CHUNK) {
        const part = records.slice(k, k + CHUNK).map((r) => JSON.stringify(r)).join(",");
        const ok = res.write((k ? "," : "") + part);
        if (!ok) await new Promise((resolve) => res.once("drain", resolve));
        else await resultMerger.yieldToEventLoop();
        if (res.destroyed) return;
      }
      res.end("]}");
      return;
    }

    if (req.method === "GET") return serveStatic(req, res, p);

    return sendJson(res, 404, { error: "not found" });
  } catch (e) {
    if (res.headersSent) { try { res.end(); } catch {} return; }
    return sendJson(res, e.statusCode || 500, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[control-panel] listening on http://${HOST.includes(":") ? `[${HOST}]` : HOST}:${PORT}`);
  if (accessControl.remoteEnabled) {
    console.log(`[control-panel] 원격 접속 허용(${HOST}) - 다른 PC는 토큰이 있어야 접속할 수 있습니다.`);
    console.log(`[control-panel] 관리자 토큰: ${process.env.CONTROL_PANEL_TOKEN ? "환경변수 CONTROL_PANEL_TOKEN" : accessControl.tokenFile}`);
    console.log(`[control-panel] 접속 주소 예: http://<이 PC 주소>:${PORT}/?access_token=<토큰>`);
  }
});
startScheduleChecker();

// PowerShell/터미널에서 Ctrl+C(SIGINT)로 이 서버를 끄면, spawn으로 띄운 aiperf 자식
// 프로세스는 부모가 죽어도 자동으로 같이 안 죽을 수 있다(특히 Windows에서 콘솔의
// CTRL_C_EVENT가 자식 프로세스까지 항상 확실하게 전달된다는 보장이 없음) - 그러면
// GPU/네트워크를 계속 쓰는 좀비 실행이 백그라운드에 남는다(사용자 보고로 확인된 우려).
// 종료 신호를 받으면 지금 running 상태인 실행을 전부 stopRun()으로 정리하는데, stopRun은
// proc.kill()만 걸고 바로 리턴하는 비동기 요청이라 - 실제 종료 처리(handleExit: 상태 갱신,
// 그리고 "중단하고 현재까지 결과 저장"을 위한 synthesizeCsvIfMissing)는 자식 프로세스가
// 실제로 죽은 뒤 나중에(proc.on("close", ...)) 일어난다. 그래서 kill 시키자마자 바로
// process.exit()하면 그 뒤처리가 실행되기도 전에 서버 자체가 죽어버려서 "중단해도
// 결과가 하나도 저장 안 된다"는 문제가 생긴다(직접 겪어서 확인함 - 최초 구현의 실수).
// handleExit이 run.status를 "running"이 아닌 값으로 바꿔줄 때까지 기다렸다가 종료한다.
function shutdownGracefully(signal) {
  const runningRuns = [...runs.values()].filter((r) => r.status === "running");
  if (!runningRuns.length) { process.exit(0); return; }
  console.log(`[control-panel] ${signal} 받음 - 실행 중인 작업 ${runningRuns.length}개를 정리합니다...`);
  for (const run of runningRuns) stopRun(run);
  const deadline = Date.now() + 8000; // 자식이 안 죽거나 close 이벤트가 안 오는 경우를 대비한 안전장치
  const waitLoop = setInterval(() => {
    const stillRunning = runningRuns.some((r) => r.status === "running");
    if (!stillRunning || Date.now() > deadline) {
      clearInterval(waitLoop);
      process.exit(0);
    }
  }, 200);
}
process.on("SIGINT", () => shutdownGracefully("SIGINT"));
process.on("SIGTERM", () => shutdownGracefully("SIGTERM"));
