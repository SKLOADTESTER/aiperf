// 로드러너 스타일의 "진짜 레코딩" - 사용자 PC에 이미 설치된 Chrome/Edge를 디버깅 모드로
// 띄우고, Chrome DevTools Protocol(CDP)로 붙어서 사용자가 로그인부터 채팅까지 직접
// 조작하는 동안의 네트워크 요청/응답(스트리밍 응답 본문 포함)을 자동으로 캡처한다.
// MITM 프록시 + 인증서 설치 방식(진짜 LoadRunner 방식)은 오프라인 환경에서 처음부터
// 구현하기엔 무리가 커서, 인증서가 필요 없는 CDP 방식(Playwright의 "코드 생성" 기능과
// 같은 원리)을 쓴다 - 이미 설치된 브라우저에 붙기만 하면 되고, 프록시로 HTTPS를 직접
// 복호화할 필요가 없다(브라우저 자신이 이미 복호화한 걸 CDP로 그냥 넘겨줌).

const http = require("http");
const path = require("path");
const os = require("os");
const fs = require("fs");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");
const { EventEmitter } = require("events");
const { CdpSocket } = require("./ws-client");

// Chrome CDP의 Network.getResponseBody가 base64Encoded=false로 텍스트를 돌려줄 때,
// 응답에 charset이 명시 안 돼 있으면(예: "Content-Type: text/event-stream" - charset 없이,
// 실제 사내 API에서 흔함) Chrome 내부적으로 UTF-8이 아니라 Windows-1252(CP1252)로 바이트를
// 해석해서 문자열을 만든 뒤 돌려주는 걸 직접 재현/확인했다 - 한글 등 멀티바이트 UTF-8이
// 전부 깨져서 온다(예: "가짜" -> "ê°€ì§œ"). ISO-8859-1(순수 Latin-1)이 아니라 정확히
// CP1252인 것도 확인함(0x80 바이트가 U+0080 제어문자가 아니라 U+20AC(€)로 옴 - CP1252 표
// 그대로). 그래서 문자열을 다시 "원래 바이트"로 되돌리려면 순수 latin1 인코딩이 아니라
// 이 CP1252 0x80~0x9F 구간 전용 역매핑 테이블이 필요하다(그 외 구간은 Latin-1과 동일).
const CP1252_HIGH_TO_BYTE = new Map([
  [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84], [0x2026, 0x85],
  [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88], [0x2030, 0x89], [0x0160, 0x8a],
  [0x2039, 0x8b], [0x0152, 0x8c], [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92],
  [0x201c, 0x93], [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
  [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b], [0x0153, 0x9c],
  [0x017e, 0x9e], [0x0178, 0x9f],
]);
// 응답에 charset=utf-8이 명시돼 있던 경우 등 Chrome이 이미 제대로 디코딩해서 돌려준
// 정상 텍스트에는 이 변환을 절대 적용하면 안 된다 - 적용하면 진짜 한글/한자 등(코드포인트가
// U+0100 이상, 예: "가"=U+AC00)이 전부 매핑 실패로 '?'가 돼서 오히려 망가진다. 그래서
// 먼저 "이 문자열이 CP1252로 잘못 해석된 것처럼 보이는가"부터 판별한다 - 모든 문자의
// 코드포인트가 [0x00-0xFF] 구간이거나 위 CP1252 특수 매핑 값 중 하나뿐이면(=원래 바이트
// 하나하나가 그대로 문자 하나가 된 경우에만 나올 수 있는 좁은 범위) 잘못 디코딩된 것으로
// 보고 되돌리고, 그 범위를 벗어나는 문자(진짜 유니코드 문자)가 하나라도 있으면 이미 정상
// 텍스트라고 보고 그대로 둔다.
function looksLikeCp1252Misdecoded(text) {
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code > 0xff && !CP1252_HIGH_TO_BYTE.has(code)) return false;
  }
  return true;
}
function fixCdpMisdecodedText(text) {
  if (!text || !looksLikeCp1252Misdecoded(text)) return text;
  const bytes = Buffer.alloc(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes[i] = code <= 0xff ? code : CP1252_HIGH_TO_BYTE.get(code);
  }
  return bytes.toString("utf8");
}

