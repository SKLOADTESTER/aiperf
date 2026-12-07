// aiperf와 실제 A2A(Agent-to-Agent) 에이전트 사이의 얇은 프록시.
//
// A2A 표준(SendMessage로 작업을 "제출"하면 task id만 오고, 실제 답변은 GetTask를 완료될
// 때까지 반복 폴링해야 나오는 비동기 작업 프로토콜)은 aiperf가 기본으로 가정하는 "요청 1개
// -> 응답 1개(또는 스트리밍)" 모델과 안 맞는다. aiperf 자체(이 오프라인 번들에 vendored된
// 패키지)의 폴링 지원(EndpointMetadata.requires_polling)은 실제로 확인해보니 video_generation
// 엔드포인트 하나만을 위해 aiohttp_transport.js의 _send_video_request_with_polling()에
// REST GET 폴링 URL 조립까지 통째로 하드코딩돼 있어서, POST + JSON-RPC 바디를 매번 다르게
// 보내야 하는 A2A에는 재사용할 수 없다 - aiperf 코어를 패치하는 대신(버전 갱신마다 깨질 위험),
// 여기서 SendMessage->폴링->최종 답변 추출을 전부 숨기고, aiperf에게는 평범한 "요청 1개 ->
// 응답 1개" 템플릿 엔드포인트처럼 보이게 한다 (server.js의 POST /api/a2a-proxy/:id 참고).
//
// 측정치에 대한 참고: 이 프로토콜은 스트리밍이 없으므로 TTFT/ITL 같은 토큰 단위 지표는
// 의미가 없다 - aiperf가 재는 건 "SendMessage부터 GetTask 폴링이 끝나기까지의 종단
// 지연시간"과 그 지연시간 하에서의 동시성/처리량이다.
//
// ---------------------------------------------------------------------------
// 요청 스크립트 (agentConfig.requestScript) - SendMessage 바디를 사용자 정의 함수로 생성
// ---------------------------------------------------------------------------
// 고정된 {message:{role,parts:[{kind:"text",text}]}} 모양만으로는 "바디에 필드가 더
// 필요하다"/"파일을 첨부해야 한다" 같은 시나리오를 못 담는다(사용자 요청 - LoadRunner처럼
// 스크립트로 요청을 직접 구성하고 싶다는 것). agentConfig.requestScript에 사용자가
// `(text, ctx) => ({...})` 형태의 JS 함수 표현식 하나를 써두면, 그 반환값을 SendMessage의
// params로 그대로 쓴다 - 필드 추가는 물론 ctx.readFileBase64()로 파일을 읽어 A2A의
// 멀티파트(parts) 배열에 얼마든지 끼워넣을 수 있다.
//
// 스크립트는 제어판 서버 프로세스가 아니라 별도 자식 프로세스(a2a-script-runner.js)에서 돈다. 그 프로세스는
// Node 권한 모델로 "첨부 파일 폴더"만 읽을 수 있고, 쓰기·프로세스 실행·워커 생성이 막혀 있다. 제한 시간을
// 넘기면 자식 프로세스를 실제로 종료한다(같은 프로세스 안의 Promise.race로는 동기 무한 루프를 끊을 수 없어서
// 서버 전체가 멈췄다). 종료된 뒤 다음 요청이 오면 새로 띄운다.
const vm = require("vm");
const path = require("path");
const { fork } = require("child_process");

const RUNNER_PATH = path.join(__dirname, "a2a-script-runner.js");
// Node 22.13+/23+은 --permission, 20은 --experimental-permission.
const PERMISSION_FLAG = process.allowedNodeEnvironmentFlags.has("--permission") ? "--permission" : "--experimental-permission";

// 저장 시점 문법 검사 - 컴파일만 하고 실행하지 않는다(실행은 항상 자식 프로세스에서).
function compileRequestScript(source) {
  const wrapped = `(function() {
return (
${source}
);
})()`;
  try {
    new vm.Script(wrapped, { filename: "requestScript.js" });
  } catch (e) {
    throw new Error(`요청 스크립트 문법 오류: ${e.message}`);
  }
  return true;
}

