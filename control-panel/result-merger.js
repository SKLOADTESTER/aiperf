// result-merger.js — 요청별 원시 기록(profile_export.jsonl)에서 요약 지표를 다시 계산한다.
// 쓰는 곳: 분산 실행 취합(여러 노드 기록을 하나로 풀), 중단된 실행의 CSV 합성, 시계열 조회.
//
// 지표 정의는 NVIDIA AIPerf 0.14.0 원본과 맞춘다(aiperf/metrics/types/*.py):
//   Benchmark Duration      = 가장 늦은 응답 시각 - 가장 이른 요청 시각 (benchmark_duration_metric.py)
//   Request Throughput      = 완료 요청 수 / 관측 시간
//   Output Token Throughput = Σ output_sequence_length(출력+추론 토큰) / 관측 시간
//                             (output_token_throughput_metrics.py - TotalOutputSequenceLength 사용.
//                              output_token_count(추론 토큰 제외)로 나누면 추론 모델에서 값이 작게 나온다)
//   Input Token Throughput  = Σ input_sequence_length / 관측 시간
//   Total Token Throughput  = (Σ ISL + Σ OSL) / 관측 시간 (total_token_throughput.py)
//   백분위                   = 노드별 원시 값을 하나로 풀(pool)한 뒤 numpy 기본(선형 보간) 방식
// 시간 구간(window)을 지정하면 관측 시간은 구간 길이(window_end - window_start)다(metric_dicts.py
// observation_duration) - 단, 실제 기록 범위를 벗어난 부분은 잘라낸다.
//
// 대용량(요청 15만 건 이상) 대비: 파일을 스트림으로 한 줄씩 읽고 주기적으로 이벤트 루프에 양보하며,
// Math.min(...배열)/Math.max(...배열) 같은 전개 인자(인자 개수 한도를 넘으면 RangeError)를 쓰지 않는다.

const fs = require("fs");
const path = require("path");
const readline = require("readline");

// aiperf 자신의 필터 규칙(aiperf/orchestrator/jsonl_loader.py: iter_profiling_records)과 동일하게 -
// 웜업이 아닌 프로파일링 구간의, 취소/컨텍스트 오버플로우/에러가 아닌 기록만 센다.
function isCountedRecord(record) {
  const meta = record.metadata || {};
  if (meta.benchmark_phase !== "profiling") return false;
  if (meta.was_cancelled) return false;
  if (meta.context_overflow_skip) return false;
  if (record.error != null) return false;
  return true;
}

// 같은 폴더에 함께 생기는, 요청 기록이 아닌 jsonl(aiperf config/artifacts.py의 접미사 목록과 같음).
const NON_RECORD_JSONL_SUFFIXES = ["_gpu_telemetry.jsonl", "_raw.jsonl", "_server_metrics.jsonl", "_network_latency.jsonl"];
const NON_RECORD_JSONL_NAMES = new Set([
  "gpu_telemetry_export.jsonl", "server_metrics_export.jsonl", "profile_export_raw.jsonl", "profile_export_network_latency.jsonl",
  "dataset_think_time.jsonl", // think-time-dataset.js가 결과 폴더에 만드는 파생 데이터셋
]);

// 실행 폴더에서 요청 기록 파일을 찾는다. aiperf는 --profile-export-prefix X면 X.jsonl(확장자가 붙어 있으면
// 떼고)로, 없으면 profile_export.jsonl로 쓴다(config/artifacts.py profile_export_jsonl_file).
function resolveRequestFlowFile(dir, prefix) {
  if (prefix) {
    const base = path.basename(String(prefix)).replace(/\.(jsonl|json|csv)$/i, "");
    const named = path.join(dir, `${base}.jsonl`);
    if (fs.existsSync(named)) return named;
  }
  const defaultPath = path.join(dir, "profile_export.jsonl");
  if (fs.existsSync(defaultPath)) return defaultPath;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const candidate = entries.find((e) => e.isFile() && e.name.endsWith(".jsonl")
    && !NON_RECORD_JSONL_NAMES.has(e.name) && !NON_RECORD_JSONL_SUFFIXES.some((s) => e.name.endsWith(s)));
  return candidate ? path.join(dir, candidate.name) : null;
}

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

