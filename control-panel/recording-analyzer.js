// "레코딩으로 설정 만들기" - Chrome DevTools에서 복사한 cURL 명령어 + SSE(Server-Sent
// Events) 응답 샘플을 붙여넣으면, aiperf의 endpoint.type=template용 YAML 설정을 자동으로
// 만들어준다 (URL/헤더/요청 본문 템플릿/스트리밍 응답에서 실제 텍스트가 들어있는 JMESPath
// 필드까지). 순수 문자열 처리만 하고 외부 npm 패키지에는 의존하지 않는다 (이 오프라인
// 번들에는 curl-parser나 yaml 라이브러리가 설치돼 있지 않고, 인터넷이 안 되는 환경이라
// npm install도 불가능 - 그래서 필요한 만큼만 직접 구현한다).

// ---------------------------------------------------------------------------
// 1) cURL 파서
// ---------------------------------------------------------------------------

// Chrome DevTools가 만드는 cURL 문자열을 셸 토큰으로 쪼갠다. 완벽한 셸 파서가 아니라,
// DevTools 자신이 실제로 찍어내는 세 가지 스타일만 목표로 한다:
//  - bash 스타일(기본값, 우선순위 높음): 작은따옴표로 감싸고, 작은따옴표 자체는
//    '\'' 로 이스케이프. 줄바꿈은 각 줄 끝의 백슬래시(\)로 이어붙임.
//  - PowerShell 스타일: 큰따옴표로 감싸고, 내부 큰따옴표는 \" 로 이스케이프.
//    줄바꿈은 각 줄 끝의 백틱(`)으로 이어붙임.
//  - cmd.exe 스타일("Copy as cURL (cmd)"): 각 인자를 ^"..^" 로 감싸고, 값 안의
//    리터럴 "/&/^ 등은 전부 캐럿(^)으로 이스케이프(예: \^" , ^&). 줄바꿈은 각 줄
//    끝의 캐럿(^)으로 이어붙임 - PowerShell 줄바꿈용 캐럿과 육안으로 구분이 안
//    되지만, 아래에서 줄 연속용 "캐럿+개행"부터 먼저 없앤 뒤에 인자 내부의
//    캐럿을 처리하므로 서로 안 섞인다.
function tokenizeCurl(input) {
  // 줄 연속 문자를 공백으로 치환해서 전체를 한 줄로 만든다.
  let s = String(input)
    .replace(/\\\r?\n/g, " ")
    .replace(/\^\r?\n/g, " ")
    .replace(/`\r?\n/g, " ")
    .trim();

  // cmd.exe 스타일 감지: ^" 시퀀스는 bash/PowerShell 스타일에는 나타나지 않는
  // 특징적인 패턴이다. 감지되면 "캐럿 + 영숫자가 아닌 문자" 시퀀스를 전부 그
  // 다음 문자로 풀어준다(캐럿 이스케이프 해제). \^" 는 이 과정을 거치면 \" 로
  // 남는데, 이는 아래 큰따옴표 토큰 파서가 이미 처리할 수 있는 표준 이스케이프
  // 형태라 별도 처리가 필요 없다. 줄바꿈(\r\n)은 이미 위에서 없앴고 char class에서도
  // 제외해 방금 합친 줄 경계에 남은 개행과는 섞이지 않는다.
  if (/\^"/.test(s)) {
    s = s.replace(/\^([^A-Za-z0-9\r\n])/g, "$1");
  }

  const tokens = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && /\s/.test(s[i])) i++;
    if (i >= n) break;
    let token = "";
    let sawAnyChar = false;
    while (i < n && !/\s/.test(s[i])) {
      sawAnyChar = true;
      const c = s[i];
      if (c === "'") {
        i++;
        while (i < n && s[i] !== "'") { token += s[i]; i++; }
        i++; // 닫는 따옴표 건너뜀
      } else if (c === '"') {
        i++;
        while (i < n && s[i] !== '"') {
          if (s[i] === "\\" && i + 1 < n && (s[i + 1] === '"' || s[i + 1] === "\\" || s[i + 1] === "$" || s[i + 1] === "`")) {
            token += s[i + 1];
            i += 2;
          } else {
            token += s[i];
            i++;
          }
        }
        i++; // 닫는 따옴표 건너뜀
      } else if (c === "\\" && i + 1 < n) {
        token += s[i + 1];
        i += 2;
      } else {
        token += c;
        i++;
      }
    }
    if (sawAnyChar) tokens.push(token);
  }
  return tokens;
}