// 흔한 설치 경로만 확인한다(레지스트리 조회는 이 정도 용도엔 과함) - 못 찾으면 사용자가
// 직접 경로를 입력하게 한다(server.js의 /api/recording/start가 body.browserPath로 받음).
const BROWSER_CANDIDATES = [
  path.join(process.env["ProgramFiles"] || "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
  path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google\\Chrome\\Application\\chrome.exe"),
  path.join(process.env["LOCALAPPDATA"] || "", "Google\\Chrome\\Application\\chrome.exe"),
  path.join(process.env["ProgramFiles"] || "C:\\Program Files", "Microsoft\\Edge\\Application\\msedge.exe"),
  path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft\\Edge\\Application\\msedge.exe"),
];

function findBrowserExecutable() {
  for (const p of BROWSER_CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

// GET http://127.0.0.1:port/<pathname>를 순수 http 모듈로만 호출한다(이 파일 전체가
// 외부 npm 패키지 없이 동작해야 하므로 axios/node-fetch 등을 안 씀 - Node 20엔 전역
// fetch가 있지만, 이 오프라인 번들 환경에서 프록시 관련 전역 설정과 충돌할 수 있어
// 저수준 http.get으로 명시적으로 로컬만 호출되게 한다).
function httpGetJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: pathname, timeout: 2000 }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

async function waitForCdpReady(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const info = await httpGetJson(port, "/json/version");
      if (info && info.webSocketDebuggerUrl) return info;
    } catch { /* 아직 뜨는 중 - 재시도 */ }
    if (Date.now() > deadline) throw new Error("브라우저 디버깅 포트가 제한 시간 안에 준비되지 않았습니다.");
    await new Promise((r) => setTimeout(r, 200));
  }
}

// 새로 띄운 창이 만드는 "page" 타입 타겟 하나를 고른다. 확장 프로그램 background_page/
// service_worker 등은 전부 제외 - 사용자가 실제로 보는 탭만 필요하다.
async function findPageTarget(port) {
  const list = await httpGetJson(port, "/json/list");
  const page = list.find((t) => t.type === "page");
  if (!page) throw new Error("녹화할 브라우저 탭(page 타겟)을 찾지 못했습니다.");
  return page;
}