// 한 줄씩 읽어서 onRecord(record)를 부른다. 2,000줄마다 이벤트 루프에 양보해 다른 HTTP 요청이 막히지 않게 한다.
async function forEachJsonlRecord(filePath, onRecord) {
  if (!filePath || !fs.existsSync(filePath)) return 0;
  const rl = readline.createInterface({ input: fs.createReadStream(filePath, { encoding: "utf8" }), crlfDelay: Infinity });
  let n = 0;
  for await (const line of rl) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; } // 손상된 줄(기록 중 강제 종료 등)은 건너뛴다
    onRecord(rec);
    if (++n % 2000 === 0) await yieldToEventLoop();
  }
  return n;
}

// 작은 파일용 동기 버전(호환용). 큰 파일은 forEachJsonlRecord를 쓴다.
function readJsonlRecords(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const text = fs.readFileSync(filePath, "utf8");
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { /* 손상된 줄은 건너뛴다 */ }
  }
  return records;
}

// numpy np.percentile(arr, q)의 기본 방식(정렬 후 선형보간)과 동일하게 재현한다.
function percentile(sortedArr, q) {
  const n = sortedArr.length;
  if (n === 0) return 0;
  if (n === 1) return sortedArr[0];
  const idx = (q / 100) * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedArr[lo];
  const frac = idx - lo;
  return sortedArr[lo] + (sortedArr[hi] - sortedArr[lo]) * frac;
}

const PERCENTILES = [1, 5, 10, 25, 50, 75, 90, 95, 99];
// aiperf/common/constants.py의 STAT_KEYS와 순서를 맞춘다 - control-panel의 CSV 파서
// (server.js parseSummaryCsv)와 화면 렌더러가 이 열 순서를 그대로 가정한다.
const STAT_KEYS = ["avg", "min", "max", "sum", "p1", "p5", "p10", "p25", "p50", "p75", "p90", "p95", "p99", "std"];

// Float64Array 정렬은 숫자 비교 함수를 넘기는 일반 배열 정렬보다 훨씬 빠르다(15만 개 기준 수십 ms).
function statsFor(values) {
  if (!values || values.length === 0) return null;
  const sorted = Float64Array.from(values).sort();
  const n = sorted.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += sorted[i];
  const avg = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) sq += (sorted[i] - avg) * (sorted[i] - avg);
  const row = { avg, min: sorted[0], max: sorted[n - 1], sum, std: Math.sqrt(sq / n) }; // population std (numpy 기본 ddof=0)
  for (const p of PERCENTILES) row["p" + p] = percentile(sorted, p);
  return row;
}

// 원시 jsonl 키 -> 화면이 실제로 조회하는 표시 이름(app.js LATENCY_METRIC_PRIORITY,
// generateAnalysis의 findMetric 호출들이 정확히 이 문자열을 찾는다).
const METRIC_DISPLAY_NAMES = {
  request_latency: "Request Latency (ms)",
  time_to_first_token: "Time to First Token (ms)",
  time_to_second_token: "Time to Second Token (ms)",
  inter_token_latency: "Inter Token Latency (ms)",
  output_sequence_length: "Output Sequence Length (tokens)",
  input_sequence_length: "Input Sequence Length (tokens)",
  output_token_count: "Output Token Count (tokens)",
  http_req_blocked: "HTTP Request Blocked (ms)",
};

function titleCaseFallback(key, unit) {
  const words = key.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1));
  return words.join(" ") + (unit ? ` (${unit})` : "");
}

