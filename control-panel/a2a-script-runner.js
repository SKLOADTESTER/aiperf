// a2a-script-runner.js - A2A 요청 스크립트(agentConfig.requestScript)를 제어판 서버와 다른 프로세스에서 돌린다.
//
// a2a-proxy.js가 이 파일을 child_process.fork로 띄운다. Node 권한 모델(--permission /
// --experimental-permission)을 켜고 "첨부 파일 폴더"와 이 파일 자신만 읽기 허용으로 넘기므로, 이 프로세스는
// 그 밖의 파일을 읽거나 쓰지 못하고 다른 프로세스·워커를 띄우지 못한다. 스크립트가 무한 루프에 빠지면
// 부모(a2a-proxy.js)가 제한 시간 뒤 이 프로세스를 통째로 종료한다 - 같은 프로세스 안에서 Promise.race로
// 시간 제한을 걸면 동기 무한 루프는 이벤트 루프 자체를 막아 제한이 동작하지 않았다.
//
// 메시지 형식
//   부모 -> 자식: { id, source, text, requestBody, attachmentDir }
//   자식 -> 부모: { id, ok: true, result } | { id, ok: false, error }
const vm = require("vm");
const fs = require("fs");
const fsPromises = require("fs/promises");
const path = require("path");

const fnCache = new Map(); // source -> function
const fileCache = new Map(); // 절대경로 -> Promise<base64>

function compile(source) {
  if (fnCache.has(source)) return fnCache.get(source);
  const sandbox = Object.create(null);
  vm.createContext(sandbox);
  const wrapped = `(function() {\nreturn (\n${source}\n);\n})()`;
  let fn;
  try {
    fn = vm.runInContext(wrapped, sandbox, { timeout: 1000, displayErrors: true });
  } catch (e) {
    throw new Error(`요청 스크립트 문법 오류: ${e.message}`);
  }
  if (typeof fn !== "function") {
    throw new Error(`요청 스크립트는 함수여야 합니다 (예: (text, ctx) => ({...})) - 현재 값의 타입: ${typeof fn}`);
  }
  fnCache.set(source, fn);
  return fn;
}

function isWithin(root, child) {
  const rel = path.relative(root, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function makeReadFileBase64(attachmentDir) {
  const root = path.resolve(attachmentDir);
  return function readFileBase64(filePath) {
    const abs = path.resolve(root, String(filePath));
    if (!isWithin(root, abs)) {
      return Promise.reject(new Error(`요청 스크립트는 첨부 파일 폴더(${root}) 안의 파일만 읽을 수 있습니다: ${filePath}`));
    }
    if (!fileCache.has(abs)) {
      const p = (async () => {
        // 링크·정션으로 폴더 밖을 가리키는 경우도 막는다(권한 모델이 한 번 더 막지만 메시지를 분명히 하려고).
        let real;
        try { real = await fsPromises.realpath(abs); } catch (e) { throw new Error(`파일이 없습니다: ${abs}`); }
        let realRoot = root;
        try { realRoot = fs.realpathSync.native(root); } catch {}
        if (!isWithin(realRoot, real)) throw new Error(`첨부 파일 폴더 밖을 가리키는 링크입니다: ${filePath}`);
        const buf = await fsPromises.readFile(real);
        return buf.toString("base64");
      })();
      p.catch(() => fileCache.delete(abs));
      fileCache.set(abs, p);
    }
    return fileCache.get(abs).catch((e) => {
      throw new Error(`요청 스크립트에서 파일을 읽지 못했습니다: ${abs} (${e.message})`);
    });
  };
}

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object" || msg.id == null) return;
  try {
    const fn = compile(String(msg.source || ""));
    const ctx = { requestBody: msg.requestBody || null, readFileBase64: makeReadFileBase64(msg.attachmentDir) };
    let result = fn(msg.text, ctx);
    if (result && typeof result.then === "function") result = await result;
    // 부모로 넘기려면 JSON으로 직렬화 가능해야 한다(함수/순환 참조 등은 여기서 오류로 바뀐다).
    const plain = JSON.parse(JSON.stringify(result === undefined ? null : result));
    process.send({ id: msg.id, ok: true, result: plain });
  } catch (e) {
    process.send({ id: msg.id, ok: false, error: e && e.message ? e.message : String(e) });
  }
});

process.on("disconnect", () => process.exit(0));
