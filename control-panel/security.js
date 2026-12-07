// security.js - 제어판 서버의 경계 검사 모음.
//
// 1) 경로 경계: 결과 폴더(artifactRoot) 밖을 읽거나 지우지 못하게 한다. 문자열 startsWith 비교는
//    "artifacts"와 "artifacts-old" 같은 이름이 비슷한 형제 폴더를 통과시키고, 심볼릭 링크/정션을
//    거치면 루트 밖 파일도 통과시킨다 - 실제 경로(realpath) 기준 path.relative로 판정한다.
// 2) 비밀값: API 키·쿠키·인증 헤더를 화면/API 응답/실행 스냅샷에 그대로 남기지 않는다. 재실행에
//    필요한 값은 data/credentials.json(로컬 전용, 배포 ZIP 제외)에 두고 스냅샷에는 참조만 남긴다.
// 3) 접근 제어: 기본은 루프백(127.0.0.1)에만 바인딩한다. 원격 접속은 CONTROL_PANEL_HOST로 명시해서
//    켰을 때만, 토큰 인증과 역할(관리자/조회자) 검사를 거쳐 허용한다.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// ---------------------------------------------------------------------------
// 경로 경계
// ---------------------------------------------------------------------------
function realpathOrResolve(p) {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

// child가 root 안(또는 root 자신)인지 - 둘 다 이미 절대경로라고 가정한다.
function isWithin(root, child) {
  const rel = path.relative(root, child);
  if (rel === "") return true;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

// rootAbs 아래의 relPath를 안전하게 풀어낸다. 문자열 기준(.. 탈출, 형제 폴더)과 실제 경로 기준
// (심볼릭 링크/정션) 둘 다 root 안이어야 통과한다. 대상이 아직 없으면(삭제 후 등) 존재하는 가장 가까운
// 상위 폴더의 실제 경로로 판정한다. 통과하면 절대경로, 아니면 null.
function resolveInside(rootAbs, relPath, { allowRoot = true } = {}) {
  if (typeof relPath !== "string") return null;
  if (relPath.includes("\0")) return null;
  const root = path.resolve(rootAbs);
  const target = path.resolve(root, relPath);
  if (!isWithin(root, target)) return null;
  if (!allowRoot && path.relative(root, target) === "") return null;
  const realRoot = realpathOrResolve(root);
  let probe = target;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = realpathOrResolve(probe);
  if (!isWithin(realRoot, realProbe)) return null;
  return target;
}

// 실행 폴더(runDirAbs) 안의 CSV 중 "그 실행에 실제로 속한" 것만 허용한다 - 폴더 바로 아래 CSV와
// 스윕 요약(sweep_aggregate/*.csv)뿐이다. 하위 실행 폴더나 다른 실행의 CSV를 csv= 파라미터로
// 끌어오지 못하게, 목록에 있는 이름과 정확히 같을 때만 받는다.
function listRunCsvFiles(runDirAbs) {
  const out = [];
  const pushFrom = (dir, prefix) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isFile()) continue; // 심볼릭 링크는 isFile()이 false - 링크로 바깥 파일을 가리키는 경우 제외
      if (!e.name.toLowerCase().endsWith(".csv")) continue;
      out.push(prefix ? `${prefix}/${e.name}` : e.name);
    }
  };
  pushFrom(runDirAbs, "");
  pushFrom(path.join(runDirAbs, "sweep_aggregate"), "sweep_aggregate");
  return out;
}

function resolveRunCsv(runDirAbs, csvParam) {
  const allowed = listRunCsvFiles(runDirAbs);
  const wanted = String(csvParam || "").replace(/\\/g, "/");
  if (!allowed.includes(wanted)) return null;
  return resolveInside(runDirAbs, wanted, { allowRoot: false });
}

