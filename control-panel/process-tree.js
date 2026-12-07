// process-tree.js - 실행(aiperf)과 그 자식 프로세스 전체를 종료하고, 실제로 모두 끝났는지 확인한다.
//
// aiperf는 내부적으로 서비스/워커 프로세스를 여러 개 띄운다(multiprocessing). 최상위 python만 kill하면
// 워커가 살아남아 대상 서버에 부하를 계속 보낼 수 있다 - "중단"을 눌렀는데 실제로는 안 멈춘 상태.
// 그래서 종료 전에 프로세스 트리(자손 PID 목록)를 먼저 찍어 두고, 트리 전체를 종료한 뒤 그 PID들이
// 하나라도 살아 있는지 확인해 결과로 돌려준다.
const { execFile } = require("child_process");

function run(cmd, args, timeoutMs = 10000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      resolve(err && !stdout ? "" : String(stdout || ""));
    });
  });
}

// pid -> ppid 표
async function processTable() {
  const table = new Map();
  if (process.platform === "win32") {
    const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }"]);
    for (const line of out.split(/\r?\n/)) {
      const m = /^(\d+)\s+(\d+)/.exec(line.trim());
      if (m) table.set(Number(m[1]), Number(m[2]));
    }
  } else {
    const out = await run("ps", ["-A", "-o", "pid=,ppid="]);
    for (const line of out.split(/\n/)) {
      const m = /^\s*(\d+)\s+(\d+)/.exec(line);
      if (m) table.set(Number(m[1]), Number(m[2]));
    }
  }
  return table;
}

async function listTree(rootPid) {
  if (!rootPid) return [];
  const table = await processTable();
  const children = new Map();
  for (const [pid, ppid] of table) {
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const out = [rootPid];
  for (let i = 0; i < out.length; i++) {
    for (const c of children.get(out[i]) || []) if (!out.includes(c)) out.push(c);
  }
  return out;
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

async function killPids(pids) {
  if (!pids.length) return;
  if (process.platform === "win32") {
    // /T는 루트 기준 트리를 다시 훑는다 - 이미 찍어 둔 자손도 하나씩 넘겨서, 중간 부모가 먼저 죽어
    // 트리에서 떨어져 나간 프로세스도 놓치지 않게 한다.
    const args = ["/F", "/T"];
    for (const pid of pids) args.push("/PID", String(pid));
    await run("taskkill", args);
  } else {
    for (const pid of pids) { try { process.kill(pid, "SIGTERM"); } catch {} }
    await new Promise((r) => setTimeout(r, 1500));
    for (const pid of pids) { if (isAlive(pid)) { try { process.kill(pid, "SIGKILL"); } catch {} } }
  }
}

// rootPid 트리 전체를 종료하고 waitMs 동안 실제 종료를 기다린다.
// 반환: { pids: 종료 대상, alive: 아직 살아 있는 PID 목록, exited: alive가 비었는지 }
async function killTreeAndVerify(rootPid, waitMs = 10000) {
  const pids = await listTree(rootPid);
  await killPids(pids);
  const deadline = Date.now() + waitMs;
  let alive = pids.filter(isAlive);
  while (alive.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    alive = alive.filter(isAlive);
  }
  if (alive.length) {
    await killPids(alive); // 한 번 더
    await new Promise((r) => setTimeout(r, 500));
    alive = alive.filter(isAlive);
  }
  return { pids, alive, exited: alive.length === 0 };
}

module.exports = { listTree, isAlive, killTreeAndVerify };