// 요청 기록을 하나씩 받아 지표 풀/시간 범위를 쌓는 누적기. 기록 전체를 메모리에 들고 있지 않는다
// (값 배열만 쌓는다). window가 있으면 그 구간에 시작한 요청만 센다.
function createAccumulator(window) {
  const pools = {}; // key -> { values:[], unit }
  let count = 0;
  let minStartNs = Infinity, maxEndNs = -Infinity;
  return {
    add(record) {
      if (!isCountedRecord(record)) return;
      const meta = record.metadata || {};
      const startNs = meta.request_start_ns;
      if (window && (typeof startNs !== "number" || startNs < window.startNs || startNs > window.endNs)) return;
      count++;
      if (typeof startNs === "number" && startNs < minStartNs) minStartNs = startNs;
      const endNs = typeof meta.request_end_ns === "number" ? meta.request_end_ns : null;
      if (endNs != null && endNs > maxEndNs) maxEndNs = endNs;
      const metrics = record.metrics || {};
      for (const key of Object.keys(metrics)) {
        const m = metrics[key];
        // inter_chunk_latency처럼 청크별 배열 값은 백분위 재계산 대상이 아니라서 제외.
        if (!m || typeof m.value !== "number") continue;
        let pool = pools[key];
        if (!pool) pool = pools[key] = { values: [], unit: m.unit || "" };
        pool.values.push(m.value);
      }
    },
    result() {
      let durationSec = 0;
      if (count > 0 && Number.isFinite(minStartNs) && Number.isFinite(maxEndNs) && maxEndNs > minStartNs) {
        let lo = minStartNs, hi = maxEndNs;
        if (window) { lo = Math.max(lo, window.startNs); hi = Math.min(hi, window.endNs); }
        if (window && hi <= lo) { lo = minStartNs; hi = maxEndNs; }
        durationSec = (hi - lo) / 1e9;
      }
      return { pools, count, durationSec, minStartNs, maxEndNs };
    },
  };
}

function sumPool(pools, key) {
  const pool = pools[key];
  if (!pool) return 0;
  let s = 0;
  for (const v of pool.values) s += v;
  return s;
}

// 누적 결과 -> server.js parseSummaryCsv가 읽는 { metrics, summary } 표.
function buildTables({ pools, count, durationSec }) {
  const metricRows = [];
  for (const key of Object.keys(pools)) {
    const { values, unit } = pools[key];
    const stats = statsFor(values);
    if (!stats) continue;
    const displayName = METRIC_DISPLAY_NAMES[key] || titleCaseFallback(key, unit);
    metricRows.push([displayName, ...STAT_KEYS.map((k) => stats[k].toFixed(4))]);
  }
  const totalOutputTokens = sumPool(pools, "output_token_count");
  const totalInputTokens = sumPool(pools, "input_sequence_length");
  // OSL이 없는 옛 기록(아주 오래된 aiperf)만 output_token_count로 대신한다.
  const totalOsl = pools.output_sequence_length ? sumPool(pools, "output_sequence_length") : totalOutputTokens;
  const safeDiv = (a, b) => (b > 0 ? a / b : 0);
  const summaryRows = [
    ["Request Count", count.toFixed(2)],
    ["Benchmark Duration (sec)", durationSec.toFixed(2)],
    ["Request Throughput (requests/sec)", safeDiv(count, durationSec).toFixed(2)],
    ["Output Token Throughput (tokens/sec)", safeDiv(totalOsl, durationSec).toFixed(2)],
    ["Input Token Throughput (tokens/sec)", safeDiv(totalInputTokens, durationSec).toFixed(2)],
    ["Total Token Throughput (tokens/sec)", safeDiv(totalInputTokens + totalOsl, durationSec).toFixed(2)],
    ["Total Input Sequence Length (tokens)", totalInputTokens.toFixed(2)],
    ["Total Output Sequence Length (tokens)", totalOsl.toFixed(2)],
    ["Total Output Tokens (tokens)", totalOutputTokens.toFixed(2)],
  ];
  return {
    metrics: { header: ["Metric", ...STAT_KEYS], rows: metricRows },
    summary: { header: ["Metric", "Value"], rows: summaryRows },
  };
}

