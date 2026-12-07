// config-ramp.js - 녹화 기반 실행(--config YAML)에서 "램프업(--concurrency-ramp-duration)"이 실제로 적용되게 해주는
// 실행 직전 변환기.
//
// 배경: --config(YAML)와 같이 넘긴 --concurrency-ramp-duration은 aiperf가 조용히 무시한다(실측: 동시성 12 +
// 램프업 12초를 --config와 같이 주면 첫 초부터 12명이 전부 동시에 호출). 반면 --concurrency/--benchmark-duration은
// 정상적으로 덮어써진다. YAML의 phases.concurrency_ramp에 직접 넣으면 선형으로 1명부터 늘어난다(실측 확인).
// 그래서 실행 직전 argv에서, 원본 YAML을 복사해 phases에 concurrency_ramp를 넣은 파생 YAML로 --config를 바꿔치기한다.
// 화면의 부하 그래프는 램프업대로 그려주는데 실제 부하는 전원 즉시 투입이라 모니터링 도구에서 시작과 동시에 전체
// 유저가 호출되는 것으로 보이던 문제의 원인이다.
//
// YAML 파서가 번들에 없어서 줄 단위로 패치한다. 녹화 YAML은 우리가 만든 고정 구조라 안전하지만, 사용자가 직접
// 만든 YAML이 예상과 다르면 조용히 넘기지 않고 이유를 info.warning으로 돌려줘 실행 로그에 남긴다.

const fs = require("fs");
const path = require("path");

const CONFIG_FLAGS = ["--config", "-f"];
const RAMP_FLAG = "--concurrency-ramp-duration";

function lastIndexOfAny(args, names) {
  let idx = -1;
  for (const n of names) idx = Math.max(idx, args.lastIndexOf(n));
  return idx;
}

function flagValue(args, names) {
  const idx = lastIndexOfAny(args, names);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : null;
}

function indentOf(line) {
  return line.match(/^[ \t]*/)[0].length;
}