// 실행 폴더 안의 일반 파일 하나를 안전하게 읽는다(콘솔 텍스트/스냅샷 등). 링크·정션으로 바깥을
// 가리키면 null.
function readFileInside(rootAbs, absFile, encoding = "utf8") {
  const rel = path.relative(rootAbs, absFile);
  if (!resolveInside(rootAbs, rel, { allowRoot: false })) return null;
  try {
    const st = fs.lstatSync(absFile);
    if (!st.isFile()) return null;
    return fs.readFileSync(absFile, encoding);
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// 비밀값
// ---------------------------------------------------------------------------
const SECRET_MASK = "********";
const SECRET_HEADER_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-access-token|x-amz-security-token)$|token|secret|session|password|apikey|api_key/i;
const SECRET_REF_PREFIX = "secret-ref:";

function isSecretHeaderName(name) {
  return SECRET_HEADER_RE.test(String(name || "").trim());
}

// "Name: value" 또는 "Name:value" 한 줄에서 이름/값 분리.
function splitHeaderLine(line) {
  const idx = String(line).indexOf(":");
  if (idx <= 0) return null;
  return { name: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() };
}

// aiperf 0.14의 --header 파서(config/loader/parsing.py _parse_str_as_tuple_list)는 값을 쉼표로 나눠
// "Accept: text/html, application/json" 같은 정상 헤더를 깨뜨린다(실제 실행으로 확인: 'key:value' format 오류).
// 같은 파서가 '{'로 시작하는 값은 JSON 객체로 읽으므로, 쉼표가 든 헤더는 {"이름":"값"}으로 넘긴다.
function encodeHeaderArg(line) {
  const text = String(line).trim();
  const h = splitHeaderLine(text);
  if (!h || !text.includes(",") || text.startsWith("{")) return text;
  return JSON.stringify({ [h.name]: h.value });
}
// --header 인자 하나 -> [{ name, value }] (JSON 객체 형태와 "이름: 값" 형태 모두). 해석 못 하면 null.
function decodeHeaderArg(arg) {
  const text = String(arg).trim();
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) return Object.entries(obj).map(([name, value]) => ({ name, value: String(value) }));
    } catch {}
    return null;
  }
  const h = splitHeaderLine(text);
  return h ? [h] : null;
}

// argv에서 비밀값이 들어가는 위치를 찾아 콜백으로 바꿔 쓴 새 배열을 돌려준다.
// --api-key <값>, --header "<이름>: <값>"(이름이 인증 계열일 때만 값 부분).
function mapSecretArgs(args, replaceFn) {
  const out = args.slice();
  for (let i = 0; i < out.length - 1; i++) {
    const flag = out[i];
    if (flag === "--api-key") {
      out[i + 1] = replaceFn(out[i + 1], "api-key");
      i++;
    } else if (flag === "--header" || flag === "-H") {
      const pairs = decodeHeaderArg(out[i + 1]);
      if (pairs && pairs.some((h) => isSecretHeaderName(h.name) && h.value)) {
        const replaced = pairs.map((h) => (isSecretHeaderName(h.name) && h.value ? { name: h.name, value: replaceFn(h.value, `header:${h.name}`) } : h));
        if (String(out[i + 1]).trim().startsWith("{")) {
          const obj = {};
          for (const h of replaced) obj[h.name] = h.value;
          out[i + 1] = JSON.stringify(obj);
        } else {
          // 참조 -> 실제 값으로 되돌릴 때 값에 쉼표가 있으면 JSON 형태로 바꿔야 aiperf가 한 값으로 읽는다.
          out[i + 1] = encodeHeaderArg(`${replaced[0].name}: ${replaced[0].value}`);
        }
      }
      i++;
    }
  }
  return out;
}

function collectSecretValues(args, config) {
  const values = new Set();
  mapSecretArgs(args || [], (v) => { if (v && !String(v).startsWith(SECRET_REF_PREFIX)) values.add(String(v)); return v; });
  if (config) {
    if (config["api-key"]) values.add(String(config["api-key"]).trim());
    for (const line of String(config["header"] || "").split(/\r?\n/)) {
      const h = splitHeaderLine(line);
      if (h && isSecretHeaderName(h.name) && h.value) values.add(h.value);
    }
  }
  return [...values].filter((v) => v.length >= 4);
}