// 값을 안 받고 그 자체로 완결되는 흔한 curl 플래그들. 이 목록에 없는 "-"로 시작하는
// 토큰은 값 하나를 뒤에 데리고 다닌다고 가정하고 함께 건너뛴다(URL로 잘못 인식하는 것을
// 막기 위함 - 완벽한 curl 옵션 사전은 아니지만 DevTools가 실제로 찍는 범위는 충분히 커버).
const CURL_ZERO_ARG_FLAGS = new Set([
  "--compressed", "-s", "--silent", "-k", "--insecure", "-i", "--include",
  "-v", "--verbose", "-L", "--location", "-f", "--fail", "-#", "--progress-bar",
  "--http2", "--http1.1", "-g", "--globoff", "-4", "--ipv4", "-6", "--ipv6",
]);

const HTTP2_PSEUDO_HEADERS = new Set([":authority", ":method", ":path", ":scheme"]);
const DROP_HEADER_NAMES = new Set(["content-length", "accept-encoding", "connection", "host"]);

// headers에서 Authorization: Bearer <토큰> 을 찾아 분리한다. aiperf의 --api-key/endpoint.api_key는
// 내부적으로 정확히 "Authorization: Bearer <값>" 헤더 하나를 자동으로 붙이는 기능이라
// (base_endpoint.py의 get_headers() 참고), 원래 헤더가 이 형태일 때만 안전하게 그 전용 필드로
// 옮길 수 있다. x-api-key 같은 다른 이름의 키 헤더는 그대로 두면 헤더 이름 자체가 달라져서
// 요청이 깨지므로, 일반 커스텀 헤더로 남겨둔다(헤더 목록에서 지우지 않음).
function extractApiKey(headers) {
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() !== "authorization") continue;
    const m = /^Bearer\s+(.+)$/i.exec(headers[k]);
    if (!m) continue;
    const apiKey = m[1].trim();
    delete headers[k];
    return { apiKey, headerName: k };
  }
  return { apiKey: null, headerName: null };
}

function parseCurl(curlText) {
  const tokens = tokenizeCurl(curlText || "");
  let idx = 0;
  if (tokens[0] && /^curl(\.exe)?$/i.test(tokens[0])) idx = 1;

  let url = null;
  let method = null;
  const headerLines = [];
  let cookieFlagValue = null;
  let body = null;

  for (; idx < tokens.length; idx++) {
    const t = tokens[idx];
    if (t === "-X" || t === "--request") { method = tokens[++idx]; continue; }
    if (t === "-H" || t === "--header") { headerLines.push(tokens[++idx]); continue; }
    if (t === "-b" || t === "--cookie") { cookieFlagValue = tokens[++idx]; continue; }
    if (t === "--data-raw" || t === "--data" || t === "--data-binary" || t === "--data-ascii" || t === "-d") { body = tokens[++idx]; continue; }
    if (t === "--url") { url = tokens[++idx]; continue; }
    if (CURL_ZERO_ARG_FLAGS.has(t)) continue;
    if (t.startsWith("-") && t !== "-") { idx++; continue; } // 모르는 플래그 - 값 하나와 함께 건너뜀
    if (!url) { url = t; continue; } // 플래그가 아닌 첫 토큰 = URL
  }

  const headers = {};
  for (const line of headerLines) {
    const ci = line.indexOf(":");
    if (ci < 0) continue;
    const k = line.slice(0, ci).trim();
    const v = line.slice(ci + 1).trim();
    if (k) headers[k] = v;
  }
  if (cookieFlagValue) {
    const existing = headers["cookie"] || headers["Cookie"];
    const merged = existing ? `${existing}; ${cookieFlagValue}` : cookieFlagValue;
    delete headers["cookie"];
    headers["Cookie"] = merged;
  }
  // HTTP/2 의사 헤더(:authority 등)와, 클라이언트가 직접 지정하면 안 되는(계산되는) 헤더는 제거.
  for (const k of Object.keys(headers)) {
    const lower = k.toLowerCase();
    if (HTTP2_PSEUDO_HEADERS.has(lower) || DROP_HEADER_NAMES.has(lower)) delete headers[k];
  }

  const { apiKey, headerName: apiKeyHeaderName } = extractApiKey(headers); // headers에서 Authorization: Bearer 값을 뽑아 headers 밖으로 분리

  let origin = null;
  let pathAndQuery = null;
  let urlParseError = null;
  if (url) {
    try {
      const u = new URL(url);
      origin = u.origin;
      pathAndQuery = u.pathname + u.search;
    } catch (e) {
      urlParseError = e.message;
    }
  }

  let bodyParsed = null;
  let bodyParseError = null;
  if (body) {
    try { bodyParsed = JSON.parse(body); } catch (e) { bodyParseError = e.message; }
  }

  return {
    rawUrl: url,
    origin,
    path: pathAndQuery,
    urlParseError,
    method: method || (body ? "POST" : "GET"),
    headers,
    apiKey,
    apiKeyHeaderName,
    bodyRaw: body,
    bodyParsed,
    bodyParseError,
  };
}