// nodeDirs: [{ label, dir, prefix?, status? }] - dir은 그 노드의 요청 기록이 들어있는 로컬 폴더
// (로컬 노드는 원래 자리, 원격 노드는 scp로 회수한 사본). status는 그 노드 실행의 종료 상태
// (success/failed/error/missing 등)로, 결과에 노드별로 그대로 남긴다.
async function mergeNodeResultsAsync(nodeDirs, opts = {}) {
  const acc = createAccumulator(opts.window || null);
  const nodes = [];
  for (const nd of nodeDirs) {
    const file = nd.dir ? resolveRequestFlowFile(nd.dir, nd.prefix) : null;
    const node = { label: nd.label, status: nd.status || null, file: file ? path.basename(file) : null, recordCount: 0, included: false, error: nd.error || null };
    if (file) {
      const before = acc.result().count;
      try {
        await forEachJsonlRecord(file, (r) => acc.add(r));
        node.recordCount = acc.result().count - before;
        node.included = node.recordCount > 0;
      } catch (e) {
        node.error = `기록을 읽지 못함: ${e.message}`;
      }
    } else if (!node.error) {
      node.error = "요청 기록 파일이 없습니다";
    }
    nodes.push(node);
  }
  const res = acc.result();
  const tables = buildTables(res);
  // 결과에 빠진(실패/누락) 노드가 있으면 요약 표에 같이 남긴다 - 노드 일부만으로 계산한 값을 전체 결과로
  // 오해하지 않게. (문자열 값은 CSV 파서가 그대로 보여 준다.)
  const included = nodes.filter((n) => n.included).length;
  if (nodeDirs.length > 1 || included < nodeDirs.length) {
    tables.summary.rows.push(["Nodes Included", `${included}/${nodeDirs.length}`]);
    const missing = nodes.filter((n) => !n.included).map((n) => `${n.label}(${n.status || "?"}${n.error ? ": " + n.error : ""})`);
    if (missing.length) tables.summary.rows.push(["Nodes Missing", missing.join(" / ")]);
  }
  return {
    ...tables,
    nodeCount: nodeDirs.length,
    includedNodeCount: included,
    nodes,
    recordCount: res.count,
    partial: included < nodeDirs.length,
  };
}

// 시간 구간 결과(브라우저와 같은 계산을 서버에서 할 때, 테스트용). records: 이미 파싱한 원시 기록 배열.
function summarizeRecords(records, window) {
  const acc = createAccumulator(window || null);
  for (const r of records) acc.add(r);
  return { ...buildTables(acc.result()), recordCount: acc.result().count, durationSec: acc.result().durationSec };
}

// server.js의 parseSummaryCsv가 기대하는 그대로("메트릭 표" + 빈 줄 + "요약 표") 직렬화한다.
// 값에 쉼표가 있으면 따옴표로 감싼다(parseSummaryCsv도 따옴표를 처리한다).
function toCsvText(merged) {
  function esc(v) {
    const s = String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  const metricsLines = [merged.metrics.header.join(",")].concat(merged.metrics.rows.map((r) => r.map(esc).join(",")));
  const summaryLines = [merged.summary.header.join(",")].concat(merged.summary.rows.map((r) => r.map(esc).join(",")));
  return metricsLines.join("\n") + "\n\n" + summaryLines.join("\n") + "\n";
}

module.exports = {
  mergeNodeResultsAsync, summarizeRecords, toCsvText, percentile, statsFor, isCountedRecord,
  readJsonlRecords, forEachJsonlRecord, resolveRequestFlowFile, yieldToEventLoop,
};
