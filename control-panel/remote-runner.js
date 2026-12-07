// remote-runner.js — 원격 부하발생기(윈도우 머신) 대상 SSH 헬스체크 + 오프라인 번들 배포.
//
// 이 앱은 오프라인 환경에서 돌아가는 걸 전제로 하므로 새 npm 의존성(ssh2/node-ssh 등)을
// 추가하지 않는다 - 대신 OS에 이미 있는 OpenSSH 클라이언트(ssh)와 tar를 그대로 shell-out해서
// 쓴다(둘 다 Windows 10/11에 기본 포함). server.js의 나머지 프로세스 실행이 전부
// `spawn(cmd, args, {shell:false})`만 쓰는 것과 같은 규칙을 그대로 따른다(셸 문자열 조립 없음,
// 인자는 항상 배열로 분리).
//
// v1 범위: 원격 부하발생기는 Windows만 지원한다(이 오프라인 번들 자체가 python.exe/.dll 등
// Windows 전용 배포본이라, 다른 OS엔 애초에 그대로 복사해도 실행이 안 된다).

const { spawn } = require("child_process");
const path = require("path");

const SSH_CONNECT_TIMEOUT_SEC = 6;

function sshArgsFor(node) {
  return [
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SEC}`,
    "-i", node.sshKeyPath,
    "-p", String(node.port || 22),
    `${node.sshUser}@${node.host}`,
  ];
}

// 원격에서 한 줄짜리 명령을 실행하고 끝날 때까지 기다린다. remoteCommand는 원격 쉘(기본값
// cmd.exe)이 그대로 해석하므로 따옴표 규칙은 cmd.exe 기준(경로는 큰따옴표로 감싼다).
function sshExec(node, remoteCommand, opts = {}) {
  const { timeoutMs = 15000, onLine } = opts;
  return new Promise((resolve) => {
    const proc = spawn("ssh", [...sshArgsFor(node), remoteCommand], { shell: false });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill(); } catch {}
      resolve({ ok: false, code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);

    function pump(chunk, into) {
      const text = chunk.toString("utf8");
      if (into === "out") stdout += text; else stderr += text;
      if (onLine) {
        text.split(/\r?\n/).filter(Boolean).forEach((line) => onLine(line, into));
      }
    }
    proc.stdout.on("data", (c) => pump(c, "out"));
    proc.stderr.on("data", (c) => pump(c, "err"));
    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, code: null, stdout, stderr: stderr || String(err.message || err), timedOut: false });
    });
    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr, timedOut: false });
    });
  });
}

// 배포된 런타임이 놓일 원격 경로 - 사용자가 지정한 remoteDir(부모 폴더) 밑에 항상
// "runtime" 폴더 이름으로 고정한다(deployBundle이 tar로 보내는 최상위 폴더 이름과 일치시켜야
// 하므로 - dist/runtime을 dist에서 tar로 묶으면 압축 안에도 최상위가 "runtime/"이다).
function remoteRuntimeDir(node) {
  return path.win32.join(node.remoteDir, "runtime");
}

function remotePythonExe(node) {
  return path.win32.join(remoteRuntimeDir(node), "python.exe");
}

// 원격 실행 중단. 로컬 ssh 클라이언트를 끊어도 원격 Windows의 aiperf(와 그 워커들)는 계속 돌 수 있다 -
// 그 실행에만 쓰인 결과 폴더 경로(marker)가 명령줄에 들어 있는 프로세스를 찾아, 그 자손까지 트리째
// 종료하고 남은 프로세스 수를 센다. PowerShell 스크립트는 -EncodedCommand(UTF-16LE base64)로 넘겨
// cmd.exe 따옴표 규칙을 피한다.
async function stopRemoteRun(node, marker) {
  const escaped = String(marker).replace(/'/g, "''");
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$marker = '${escaped}'
$all = Get-CimInstance Win32_Process
$roots = $all | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($marker) -and $_.ProcessId -ne $PID }
$ids = New-Object System.Collections.Generic.List[int]
foreach ($r in $roots) { $ids.Add([int]$r.ProcessId) }
for ($i = 0; $i -lt $ids.Count; $i++) {
  foreach ($c in ($all | Where-Object { $_.ParentProcessId -eq $ids[$i] })) { if (-not $ids.Contains([int]$c.ProcessId)) { $ids.Add([int]$c.ProcessId) } }
}
foreach ($id in $ids) { Stop-Process -Id $id -Force }
Start-Sleep -Seconds 2
$alive = @($ids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
Write-Output ("__STOP_RESULT__ targeted=" + $ids.Count + " alive=" + $alive.Count)
`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const result = await sshExec(node, `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`, { timeoutMs: 30000 });
  const m = /__STOP_RESULT__ targeted=(\d+) alive=(\d+)/.exec(result.stdout || "");
  if (!m) {
    return { ok: false, confirmed: false, error: (result.stderr || "").trim() || (result.timedOut ? "SSH 시간 초과" : "원격 종료 결과를 확인하지 못했습니다") };
  }
  const targeted = Number(m[1]);
  const alive = Number(m[2]);
  return { ok: alive === 0, confirmed: true, targeted, alive };
}

