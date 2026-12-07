// result-merger.js — 여러 부하발생기 노드의 원시 요청 기록(profile_export.jsonl)을 하나로
// 모아서 백분위수를 다시 계산한다("가능한 선까지 통합" - 노드별 요약 수치를 그냥 평균내지
// 않는다). aiperf 자신의 참고 구현(aiperf/orchestrator/search_planner/_pooled_percentile.py)이
// 쓰는 것과 같은 방식 - 노드별 원시 값을 하나의 배열로 풀(pool)한 다음 그 배열에서
// percentile을 계산한다.

const fs = require("fs");
const path = require("path");

// aiperf 자신의 필터 규칙(aiperf/orchestrator/jsonl_loader.py: iter_profiling_records)과
// 동일하게 - 웜업이 아닌 프로파일링 구간의, 취소/컨텍스트 오버플로우/에러가 아닌 기록만 센다.
function isCountedRecord(record) {
  const meta = record.metadata || {};
  if (meta.benchmark_phase !== "profiling") return false;
  if (meta.was_cancelled) return false;
  if (meta.context_overflow_skip) return false;
  if (record.error != null) return false;
  return true;
}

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

function statsFor(values) {
  if (!values || values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const n = sorted.length;
  const sum = sorted.reduce((s, v) => s + v, 0);
  const avg = sum / n;
  const variance = sorted.reduce((s, v) => s + (v - avg) * (v - avg), 0) / n; // population std (numpy 기본 ddof=0)
  const row = { avg, min: sorted[0], max: sorted[n - 1], sum, std: Math.sqrt(variance) };
  for (const p of PERCENTILES) row["p" + p] = percentile(sorted, p);
  return row;
}

// 원시 jsonl 키 -> 화면이 실제로 조회하는 표시 이름(app.js LATENCY_METRIC_PRIORITY,
// generateAnalysis의 findMetric 호출들이 정확히 이 문자열을 찾는다 - 여기서 어긋나면
// "종합 분석"/막대그래프가 조용히 하나도 안 뜬다). 목록에 없는 키는 스네이크→타이틀
// 케이스로 대충 만들어서 그래도 표에는 나오게 한다(정확한 이름 매칭이 필요한 화면
// 기능만 그 특정 메트릭에 한해 안 뜰 뿐, 데이터 자체가 사라지진 않는다).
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

// nodeDirs: [{ label, dir }] - dir은 그 노드의 profile_export.jsonl이 들어있는 로컬 폴더
// (로컬 노드는 원래 그 자리, 원격 노드는 scp로 회수한 뒤의 로컬 사본 경로).
function mergeNodeResults(nodeDirs) {
  const allRecords = [];
  for (const nd of nodeDirs) {
    const records = readJsonlRecords(path.join(nd.dir, "profile_export.jsonl"));
    for (const r of records) allRecords.push(r);
  }
  const counted = allRecords.filter(isCountedRecord);

  // 메트릭별 값 풀 - metric.value가 숫자 스칼라인 것만 모은다(inter_chunk_latency처럼
  // 청크별 배열인 값은 percentile 재계산 대상이 아니라서 제외).
  const pools = {}; // key -> { values:[], unit }
  for (const r of counted) {
    const metrics = r.metrics || {};
    for (const key of Object.keys(metrics)) {
      const m = metrics[key];
      if (!m || typeof m.value !== "number") continue;
      if (!pools[key]) pools[key] = { values: [], unit: m.unit || "" };
      pools[key].values.push(m.value);
    }
  }

  const metricRows = [];
  for (const key of Object.keys(pools)) {
    const { values, unit } = pools[key];
    const stats = statsFor(values);
    if (!stats) continue;
    const displayName = METRIC_DISPLAY_NAMES[key] || titleCaseFallback(key, unit);
    metricRows.push([displayName, ...STAT_KEYS.map((k) => stats[k].toFixed(4))]);
  }

  // 처리량류(요청/초, 토큰/초)는 노드별 평균을 그냥 더하지 않는다 - 병렬로 도는 여러 노드가
  // 서로 살짝 다른 시점에 시작/종료하므로, pooled 레코드 전체의 실제 시간 구간(가장 이른
  // request_start_ns ~ 가장 늦은 request_end_ns)을 기준으로 다시 계산해야 정확하다.
  let durationSec = 0;
  if (counted.length > 0) {
    const starts = counted.map((r) => (r.metadata || {}).request_start_ns).filter((v) => typeof v === "number");
    const ends = counted.map((r) => (r.metadata || {}).request_end_ns).filter((v) => typeof v === "number");
    if (starts.length && ends.length) {
      durationSec = (Math.max(...ends) - Math.min(...starts)) / 1e9;
    }
  }
  const requestCount = counted.length;
  const totalOutputTokens = pools.output_token_count ? pools.output_token_count.values.reduce((s, v) => s + v, 0) : 0;
  const totalInputTokens = pools.input_sequence_length ? pools.input_sequence_length.values.reduce((s, v) => s + v, 0) : 0;
  const totalOutputSeq = pools.output_sequence_length ? pools.output_sequence_length.values.reduce((s, v) => s + v, 0) : totalOutputTokens;

  const safeDiv = (a, b) => (b > 0 ? a / b : 0);
  const summaryRows = [
    ["Request Count", requestCount.toFixed(2)],
    ["Benchmark Duration (sec)", durationSec.toFixed(2)],
    ["Request Throughput (requests/sec)", safeDiv(requestCount, durationSec).toFixed(2)],
    ["Output Token Throughput (tokens/sec)", safeDiv(totalOutputTokens, durationSec).toFixed(2)],
    ["Input Token Throughput (tokens/sec)", safeDiv(totalInputTokens, durationSec).toFixed(2)],
    ["Total Token Throughput (tokens/sec)", safeDiv(totalInputTokens + totalOutputTokens, durationSec).toFixed(2)],
    ["Total Input Sequence Length (tokens)", totalInputTokens.toFixed(2)],
    ["Total Output Sequence Length (tokens)", totalOutputSeq.toFixed(2)],
    ["Total Output Tokens (tokens)", totalOutputTokens.toFixed(2)],
  ];

  return {
    metrics: { header: ["Metric", ...STAT_KEYS], rows: metricRows },
    summary: { header: ["Metric", "Value"], rows: summaryRows },
    nodeCount: nodeDirs.length,
    recordCount: requestCount,
  };
}

// server.js의 parseSummaryCsv가 기대하는 그대로("메트릭 표" + 빈 줄 + "요약 표") 직렬화한다.
// parseSummaryCsv는 단순 split(",")라 값에 쉼표가 없다는 전제인데, 여기서 만드는 값은
// 전부 숫자/영문 메트릭 이름뿐이라 항상 그 전제를 만족한다.
function toCsvText(merged) {
  function esc(v) {
    const s = String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  const metricsLines = [merged.metrics.header.join(",")].concat(
    merged.metrics.rows.map((r) => r.map(esc).join(","))
  );
  const summaryLines = [merged.summary.header.join(",")].concat(
    merged.summary.rows.map((r) => r.map(esc).join(","))
  );
  return metricsLines.join("\n") + "\n\n" + summaryLines.join("\n") + "\n";
}

module.exports = { mergeNodeResults, toCsvText, percentile, statsFor, isCountedRecord, readJsonlRecords };