class ScriptRunner {
  constructor(attachmentDir) {
    this.attachmentDir = path.resolve(attachmentDir);
    this.child = null;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.nextId = 1;
  }
  _ensure() {
    if (this.child && this.child.connected) return this.child;
    const allowRead = (p) => `--allow-fs-read=${p}`;
    const child = fork(RUNNER_PATH, [], {
      // 첨부 폴더는 "폴더\*" 하나만 허용한다(하위 폴더 포함, 이름이 비슷한 형제 폴더는 불허). 번들의 Node 20.18은
      // "폴더\*"와 "폴더"를 함께 주면 권한 트리 생성 중 assertion(!path_prefix.empty())으로 자식이 즉시 죽는다.
      execArgv: [PERMISSION_FLAG, allowRead(RUNNER_PATH), allowRead(this.attachmentDir + path.sep + "*"), "--no-warnings"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: {}, // 서버 환경변수(토큰 등)를 넘기지 않는다
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
    child.on("message", (msg) => {
      const job = msg && this.pending.get(msg.id);
      if (!job) return;
      this.pending.delete(msg.id);
      clearTimeout(job.timer);
      if (msg.ok) job.resolve(msg.result);
      else job.reject(new Error(msg.error));
    });
    child.on("exit", (code, signal) => {
      if (this.child === child) this.child = null;
      const reason = new Error(`요청 스크립트 실행기가 종료됐습니다(${signal || code})${stderr ? ": " + stderr.trim().slice(-300) : ""}`);
      for (const [id, job] of this.pending) {
        if (job.child !== child) continue;
        clearTimeout(job.timer);
        this.pending.delete(id);
        job.reject(job.killedByTimeout ? job.timeoutError : reason);
      }
    });
    this.child = child;
    return child;
  }
  run(source, text, requestBody, timeoutMs) {
    const child = this._ensure();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const job = { resolve, reject, child, timer: null, killedByTimeout: false, timeoutError: null };
      job.timer = setTimeout(() => {
        // 제한 시간 초과 - 이 자식 프로세스를 실제로 종료한다. 같은 프로세스에서 돌던 다른 요청도
        // 함께 실패 처리된다(무한 루프면 어차피 그 요청들도 끝날 수 없다). 다음 요청은 새 프로세스로 간다.
        job.killedByTimeout = true;
        job.timeoutError = new Error(`요청 스크립트 실행이 ${timeoutMs}ms를 초과해 실행기를 종료했습니다.`);
        for (const other of this.pending.values()) {
          if (other.child === child && other !== job) {
            other.killedByTimeout = true;
            other.timeoutError = new Error(`같은 실행기에서 돌던 다른 요청 스크립트가 ${timeoutMs}ms를 초과해 실행기를 종료했습니다.`);
          }
        }
        if (this.child === child) this.child = null;
        try { child.kill("SIGKILL"); } catch {}
      }, timeoutMs);
      this.pending.set(id, job);
      try {
        child.send({ id, source, text, requestBody, attachmentDir: this.attachmentDir });
      } catch (e) {
        clearTimeout(job.timer);
        this.pending.delete(id);
        reject(new Error(`요청 스크립트 실행기에 보내지 못했습니다: ${e.message}`));
      }
    });
  }
  dispose() {
    if (this.child) { try { this.child.kill("SIGKILL"); } catch {} this.child = null; }
  }
}

const runners = new Map(); // attachmentDir -> ScriptRunner
function getRunner(attachmentDir) {
  const key = path.resolve(attachmentDir);
  if (!runners.has(key)) runners.set(key, new ScriptRunner(key));
  return runners.get(key);
}
process.on("exit", () => { for (const r of runners.values()) r.dispose(); });

// 스크립트 함수 호출의 상한 - 이 프록시 요청 하나가 aiperf의 요청 타임아웃(기본 6시간)까지 붙들지 않게.
const REQUEST_SCRIPT_TIMEOUT_MS = 5000;

async function buildSendParamsFromScript(requestScript, text, ctx) {
  let result;
  try {
    result = await getRunner(ctx.attachmentDir).run(requestScript, text, ctx.requestBody, ctx.timeoutMs || REQUEST_SCRIPT_TIMEOUT_MS);
  } catch (e) {
    throw new Error(`요청 스크립트 실행 오류: ${e.message}`);
  }
  if (!result || typeof result !== "object") {
    throw new Error(`요청 스크립트는 SendMessage에 쓰일 객체(예: {message:{...}})를 반환해야 합니다 - 실제 반환값 타입: ${result === null ? "null" : typeof result}`);
  }
  return result;
}

// 점(.)/대괄호([N]) 표기 경로로 중첩 객체 값을 읽는다. 외부 JMESPath 라이브러리 없이
// 이 정도 단순 경로 읽기만 있으면 되므로 정규식 하나로 대괄호를 점으로 바꿔서 처리한다
// (recording-analyzer.js의 "외부 라이브러리 없이 필요한 만큼만 직접 구현" 원칙과 동일).
function getByPath(obj, dotPath) {
  if (!dotPath || obj == null) return undefined;
  const tokens = String(dotPath)
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .map((t) => t.trim())
    .filter(Boolean);
  let cur = obj;
  for (const t of tokens) {
    if (cur == null) return undefined;
    cur = cur[t];
  }
  return cur;
}

// 하나의 JSON-RPC 요청(SendMessage든 GetTask든 동일한 모양)을 보내고 원문+파싱 결과를
// 같이 돌려준다 - 실패 시 원문을 그대로 보여줘야 사용자가 "테스트 메시지 보내기"에서
// 뭐가 잘못됐는지(HTML 에러 페이지가 왔다든지) 바로 알 수 있다.
//
// timeoutMs가 없으면 fetch는 대상 서버가 아예 응답을 안 줄 때 무한정 매달릴 수 있다 -
// 그러면 sendMessageAndPoll의 전체 timeoutMs 예산(폴링 사이 간격에서만 확인함)이 이
// 한 번의 요청 안에서는 전혀 강제되지 않아서, 대상 에이전트가 멈추면 이 호출 하나가
// aiperf의 요청 하나를(그리고 그 뒤의 --request-timeout-seconds 기본값인 6시간까지)
// 통째로 붙들어버리는 실제 위험이 있다 - AbortSignal.timeout으로 각 호출 자체에도
// 상한을 건다(Node 20 전역 지원 확인됨).
async function postJsonRpc(url, apiKey, method, params, id, timeoutMs) {
  // 실제로 나간 헤더/바디를 그대로 돌려준다 - "테스트 메시지 보내기" 화면에서 순수 HTML
  // 404(nginx 등) 같은 라우팅 단계 실패를 겪을 때, 재구성한 값이 아니라 정말로 나간 그대로를
  // 보여줘야 뭐가 문제인지(키가 정말 실렸는지, 바디 모양이 맞는지) 바로 확인할 수 있다.
  const headers = {
    "Content-Type": "application/json",
    ...(apiKey ? { "X-API-Key": apiKey } : {}),
  };
  const bodyObj = { jsonrpc: "2.0", id, method, params };
  const requestInfo = { url, headers, body: bodyObj };
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyObj),
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch (e) {
    const isTimeout = e.name === "TimeoutError" || e.name === "AbortError";
    return { ok: false, status: 0, json: null, rawText: isTimeout ? `요청 시간 초과 (${timeoutMs}ms)` : `네트워크 오류: ${e.message}`, request: requestInfo };
  }
  const rawText = await res.text();
  let json = null;
  try { json = JSON.parse(rawText); } catch { /* 아래 ok 체크에서 처리 */ }
  return { ok: res.ok, status: res.status, json, rawText, request: requestInfo };
}