// phases 블록에 concurrency_ramp: <초>를 넣거나 값을 바꾼다. 못 하면 { reason }을 돌려준다.
function patchPhasesRamp(text, rampSeconds) {
  const hasBom = text.charCodeAt(0) === 0xfeff;
  const body = hasBom ? text.slice(1) : text;
  const nl = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(/\r?\n/);

  const phasesIdx = lines.findIndex((l) => /^[ \t]*phases:[ \t]*(#.*)?$/.test(l));
  if (phasesIdx === -1) return { reason: "YAML에 phases 항목이 없거나 한 줄 형식({...})입니다" };
  const phasesIndent = indentOf(lines[phasesIdx]);

  let childIndent = null;
  let end = lines.length;
  for (let i = phasesIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || /^[ \t]*#/.test(l)) continue;
    const ind = indentOf(l);
    if (ind <= phasesIndent) { end = i; break; }
    if (childIndent === null) {
      childIndent = ind;
      if (l.trim().startsWith("-")) return { reason: "phases가 여러 단계(목록) 형식이라 자동으로 고칠 수 없습니다" };
    }
  }
  if (childIndent === null) return { reason: "phases 아래에 설정이 없습니다" };

  let rampLine = -1;
  for (let i = phasesIdx + 1; i < end; i++) {
    const l = lines[i];
    if (!l.trim() || /^[ \t]*#/.test(l) || indentOf(l) !== childIndent) continue;
    const t = l.trim();
    const typeMatch = /^type:[ \t]*["']?([\w-]+)["']?/.exec(t);
    if (typeMatch && typeMatch[1] !== "concurrency") {
      return { reason: `phases.type이 "${typeMatch[1]}"라 동시성 램프업(concurrency_ramp)을 쓸 수 없습니다` };
    }
    if (/^concurrency_ramp[ \t]*:/.test(t)) rampLine = i;
  }

  const newLine = " ".repeat(childIndent) + `concurrency_ramp: ${rampSeconds}`;
  if (rampLine !== -1) {
    let removeTo = rampLine + 1; // 값이 하위 매핑({duration, strategy})이면 그 줄들도 같이 교체
    while (removeTo < end && (!lines[removeTo].trim() || indentOf(lines[removeTo]) > childIndent)) removeTo++;
    lines.splice(rampLine, removeTo - rampLine, newLine);
  } else {
    lines.splice(phasesIdx + 1, 0, newLine);
  }
  return { text: (hasBom ? "﻿" : "") + lines.join(nl) };
}

function writeDerived(originalPath, artifactDir, fileNameBase, content) {
  // 원본 옆에 두는 게 우선: aiperf는 YAML 안의 상대 경로(dataset.path 등)를 YAML 파일이 있는 폴더 기준으로 해석하므로
  // (aiperf/config/loader/core.py source_dir) 다른 폴더로 옮기면 상대 경로가 깨질 수 있다.
  const candidates = [path.join(path.dirname(originalPath), fileNameBase)];
  if (artifactDir) candidates.push(path.join(artifactDir, fileNameBase));
  for (const target of candidates) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, "utf8");
      return target;
    } catch { /* 읽기 전용 폴더 등 - 다음 후보 */ }
  }
  return null;
}

// args: aiperf profile 뒤에 붙는 argv 배열. 반환: { args, info } (info: null | { rampSeconds, file } | { warning })
function applyRampToConfigYaml(args, { rootDir, artifactDir } = {}) {
  const cfgIdx = lastIndexOfAny(args, CONFIG_FLAGS);
  if (cfgIdx === -1 || cfgIdx + 1 >= args.length) return { args, info: null };
  if (args.includes("--request-rate")) return { args, info: null }; // 요청률 모드는 이 변환의 대상이 아님

  const ramp = Number(flagValue(args, [RAMP_FLAG]));
  if (!Number.isFinite(ramp) || ramp <= 0) return { args, info: null };
  const concurrency = Number(flagValue(args, ["--concurrency"]));
  if (!Number.isFinite(concurrency) || concurrency <= 1) return { args, info: null }; // 1명이면 램프업이 의미 없음

  const configPath = path.resolve(rootDir || process.cwd(), args[cfgIdx + 1]);
  let text;
  try {
    text = fs.readFileSync(configPath, "utf8");
  } catch (e) {
    return { args, info: { warning: `램프업을 적용하려고 설정 파일을 읽지 못했습니다(${e.code || e.message}) - 램프업 없이 실행될 수 있습니다.` } };
  }

  const patched = patchPhasesRamp(text, ramp);
  if (patched.reason) {
    return { args, info: { warning: `설정 파일(--config)에서는 램프업 옵션이 무시되는데, ${patched.reason}. 램프업 ${ramp}초가 적용되지 않고 전체 ${concurrency}명이 시작과 동시에 투입될 수 있습니다.` } };
  }

  const base = path.basename(configPath).replace(/\.ya?ml$/i, "");
  const derived = writeDerived(configPath, artifactDir, `${base}.ramp${ramp}.yaml`, patched.text);
  if (!derived) {
    return { args, info: { warning: `램프업을 넣은 설정 파일을 저장하지 못했습니다 - 램프업 ${ramp}초가 적용되지 않고 전체 ${concurrency}명이 시작과 동시에 투입될 수 있습니다.` } };
  }
  const out = args.slice();
  out[cfgIdx + 1] = derived;
  return { args: out, info: { rampSeconds: ramp, concurrency, file: derived } };
}

function describeInfo(info) {
  if (!info) return "";
  if (info.warning) return `[control-panel] 경고: ${info.warning}\n`;
  return `[control-panel] 램프업: --config 실행에서는 --concurrency-ramp-duration이 무시되므로, 설정 파일 복사본(${info.file})의 phases에 concurrency_ramp: ${info.rampSeconds}를 넣어 ${info.rampSeconds}초 동안 1명에서 ${info.concurrency}명까지 늘립니다.\n`;
}

module.exports = { applyRampToConfigYaml, patchPhasesRamp, describeInfo };