// 상태: "unreachable"(SSH 자체가 안 됨) | "reachable_no_runtime"(SSH는 되는데 배포 전) |
// "ready"(aiperf까지 확인됨, version 포함) | "error"(SSH는 됐는데 원인불명 실패)
async function checkNodeHealth(node) {
  const ping = await sshExec(node, "echo OK", { timeoutMs: 8000 });
  if (!ping.ok) {
    return {
      status: "unreachable",
      detail: ping.timedOut ? "연결 시간 초과 (호스트/포트/방화벽 확인)" : (ping.stderr.trim() || "SSH 연결 실패"),
    };
  }
  const exe = remotePythonExe(node);
  const checkCmd = `if exist "${exe}" ("${exe}" -m aiperf --version) else (echo __AIPERF_NOT_FOUND__)`;
  const check = await sshExec(node, checkCmd, { timeoutMs: 15000 });
  const out = (check.stdout || "").trim();
  if (out.includes("__AIPERF_NOT_FOUND__")) {
    return { status: "reachable_no_runtime", detail: "SSH 연결은 되지만 런타임이 배포되지 않았습니다." };
  }
  if (check.ok && out) {
    return { status: "ready", detail: out.split(/\r?\n/).pop() };
  }
  return { status: "error", detail: (check.stderr || "").trim() || "버전 확인 실패" };
}