// ---------------------------------------------------------------------------
// 2) SSE 샘플 파서
// ---------------------------------------------------------------------------

// "event: X\ndata: {...}\n\n" 형식의 원문을 블록(빈 줄로 구분)으로 나누고, 블록마다
// event 이름과 data(JSON)를 뽑는다. data:가 여러 줄이면 SSE 스펙대로 개행으로 이어붙인다.
// JSON으로 파싱되지 않는 블록(keep-alive ping 등)은 조용히 건너뛴다.
function parseSse(sseText) {
  const normalized = String(sseText || "").replace(/\r\n/g, "\n");
  const blocks = normalized.split(/\n\s*\n/);
  const events = [];
  let skipped = 0;
  for (const block of blocks) {
    if (!block.trim()) continue;
    const lines = block.split("\n");
    let eventName = null;
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        let v = line.slice(5);
        if (v.startsWith(" ")) v = v.slice(1); // SSE 스펙: data: 뒤 공백 하나는 값에 포함 안 함
        dataLines.push(v);
      }
      // id:, retry:, 주석(:로 시작) 등은 이 용도에선 필요 없어 무시.
    }
    if (dataLines.length === 0) continue;
    const dataStr = dataLines.join("\n");
    let json = null;
    try {
      json = JSON.parse(dataStr);
    } catch {
      skipped++;
      continue;
    }
    events.push({ event: eventName, data: dataStr, json });
  }
  return { events, skipped };
}

// ---------------------------------------------------------------------------
// 3) 스트리밍 필드 탐지기
// ---------------------------------------------------------------------------

// obj 안의 모든 "문자열 값인 leaf"를 JMESPath 호환 표기(dot/bracket)의 경로와 함께 모은다.
function collectStringLeaves(obj, prefix, out) {
  if (obj === null || obj === undefined) return out;
  if (typeof obj === "string") {
    out.push({ path: prefix, value: obj });
    return out;
  }
  if (Array.isArray(obj)) {
    obj.forEach((item, i) => collectStringLeaves(item, `${prefix}[${i}]`, out));
    return out;
  }
  if (typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      const safeKey = /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : `"${k.replace(/"/g, '\\"')}"`;
      const nextPrefix = prefix ? `${prefix}.${safeKey}` : safeKey;
      collectStringLeaves(v, nextPrefix, out);
    }
    return out;
  }
  return out; // 숫자/불리언 등은 스트리밍 텍스트 후보가 아니므로 제외
}

