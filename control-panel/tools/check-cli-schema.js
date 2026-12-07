// 번들/설치된 aiperf CLI가 제어판 UI 옵션 스키마(data/options-schema.json)와 맞는지 검사한다.
// 맞지 않으면 종료 코드 1 - 빌드 스크립트가 이걸로 빌드를 실패시킨다.
//
//   node tools/check-cli-schema.js <python 실행 파일> [--schema <json>] [--lock <requirements-lock.txt>]
//
// 검사 항목
//  1) 설치된 aiperf 버전 == requirements-lock.txt의 aiperf==X
//  2) `aiperf profile --help`(넓은 COLUMNS)를 parse-help.js로 파싱한 플래그 집합 == 스키마의 플래그 집합
//     (UI가 보내는 플래그를 CLI가 모르면 실행이 깨지고, CLI의 새 플래그를 UI가 모르면 스키마가 낡은 것)
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const HERE = __dirname;
const DATA = path.join(HERE, "..", "data");

function parseArgv(argv) {
  const out = { python: null, schema: path.join(DATA, "options-schema.json"), lock: path.join(DATA, "requirements-lock.txt") };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--schema") out.schema = argv[++i];
    else if (argv[i] === "--lock") out.lock = argv[++i];
    else if (!out.python) out.python = argv[i];
  }
  return out;
}

function flagSet(schema) {
  const set = new Set();
  for (const cat of schema) for (const opt of cat.options) for (const f of opt.flags || [opt.primary]) {
    if (/^--/.test(f) && !/^--no-/.test(f)) set.add(f);
  }
  return set;
}

function runPy(python, args) {
  const env = { ...process.env, COLUMNS: "250", NO_COLOR: "1", TERM: "dumb", PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
  const r = spawnSync(python, args, { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 180000, windowsHide: true });
  if (r.error) throw r.error;
  return r;
}

function main() {
  const opt = parseArgv(process.argv.slice(2));
  if (!opt.python) { console.error("사용법: node check-cli-schema.js <python> [--schema f] [--lock f]"); process.exit(2); }
  const problems = [];

  const lockText = fs.readFileSync(opt.lock, "utf8");
  const m = /^aiperf==([^\s;#]+)/m.exec(lockText);
  const expected = m ? m[1] : null;
  const vr = runPy(opt.python, ["-c", "import importlib.metadata as m; print(m.version('aiperf'))"]);
  const installed = (vr.stdout || "").trim();
  if (vr.status !== 0 || !installed) problems.push(`aiperf 버전 확인 실패: ${(vr.stderr || "").trim().slice(-500)}`);
  else if (expected && installed !== expected) problems.push(`aiperf 버전 불일치: 설치=${installed}, requirements-lock=${expected}`);
  console.log(`aiperf 설치 버전: ${installed || "?"} / 기대 버전: ${expected || "?"}`);

  const hr = runPy(opt.python, ["-m", "aiperf", "profile", "--help"]);
  if (hr.status !== 0 || !hr.stdout) {
    problems.push(`aiperf profile --help 실행 실패 (code ${hr.status}): ${(hr.stderr || "").trim().slice(-500)}`);
  } else {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cp-schema-check-"));
    try {
      const helpFile = path.join(tmp, "help.txt");
      const outFile = path.join(tmp, "schema.json");
      fs.writeFileSync(helpFile, hr.stdout, "utf8");
      const pr = spawnSync(process.execPath, [path.join(HERE, "parse-help.js"), helpFile, outFile], { encoding: "utf8" });
      if (pr.status !== 0) problems.push(`parse-help.js 실패: ${pr.stderr}`);
      else {
        const cli = flagSet(JSON.parse(fs.readFileSync(outFile, "utf8")));
        const ui = flagSet(JSON.parse(fs.readFileSync(opt.schema, "utf8")));
        const uiOnly = [...ui].filter((f) => !cli.has(f)).sort();
        const cliOnly = [...cli].filter((f) => !ui.has(f)).sort();
        console.log(`플래그 수: CLI ${cli.size} / UI 스키마 ${ui.size}`);
        if (cli.size === 0) problems.push("--help에서 플래그를 하나도 읽지 못했습니다 (출력 형식 변경?)");
        if (uiOnly.length) problems.push(`UI 스키마에는 있지만 CLI가 모르는 플래그 ${uiOnly.length}개: ${uiOnly.join(" ")}`);
        if (cliOnly.length) problems.push(`CLI에는 있지만 UI 스키마에 없는 플래그 ${cliOnly.length}개: ${cliOnly.join(" ")}`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  if (problems.length) {
    console.error("CLI/UI 스키마 검사 실패:\n  - " + problems.join("\n  - "));
    console.error("aiperf 버전을 바꿨다면 README의 '스키마 다시 만들기' 절차로 options-schema.json을 갱신하세요.");
    process.exit(1);
  }
  console.log("CLI/UI 스키마 검사 통과");
}

main();