// dist/runtime(776MB, 25,473개 파일)을 개별 파일 단위(scp -r)로 옮기면 파일 하나마다
// SSH 핸드셰이크에 준하는 오버헤드가 붙어 현실적인 시간 안에 안 끝난다 - tar로 하나의
// 스트림으로 묶어 파이프로 흘려보내고 원격에서 그 스트림을 그대로 풀어쓰는 방식만
// 실용적인 속도가 나온다. tar는 Windows 10/11에 기본 포함된 bsdtar를 그대로 쓴다.
function deployBundle(node, localRuntimeDir, onLine) {
  return new Promise((resolve) => {
    const parentDir = path.dirname(localRuntimeDir); // .../dist
    const folderName = path.basename(localRuntimeDir); // "runtime"
    const remoteBase = node.remoteDir;

    onLine && onLine(`원격 폴더 준비 중: ${remoteBase}`, "out");
    sshExec(node, `if not exist "${remoteBase}" mkdir "${remoteBase}"`, { timeoutMs: 15000 }).then((mk) => {
      if (!mk.ok) {
        resolve({ ok: false, error: `원격 폴더 생성 실패: ${(mk.stderr || "").trim() || "알 수 없는 오류"}` });
        return;
      }

      onLine && onLine(`전송 시작: ${localRuntimeDir} → ${remoteBase}\\${folderName} (${folderName}, tar 스트림)`, "out");
      const localTar = spawn("tar", ["czf", "-", "-C", parentDir, folderName], { shell: false });
      const remoteUntar = spawn(
        "ssh",
        [...sshArgsFor(node), `tar xzf - -C "${remoteBase}"`],
        { shell: false }
      );

      let settled = false;
      let localTarStderr = "";
      let remoteStderr = "";

      localTar.stdout.pipe(remoteUntar.stdin);
      localTar.stderr.on("data", (c) => { localTarStderr += c.toString("utf8"); });
      remoteUntar.stderr.on("data", (c) => {
        const text = c.toString("utf8");
        remoteStderr += text;
        text.split(/\r?\n/).filter(Boolean).forEach((line) => onLine && onLine(line, "err"));
      });

      function finish(ok, error) {
        if (settled) return;
        settled = true;
        resolve(ok ? { ok: true } : { ok: false, error: error || "배포 실패" });
      }

      localTar.on("error", (err) => finish(false, `로컬 tar 실행 실패: ${err.message} (Windows 10/11에는 tar.exe가 기본 포함돼 있습니다 - PATH를 확인하세요)`));
      remoteUntar.on("error", (err) => finish(false, `원격 전송(ssh) 실행 실패: ${err.message}`));
      localTar.on("close", (code) => {
        if (code !== 0) finish(false, `로컬 압축 실패 (exit ${code}): ${localTarStderr.trim()}`);
      });
      remoteUntar.on("close", (code) => {
        if (code === 0) {
          onLine && onLine("전송 및 압축 해제 완료", "out");
          finish(true);
        } else {
          finish(false, `원격 압축 해제 실패 (exit ${code}): ${remoteStderr.trim() || "원격 tar.exe 확인 필요"}`);
        }
      });
    });
  });
}

// 결과 취합(4단계) - 원격 노드가 만든 결과 폴더(profile_export.jsonl/csv/json 몇 개짜리
// 작은 폴더, 배포 때의 776MB 런타임과는 완전히 다른 규모)를 로컬로 회수한다. 파일 개수가
// 적어서 tar 스트림까지 갈 필요 없이 scp -r로 충분하다. localDir이 아직 없으면 scp가
// 그 이름 그대로 만들어서 원격 폴더의 내용물을 옮겨 담는다(cp -r과 같은 동작).
function fetchRemoteDir(node, remoteDir, localDir, onLine) {
  return new Promise((resolve) => {
    const args = [
      "-r",
      "-o", "BatchMode=yes",
      "-o", "StrictHostKeyChecking=accept-new",
      "-o", `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SEC}`,
      "-i", node.sshKeyPath,
      "-P", String(node.port || 22), // scp는 대문자 -P(ssh는 소문자 -p) - 흔한 실수 포인트
      `${node.sshUser}@${node.host}:"${remoteDir}"`,
      localDir,
    ];
    const proc = spawn("scp", args, { shell: false });
    let stderr = "";
    proc.stdout.on("data", (c) => { if (onLine) c.toString("utf8").split(/\r?\n/).filter(Boolean).forEach((l) => onLine(l, "out")); });
    proc.stderr.on("data", (c) => {
      const text = c.toString("utf8");
      stderr += text;
      if (onLine) text.split(/\r?\n/).filter(Boolean).forEach((l) => onLine(l, "err"));
    });
    proc.on("error", (err) => resolve({ ok: false, error: `scp 실행 실패: ${err.message}` }));
    proc.on("close", (code) => resolve(code === 0 ? { ok: true } : { ok: false, error: stderr.trim() || `scp exit ${code}` }));
  });
}

module.exports = { sshArgsFor, sshExec, checkNodeHealth, remoteRuntimeDir, remotePythonExe, deployBundle, fetchRemoteDir, stopRemoteRun };