// bash 스타일 curl 문자열 하나를 만든다 - recording-analyzer.js의 parseCurl()이 이미
// 이 스타일을 최우선으로 파싱하므로, 캡처한 구조화 데이터를 그 문자열로 바꾼 다음
// 기존 분석 파이프라인(/api/analyze-recording)에 그대로 태운다 - 새 파서를 또 만들
// 필요가 없다.
function curlSingleQuoteEscape(str) {
  return "'" + String(str).replace(/'/g, "'\\''") + "'";
}
function buildCurlCommand({ url, method, headers, postData }) {
  const parts = ["curl", curlSingleQuoteEscape(url)];
  if (method && method !== "GET") parts.push("-X", method);
  for (const [k, v] of Object.entries(headers || {})) {
    parts.push("-H", curlSingleQuoteEscape(`${k}: ${v}`));
  }
  if (postData) parts.push("--data-raw", curlSingleQuoteEscape(postData));
  return parts.join(" ");
}

// 정적 리소스류는 기본적으로 후보 목록에서 접어둔다(그래도 완전히 안 보이게 지우지는
// 않음 - entries에는 다 남기고, UI 쪽에서 필터링 여부를 고른다). 실제 채팅/API 요청은
// 거의 항상 XHR/Fetch/EventSource + POST 조합이라 이것들을 "유력 후보"로 우선 표시한다.
const NOISY_TYPES = new Set(["Image", "Stylesheet", "Font", "Script", "Media", "Manifest", "Ping", "CSPViolationReport", "Preflight"]);

class RecordingSession extends EventEmitter {
  constructor({ browserPath, userDataDir }) {
    super();
    this.browserPath = browserPath;
    this.userDataDir = userDataDir;
    this.proc = null;
    this.cdp = null;
    this.status = "starting"; // starting -> recording -> stopped -> error
    this.entries = new Map(); // requestId -> entry
    this.clients = new Set(); // SSE 응답 객체들(server.js가 채움)
    this._nextCdpId = 1;
    this._pendingCdpCalls = new Map();
    this._error = null;
  }

  async start(port, startUrl) {
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${this.userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      // 원격 디버깅 포트를 열면 확장 프로그램 설치 등 몇 가지 보안 안내 배너가 뜨는데,
      // 녹화 목적과 무관한 노이즈라 최대한 줄인다.
      "--disable-popup-blocking",
      startUrl || "about:blank",
    ];
    this.proc = spawn(this.browserPath, args, { stdio: "ignore", detached: false });
    this.proc.on("exit", () => {
      if (this.status !== "stopped") {
        this.status = "stopped";
        this.emit("status", this.status);
      }
    });

    await waitForCdpReady(port, 15000);
    const target = await findPageTarget(port);
    this.cdp = await CdpSocket.connect(target.webSocketDebuggerUrl);
    this.cdp.on("close", () => {
      if (this.status !== "stopped") {
        this.status = "stopped";
        this.emit("status", this.status);
      }
    });
    this.cdp.on("message", (text) => this._onCdpMessage(text));

    await this._sendCommand("Network.enable", {});
    this.status = "recording";
    this.emit("status", this.status);
  }

  _sendCommand(method, params) {
    return new Promise((resolve, reject) => {
      const id = this._nextCdpId++;
      this._pendingCdpCalls.set(id, { resolve, reject });
      this.cdp.send(JSON.stringify({ id, method, params }));
    });
  }

  _onCdpMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (msg.id && this._pendingCdpCalls.has(msg.id)) {
      const { resolve, reject } = this._pendingCdpCalls.get(msg.id);
      this._pendingCdpCalls.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || "CDP error"));
      else resolve(msg.result);
      return;
    }
    if (!msg.method) return;
    this._onCdpEvent(msg.method, msg.params || {});
  }

  _getOrCreateEntry(requestId) {
    let entry = this.entries.get(requestId);
    if (!entry) {
      entry = {
        requestId,
        url: null,
        method: null,
        requestHeaders: {},
        postData: null,
        resourceType: null,
        status: null,
        responseHeaders: {},
        mimeType: null,
        body: null,
        bodyError: null,
        complete: false,
        capturedAt: Date.now(),
      };
      this.entries.set(requestId, entry);
    }
    return entry;
  }

  _onCdpEvent(method, params) {
    switch (method) {
      case "Network.requestWillBeSent": {
        const entry = this._getOrCreateEntry(params.requestId);
        entry.url = params.request.url;
        entry.method = params.request.method;
        Object.assign(entry.requestHeaders, params.request.headers || {});
        if (params.request.postData) entry.postData = params.request.postData;
        entry.hasPostData = !!params.request.hasPostData;
        if (params.type) entry.resourceType = params.type;
        break;
      }
      case "Network.requestWillBeSentExtraInfo": {
        // 여기 headers가 실제 와이어에 더 가까운(쿠키 등 포함) 값이라 우선 채택한다 -
        // requestWillBeSent 쪽 값 위에 덮어쓴다(이미 있는 키는 더 정확한 값으로 교체).
        const entry = this._getOrCreateEntry(params.requestId);
        Object.assign(entry.requestHeaders, params.headers || {});
        break;
      }
      case "Network.responseReceived": {
        const entry = this._getOrCreateEntry(params.requestId);
        entry.status = params.response.status;
        entry.mimeType = params.response.mimeType;
        Object.assign(entry.responseHeaders, params.response.headers || {});
        if (params.type) entry.resourceType = params.type;
        break;
      }
      case "Network.loadingFinished": {
        this._finalizeEntry(params.requestId);
        break;
      }
      case "Network.loadingFailed": {
        const entry = this.entries.get(params.requestId);
        if (entry) {
          entry.complete = true;
          entry.bodyError = params.errorText || "요청 실패";
          this.emit("entry", entry);
        }
        break;
      }
      default:
        break;
    }
  }

  async _finalizeEntry(requestId) {
    const entry = this.entries.get(requestId);
    if (!entry) return;
    // postData가 너무 커서 requestWillBeSent에 안 실려온 경우(hasPostData=true인데
    // postData가 비어있음) 별도 커맨드로 가져온다.
    if (entry.hasPostData && !entry.postData) {
      try {
        const r = await this._sendCommand("Network.getRequestPostData", { requestId });
        entry.postData = r && r.postData;
      } catch { /* 못 가져와도 나머지 정보는 그대로 유지 */ }
    }
    try {
      const r = await this._sendCommand("Network.getResponseBody", { requestId });
      entry.body = r && r.base64Encoded ? Buffer.from(r.body, "base64").toString("utf8") : fixCdpMisdecodedText(r && r.body);
    } catch (e) {
      entry.bodyError = e.message;
    }
    entry.complete = true;
    this.emit("entry", entry);
  }

  getEntries() {
    return Array.from(this.entries.values());
  }

  // 특정 캡처 항목을 기존 /api/analyze-recording이 바로 먹을 수 있는 {curl, sse} 텍스트로 변환.
  buildCurlAndSse(requestId) {
    const entry = this.entries.get(requestId);
    if (!entry) return null;
    const curl = buildCurlCommand({
      url: entry.url,
      method: entry.method,
      headers: entry.requestHeaders,
      postData: entry.postData,
    });
    return { curl, sse: entry.body || "" };
  }

  async stop() {
    if (this.status === "stopped") return;
    this.status = "stopped";
    this.emit("status", this.status);
    try { this.cdp && this.cdp.close(); } catch {}
    if (this.proc && this.proc.pid) {
      try {
        if (process.platform === "win32") {
          execFile("taskkill", ["/PID", String(this.proc.pid), "/T", "/F"], () => {});
        } else {
          this.proc.kill("SIGKILL");
        }
      } catch {}
    }
    // 임시 프로필 폴더 정리 - 브라우저가 완전히 종료될 시간을 살짝 준 뒤 시도(즉시 지우면
    // 아직 파일 핸들을 쥐고 있어 EBUSY로 실패하는 경우가 실제로 있었음).
    setTimeout(() => {
      fs.rm(this.userDataDir, { recursive: true, force: true }, () => {});
    }, 1500);
  }
}

function makeTempUserDataDir() {
  return path.join(os.tmpdir(), `aiperf-recording-profile-${crypto.randomBytes(6).toString("hex")}`);
}

module.exports = { RecordingSession, findBrowserExecutable, makeTempUserDataDir, NOISY_TYPES };