const CUMULATIVE_MATCH_RATIO = 0.8; // "거의 모든" 연속 쌍이 prefix-확장이면 누적형으로 판정

function classifySequence(values) {
  if (values.length < 2) return "single";
  let matches = 0;
  const total = values.length - 1;
  for (let i = 1; i < values.length; i++) {
    const prev = values[i - 1];
    const cur = values[i];
    if (cur.startsWith(prev) && cur.length > prev.length) matches++;
  }
  return matches / total >= CUMULATIVE_MATCH_RATIO ? "cumulative" : "delta";
}

// events: parseSse()가 돌려준 events 배열. 각 이벤트의 JSON을 훑어서 경로별로 값의 순서를
// 모으고, 등장 횟수 내림차순으로 정렬한 후보 목록을 돌려준다(값 개수가 실제 스트리밍
// 답변 필드를 가장 잘 가리키는 신호이기 때문).
function detectFields(events) {
  const seqByPath = new Map();
  for (const ev of events) {
    if (!ev.json || typeof ev.json !== "object") continue;
    const leaves = collectStringLeaves(ev.json, "", []);
    for (const { path, value } of leaves) {
      if (!seqByPath.has(path)) seqByPath.set(path, []);
      seqByPath.get(path).push(value);
    }
  }
  const candidates = [];
  for (const [path, values] of seqByPath.entries()) {
    candidates.push({
      path,
      classification: classifySequence(values),
      count: values.length,
      // 값이 매번 똑같은 필드(예: 매 이벤트마다 "grounded"만 반복되는 타입 태그)는
      // 등장 횟수만으로 보면 실제 스트리밍 답변 필드와 동점이 될 수 있지만, 답변
      // 텍스트가 아닌 게 거의 확실하다 - distinctCount를 2차 정렬 기준으로 써서
      // "값이 실제로 바뀌는" 필드를 동점자 중에서 우선시한다.
      distinctCount: new Set(values).size,
      // count/distinctCount가 둘 다 같이 동점일 수 있다(예: 매 조각마다 "grounded"/"partial"
      // 처럼 값이 바뀌긴 하지만 여전히 태그성 짧은 문자열인 필드) - 실제 답변 텍스트는
      // 태그류보다 훨씬 길게 마련이라 평균 길이를 3차 기준으로 추가해 그런 오탐을 줄인다.
      avgLength: values.reduce((sum, v) => sum + v.length, 0) / values.length,
      preview: values.slice(0, 5).map((v) => (v.length > 80 ? v.slice(0, 80) + "…" : v)),
    });
  }
  candidates.sort((a, b) => b.count - a.count || b.distinctCount - a.distinctCount || b.avgLength - a.avgLength);
  return candidates;
}

// ---------------------------------------------------------------------------
// 4) 요청 본문에서 프롬프트 필드 찾기 + {{text}} 치환
// ---------------------------------------------------------------------------

// 객체 안에서 obj[key] === targetValue (동일 참조/값)인 첫 문자열 leaf를 replacement로
// 바꾼다 - substring 치환이 실패했을 때만 쓰는 안전한 대체 경로.
function replaceFirstMatchingLeaf(obj, targetValue, replacement) {
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      if (obj[i] === targetValue) { obj[i] = replacement; return true; }
      if (obj[i] && typeof obj[i] === "object") {
        if (replaceFirstMatchingLeaf(obj[i], targetValue, replacement)) return true;
      }
    }
  } else if (obj && typeof obj === "object") {
    for (const k of Object.keys(obj)) {
      if (obj[k] === targetValue) { obj[k] = replacement; return true; }
      if (obj[k] && typeof obj[k] === "object") {
        if (replaceFirstMatchingLeaf(obj[k], targetValue, replacement)) return true;
      }
    }
  }
  return false;
}