function maskArgs(args) {
  return mapSecretArgs(args, () => SECRET_MASK);
}

function maskConfig(config) {
  if (!config || typeof config !== "object") return config;
  const out = { ...config };
  if (out["api-key"]) out["api-key"] = SECRET_MASK;
  if (out["header"]) {
    out["header"] = String(out["header"]).split(/\r?\n/).map((line) => {
      const h = splitHeaderLine(line);
      return h && isSecretHeaderName(h.name) && h.value ? `${h.name}: ${SECRET_MASK}` : line;
    }).join("\n");
  }
  return out;
}

// 알려진 비밀값(정확한 문자열)과 흔한 패턴을 텍스트에서 가린다 - 로그/콘솔 출력용.
function maskText(text, secretValues) {
  if (!text) return text;
  let out = String(text);
  for (const v of secretValues || []) {
    if (v && v.length >= 4) out = out.split(v).join(SECRET_MASK);
  }
  out = out.replace(/(--api-key[ =])("[^"]*"|'[^']*'|\S+)/g, `$1${SECRET_MASK}`);
  out = out.replace(/((?:Authorization|Cookie|X-API-Key)\s*:\s*)(?:Bearer\s+)?[^\s"',]+/gi, `$1${SECRET_MASK}`);
  // JSON 형태 헤더({"Cookie":"a=1, b=2"}) - 문자열 안에서는 따옴표가 \"로 이스케이프돼 있을 수도 있다.
  out = out.replace(/(\\?"(?:Authorization|Cookie|X-API-Key|Proxy-Authorization|Set-Cookie)\\?"\s*:\s*\\?")((?:[^"\\]|\\(?!"))*)/gi, `$1${SECRET_MASK}`);
  return out;
}

class CredentialStore {
  constructor(filePath) {
    this.filePath = filePath;
  }
  _load() {
    try {
      let raw = fs.readFileSync(this.filePath, "utf8");
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
      const data = JSON.parse(raw);
      return data && typeof data === "object" ? data : {};
    } catch { return {}; }
  }
  _save(data) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }
  // 같은 값은 같은 참조 id를 쓴다(해시 기반) - 실행마다 파일이 불어나지 않게.
  put(value, label) {
    const id = crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 24);
    const data = this._load();
    if (!data[id]) {
      data[id] = { value: String(value), label: label || null, createdAt: Date.now() };
      this._save(data);
    }
    return SECRET_REF_PREFIX + id;
  }
  get(ref) {
    if (!String(ref).startsWith(SECRET_REF_PREFIX)) return ref;
    const entry = this._load()[String(ref).slice(SECRET_REF_PREFIX.length)];
    return entry ? entry.value : null;
  }
  // 스냅샷 저장용: 비밀값을 참조로 바꾼 args/config.
  toRefs(args, config) {
    const refArgs = mapSecretArgs(args, (v, label) => (v ? this.put(v, label) : v));
    let refConfig = config;
    if (config && typeof config === "object") {
      refConfig = { ...config };
      if (refConfig["api-key"]) refConfig["api-key"] = this.put(String(refConfig["api-key"]).trim(), "api-key");
      if (refConfig["header"]) {
        refConfig["header"] = String(refConfig["header"]).split(/\r?\n/).map((line) => {
          const h = splitHeaderLine(line);
          return h && isSecretHeaderName(h.name) && h.value ? `${h.name}: ${this.put(h.value, `header:${h.name}`)}` : line;
        }).join("\n");
      }
    }
    return { args: refArgs, config: refConfig };
  }
  // 재실행용: 참조를 실제 값으로 되돌린다. 저장소에 없는 참조가 있으면 missing에 담는다.
  fromRefs(args, config) {
    const missing = [];
    const resolve = (v) => {
      if (!String(v).startsWith(SECRET_REF_PREFIX)) return v;
      const real = this.get(v);
      if (real == null) { missing.push(v); return v; }
      return real;
    };
    const realArgs = mapSecretArgs(args || [], (v) => resolve(v));
    let realConfig = config;
    if (config && typeof config === "object") {
      realConfig = { ...config };
      if (realConfig["api-key"]) realConfig["api-key"] = resolve(realConfig["api-key"]);
      if (realConfig["header"]) {
        realConfig["header"] = String(realConfig["header"]).split(/\r?\n/).map((line) => {
          const h = splitHeaderLine(line);
          return h && String(h.value).startsWith(SECRET_REF_PREFIX) ? `${h.name}: ${resolve(h.value)}` : line;
        }).join("\n");
      }
    }
    return { args: realArgs, config: realConfig, missing };
  }
}

// ---------------------------------------------------------------------------
// 접근 제어
// ---------------------------------------------------------------------------
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function isLoopbackAddress(addr) {
  if (!addr) return false;
  const a = String(addr).replace(/^::ffff:/, "");
  return a === "127.0.0.1" || a === "::1" || a.startsWith("127.");
}

function isLoopbackBindHost(host) {
  return LOOPBACK_HOSTNAMES.has(String(host).toLowerCase()) || /^127\./.test(String(host));
}

function hostnameOf(hostHeader) {
  if (!hostHeader) return "";
  const h = String(hostHeader).toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  return h.split(":")[0];
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

const AUTH_COOKIE = "cp_auth";

// 서버 시작 시 한 번 만든다. remoteEnabled면 관리자 토큰이 반드시 있어야 한다(없으면 생성해서
// data/access-token.txt에 남긴다 - 배포 ZIP 제외 대상).
function createAccessControl({ bindHost, dataDir, env = process.env }) {
  const remoteEnabled = !isLoopbackBindHost(bindHost);
  let adminToken = env.CONTROL_PANEL_TOKEN || null;
  const viewToken = env.CONTROL_PANEL_VIEW_TOKEN || null;
  const tokenFile = path.join(dataDir, "access-token.txt");
  if (remoteEnabled && !adminToken) {
    try { adminToken = fs.readFileSync(tokenFile, "utf8").trim() || null; } catch {}
    if (!adminToken) {
      adminToken = crypto.randomBytes(24).toString("base64url");
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(tokenFile, adminToken + "\n", { encoding: "utf8", mode: 0o600 });
    }
  }

  // 원격(관리자 토큰)으로도 허용하지 않는 기능 - 서버 PC 자체를 조작하거나(탐색기 열기, 브라우저 띄우기)
  // 실행 파일·임의 경로를 다루는 것들. 이 PC 앞에 앉은 사용자만 쓴다.
  // writeOnly: GET(조회)은 원격 관리자에게 허용하고 변경만 막는다.
  const LOCAL_ONLY = [
    { re: /^\/api\/open-folder$/ }, { re: /^\/api\/browse$/ }, { re: /^\/api\/file-preview$/ },
    { re: /^\/api\/convert-txt-dataset$/ }, { re: /^\/api\/detect-python$/ }, { re: /^\/api\/recording\// },
    { re: /^\/api\/settings$/, writeOnly: true }, // pythonPath 등 실행 파일 경로를 바꿀 수 있다
    { re: /^\/api\/remote-nodes(\/|$)/, writeOnly: true }, { re: /^\/api\/remote-deploy\// },
  ];
  // 조회자 토큰으로 볼 수 있는 GET - 결과/진행 상황 조회만.
  const VIEWER_GET = [
    /^\/$/, /^\/[\w.-]+\.(html|js|css|json|svg|png|ico|woff2?)$/, /^\/vendor\//,
    /^\/api\/(schema|i18n|version|runs|home-summary|results|results\/timeseries|sweep-knee|search-result|active-run|schedules|pty-available)$/,
    /^\/api\/run\/[\w-]+\/stream$/, /^\/api\/distributed-run\/[\w-]+$/,
  ];

  function classify(req, url) {
    const fromLoopback = isLoopbackAddress(req.socket && req.socket.remoteAddress);
    const hostName = hostnameOf(req.headers.host);
    // DNS 리바인딩 방어: 루프백에서 왔더라도 Host가 루프백 이름이 아니면 원격 요청과 똑같이 다룬다.
    const local = fromLoopback && LOOPBACK_HOSTNAMES.has(hostName);
    if (local) return { role: "admin", local: true };
    // A2A 프록시는 이 PC에서 도는 aiperf가 부른다 - 원격 브라우저에서 위저드를 열었으면 URL이 이 PC의 LAN
    // 주소라 Host가 루프백 이름이 아니다. 브라우저가 아닌(Origin 없는) 루프백 호출만 예외로 받는다.
    if (fromLoopback && !req.headers.origin && /^\/api\/a2a-proxy\/[\w-]+$/.test(url.pathname)) return { role: "admin", local: true };
    if (!remoteEnabled) return { role: null, local: false, reason: "remote-disabled" };
    const auth = String(req.headers.authorization || "");
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : null;
    const cookie = parseCookies(req.headers.cookie)[AUTH_COOKIE] || null;
    const queryToken = url.searchParams.get("access_token");
    for (const t of [bearer, cookie, queryToken]) {
      if (!t) continue;
      if (adminToken && safeEqual(t, adminToken)) return { role: "admin", local: false, token: t, viaQuery: t === queryToken };
      if (viewToken && safeEqual(t, viewToken)) return { role: "viewer", local: false, token: t, viaQuery: t === queryToken };
    }
    return { role: null, local: false, reason: "unauthenticated" };
  }

  // 반환값: null이면 통과, 아니면 { status, error }.
  function authorize(req, url, who) {
    const p = url.pathname;
    if (!who.role) return { status: who.reason === "remote-disabled" ? 403 : 401, error: who.reason === "remote-disabled" ? "원격 접속이 꺼져 있습니다(CONTROL_PANEL_HOST로 명시해야 켜집니다)." : "인증이 필요합니다." };
    // CSRF: 다른 사이트에서 보낸 상태 변경 요청 차단. 브라우저는 교차 출처 POST에 항상 Origin을 붙인다.
    if (req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.headers.origin;
      if (origin) {
        let originHost = "";
        try { originHost = new URL(origin).host.toLowerCase(); } catch {}
        if (originHost !== String(req.headers.host || "").toLowerCase()) {
          return { status: 403, error: "다른 출처에서 보낸 요청은 받지 않습니다." };
        }
      }
    }
    if (who.local) return null;
    if (LOCAL_ONLY.some((r) => r.re.test(p) && !(r.writeOnly && req.method === "GET"))) return { status: 403, error: "이 기능은 제어판을 실행한 PC에서만 쓸 수 있습니다." };
    if (who.role === "admin") return null;
    if (who.role === "viewer" && req.method === "GET" && VIEWER_GET.some((re) => re.test(p))) return null;
    return { status: 403, error: "조회 권한으로는 사용할 수 없는 기능입니다." };
  }

  return { remoteEnabled, adminToken, viewToken, tokenFile, classify, authorize, AUTH_COOKIE };
}

module.exports = {
  encodeHeaderArg, decodeHeaderArg,
  isWithin, resolveInside, listRunCsvFiles, resolveRunCsv, readFileInside, realpathOrResolve,
  SECRET_MASK, SECRET_REF_PREFIX, isSecretHeaderName, maskArgs, maskConfig, maskText, collectSecretValues, mapSecretArgs, CredentialStore,
  createAccessControl, isLoopbackAddress, isLoopbackBindHost,
};
