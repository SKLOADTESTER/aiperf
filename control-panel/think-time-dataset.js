// think-time-dataset.js - "Think Time"(위저드 2단계)을 파일 데이터셋(--input-file)에서도 쓸 수 있게
// 해주는 실행 직전 변환기.
//
// 배경: aiperf에는 "요청 완료 후 N초 쉬었다가 다음 요청" 같은 옵션이 따로 없어서, 위저드의 Think Time은
// 멀티턴 옵션(--conversation-turn-mean/-stddev/-delay-mean)을 빌려 "가상 사용자 1명 = 긴 멀티턴
// 대화 1개"로 표현한다. 그런데 aiperf는 이 옵션들을 합성(synthetic) 데이터셋에서만 허용하고
// --input-file과 같이 쓰면 "is only supported with synthetic datasets" 오류로 시작 자체를 거부한다
// (aiperf/config/flags/_converter_dataset.py _reject_file_dataset_incompatible). 대신 aiperf의
// single_turn 파일 형식은 줄마다 session_id(같은 세션은 순차 전송)와 delay(그 턴 전 대기 ms)를
// 지원하므로, 사용자 파일의 줄들을 N개씩 한 세션으로 묶고 두 번째 줄부터 delay를 넣은 파생 파일을
// 만들어 --input-file로 대신 넘기면 같은 효과를 낸다.
//
// 이 변환은 "실행 직전 argv 배열" 단계에서 한 번만 한다 - 위저드가 만든 config든, 사용자가 "최종
// 명령어"를 직접 고친 commandOverride든, 저장된 스냅샷 재실행이든 결국 argv로 모이기 때문에 한 곳에서
// 모든 경로를 덮는다.

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const TURN_MEAN_FLAGS = ["--conversation-turn-mean", "--session-turns-mean"];
const TURN_STDDEV_FLAGS = ["--conversation-turn-stddev", "--session-turns-stddev"];
const DELAY_MEAN_FLAGS = ["--conversation-turn-delay-mean"];
const DELAY_STDDEV_FLAGS = ["--conversation-turn-delay-stddev"];
const DELAY_RATIO_FLAGS = ["--conversation-turn-delay-ratio"];
const ALL_TURN_FLAGS = [...TURN_MEAN_FLAGS, ...TURN_STDDEV_FLAGS, ...DELAY_MEAN_FLAGS, ...DELAY_STDDEV_FLAGS, ...DELAY_RATIO_FLAGS];

// 통째로 메모리에 올려 줄 단위로 다시 묶는 방식이라 상한을 둔다(Node 문자열 한계 ~512MB보다 안전하게).
const MAX_SOURCE_BYTES = 256 * 1024 * 1024;
const MODALITY_KEYS = ["text", "texts", "image", "images", "audio", "audios", "video", "videos"];
// 결과 폴더에 저장되는 파생 데이터셋 파일 이름. 같은 폴더에는 aiperf의 요청별 기록(.jsonl)도 있어서, 결과
// 파일을 이름으로 찾는 쪽(server.js resolveRequestFlowFile)이 이 파일을 요청 기록으로 오인하지 않게 상수로 공유한다.
const DERIVED_DATASET_FILE = "dataset_think_time.jsonl";
// 이미 세션/시간 정보를 가진 줄이면 우리가 넣는 session_id/delay와 충돌한다(aiperf는 timestamp와
// delay를 같이 못 쓴다) - 자동 변환하지 않고 이유를 알려준다.
const CONFLICTING_ROW_KEYS = ["session_id", "delay", "timestamp", "turns"];

class ThinkTimeError extends Error {
  constructor(message) {
    super(message);
    this.name = "ThinkTimeError";
    this.isThinkTimeError = true; // instanceof는 모듈 경계에서 헷갈릴 수 있어 플래그로도 구분
  }
}

// 같은 플래그가 여러 번 있으면 마지막 값이 이긴다(server.js extractArgValue와 같은 규칙).
function flagValue(args, names) {
  let idx = -1;
  for (const n of names) idx = Math.max(idx, args.lastIndexOf(n));
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : null;
}