// bodyParsed 안에서 가장 긴 문자열 값을 "사용자가 입력한 프롬프트가 들어간 자리"로
// 보고 {{text}}로 치환한다. rawBody(원문 텍스트) 안에서 그 값의 JSON 인코딩된 형태를
// 찾아 그 부분만 바꿔서, 나머지 포맷(들여쓰기/키 순서/공백)은 원문 그대로 보존한다.
//
// 반드시 {{text}}여야 한다 - {{prompt}}가 아니다. aiperf의 TemplateEndpoint.format_payload가
// Jinja2 렌더링에 실제로 넘기는 template_vars 딕셔너리(aiperf/endpoints/template_endpoint.py)에는
// "prompt"라는 키가 아예 없다(text/texts/query/queries/image/model/... 뿐). aiperf 자신의
// TemplateConfig.body 필드 설명(config/endpoint.py)엔 "Variables: {{prompt}}, ..."라고
// 적혀 있어서 그 문서를 그대로 믿고 이 이름을 썼는데, 실제 코드와 안 맞는 잘못된 문서였다.
// Jinja2는 정의 안 된 변수를 기본적으로 조용히 빈 문자열로 렌더링해서(예외를 안 던짐)
// "{{prompt}}"를 쓰면 요청은 정상적으로 나가지만 매번 빈 프롬프트("query":"")로 나가는
// 조용한 실패가 된다 - 직접 재현/확인함(inputs.json에 "query": ""로 찍힘). {{text}}로
// 바꾸니 즉시 실제 캡처한 문장이 그대로 들어가는 것까지 확인됐다.
function buildBodyTemplate(rawBody, bodyParsed) {
  if (!bodyParsed || typeof bodyParsed !== "object") {
    return { template: rawBody || "{}", promptField: null, promptValue: null };
  }
  const leaves = collectStringLeaves(bodyParsed, "", []);
  if (leaves.length === 0) {
    return { template: rawBody || JSON.stringify(bodyParsed), promptField: null, promptValue: null };
  }
  leaves.sort((a, b) => b.value.length - a.value.length);
  const target = leaves[0];
  const encoded = JSON.stringify(target.value); // 따옴표 포함, 원문과 동일한 JSON 이스케이프 규칙
  let template;
  if (rawBody && rawBody.indexOf(encoded) !== -1) {
    template = rawBody.replace(encoded, '"{{text}}"');
  } else {
    const clone = JSON.parse(JSON.stringify(bodyParsed));
    replaceFirstMatchingLeaf(clone, target.value, "{{text}}");
    template = JSON.stringify(clone);
  }
  return { template, promptField: target.path, promptValue: target.value };
}

// ---------------------------------------------------------------------------
// 6) YAML 조립 (외부 라이브러리 없이 직접 생성)
// ---------------------------------------------------------------------------

function yamlDoubleQuote(str) {
  return '"' + String(str)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t") + '"';
}

