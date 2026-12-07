// 번들 start 스크립트(start.ps1 / start.sh)가 매 실행마다 호출: runtime-settings.json의 경로 관련 필드만
// 현재 번들 위치에 맞게 고치고, 나머지(부하발생기 remoteNodes, A2A 에이전트, 저장된 엔드포인트, 토크나이저 매핑,
// 사전테스트 로그 폴더 등 사용자가 저장한 값)는 키 단위로 전부 보존한다.
// 예전 스크립트는 몇 개 키만 골라 다시 쓰는 방식이라, 새로 생긴 키(a2aAgents 등)가 재시작 때마다 사라졌다.
//
//   node merge-runtime-settings.js <runtime-settings.json> <python 경로> <결과 폴더>
const fs = require("fs");
const path = require("path");

const [settingsPath, pythonPath, artifactRoot] = process.argv.slice(2);
if (!settingsPath || !pythonPath || !artifactRoot) {
  console.error("사용법: node merge-runtime-settings.js <runtime-settings.json> <python> <artifactRoot>");
  process.exit(2);
}

let existing = {};
if (fs.existsSync(settingsPath)) {
  try {
    existing = JSON.parse(fs.readFileSync(settingsPath, "utf8").replace(/^﻿/, ""));
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) existing = {};
  } catch (e) {
    // 손상된 파일을 덮어쓰기 전에 보관해 둔다 - 사용자가 등록한 값을 복구할 수 있게.
    const backup = `${settingsPath}.broken-${Date.now()}`;
    try { fs.copyFileSync(settingsPath, backup); } catch {}
    console.error(`runtime-settings.json을 읽지 못해 기본값으로 다시 만듭니다 (원본 보관: ${backup}): ${e.message}`);
    existing = {};
  }
}

const merged = {
  ...existing,
  // 번들 위치가 바뀌어도 항상 맞아야 하는 값만 덮어쓴다.
  runner: { ...(existing.runner || {}), mode: "local", pythonPath },
  artifactRoot,
  mlflowUrl: existing.mlflowUrl || "http://localhost:5000",
};

fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
const tmp = `${settingsPath}.${process.pid}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), "utf8"); // BOM 없는 UTF-8
fs.renameSync(tmp, settingsPath);