function hasAnyFlag(args, names) {
  return names.some((n) => args.includes(n));
}

function stripFlagsWithValue(args, names) {
  const set = new Set(names);
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (set.has(args[i])) { i++; continue; }
    out.push(args[i]);
  }
  return out;
}

function replaceFlagValue(args, name, value) {
  const out = args.slice();
  const idx = out.lastIndexOf(name);
  if (idx !== -1 && idx + 1 < out.length) out[idx + 1] = value;
  return out;
}

function numberOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

// 원본 줄 배열 -> 세션으로 묶은 줄 배열. 세션 수는 ceil(줄 수 / turns)이고, 마지막 세션이 모자라면
// 파일 앞부분으로 돌아가(wrap) 채워서 모든 세션이 정확히 turns턴이 되게 한다 - 짧은 세션이 섞이면 그
// 가상 사용자만 일찍 끝나 새 세션의 "첫 턴"(대기 없음)이 몰려서 pacing이 흐트러진다.
function buildSessionRows(rows, turns, delayMs) {
  const n = rows.length;
  const sessions = Math.ceil(n / turns);
  const out = [];
  for (let s = 0; s < sessions; s++) {
    const sessionId = "think-" + String(s + 1).padStart(String(sessions).length, "0");
    for (let j = 0; j < turns; j++) {
      const row = { ...rows[(s * turns + j) % n], session_id: sessionId };
      if (j > 0 && delayMs > 0) row.delay = delayMs;
      out.push(row);
    }
  }
  return { rows: out, sessions };
}

function readSourceRows(absPath) {
  let stat;
  try { stat = fs.statSync(absPath); } catch (e) {
    throw new ThinkTimeError(`Think Time 변환을 위해 데이터셋 파일을 열 수 없습니다: ${absPath} (${e.message})`);
  }
  if (!stat.isFile()) throw new ThinkTimeError(`--input-file이 파일이 아닙니다: ${absPath}`);
  if (stat.size > MAX_SOURCE_BYTES) {
    throw new ThinkTimeError(`데이터셋 파일이 너무 커서(${Math.round(stat.size / 1048576)}MB) Think Time 자동 변환을 할 수 없습니다(상한 ${MAX_SOURCE_BYTES / 1048576}MB). 파일을 줄이거나 Think Time을 끄세요.`);
  }
  let text = fs.readFileSync(absPath, "utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const lineNo = i + 1;
    let obj;
    try { obj = JSON.parse(lines[i]); } catch (e) {
      throw new ThinkTimeError(`데이터셋 ${lineNo}번째 줄이 올바른 JSON이 아닙니다(${e.message}).`);
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      throw new ThinkTimeError(`데이터셋 ${lineNo}번째 줄이 JSON 객체가 아닙니다.`);
    }
    const conflict = CONFLICTING_ROW_KEYS.find((k) => k in obj);
    if (conflict) {
      throw new ThinkTimeError(
        `데이터셋 ${lineNo}번째 줄에 이미 "${conflict}" 항목이 있어 Think Time으로 자동 변환할 수 없습니다 ` +
        `(이 파일은 이미 세션/지연/멀티턴 정보를 담고 있음). Think Time을 끄거나, 파일 안에 원하는 delay를 직접 넣으세요.`
      );
    }
    if (!MODALITY_KEYS.some((k) => k in obj)) {
      throw new ThinkTimeError(`데이터셋 ${lineNo}번째 줄에 text/image/audio/video 항목이 없어 single_turn 형식이 아닙니다.`);
    }
    rows.push(obj);
  }
  if (rows.length === 0) throw new ThinkTimeError("데이터셋 파일에 데이터 줄이 하나도 없습니다.");
  return rows;
}