// 핵심 함수: SendMessage 1회 + GetTask를 완료될 때까지 반복 폴링 -> 최종 답변 텍스트.
// opts.onStep(선택)은 각 단계(SendMessage 응답, 폴링마다의 응답)를 그대로 넘겨받는다 -
// "테스트 메시지 보내기" 화면에서 전체 왕복 과정을 보여주는 데 쓴다.
async function sendMessageAndPoll(agentConfig, text, opts = {}) {
  const {
    url,
    apiKey,
    // 기본값은 실제 LoadRunner로 검증된 사내 A2A 에이전트(ceo-avatar) 스크립트를 그대로
    // 옮긴 것 - method는 A2A 표준 문서의 "message/send"가 아니라 실제로는 "SendMessage"였고,
    // SendMessage 응답은 작업 정보가 "task"로 한 겹 더 감싸여 있는데(result.task.id,
    // result.task.status.state) GetTask 폴링 응답은 그 "task" 겹이 빠진 모양(result.status.state)
    // 이라는 게 실제로 확인됨 - 아래 answerPath도 같은 규칙(폴링 응답 기준)으로 맞춘 것이라,
    // 실제 폴링 응답이 이 가정과 다르면 "답변 경로에서 텍스트를 찾지 못했습니다" 에러 메시지에
    // 실제 응답 원문이 그대로 찍히니 그걸 보고 설정 화면에서 조정하면 된다.
    method = "SendMessage",
    getTaskMethod = "GetTask",
    taskIdPath = "result.task.id",
    statusPath = "result.status.state",
    doneStatusValues = ["TASK_STATE_COMPLETED"],
    failedStatusValues = ["TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"],
    answerPath = "result.status.message.parts[0].text",
    // message.role - 검증된 스크립트는 소문자 "user"를 쓴다(A2A 표준 문서에 나온
    // "ROLE_USER"와 다름 - 실제로 동작을 확인한 값을 기본값으로 채택).
    messageRole = "user",
    pollIntervalMs = 1000,
    timeoutMs = 60000,
    // "작업이 아직 안 끝났다"라서 다시 확인하는 폴링(pollIntervalMs)과는 다른 개념 - 네트워크
    // 순간 끊김/타임아웃/비정상 응답 같은 "전송 자체가 실패"한 경우를 위한 설정이다. 부하
    // 테스트 중 일시적인 hiccup 하나 때문에 그 요청 전체가 바로 실패로 잡히는 걸 원치 않을
    // 때 쓴다(사용자 요청으로 추가) - JSON-RPC가 명확한 실패 상태(failedStatusValues)를
    // 돌려준 경우는 재시도 대상이 아니다(같은 작업을 다시 물어봐도 결과가 바뀌지 않음).
    retryIntervalMs = 2000,
    maxRetries = 2,
  } = agentConfig;
  if (!url) throw new Error("A2A 에이전트 URL이 설정되지 않았습니다.");
  const onStep = (opts && opts.onStep) || (() => {});

  // SendMessage/GetTask 공통: 전송 단계 실패(HTTP 오류/타임아웃/JSON 아님)면 retryIntervalMs
  // 간격으로 최대 maxRetries번 더 시도한다. onStep은 시도마다 그대로 호출해서 "테스트 메시지
  // 보내기" 로그에 재시도 과정이 전부 보이게 한다.
  //
  // overallDeadline(선택, poll 단계에서만 넘김)이 있으면 재시도가 그 시각을 넘기지 않게
  // 스스로 잘라낸다 - 처음엔 이걸 안 넘겼는데, 매 재시도 대기(retryIntervalMs)가 바깥
  // while 루프의 deadline 체크와 무관하게 계속 쌓여서 "timeoutMs: 3000"으로 설정해도
  // 재시도가 몇 번 겹치면 실제로는 그 2배 이상 걸리는 게 실측으로 확인됨(자체 점검 중
  // 발견) - GetTask 폴링의 timeoutMs는 원래 "이 시간 안에 포기한다"는 상한 계약이었는데,
  // 재시도를 그 계약을 모른 채 무조건 자기 간격만큼 기다리게 만들어서 깨버린 것.
  async function callWithRetry(rpcMethod, params, id, timeoutBudgetMs, phase, extra, overallDeadline) {
    let result;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const budgetMs = overallDeadline
        ? Math.max(1000, Math.min(timeoutBudgetMs, overallDeadline - Date.now()))
        : timeoutBudgetMs;
      result = await postJsonRpc(url, apiKey, rpcMethod, params, id, budgetMs);
      const transportFailed = !result.ok || !result.json;
      onStep({ phase, attempt: attempt + 1, maxAttempts: maxRetries + 1, ...extra, ...result.request, response: result });
      if (!transportFailed || attempt >= maxRetries) return result;
      // 재시도 대기 자체가 남은 예산을 넘기면 더 기다리지 않고 지금까지의(실패) 결과를
      // 그대로 반환한다 - 바깥 while 루프가 즉시 deadline 체크로 넘어가 정상적으로 포기한다.
      if (overallDeadline && Date.now() + retryIntervalMs >= overallDeadline) return result;
      await new Promise((resolve) => setTimeout(resolve, retryIntervalMs));
    }
    return result;
  }

  // requestScript가 있으면(사용자가 바디에 필드를 추가하거나 파일을 첨부하고 싶은 경우)
  // 그 스크립트가 만든 객체를 params로 그대로 쓴다 - 이때는 messageRole도 스크립트 안에서
  // 직접 결정하는 값이라 무시된다. 없으면 기존 고정 모양을 그대로 쓴다(하위 호환 - 이미
  // 등록된 에이전트는 동작이 전혀 안 바뀐다).
  //
  // 검증된 스크립트의 SendMessage 바디에는 message_id/context_id가 아예 없다 - 이전엔
  // A2A 표준 문서 예시를 그대로 따라 넣었지만, 실제로 동작 확인된 모양에 맞춰 뺐다(요청에
  // 없는 필드를 보내면 엄격한 스키마 검증에서 오히려 거부될 위험만 있고 얻는 게 없음).
  let sendParams;
  if (agentConfig.requestScript && agentConfig.requestScript.trim()) {
    if (!opts || !opts.attachmentDir) throw new Error("요청 스크립트의 첨부 파일 폴더가 지정되지 않았습니다.");
    const ctx = {
      requestBody: (opts && opts.requestBody) || null,
      attachmentDir: opts.attachmentDir,
      timeoutMs: opts.scriptTimeoutMs,
    };
    sendParams = await buildSendParamsFromScript(agentConfig.requestScript, text, ctx);
  } else {
    sendParams = {
      message: {
        role: messageRole,
        parts: [{ kind: "text", text }],
      },
    };
  }
  // sendResult.request는 postJsonRpc가 실제로 내보낸 그대로의 url/headers/body다(재구성값이
  // 아님) - 순수 HTML 404(nginx 등) 같은 라우팅 단계 실패를 겪을 때, 요청이 실제로 어디로
  // 어떤 헤더/바디를 달고 갔는지를 그대로 보여줘야 뭐가 문제인지(키가 정말 실렸는지, URL
  // 자체가 틀렸는지) 로그만 보고 바로 판단할 수 있다(사용자 요청으로 헤더/바디 전체 노출).
  // 전송 실패(HTTP 오류 등)면 callWithRetry가 retryIntervalMs 간격으로 재시도까지 해본 뒤의
  // 마지막 결과가 여기로 온다 - onStep은 그 재시도 각각에 대해 이미 호출됐다.
  const sendResult = await callWithRetry(method, sendParams, 1, timeoutMs, "send", {});
  if (!sendResult.ok) {
    // 실제 상위 서버가 돌려준 상태코드를 그대로 던진다 - server.js가 이걸로 aiperf에게
    // 돌려줄 응답 상태를 정한다. 예전엔 이유와 무관하게 항상 502로 고정해서, 에러 요약
    // 카드 제목엔 "502"가 찍히는데 그 안의 메시지엔 실제로는 다른 상태코드(예: 503)가
    // 적혀 있어 서로 안 맞아 보이는 문제가 있었다(사용자가 직접 스크린샷으로 지적) -
    // status(0이면 네트워크 오류/타임아웃이라 상위 상태코드 자체가 없음)가 있을 때만 싣는다.
    const err = new Error(`SendMessage 실패 (HTTP ${sendResult.status || "?"}): ${sendResult.rawText.slice(0, 300)}`);
    if (sendResult.status) {
      err.upstreamStatus = sendResult.status;
      // "SendMessage 실패"/"GetTask 실패" 접두어를 뺀, 실제 상위 서버 응답 본문만 따로
      // 들고 있는다 - server.js가 aiperf에게 돌려줄 최종 에러 메시지를 이걸로 구성하면,
      // 같은 상위 서버가 어느 단계에서 503을 주든 완전히 같은 텍스트가 나가서 aiperf 자신의
      // error_summary 집계(정확히 같은 메시지끼리만 하나로 묶음)가 자연스럽게 하나로
      // 합쳐진다 - "SendMessage 실패"/"GetTask 실패"로 접두어만 다르면 aiperf 입장에선
      // 글자 그대로 다른 에러라 둘로 쪼개져 보였다(사용자가 "같은 503인데 왜 따로
      // 나오냐"고 직접 지적해서 확인).
      err.upstreamBody = sendResult.rawText.slice(0, 300);
    }
    throw err;
  }
  if (!sendResult.json) {
    throw new Error(`SendMessage 응답이 JSON이 아닙니다: ${sendResult.rawText.slice(0, 300)}`);
  }
  const taskId = getByPath(sendResult.json, taskIdPath);
  if (taskId == null) {
    throw new Error(`SendMessage 응답에서 task id 경로("${taskIdPath}")를 찾지 못했습니다. 응답: ${JSON.stringify(sendResult.json).slice(0, 300)}`);
  }

  const deadline = Date.now() + timeoutMs;
  let pollCount = 0;
  while (true) {
    if (Date.now() >= deadline) {
      throw new Error(`GetTask 폴링이 ${timeoutMs}ms 안에 완료되지 않았습니다 (시도 ${pollCount}회).`);
    }
    pollCount++;
    // 남은 예산만큼만 이번 폴링 요청 하나에 허용한다 - 이걸 넘겨서 응답이 안 오면 다음
    // while 반복의 deadline 체크를 기다릴 필요 없이 이 호출 자체가 먼저 끊고 나온다.
    const remainingMs = Math.max(1000, deadline - Date.now());
    const pollResult = await callWithRetry(getTaskMethod, { id: taskId }, 1 + pollCount, remainingMs, "poll", { pollCount, taskId }, deadline);
    if (!pollResult.ok || !pollResult.json) {
      const err = new Error(`GetTask 실패 (HTTP ${pollResult.status || "?"}): ${pollResult.rawText.slice(0, 300)}`);
      if (pollResult.status) {
        err.upstreamStatus = pollResult.status;
        // SendMessage 쪽과 동일한 이유(위 주석 참고) - 접두어 없는 순수 상위 응답 본문.
        err.upstreamBody = pollResult.rawText.slice(0, 300);
      }
      throw err;
    }
    const status = getByPath(pollResult.json, statusPath);
    if (doneStatusValues.includes(status)) {
      const answer = getByPath(pollResult.json, answerPath);
      if (answer == null) {
        throw new Error(`작업은 완료(${status})됐지만 답변 경로("${answerPath}")에서 텍스트를 찾지 못했습니다. 응답: ${JSON.stringify(pollResult.json).slice(0, 300)}`);
      }
      return { taskId, pollCount, answer, finalResponse: pollResult.json };
    }
    if (failedStatusValues.includes(status)) {
      throw new Error(`작업이 실패 상태(${status})로 종료됐습니다. 응답: ${JSON.stringify(pollResult.json).slice(0, 300)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

module.exports = { sendMessageAndPoll, getByPath, compileRequestScript, buildSendParamsFromScript, REQUEST_SCRIPT_TIMEOUT_MS };
