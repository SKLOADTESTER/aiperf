// config({ "model-names": "granite4:350m", streaming: true, ... }) + options-schema.json
// -> argv array for `aiperf profile <argv...>`. One key per schema `primary` flag name
// (leading "--" stripped, kept as-is otherwise) so the client form and the server agree
// on a single naming convention.

const { encodeHeaderArg, decodeHeaderArg } = require("./security");
const path = require("path");
const fs = require("fs");

// 같은 초에 같은 설정으로 두 번 실행해도(스케줄+수동, 분산 노드, 재실행 연타 등) 결과 폴더가 겹치지 않게
// 이 프로세스가 이미 나눠준 폴더 이름을 기억한다. 이미 있거나 나눠준 이름이면 _2, _3...을 붙인다.
const reservedDirs = new Set();
function reserveUniqueDir(dir) {
  let candidate = dir;
  for (let n = 2; reservedDirs.has(path.resolve(candidate)) || fs.existsSync(candidate); n++) {
    candidate = `${dir}_${n}`;
  }
  reservedDirs.add(path.resolve(candidate));
  return candidate;
}
function timestampNow(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

// 목록형 값 나누기. 대부분은 줄바꿈/쉼표로 나누지만, 헤더 값에는 쉼표가 정상적으로 들어간다
// ("Accept: text/html, application/json", "Cookie: a=1, b=2") - 헤더는 줄 단위로만 나눈다. 예전 프리셋처럼
// 한 줄에 "A:1,B:2"로 여러 헤더를 쉼표로 이어 쓴 경우만, 쉼표 뒤가 "이름:" 모양일 때 나눈다.
const HEADER_LIKE_LIST_KEYS = new Set(["header"]);
function splitCommaJoinedHeaders(line) {
  const parts = [];
  let current = "";
  for (const piece of line.split(",")) {
    if (current && /^\s*[A-Za-z0-9!#$%&'*+.^_`|~-]+\s*:/.test(piece)) {
      parts.push(current);
      current = piece;
    } else {
      current = current ? `${current},${piece}` : piece;
    }
  }
  if (current) parts.push(current);
  return parts;
}
function splitListValue(option, raw) {
  const text = String(raw);
  if (HEADER_LIKE_LIST_KEYS.has(keyFor(option))) {
    return text.split(/\r?\n/).flatMap(splitCommaJoinedHeaders).map((s) => s.trim()).filter(Boolean);
  }
  return text.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
}

function keyFor(option) {
  return option.primary.replace(/^--/, "");
}

function negativeFlag(option) {
  return option.flags.find((f) => f !== option.primary && f.startsWith("--no-")) || null;
}

// aiperf는 --output-artifact-dir를 안 주면 model-names + endpoint-type + concurrency로
// 폴더 이름을 자동으로 만들어서, 자기 프로세스의 cwd(=control-panel 폴더) 밑
// "./artifacts"에 쓴다 (aiperf/config/resolution/resolvers.py의 _compute_artifact_name).
// 그런데 "결과 분석" 탭은 설정 탭의 아티팩트 루트 폴더(settings.artifactRoot, 보통
// dist/results)만 스캔하기 때문에, 사용자가 --output-artifact-dir을 직접 안 정하면
// 실행은 성공해도 결과가 그 폴더 밑(control-panel/artifacts)에 생겨서 "결과 분석"
// 탭에는 영원히 안 나타난다. 그래서 사용자가 명시적으로 안 정했을 땐 항상 우리가
// artifactRoot 밑으로 기본값을 채워서 두 위치가 항상 일치하게 한다.
// (부가 효과: Ollama 스타일 태그(granite4:350m)처럼 콜론이 든 모델 이름을 aiperf가
// 다듬지 않고 그대로 폴더 이름에 써서 Windows에서 WinError 267로 죽는 것도 막아준다.)
const WINDOWS_UNSAFE_PATH_CHARS = /[<>:"|?*]/g;

function computeDefaultArtifactDir(config, artifactRoot) {
  if (config["output-artifact-dir"]) return null;
  let baseName;
  if (config["model-names"]) {
    baseName = String(config["model-names"]).split(/[,\n]/)[0].trim();
  } else if (config["config"]) {
    // 레코딩 기반 --config 실행은 model-names가 state.config에 없다(위저드가 --config와
    // 겹치는 개별 플래그들을 일부러 지움 - command-builder.js 위쪽 CONFIG_CONFLICTING_KEYS
    // 주석 참고). model-names가 없으면 여기서 그냥 포기하고 null을 반환했는데, 그러면
    // --output-artifact-dir이 전혀 안 붙어서 aiperf가 지 맘대로 이름을 지어(YAML의 model
    // 필드 + endpoint 기준) control-panel 폴더 밑 "./artifacts"에 써버린다 - 그 폴더는
    // "테스트 수행 결과"가 스캔하는 settings.artifactRoot(보통 dist/artifacts, 즉 여기와는
    // 다른 위치)와 전혀 다르므로 결과가 영원히 안 보이고, 서버의 로그/GPU/MLflow watcher도
    // (전부 run.artifactDir을 미리 알아야 그 폴더를 지켜볼 수 있음) 전부 조용히 무동작한다
    // - 실제로 재현/확인된 버그. --config로 쓴 YAML 파일 이름을 대신 폴더 이름 베이스로 쓴다.
    baseName = path.basename(String(config["config"])).replace(/\.ya?ml$/i, "");
  } else {
    return null;
  }
  const safeModel = baseName.replace(WINDOWS_UNSAFE_PATH_CHARS, "-");
  // endpoint-type/concurrency도 최대한 붙여서, 같은 모델을 다른 동시성으로 여러 번
  // 돌렸을 때 결과 폴더가 서로 안 겹치게 한다 (완전한 충돌 방지는 아니고, aiperf
  // 자체 자동 이름이 반영하는 조합까지만 - 그 이상은 구분 안 됨).
  const parts = [safeModel];
  if (config["endpoint-type"]) parts.push(String(config["endpoint-type"]));
  if (config["concurrency"]) parts.push(`concurrency${config["concurrency"]}`);
  const name = parts.join("-");
  return artifactRoot ? path.join(artifactRoot, name) : path.join("artifacts", name);
}

// "실행마다 새 폴더" 옵션 - --output-artifact-dir이 이미 있어도(사용자가 직접 지정했든,
// 위 computeDefaultArtifactDir이 채웠든) 그 밑에 <profile-export-prefix>_<실행시각> 폴더를
// 하나 더 만들어서, 같은 output-artifact-dir을 그대로 두고 여러 번 실행해도 결과가 서로
// 안 겹치고 매번 새 폴더에 쌓이게 한다.
function applyAutoTimestampFolder(config, enabled, reserve = true) {
  if (!enabled || !config["output-artifact-dir"]) return config;
  const base = String(config["profile-export-prefix"] || config["profile-export-file"] || "run")
    .replace(WINDOWS_UNSAFE_PATH_CHARS, "-");
  const wanted = path.join(config["output-artifact-dir"], `${base}_${timestampNow()}`);
  // 미리보기는 이름을 예약하지 않는다(미리보기를 여러 번 그려도 실제 실행 폴더 번호가 밀리지 않게).
  const dir = reserve ? reserveUniqueDir(wanted) : wanted;
  return { ...config, "output-artifact-dir": dir };
}

// --config(레코딩 기반 YAML)가 있으면 그 안에 이미 endpoint/dataset 섹션이 통째로
// 들어있어서, 같은 내용을 CLI 플래그로 또 넘겨도 aiperf는 --config 쪽을 그대로 쓰고
// CLI 값은 조용히 무시한다(recording-analyzer.js/buildRecordedYamlClient 주석 및 실측으로
// 이미 확인된 내용) - "파일에 여러 질의를 넣었는데 레코딩된 것 하나만 나간다"는 문제가
// 바로 이 조합(--config와 --input-file을 같이 보냄) 때문에 실제로 재현됐다. 위저드가
// "이 설정 사용하기" 클릭 시점에 이 키들을 지워주지만, 그 뒤 사용자가 3단계에서 데이터
// 소스 카드를 바꾸거나 파일 경로를 다시 입력하면 이 키들이 다시 채워질 수 있고, 그럴 때마다
// 매번 지워주는 로직을 UI 쪽 곳곳에 흩어두는 대신 - 명령어를 실제로 만드는 이 한 곳에서
// "--config가 있으면 이 키들은 절대 같이 안 나간다"를 강제해서 어느 화면/경로로 이 상태에
// 들어오든 항상 정확한 명령어가 나가게 한다.
const CONFIG_CONFLICTING_KEYS = [
  "url", "custom-endpoint", "endpoint-type", "header", "api-key", "model-names",
  "input-file", "custom-dataset-type", "dataset-sampling-strategy",
];

function buildArgs(schema, config, artifactRoot, autoTimestampFolder, opts = {}) {
  if (config["config"]) {
    const stripped = { ...config };
    for (const key of CONFIG_CONFLICTING_KEYS) delete stripped[key];
    config = stripped;
  }
  const defaultDir = computeDefaultArtifactDir(config, artifactRoot);
  if (defaultDir) config = { ...config, "output-artifact-dir": defaultDir };
  config = applyAutoTimestampFolder(config, autoTimestampFolder, opts.reserveDir !== false);
  const args = [];
  const allOptions = schema.flatMap((c) => c.options);

  for (const option of allOptions) {
    const key = keyFor(option);
    if (!(key in config)) continue;
    const raw = config[key];
    if (raw === null || raw === undefined || raw === "") continue;

    if (option.type === "boolean") {
      const wantTrue = raw === true || raw === "true";
      // 기본값이 없는 3상태 불리언(--auto-plot 등: 미지정이면 aiperf가 결정)은 사용자가
      // true/false를 골랐다면 어느 쪽이든 명시적으로 내보낸다.
      const triState = option.default === null || option.default === undefined;
      const defaultTrue = option.default === "True";
      if (!triState && wantTrue === defaultTrue) continue; // matches default, nothing to emit
      if (wantTrue) {
        args.push(option.primary);
      } else {
        const neg = negativeFlag(option);
        if (neg) args.push(neg);
        // else: no way to explicitly disable a plain store_true flag - skip
      }
      continue;
    }

    if (option.type === "list" || option.type === "list-default") {
      const items = Array.isArray(raw) ? raw : splitListValue(option, raw);
      const isHeader = HEADER_LIKE_LIST_KEYS.has(keyFor(option));
      for (const item of items) {
        args.push(option.primary, isHeader ? encodeHeaderArg(item) : item);
      }
      continue;
    }

    // string / number / select
    // 앞뒤 공백은 실수로 붙기 쉽고(복사-붙여넣기 등), --custom-endpoint/--header 같은 값에
    // 공백이 섞이면 aiperf가 보내는 실제 요청 경로/헤더 값이 미묘하게 달라져서 대상 서버가
    // 404 등으로 거부하는데 원인을 알아채기 매우 어렵다 - 항상 trim해서 이 클래스의 버그를 원천 차단.
    const trimmed = String(raw).trim();
    if (trimmed === "") continue;
    args.push(option.primary, trimmed);
  }

  return args;
}

// buildArgs의 역방향 - 사용자가 "최종 명령어"를 직접 고쳐서(commandOverride) 실행했을 때,
// 실행 화면의 부하 프로파일 그래프가 그 실제로 실행 중인 argv를 반영하게 하려면 원래의
// (수정 전) 구조화된 config 객체로는 안 된다(수정한 텍스트와 더 이상 일치하지 않음).
// 스키마를 기준으로 argv를 다시 config 맵으로 되돌린다 - 모르는 플래그는 그냥 건너뛴다
// (다음 토큰까지 잘못 삼키면 그 다음 실제 플래그를 놓칠 수 있어서, 값을 소비하지 않는 쪽이 더 안전).
function configFromArgs(schema, args) {
  const allOptions = schema.flatMap((c) => c.options);
  const byFlag = new Map();
  for (const option of allOptions) {
    for (const f of option.flags) byFlag.set(f, option);
  }
  const config = {};
  let i = 0;
  while (i < args.length) {
    const option = byFlag.get(args[i]);
    if (!option) { i++; continue; }
    const key = keyFor(option);
    if (option.type === "boolean") {
      config[key] = args[i] === option.primary ? "true" : "false";
      i++;
      continue;
    }
    const value = args[i + 1];
    if (value === undefined) { i++; continue; }
    if (option.type === "list" || option.type === "list-default") {
      // 헤더는 값에 쉼표가 들어갈 수 있어 줄바꿈으로 잇는다(splitListValue와 짝).
      const isHeader = HEADER_LIKE_LIST_KEYS.has(key);
      const sep = isHeader ? "\n" : ",";
      // JSON 형태 헤더({"이름":"값"})는 화면 입력 형태("이름: 값" 줄)로 되돌린다.
      const decoded = isHeader && String(value).trim().startsWith("{") ? decodeHeaderArg(value) : null;
      const text = decoded ? decoded.map((h) => `${h.name}: ${h.value}`).join("\n") : value;
      config[key] = config[key] ? `${config[key]}${sep}${text}` : text;
    } else {
      config[key] = value;
    }
    i += 2;
  }
  return config;
}

function buildCommandPreview(schema, config, runner, artifactRoot, autoTimestampFolder) {
  const args = buildArgs(schema, config, artifactRoot, autoTimestampFolder, { reserveDir: false });
  const pythonPath = (runner && runner.pythonPath) || "python";
  if (runner && runner.mode === "docker") {
    return [
      "docker", "compose",
      "-f", runner.dockerComposeFile || "docker-compose.yml",
      "exec", "-T", runner.dockerService || "aiperf",
      pythonPath, "-m", "aiperf", "profile", ...args,
    ];
  }
  return [pythonPath, "-m", "aiperf", "profile", ...args];
}

module.exports = { buildArgs, buildCommandPreview, configFromArgs, keyFor, negativeFlag, reserveUniqueDir, timestampNow, splitListValue };