// argv에 --input-file과 --conversation-turn-* 이 같이 있을 때만 동작한다(그 외엔 args를 그대로 돌려줌).
// 반환: { args: 새 argv, info: null | {sourceRows, sessions, turns, delayMs, outPath} }
function applyThinkTimeToFileDataset(args, { rootDir, artifactDir } = {}) {
  // 주의: -f는 --input-file이 아니라 --config의 축약이다(options-schema) - --input-file만 본다.
  const inputFile = flagValue(args, ["--input-file"]);
  if (!inputFile || !hasAnyFlag(args, ALL_TURN_FLAGS)) return { args, info: null };

  const datasetType = flagValue(args, ["--custom-dataset-type"]);
  if (datasetType && datasetType.toLowerCase().replace(/-/g, "_") !== "single_turn") {
    throw new ThinkTimeError(
      `Think Time(멀티턴 옵션)은 --custom-dataset-type ${datasetType} 데이터셋에는 자동 변환을 지원하지 않습니다 ` +
      `(single-turn 형식만 지원). Think Time을 끄거나 파일 안에 세션/delay를 직접 넣으세요.`
    );
  }

  const turnMean = numberOrNull(flagValue(args, TURN_MEAN_FLAGS));
  const turnStddev = numberOrNull(flagValue(args, TURN_STDDEV_FLAGS));
  const delayMean = numberOrNull(flagValue(args, DELAY_MEAN_FLAGS));
  const delayStddev = numberOrNull(flagValue(args, DELAY_STDDEV_FLAGS));
  const delayRatio = numberOrNull(flagValue(args, DELAY_RATIO_FLAGS));
  for (const [name, v] of [["턴 수", turnMean], ["턴 수 표준편차", turnStddev], ["턴 간 지연", delayMean], ["턴 간 지연 표준편차", delayStddev], ["지연 배율", delayRatio]]) {
    if (Number.isNaN(v)) throw new ThinkTimeError(`Think Time 옵션 값(${name})이 숫자가 아닙니다.`);
  }
  if ((turnStddev || 0) !== 0 || (delayStddev || 0) !== 0 || (delayRatio !== null && delayRatio !== 1)) {
    throw new ThinkTimeError(
      "파일 데이터셋에서는 --conversation-turn-stddev / --conversation-turn-delay-stddev / --conversation-turn-delay-ratio를 " +
      "지원하지 않습니다(턴 수와 턴 간 지연을 고정값으로만 변환). 해당 옵션을 빼거나 Think Time을 끄세요."
    );
  }

  const turns = Math.round(turnMean === null ? 1 : turnMean);
  const stripped = stripFlagsWithValue(args, ALL_TURN_FLAGS);
  // 1턴이면 "대화"가 아니라 파일 줄 그대로가 이미 그 동작 - 옵션만 걷어내면 같은 결과다.
  if (turns <= 1) return { args: stripped, info: null };

  const delayMs = Math.max(0, Math.round(delayMean === null ? 0 : delayMean));
  const srcAbs = path.resolve(rootDir || process.cwd(), inputFile);
  const rows = readSourceRows(srcAbs);
  const { rows: outRows, sessions } = buildSessionRows(rows, turns, delayMs);

  const outDir = artifactDir || path.join(os.tmpdir(), "aiperf-think-time-" + crypto.randomBytes(4).toString("hex"));
  const outPath = path.join(outDir, DERIVED_DATASET_FILE);
  try {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outPath, outRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  } catch (e) {
    throw new ThinkTimeError(`Think Time용 변환 데이터셋을 쓰지 못했습니다: ${outPath} (${e.message})`);
  }

  return {
    args: replaceFlagValue(stripped, "--input-file", outPath),
    info: { sourceRows: rows.length, sessions, turns, delayMs, outPath },
  };
}

function describeInfo(info) {
  return `[control-panel] Think Time: 파일 데이터셋 ${info.sourceRows}줄을 ${info.sessions}개 세션(세션당 ${info.turns}턴, 턴 사이 ${info.delayMs}ms 대기)으로 묶어 변환했습니다 → ${info.outPath}\n`;
}

module.exports = { applyThinkTimeToFileDataset, buildSessionRows, describeInfo, ThinkTimeError, DERIVED_DATASET_FILE };