// body 템플릿은 그 자체로 큰따옴표가 잔뜩 든 JSON 문자열이라, YAML 작은따옴표 스칼라로
// 감싸는 편이 이스케이프가 훨씬 단순하다(작은따옴표만 ''로 두 배 처리하면 됨).
function yamlSingleQuote(str) {
  return "'" + String(str).replace(/'/g, "''") + "'";
}

function assembleYaml({ model, url, path, apiKey, headers, bodyTemplate, responseField, streaming, tokenizerName, promptValue, inputFilePath, mlflowTrackingUri }) {
  const lines = [];
  lines.push('schemaVersion: "2.0"');
  lines.push("benchmark:");
  // 이 플레이스홀더는 절대 "my-model"/"test-model"/"your-model" 같은 걸 쓰면 안 된다 -
  // aiperf 자신이 tokenizer.name이 안 잡혀 있을 때 모델명이 이런 패턴이면 "LLM이 지어낸
  // 가짜 이름"으로 보고 강제로 builtin(tiktoken) 토크나이저로 바꿔버린다
  // (tokenizer_fake_names.py). tokenizerName을 못 찾아서 아래 tokenizer 블록이
  // 안 붙는 경우(= 바로 이럴 때)에 이 판정까지 겹치면, 사용자가 아무 실수도 안 했는데
  // "my-model"이라는 우리 쪽 기본값 하나 때문에 오프라인 환경에서 tiktoken 다운로드를
  // 시도하다 죽는 걸로 실제 재현됨 - 이 패턴 목록과 안 겹치는 이름을 반드시 써야 한다.
  lines.push(`  model: ${yamlDoubleQuote(model || "recorded-target-model")}`);
  // gpt-4o처럼 HuggingFace에 그 이름 그대로의 토크나이저 저장소가 없는 모델은, 명시적으로
  // tokenizer.name을 안 박아두면 aiperf가 자체적으로 tiktoken(o200k_base)을 골라 쓰려고
  // 시도하다가 인터넷이 안 되는 환경에서 openaipublic.blob.core.windows.net 접속 실패로
  // 죽는다 - 이 오프라인 번들이 미리 캐시해 둔 실제 저장소(예: Xenova/gpt-4o)를 명시해서
  // 그 자동 판단 자체를 건너뛴다("--tokenizer는 항상 우선한다" - aiperf 자체 규칙).
  if (tokenizerName) {
    lines.push("  tokenizer:");
    lines.push(`    name: ${yamlDoubleQuote(tokenizerName)}`);
  }
  // --mlflow-tracking-uri를 --config와 같이 CLI로 넘기면 조용히 무시되는 걸 실제로
  // 재현/확인했다(dataset/phases와 같은 부류의 문제 - YAML에 없는 섹션이면 CLI 값이 그
  // 자리를 못 채움. 직접 --config 없이 돌리면 "Telemetry streaming enabled ... MLflow
  // live: True"가 뜨는데, --config를 끼면 이 줄 자체가 아예 안 나타나는 것까지 확인함).
  // 그래서 --mlflow-tracking-uri도 CLI로 안 보내고 YAML 자체에 mlflow.tracking_uri로
  // 직접 넣는다 - 이게 "실행은 성공했는데 MLflow에 아무 데이터도 안 나타남" 버그의 원인이었다.
  if (mlflowTrackingUri) {
    lines.push("  mlflow:");
    lines.push(`    tracking_uri: ${yamlDoubleQuote(mlflowTrackingUri)}`);
  }
  lines.push("  endpoint:");
  lines.push(`    url: ${yamlDoubleQuote(url || "")}`);
  lines.push(`    path: ${yamlDoubleQuote(path || "/")}`);
  lines.push("    type: template");
  lines.push(`    streaming: ${streaming === false ? "false" : "true"}`);
  if (apiKey) lines.push(`    api_key: ${yamlDoubleQuote(apiKey)}`);
  const headerKeys = Object.keys(headers || {});
  if (headerKeys.length) {
    lines.push("    headers:");
    for (const k of headerKeys) {
      lines.push(`      ${yamlDoubleQuote(k)}: ${yamlDoubleQuote(headers[k])}`);
    }
  } else {
    lines.push("    headers: {}");
  }
  lines.push("    template:");
  lines.push(`      body: ${yamlSingleQuote(bodyTemplate || "{}")}`);
  lines.push(`      response_field: ${yamlDoubleQuote(responseField || "")}`);
  lines.push("  dataset:");
  // 우선순위: (1) 위저드 "데이터셋" 섹션에서 이미 --input-file을 지정해 뒀다면 그 파일을
  // YAML의 dataset.path로 그대로 가리킨다(내용을 읽어서 옮겨 담지 않고 경로만 참조 -
  // aiperf 자신이 그 파일을 읽음). (2) 없으면 이번에 캡처한 요청의 실제 질문(promptValue)
  // 하나를 고정 프롬프트로. (3) 그것도 없으면 synthetic(목표 토큰 길이만 채우는 합성
  // 텍스트)으로 안전하게 대체.
  // *** dataset.path를 --config YAML 안에 직접 넣는 이유 ***: --config와 별도로
  // --custom-dataset-type/--input-file을 CLI 플래그로 같이 넘기면, YAML의 dataset
  // 섹션이 이미 유효하게 채워져 있을 때(예: records:로 프롬프트 하나가 박혀 있을 때)
  // 그 CLI 플래그가 무시되고 YAML 쪽이 이긴다 - 즉 사용자가 지정한 진짜 파일 대신
  // 레코딩 시점에 캡처했던 프롬프트 하나만 계속 나가는 걸 실제로 재현/확인했다("파일 안
  // 쓰고 하드코딩 질문만 날림" 버그). YAML 자체의 dataset.path를 그 파일로 맞추면 이
  // 모호한 CLI/config 병합에 기대지 않고 확실하게 그 파일이 쓰인다.
  if (inputFilePath) {
    lines.push("    type: file");
    lines.push("    format: single_turn");
    lines.push(`    path: ${yamlDoubleQuote(inputFilePath)}`);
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
  // requests(총 요청 수 상한)가 아니라 duration(시간 상한)을 종료 조건으로 쓴다 - 둘 다
  // "적어도 하나만 있으면 되는" 독립적인 종료 조건이라(phases.py의 BasePhaseConfig),
  // requests: 1로 박아두면 나중에 사용자가 위저드 2단계에서 --concurrency 10
  // --benchmark-duration 120으로 진짜 부하테스트를 돌려도 requests 조건이 여전히
  // 살아있어서 "1건만 보내고 즉시 종료"되는 걸 실제로 재현/확인했다(--concurrency/
  // --benchmark-duration은 오버라이드되지만 --request-count를 안 주는 이 흐름에서는
  // requests 필드를 덮어쓸 CLI 값이 없어서 YAML의 1이 그대로 유효했음). duration은
  // --benchmark-duration과 필드명이 같아서 CLI로 넘긴 값이 그대로 덮어써지므로 이 문제가
  // 없다 - 같은 조합(--concurrency 10 --benchmark-duration 10)으로 재현 테스트해서
  // 10명 동시성으로 10초 내내 도는 것까지 직접 확인함.
  lines.push("    duration: 10");
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// 종합: cURL + SSE 샘플 -> 분석 결과 (POST /api/analyze-recording 가 그대로 응답으로 씀)
// ---------------------------------------------------------------------------

function analyzeRecording({ curl, sse, model, responseFieldOverride, tokenizerName }) {
  const curlParsed = parseCurl(curl || "");
  const { events, skipped } = parseSse(sse || "");
  const candidates = detectFields(events);
  const top = responseFieldOverride
    ? candidates.find((c) => c.path === responseFieldOverride) || candidates[0] || null
    : candidates[0] || null;

  const { template: bodyTemplate, promptField, promptValue } = buildBodyTemplate(curlParsed.bodyRaw, curlParsed.bodyParsed);

  const resolvedModel = model || (curlParsed.bodyParsed && curlParsed.bodyParsed.model) || "recorded-target-model";

  const yaml = assembleYaml({
    model: resolvedModel,
    url: curlParsed.origin,
    path: curlParsed.path,
    apiKey: curlParsed.apiKey,
    headers: curlParsed.headers,
    bodyTemplate,
    responseField: top ? top.path : "",
    streaming: true,
    tokenizerName: tokenizerName || null,
    promptValue,
  });

  return {
    ok: true,
    url: curlParsed.origin,
    path: curlParsed.path,
    method: curlParsed.method,
    apiKey: curlParsed.apiKey,
    apiKeyHeaderName: curlParsed.apiKeyHeaderName,
    tokenizerName: tokenizerName || null,
    promptValue,
    headers: curlParsed.headers,
    urlParseError: curlParsed.urlParseError,
    bodyRaw: curlParsed.bodyRaw,
    bodyParsed: curlParsed.bodyParsed,
    bodyParseError: curlParsed.bodyParseError,
    bodyTemplate,
    promptField,
    eventCount: events.length,
    skippedEventCount: skipped,
    candidates,
    topCandidate: top,
    yaml,
  };
}

module.exports = {
  tokenizeCurl,
  extractApiKey,
  parseCurl,
  parseSse,
  collectStringLeaves,
  classifySequence,
  detectFields,
  buildBodyTemplate,
  assembleYaml,
  analyzeRecording,
};
