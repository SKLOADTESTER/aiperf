// option-rules.js - 옵션끼리의 상관관계(같이 쓰면 오류 / 한쪽이 무시됨 / 짝이 필요함)를 담은 규칙 모음.
//
// 왜 필요한가: aiperf는 251개 옵션 중 상당수가 "다른 옵션이 특정 값일 때만" 의미가 있다. 어긋나면 두 가지로
// 갈리는데, (1) 실행 자체를 거부(수십 초 뒤에야 알게 됨)하거나 (2) 그 옵션을 조용히 버리고 그냥 돈다. (2)가
// 특히 위험하다 - 화면에는 설정한 대로 보이는데 실제 부하는 다르게 나가서, 결과를 믿고 판단하면 틀린 결론에
// 도달한다(실제로 --config + --concurrency-ramp-duration 조합에서 램프업이 통째로 무시되는 걸 겪었다).
// 그래서 실행 전에 전부 미리 짚어준다.
//
// 규칙의 출처는 전부 aiperf 소스의 실제 검증 코드다(config/flags/_converter_*.py, config/config.py,
// config/phases.py, config/endpoint.py, config/dataset/config.py, config/accuracy.py). 각 규칙에 `src`로
// 근거 위치를 적어뒀고, scratchpad의 테스트가 실제 aiperf 파서에 같은 조합을 통과시켜 규칙이 맞는지 확인한다.
//
// 이 파일이 public/ 아래 있는 이유: 브라우저(고급 구성 화면)와 서버(server.js의 검증 API)가 같은 규칙을
// 써야 하는데, 규칙을 두 벌로 관리하면 반드시 어긋난다. public/에 두면 서버는 require로, 브라우저는
// <script>로 같은 파일을 읽는다.

(function (factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.AiperfOptionRules = api;
})(function () {
  "use strict";

  // --config(레코딩 YAML)가 있으면 command-builder.js가 실행 직전에 지우는 키들. YAML 안에 같은 설정이
  // 이미 들어있어서 CLI로 같이 보내면 aiperf가 YAML 쪽을 쓰기 때문(실측 확인).
  const CONFIG_OWNED_KEYS = [
    "url", "custom-endpoint", "endpoint-type", "header", "api-key", "model-names",
    "input-file", "custom-dataset-type", "dataset-sampling-strategy",
  ];

  // 엔드포인트 메타데이터(aiperf plugin/plugins.yaml에서 실제로 덤프한 값).
  const ENDPOINTS_NO_TEXT = ["image-retrieval"]; // tokenizes_input=false & produces_tokens=false
  const ENDPOINTS_NO_STREAMING = [
    "cohere-rankings", "chat-embeddings", "embeddings", "hf-tei-rankings",
    "image-edit", "video-generation", "image-retrieval", "nim-embeddings", "nim-rankings",
  ];
  const ENDPOINTS_FORM_DATA = ["image-edit", "video-generation"];

  // --isl-block-size를 실제로 소비하는 트레이스 형식(hash_id를 토큰 블록으로 푸는 로더들).
  const BLOCK_SIZE_TRACE_FORMATS = ["mooncake-trace", "bailian-trace", "burst-gpt-trace", "sagemaker-data-capture"];

  // 값에 콤마를 넣으면 "스윕"이 되는 옵션들(aiperf sweep/expand.py MAGIC_LIST_FIELDS 중 CLI 플래그가 있는 것).
  const MAGIC_LIST_KEYS = [
    "concurrency", "request-count", "benchmark-duration", "conversation-num", "num-users",
    "prefill-concurrency", "request-rate", "prompt-input-tokens-mean", "prompt-input-tokens-stddev",
    "prompt-output-tokens-mean", "prompt-output-tokens-stddev", "conversation-turn-mean",
  ];

  // 합성(synthetic) 데이터셋에서만 쓸 수 있는 옵션들 - 파일/공개 데이터셋과 같이 주면 aiperf가 시작을 거부한다.
  const SYNTHETIC_ONLY_KEYS = [
    "prompt-prefix-length", "prompt-prefix-pool-size", "shared-system-prompt-length", "user-context-prompt-length",
    "prompt-input-tokens-mean", "prompt-input-tokens-stddev",
    "prompt-batch-size", "seq-dist",
    "image-batch-size", "audio-batch-size", "video-batch-size",
    "image-source", "image-source-sampling",
  ];
  // 위와 같은 부류지만 컨트롤패널이 "Think Time"으로 따로 다루는 옵션들(아래 think-time 규칙에서 처리).
  const TURN_KEYS = [
    "conversation-turn-mean", "conversation-turn-stddev", "conversation-turn-delay-mean",
    "conversation-turn-delay-stddev", "conversation-turn-delay-ratio",
  ];

  // baseten_trace 로더만 소비하는 재생 옵션들.
  const BASETEN_ONLY_KEYS = [
    "trace-session-sample-ratio", "replay-speedup", "max-idle-gap-cap-seconds",
    "open-loop-replay", "open-loop-strict", "omit-kv-hints", "force-min-tokens",
  ];

  // --search-recipe가 있을 때만 의미가 있는 값들(없으면 조용히 무시 - aiperf 도움말의 "ignored otherwise").
  const RECIPE_ONLY_KEYS = [
    "ttft-sla-ms", "itl-sla-ms", "tpot-sla-ms", "e2e-sla-ms", "error-rate-sla", "slo-attainment-fraction",
    "search-style", "degradation-threshold", "degradation-metric-tag", "degradation-stat",
    "isl-min", "isl-max", "isl-steps", "concurrency-min", "concurrency-max", "concurrency-steps",
    "osl-min", "osl-max", "osl-steps",
  ];

  // --search-space와 함께여야만 동작하는 탐색 옵션들.
  const SEARCH_COMPANION_KEYS = [
    "search-metric", "search-stat", "search-direction", "search-max-iterations", "search-initial-points",
    "search-random-seed", "search-planner", "optuna-sampler", "optuna-acquisition", "optuna-terminator",
    "search-percentile-pooling", "bo-constraint-mode",
  ];

  // 여러 번 반복 실행(--num-profile-runs > 1)일 때만 의미가 있는 옵션들.
  const REPEAT_TRIAL_KEYS = ["set-consistent-seed", "profile-run-disable-warmup-after-first", "profile-run-cooldown-seconds"];

  const WARMUP_TRIGGER_KEYS = ["warmup-request-count", "num-warmup-sessions", "warmup-duration"];
  const WARMUP_SECONDARY_KEYS = [
    "warmup-concurrency", "warmup-prefill-concurrency", "warmup-request-rate", "warmup-arrival-pattern",
    "warmup-concurrency-ramp-duration", "warmup-prefill-concurrency-ramp-duration", "warmup-request-rate-ramp-duration",
  ];

  const MLFLOW_SECONDARY_KEYS = ["mlflow-experiment", "mlflow-run-name", "mlflow-tag", "mlflow-parent-run-id", "mlflow-artifact-glob"];
  const WANDB_SECONDARY_KEYS = ["wandb-entity", "wandb-run-name", "wandb-tag"];
  const OTEL_SECONDARY_KEYS = ["stream", "otel-resource-attributes", "gen-ai-provider"];

  // 트레이스(파일/공개) 데이터셋에서만 효과가 있는 재생 지연 옵션들 - 합성 데이터셋에서는 조용히 버려진다.
  const TRACE_DELAY_KEYS = ["ignore-trace-delays", "use-think-time-only", "trace-idle-gap-cap-seconds", "inter-turn-delay-cap-seconds"];
  const SYNTHESIS_KEYS = [
    "synthesis-speedup-ratio", "synthesis-prefix-len-multiplier", "synthesis-prefix-root-multiplier",
    "synthesis-prompt-len-multiplier", "synthesis-output-len-multiplier", "synthesis-max-isl", "synthesis-max-osl",
    "allow-dataset-wrap",
  ];

  // ---------------------------------------------------------------------------
  // 입력 정규화
  // ---------------------------------------------------------------------------

  // 같은 선택지를 스키마는 하이픈(chat-embeddings), aiperf는 밑줄(chat_embeddings)이나 슬래시(application/json)로
  // 쓴다 - 기호만 다른 같은 값으로 취급한다.
  function sameChoice(a, b) {
    const n = (s) => String(s || "").replace(/[_/]/g, "-").toLowerCase();
    return n(a) === n(b);
  }
  function inChoices(value, list) {
    return list.some((c) => sameChoice(value, c));
  }

  // command-builder.js의 buildArgs와 똑같은 기준으로 "실제로 명령어에 실릴 옵션"만 골라낸다.
  // 특히 boolean은 기본값과 같으면 아예 안 나가므로(= aiperf 입장에선 "설정 안 함"), 그걸 설정한 것으로
  // 오해하면 있지도 않은 충돌을 경고하게 된다.
  function buildEffective(config, schema) {
    const options = new Map();
    for (const cat of schema || []) {
      for (const opt of cat.options || []) options.set(opt.primary.replace(/^--/, ""), opt);
    }
    const usesConfigFile = !!(config && config["config"]);
    const set = new Map(); // key -> { value, bool }
    const strippedByConfigFile = [];
    for (const key of Object.keys(config || {})) {
      if (key.startsWith("_")) continue; // 컨트롤패널 내부 값(_ssl_insecure 등)은 CLI 플래그가 아니다
      const raw = config[key];
      if (raw === null || raw === undefined || raw === "") continue;
      if (usesConfigFile && CONFIG_OWNED_KEYS.includes(key)) { strippedByConfigFile.push(key); continue; }
      const opt = options.get(key);
      if (opt && opt.type === "boolean") {
        const wantTrue = raw === true || raw === "true";
        const defaultTrue = opt.default === "True" || opt.default === true;
        if (wantTrue === defaultTrue) continue; // 기본값과 같으면 명령어에 안 실린다
        if (!wantTrue) {
          const neg = (opt.flags || []).find((f) => f !== opt.primary && f.indexOf("--no-") === 0);
          if (!neg) continue; // 끌 방법이 없는 플래그 - 역시 안 실린다
        }
        set.set(key, { value: wantTrue, bool: wantTrue });
        continue;
      }
      const trimmed = String(raw).trim();
      if (trimmed === "") continue;
      set.set(key, { value: trimmed, bool: null });
    }
    return { set, usesConfigFile, strippedByConfigFile, options };
  }

  // ---------------------------------------------------------------------------
  // 규칙 평가
  // ---------------------------------------------------------------------------

  function analyze(config, schema) {
    const eff = buildEffective(config, schema);
    const S = eff.set;
    const out = [];

    const has = (k) => S.has(k);
    const val = (k) => (S.has(k) ? S.get(k).value : undefined);
    const isTrue = (k) => S.has(k) && S.get(k).bool === true;
    const num = (k) => {
      const v = val(k);
      if (v === undefined) return null;
      const n = Number(String(v).split(",")[0]);
      return Number.isFinite(n) ? n : null;
    };
    const present = (keys) => keys.filter(has);
    const flags = (keys) => keys.map((k) => "--" + k).join(", ");
    const add = (f) => out.push(f);

    // ---- 데이터셋 종류 판정 -------------------------------------------------
    // --config(YAML)가 있으면 데이터셋/엔드포인트는 YAML이 정하므로 여기서 추측하면 틀린 경고가 난다.
    const ownedByYaml = eff.usesConfigFile;
    const isPublic = !ownedByYaml && (has("public-dataset") || has("hf-weka-dataset"));
    const isFile = !ownedByYaml && !isPublic && has("input-file");
    const isSynthetic = !ownedByYaml && !isPublic && !isFile;
    const datasetKnown = !ownedByYaml;
    const dsFormat = val("custom-dataset-type");
    const isWeka = (isFile && sameChoice(dsFormat, "weka-trace")) ||
      (isPublic && /weka/i.test(String(val("public-dataset") || "") + String(has("hf-weka-dataset") ? " weka-hf" : "")));

    // ---- 부하 단계(phase) 종류 판정 ----------------------------------------
    // aiperf _profiling_phase_type과 같은 순서로 판정한다.
    const hasRate = has("request-rate") || has("request-rate-series");
    let phaseType;
    if (isTrue("fixed-schedule")) phaseType = "fixed_schedule";
    else if (has("user-centric-rate")) phaseType = "user_centric";
    else if (hasRate) {
      if (!has("arrival-pattern") && has("arrival-smoothness")) phaseType = "gamma";
      else if (sameChoice(val("arrival-pattern"), "gamma")) phaseType = "gamma";
      else if (sameChoice(val("arrival-pattern"), "constant")) phaseType = "constant";
      else phaseType = "poisson";
    } else phaseType = "concurrency";
    const rateControlled = ["poisson", "gamma", "constant", "user_centric"].includes(phaseType);

    // ---- 스윕(magic list) 판정 ---------------------------------------------
    const magicListKeys = MAGIC_LIST_KEYS.filter((k) => has(k) && String(val(k)).indexOf(",") !== -1);
    const hasSweep = magicListKeys.length > 0 || has("search-space") || has("search-recipe") || has("variant");

    // =========================================================================
    // 1. 데이터셋 종류와 맞지 않는 옵션
    // =========================================================================
    if (datasetKnown && (isFile || isPublic)) {
      const viol = present(SYNTHETIC_ONLY_KEYS);
      if (viol.length) {
        add({
          id: "synthetic-only-with-file-dataset",
          level: "error",
          title: "합성 데이터 전용 옵션을 파일/공개 데이터셋과 같이 썼습니다",
          detail: `${flags(viol)} 은(는) aiperf가 프롬프트를 직접 만들어낼 때(합성 데이터셋)만 쓸 수 있습니다. 지금은 ${isFile ? "--input-file(내 파일)" : "--public-dataset(공개 데이터셋)"} 을 쓰고 있어서 프롬프트 내용·길이가 이미 그 데이터에 정해져 있습니다. aiperf가 시작 자체를 거부합니다.`,
          fix: `${flags(viol)} 을(를) 빼거나, 데이터셋을 "합성 데이터"로 바꾸세요.`,
          keys: viol.concat(isFile ? ["input-file"] : ["public-dataset"]),
          src: "_converter_dataset.py _reject_file_dataset_incompatible",
        });
      }
    }

    // Think Time(대화 턴) 옵션: 컨트롤패널이 파일 데이터셋일 때 자동 변환해준다(think-time-dataset.js).
    if (datasetKnown) {
      const turnsSet = present(TURN_KEYS);
      if (turnsSet.length && isPublic) {
        add({
          id: "think-time-with-public-dataset",
          level: "error",
          title: "Think Time(대화 턴) 옵션은 공개 데이터셋과 같이 쓸 수 없습니다",
          detail: `${flags(turnsSet)} 은(는) 합성 데이터셋 전용입니다. --public-dataset 데이터에는 턴 구조가 이미 들어 있어서 aiperf가 시작을 거부합니다.`,
          fix: "공개 데이터셋을 쓰려면 Think Time 옵션을 빼세요. Think Time이 꼭 필요하면 내 파일(--input-file)이나 합성 데이터를 쓰세요.",
          keys: turnsSet.concat(["public-dataset"]),
          src: "_converter_dataset.py _reject_file_dataset_incompatible",
        });
      } else if (turnsSet.length && isFile) {
        // 컨트롤패널의 자동 변환이 받아주는 범위인지 확인한다(think-time-dataset.js의 거부 조건과 동일).
        const blockers = [];
        if (has("conversation-turn-stddev") && num("conversation-turn-stddev") !== 0) blockers.push("conversation-turn-stddev");
        if (has("conversation-turn-delay-stddev") && num("conversation-turn-delay-stddev") !== 0) blockers.push("conversation-turn-delay-stddev");
        if (has("conversation-turn-delay-ratio") && num("conversation-turn-delay-ratio") !== 1) blockers.push("conversation-turn-delay-ratio");
        if (has("custom-dataset-type") && !sameChoice(dsFormat, "single-turn")) blockers.push("custom-dataset-type");
        if (blockers.length) {
          add({
            id: "think-time-file-unconvertible",
            level: "error",
            title: "Think Time + 내 파일 조합을 자동 변환할 수 없습니다",
            detail: `컨트롤패널은 Think Time을 쓸 때 파일을 세션 단위로 묶어 자동 변환하지만, ${flags(blockers)} 때문에 변환할 수 없습니다(변환은 편차 0·지연 배율 1·single-turn 형식만 지원).`,
            fix: `${flags(blockers)} 을(를) 기본값으로 되돌리거나 Think Time을 끄세요.`,
            keys: blockers.concat(["input-file"]),
            src: "think-time-dataset.js",
          });
        } else {
          add({
            id: "think-time-file-autoconvert",
            level: "info",
            title: "Think Time + 내 파일: 실행 직전에 자동 변환됩니다",
            detail: "aiperf는 원래 대화 턴 옵션과 --input-file을 같이 쓰면 시작을 거부합니다. 컨트롤패널이 파일을 세션 단위로 묶고 턴 사이 대기를 넣은 파생 파일을 만들어 대신 넘기므로 그대로 실행됩니다.",
            fix: "",
            keys: turnsSet.concat(["input-file"]),
            src: "think-time-dataset.js",
          });
        }
      }
    }

    // 평균 없이 편차만 주면 aiperf가 "mean Field required"로 시작을 거부한다(편차는 평균에 붙는 값이라서).
    if (datasetKnown && isSynthetic) {
      const MEAN_STDDEV = [
        ["prompt-output-tokens-stddev", "prompt-output-tokens-mean", "출력 토큰 길이"],
        ["rankings-passages-stddev", "rankings-passages-mean", "랭킹 문서 개수"],
        ["rankings-passages-prompt-token-stddev", "rankings-passages-prompt-token-mean", "랭킹 문서 토큰 수"],
        ["rankings-query-prompt-token-stddev", "rankings-query-prompt-token-mean", "랭킹 질의 토큰 수"],
        ["audio-length-stddev", "audio-length-mean", "오디오 길이"],
        ["image-width-stddev", "image-width-mean", "이미지 너비"],
        ["image-height-stddev", "image-height-mean", "이미지 높이"],
      ];
      const orphanStddev = MEAN_STDDEV.filter(([sd, mean]) => has(sd) && !has(mean));
      if (orphanStddev.length) {
        add({
          id: "stddev-requires-mean",
          level: "error",
          title: "편차만 있고 평균이 없습니다",
          detail: orphanStddev.map(([sd, mean, label]) => `${label}: --${sd} 를 쓰려면 --${mean} 도 있어야 합니다`).join("; ") + ".",
          fix: orphanStddev.map(([, mean]) => "--" + mean).join(", ") + " 을(를) 함께 지정하거나 편차 옵션을 빼세요.",
          keys: orphanStddev.flatMap(([sd, mean]) => [sd, mean]),
          src: "config/dataset 의 mean/stddev 쌍 검증",
        });
      }
    }

    if (datasetKnown && has("custom-dataset-type") && !isFile) {
      add({
        id: "custom-dataset-type-requires-file",
        level: "error",
        title: "--custom-dataset-type 은 내 파일과 함께 써야 합니다",
        detail: "데이터 형식은 --input-file 로 준 파일을 어떻게 읽을지 지정하는 옵션입니다. 파일이 없으면 붙일 데가 없어서 aiperf가 거부합니다.",
        fix: "--input-file 로 데이터 파일을 지정하거나 --custom-dataset-type 을 빼세요.",
        keys: ["custom-dataset-type", "input-file"],
        src: "_converter_dataset.py _apply_dataset_type (synthetic.format extra_forbidden)",
      });
    }

    // 파일/공개 데이터셋에서는 프롬프트 생성용 서브테이블이 통째로 버려진다(aiperf _apply_dataset_type) -
    // 오류는 안 나지만 이미지/오디오/영상/랭킹 모양을 아무리 지정해도 아무 효과가 없다.
    if (datasetKnown && (isFile || isPublic)) {
      const MEDIA_SHAPING = [
        "image-width-mean", "image-width-stddev", "image-height-mean", "image-height-stddev", "image-format",
        "audio-length-mean", "audio-length-stddev", "audio-format", "audio-depths", "audio-sample-rates", "audio-num-channels",
        "video-duration", "video-fps", "video-width", "video-height", "video-synth-type", "video-format", "video-codec",
        "video-audio-sample-rate", "video-audio-num-channels", "video-audio-codec", "video-audio-depth",
        "rankings-passages-mean", "rankings-passages-stddev", "rankings-passages-prompt-token-mean",
        "rankings-passages-prompt-token-stddev", "rankings-query-prompt-token-mean", "rankings-query-prompt-token-stddev",
        "prompt-corpus",
      ];
      const dropped = present(MEDIA_SHAPING);
      if (dropped.length) {
        add({
          id: "media-shaping-ignored-on-file",
          level: "warn",
          title: "생성용 모양 옵션이 무시됩니다",
          detail: `${flags(dropped)} 은(는) aiperf가 데이터를 직접 만들어낼 때(합성 데이터셋)만 쓰는 값입니다. 지금은 ${isFile ? "내 파일" : "공개 데이터셋"} 을 쓰고 있어서 내용이 이미 정해져 있고, 이 값들은 조용히 버려집니다.`,
          fix: "합성 데이터셋으로 바꾸거나 위 옵션을 빼세요.",
          keys: dropped.concat(isFile ? ["input-file"] : ["public-dataset", "hf-weka-dataset"].filter(has)),
          src: "_converter_dataset.py _apply_dataset_type (FILE/PUBLIC에서 서브테이블 제거)",
        });
      }
    }

    if (datasetKnown && has("input-file") && (has("public-dataset") || has("hf-weka-dataset"))) {
      add({
        id: "input-file-vs-public-dataset",
        level: "error",
        title: "내 파일과 공개 데이터셋을 동시에 지정했습니다",
        detail: "데이터 출처는 하나만 고를 수 있습니다. 둘 다 주면 aiperf가 시작을 거부합니다.",
        fix: "--input-file 이나 --public-dataset(--hf-weka-dataset) 중 하나만 남기세요.",
        keys: ["input-file", "public-dataset", "hf-weka-dataset"].filter(has),
        src: "dataset/config.py PublicDataset (path 필드 없음)",
      });
    }

    // 접두 프롬프트는 두 가지 방식이 있는데 섞어 쓰면 거부된다.
    if (datasetKnown && isSynthetic) {
      const poolStyle = present(["prompt-prefix-pool-size", "prompt-prefix-length"]);
      const sharedStyle = present(["shared-system-prompt-length", "user-context-prompt-length"]);
      if (poolStyle.length && sharedStyle.length) {
        add({
          id: "prefix-prompt-styles-exclusive",
          level: "error",
          title: "접두 프롬프트 방식을 두 가지 섞어 썼습니다",
          detail: `${flags(poolStyle)}(공통 접두문 여러 개를 만들어 돌려쓰는 방식)와 ${flags(sharedStyle)}(시스템 공통문 + 사용자별 문맥을 나눠 주는 방식)는 서로 배타적입니다.`,
          fix: "둘 중 한 방식만 쓰세요.",
          keys: poolStyle.concat(sharedStyle),
          src: "dataset/config.py prefix_prompts 배타 검증",
        });
      }
    }

    if (datasetKnown && has("dataset-filter") && !isPublic) {
      add({
        id: "dataset-filter-requires-public",
        level: "error",
        title: "--dataset-filter 는 공개 데이터셋에서만 씁니다",
        detail: "--dataset-filter 는 --public-dataset 으로 받은 데이터를 걸러내는 옵션입니다. 공개 데이터셋이 없으면 aiperf가 거부합니다.",
        fix: "--public-dataset 을 지정하거나 --dataset-filter 를 빼세요.",
        keys: ["dataset-filter"],
        src: "_converter_dataset.py build_dataset",
      });
    }

    if (datasetKnown && has("hf-subset") && !isPublic) {
      add({
        id: "hf-subset-requires-public",
        level: "error",
        title: "--hf-subset 은 공개 데이터셋에서만 씁니다",
        detail: "--hf-subset 은 HuggingFace 공개 데이터셋의 서브셋을 고르는 옵션이라, 공개 데이터셋이 아니면 설정 검증에서 거부됩니다.",
        fix: "--public-dataset 을 지정하거나 --hf-subset 을 빼세요.",
        keys: ["hf-subset"],
        src: "_converter_dataset.py _flat_dataset_fields + DatasetConfig",
      });
    }

    if (datasetKnown && has("hf-weka-dataset") && has("public-dataset") && !sameChoice(val("public-dataset"), "weka-hf")) {
      add({
        id: "hf-weka-pairing",
        level: "error",
        title: "--hf-weka-dataset 은 --public-dataset weka-hf 와만 씁니다",
        detail: `--hf-weka-dataset 은 weka-hf 데이터셋의 HuggingFace 저장소를 지정하는 옵션인데 --public-dataset 이 ${val("public-dataset")} 으로 되어 있습니다.`,
        fix: "--public-dataset 을 weka-hf 로 바꾸거나 --hf-weka-dataset 을 빼세요.",
        keys: ["hf-weka-dataset", "public-dataset"],
        src: "dataset/config.py PublicDataset._validate_weka_hf",
      });
    }
    if (datasetKnown && sameChoice(val("public-dataset"), "weka-hf") && !has("hf-weka-dataset")) {
      add({
        id: "weka-hf-requires-repo",
        level: "error",
        title: "--public-dataset weka-hf 는 --hf-weka-dataset 이 필요합니다",
        detail: "weka-hf 는 어떤 HuggingFace 저장소를 쓸지 따로 지정해야 하는 데이터셋입니다.",
        fix: "--hf-weka-dataset 에 저장소 이름을 넣으세요.",
        keys: ["public-dataset", "hf-weka-dataset"],
        src: "dataset/config.py PublicDataset._validate_weka_hf",
      });
    }

    // baseten_trace 전용 재생 옵션
    if (datasetKnown) {
      const basetenSet = present(BASETEN_ONLY_KEYS);
      if (basetenSet.length) {
        const isBaseten = isFile && sameChoice(dsFormat, "baseten-trace");
        if (!isFile || isPublic) {
          add({
            id: "baseten-only-needs-file",
            level: "error",
            title: "baseten_trace 전용 옵션을 다른 데이터셋에 썼습니다",
            detail: `${flags(basetenSet)} 은(는) baseten_trace 로더만 쓰는 재생 옵션입니다. 지금 데이터셋에서는 aiperf가 거부합니다.`,
            fix: "--input-file 과 --custom-dataset-type baseten-trace 를 함께 지정하거나, 위 옵션을 빼세요.",
            keys: basetenSet,
            src: "_converter_dataset.py _reject_baseten_only_trace_flags",
          });
        } else if (has("custom-dataset-type") && !isBaseten) {
          add({
            id: "baseten-only-wrong-format",
            level: "error",
            title: "baseten_trace 전용 옵션인데 데이터 형식이 다릅니다",
            detail: `${flags(basetenSet)} 은(는) baseten_trace 로더 전용인데 --custom-dataset-type 이 ${dsFormat} 입니다.`,
            fix: "--custom-dataset-type 을 baseten-trace 로 바꾸거나 위 옵션을 빼세요.",
            keys: basetenSet.concat(["custom-dataset-type"]),
            src: "_converter_dataset.py _reject_baseten_only_trace_flags",
          });
        }
      }

      if (isFile && sameChoice(dsFormat, "baseten-trace")) {
        const badSynth = [];
        if (has("synthesis-speedup-ratio") && num("synthesis-speedup-ratio") !== 1) badSynth.push("synthesis-speedup-ratio");
        if (has("synthesis-prefix-len-multiplier") && num("synthesis-prefix-len-multiplier") !== 1) badSynth.push("synthesis-prefix-len-multiplier");
        if (has("synthesis-prefix-root-multiplier") && num("synthesis-prefix-root-multiplier") !== 1) badSynth.push("synthesis-prefix-root-multiplier");
        if (has("synthesis-prompt-len-multiplier") && num("synthesis-prompt-len-multiplier") !== 1) badSynth.push("synthesis-prompt-len-multiplier");
        if (badSynth.length) {
          add({
            id: "baseten-synthesis-conflict",
            level: "error",
            title: "baseten_trace 에서는 쓸 수 없는 합성 배율 옵션입니다",
            detail: `baseten_trace 는 녹화된 프롬프트를 그대로 재생하므로 ${flags(badSynth)} 로 프롬프트를 다시 만들 수 없습니다(속도 조절은 --replay-speedup 을 씁니다).`,
            fix: `${flags(badSynth)} 을(를) 기본값으로 되돌리세요.`,
            keys: badSynth,
            src: "_converter_dataset.py _reject_baseten_trace_unsupported_synthesis",
          });
        }
        // 로더가 매 턴 덮어쓰는 extra-inputs 키
        const extraKeys = String(val("extra-inputs") || "")
          .split(/[\n,]/).map((s) => s.trim()).filter(Boolean)
          .map((s) => s.split(/[:=]/)[0].trim());
        const collisions = [];
        const forceMinTokensOff = S.has("force-min-tokens") && S.get("force-min-tokens").bool === false;
        if (!forceMinTokensOff && extraKeys.includes("min_tokens")) collisions.push(["min_tokens", "--no-force-min-tokens"]);
        if (!isTrue("omit-kv-hints")) {
          for (const k of ["hash_ids", "block_size"]) if (extraKeys.includes(k)) collisions.push([k, "--omit-kv-hints"]);
        }
        if (collisions.length) {
          add({
            id: "baseten-extra-inputs-collision",
            level: "error",
            title: "--extra-inputs 값이 baseten_trace 로더에 덮어써집니다",
            detail: collisions.map(([k, f]) => `${k} 은(는) 로더가 매 턴 자기 값으로 덮어쓰므로 ${f} 를 같이 줘야 내 값이 나갑니다`).join("; ") + ".",
            fix: collisions.map(([, f]) => f).join(", ") + " 을(를) 추가하거나 해당 --extra-inputs 항목을 빼세요.",
            keys: ["extra-inputs"],
            src: "_converter_dataset.py _reject_baseten_trace_extra_input_collisions",
          });
        }
      }
    }

    // --isl-block-size (프롬프트 입력 토큰 블록 크기)
    if (datasetKnown && has("prompt-input-tokens-block-size") && !isSynthetic) {
      if (isWeka) {
        add({
          id: "block-size-weka",
          level: "error",
          title: "weka 데이터셋에는 --prompt-input-tokens-block-size 를 쓸 수 없습니다",
          detail: "weka 트레이스는 블록 크기를 자기 안에 갖고 있어서 덮어쓸 수 없습니다.",
          fix: "이 옵션을 빼세요.",
          keys: ["prompt-input-tokens-block-size"],
          src: "_converter_dataset.py _apply_block_size",
        });
      } else if (isPublic || (isFile && has("custom-dataset-type") && !inChoices(dsFormat, BLOCK_SIZE_TRACE_FORMATS))) {
        add({
          id: "block-size-wrong-dataset",
          level: "error",
          title: "--prompt-input-tokens-block-size 를 쓸 수 없는 데이터셋입니다",
          detail: "이 옵션은 합성 데이터이거나 hash_id 기반 트레이스(mooncake-trace, bailian-trace, burst-gpt-trace, sagemaker-data-capture)에서만 쓸 수 있습니다.",
          fix: "이 옵션을 빼거나 데이터 형식을 위 목록 중 하나로 바꾸세요.",
          keys: ["prompt-input-tokens-block-size", "custom-dataset-type"],
          src: "_converter_dataset.py _apply_block_size",
        });
      }
    }

    if (datasetKnown && has("max-context-length")) {
      const definitelyNonWeka = isSynthetic ||
        (isPublic && !isWeka) ||
        (isFile && has("custom-dataset-type") && !sameChoice(dsFormat, "weka-trace"));
      if (definitelyNonWeka) {
        add({
          id: "max-context-length-weka-only",
          level: "error",
          title: "--max-context-length 는 weka 트레이스 전용입니다",
          detail: "녹화된 최대 프롬프트+출력 길이로 트레이스를 걸러내는 옵션이라, 다른 데이터셋에는 해당 기능 자체가 없습니다.",
          fix: "이 옵션을 빼세요.",
          keys: ["max-context-length"],
          src: "_converter_dataset.py _apply_max_context_length",
        });
      }
    }

    if (datasetKnown && (isFile || isPublic) && isTrue("ignore-trace-delays") && isTrue("use-think-time-only")) {
      add({
        id: "trace-delay-mutex",
        level: "error",
        title: "--ignore-trace-delays 와 --use-think-time-only 는 같이 못 씁니다",
        detail: "둘 다 턴 사이 대기 시간을 서로 다르게 정하는 옵션이라 하나만 켤 수 있습니다.",
        fix: "둘 중 하나만 켜세요.",
        keys: ["ignore-trace-delays", "use-think-time-only"],
        src: "dataset/config.py _validate_trace_delay_exclusivity",
      });
    }

    if (has("open-loop-strict") && isTrue("open-loop-strict") && S.has("open-loop-replay") && S.get("open-loop-replay").bool === false) {
      add({
        id: "open-loop-strict-requires-open-loop",
        level: "error",
        title: "--open-loop-strict 는 open-loop 재생에서만 씁니다",
        detail: "--no-open-loop-replay 로 closed-loop 재생을 켜 두면 strict 옵션은 의미가 없어 aiperf가 거부합니다.",
        fix: "--no-open-loop-replay 를 빼거나 --open-loop-strict 를 빼세요.",
        keys: ["open-loop-strict", "open-loop-replay"],
        src: "dataset/config.py _validate_open_loop_strict_requires_open_loop",
      });
    }

    if (datasetKnown && isSynthetic && has("image-source-sampling") && !has("image-source")) {
      add({
        id: "image-source-sampling-requires-source",
        level: "error",
        title: "--image-source-sampling 은 이미지 원본이 필요합니다",
        detail: "뽑는 방식(순서대로/섞어서 등)은 고를 이미지가 있을 때만 의미가 있습니다. 기본값인 noise(잡음 이미지 생성)에서는 뽑을 원본이 없어 aiperf가 거부합니다.",
        fix: "--image-source 를 assets 나 이미지 폴더 경로로 지정하거나 --image-source-sampling 을 빼세요.",
        keys: ["image-source-sampling", "image-source"],
        src: "dataset/config.py images.source_sampling 검증",
      });
    }
    if (datasetKnown && isSynthetic) {
      const videoAudioSubs = present(["video-audio-codec"]);
      const channels = has("video-audio-num-channels") ? num("video-audio-num-channels") : 0;
      if (videoAudioSubs.length && !(channels > 0)) {
        add({
          id: "video-audio-requires-channels",
          level: "error",
          title: "--video-audio-codec 를 썼는데 영상 오디오가 꺼져 있습니다",
          detail: `${flags(videoAudioSubs)} 은(는) 영상에 소리가 들어갈 때만 쓰는 값인데 --video-audio-num-channels 가 0입니다(소리 없음).`,
          fix: "--video-audio-num-channels 를 1 이상으로 올리거나 위 옵션을 빼세요.",
          keys: videoAudioSubs.concat(["video-audio-num-channels"]),
          src: "dataset/config.py video.audio 검증",
        });
      }
    }
    if (datasetKnown && isSynthetic) {
      const traceDelay = present(TRACE_DELAY_KEYS);
      if (traceDelay.length) {
        add({
          id: "trace-delay-ignored-on-synthetic",
          level: "warn",
          title: "트레이스 재생 옵션이 합성 데이터에서는 무시됩니다",
          detail: `${flags(traceDelay)} 은(는) 녹화된 트레이스(내 파일/공개 데이터셋)의 대기 시간을 다루는 옵션입니다. 합성 데이터에서는 aiperf가 조용히 버리고 실행합니다 - 오류는 안 나지만 설정한 대로 동작하지 않습니다.`,
          fix: "--input-file 로 트레이스를 쓰거나, 이 옵션을 빼세요.",
          keys: traceDelay,
          src: "_converter_dataset.py _apply_trace_delay_flags / _apply_inter_turn_delay_cap",
        });
      }
      const synth = present(SYNTHESIS_KEYS);
      if (synth.length) {
        add({
          id: "synthesis-ignored-on-synthetic",
          level: "warn",
          title: "--synthesis-* 옵션이 무시됩니다",
          detail: `${flags(synth)} 은(는) 파일/공개 트레이스를 다시 가공할 때만 쓰는 옵션이라, 합성 데이터에서는 조용히 버려집니다.`,
          fix: "--input-file 로 트레이스를 쓰거나, 이 옵션을 빼세요.",
          keys: synth,
          src: "_converter_dataset.py _apply_synthesis",
        });
      }
    }

    // =========================================================================
    // 2. 엔드포인트 종류와 맞지 않는 옵션
    // =========================================================================
    const epType = val("endpoint-type");
    if (!ownedByYaml && epType && inChoices(epType, ENDPOINTS_NO_TEXT)) {
      const textKeys = present([
        "prompt-input-tokens-mean", "prompt-input-tokens-stddev", "prompt-input-tokens-block-size",
        "prompt-batch-size", "seq-dist",
        "prompt-prefix-pool-size", "prompt-prefix-length", "shared-system-prompt-length", "user-context-prompt-length",
      ]);
      const tokKeys = present(["tokenizer", "tokenizer-revision", "tokenizer-trust-remote-code"]);
      if (textKeys.length || tokKeys.length) {
        add({
          id: "non-text-endpoint",
          level: "error",
          title: `--endpoint-type ${epType} 는 텍스트를 다루지 않습니다`,
          detail: `${flags(textKeys.concat(tokKeys))} 은(는) 텍스트를 토큰화하는 엔드포인트에서만 쓸 수 있습니다.`,
          fix: "해당 옵션을 빼거나 엔드포인트 종류를 바꾸세요.",
          keys: textKeys.concat(tokKeys, ["endpoint-type"]),
          src: "_converter_dataset.py _determine_needs_text",
        });
      }
    }

    if (!ownedByYaml && sameChoice(epType, "template")) {
      add({
        id: "template-endpoint-needs-config",
        level: "error",
        title: "--endpoint-type template 은 설정 파일이 있어야 합니다",
        detail: "template 엔드포인트는 요청 본문 서식(template.body)과 응답 필드를 설정 파일(YAML)에 적어야 동작합니다. 명령어 옵션만으로는 그 서식을 줄 방법이 없어 aiperf가 거부합니다.",
        fix: "홈 화면의 레코딩(요청 녹화)으로 설정 파일을 만들어 쓰세요. 그러면 --config 로 실행됩니다.",
        keys: ["endpoint-type"],
        src: "endpoint.py _validate_template_required",
      });
    }

    if (!ownedByYaml && sameChoice(val("model-selection-strategy"), "weighted")) {
      const models = String(val("model-names") || "").split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
      if (!models.length || !models.every((m) => m.includes(":"))) {
        add({
          id: "weighted-models-need-weights",
          level: "error",
          title: "weighted 전략은 모델마다 가중치가 필요합니다",
          detail: "--model-selection-strategy weighted 는 모델을 가중치 비율대로 섞어 보내는 방식이라, 모델 이름에 가중치가 붙어 있어야 합니다(예: modelA:70, modelB:30).",
          fix: "--model-names 를 \"모델이름:가중치\" 형태로 적거나 전략을 round-robin / random 으로 바꾸세요.",
          keys: ["model-selection-strategy", "model-names"],
          src: "config.py benchmark.models weighted 검증",
        });
      }
    }

    if (!ownedByYaml && isTrue("uuid-and-strip") && epType && !sameChoice(epType, "chat")) {
      add({
        id: "uuid-and-strip-chat-only",
        level: "error",
        title: "--uuid-and-strip 은 --endpoint-type chat 에서만 씁니다",
        detail: `지금 엔드포인트 종류가 ${epType} 입니다.`,
        fix: "--endpoint-type 을 chat 으로 바꾸거나 --uuid-and-strip 을 빼세요.",
        keys: ["uuid-and-strip", "endpoint-type"],
        src: "endpoint.py _validate_uuid_and_strip",
      });
    }

    if (!ownedByYaml && isTrue("streaming") && epType && inChoices(epType, ENDPOINTS_NO_STREAMING)) {
      add({
        id: "streaming-unsupported-endpoint",
        level: "warn",
        title: `--endpoint-type ${epType} 는 스트리밍을 지원하지 않습니다`,
        detail: "aiperf가 경고만 남기고 스트리밍을 끈 채로 실행합니다. 첫 토큰 지연(TTFT) 같은 스트리밍 기반 지표는 나오지 않습니다.",
        fix: "--streaming 을 끄거나, 스트리밍을 지원하는 엔드포인트(chat, completions, responses 등)를 쓰세요.",
        keys: ["streaming", "endpoint-type"],
        src: "endpoint.py normalize_before_validation",
      });
    }

    if (!ownedByYaml && has("request-content-type") && epType) {
      const needsForm = inChoices(epType, ENDPOINTS_FORM_DATA);
      const wantsJson = sameChoice(val("request-content-type"), "application-json");
      if (needsForm && wantsJson) {
        add({
          id: "content-type-requires-form-data",
          level: "error",
          title: `--endpoint-type ${epType} 는 multipart/form-data 만 받습니다`,
          detail: "이 엔드포인트는 파일 업로드 형식으로만 요청을 받는데 --request-content-type 이 application-json 으로 되어 있습니다.",
          fix: "--request-content-type 을 multipart-form-data 로 바꾸거나 빼세요(자동으로 정해집니다).",
          keys: ["request-content-type", "endpoint-type"],
          src: "endpoint.py _validate_request_content_type",
        });
      } else if (!needsForm && !wantsJson) {
        add({
          id: "content-type-form-data-unsupported",
          level: "error",
          title: `--endpoint-type ${epType} 는 multipart/form-data 를 받지 않습니다`,
          detail: "파일 업로드 형식은 image-edit, video-generation 처럼 폼 데이터를 받는 엔드포인트에서만 쓸 수 있습니다.",
          fix: "--request-content-type 을 빼거나 application-json 으로 바꾸세요.",
          keys: ["request-content-type", "endpoint-type"],
          src: "endpoint.py _validate_request_content_type",
        });
      }
    }

    if (!ownedByYaml) {
      const timeout = num("wait-for-model-timeout");
      const probeSubs = [];
      if (has("wait-for-model-interval") && num("wait-for-model-interval") !== 5) probeSubs.push("wait-for-model-interval");
      if (has("wait-for-model-mode") && !sameChoice(val("wait-for-model-mode"), "inference")) probeSubs.push("wait-for-model-mode");
      if (probeSubs.length && !(timeout > 0)) {
        add({
          id: "wait-for-model-suboptions",
          level: "error",
          title: "모델 대기 세부 옵션만 있고 대기 시간이 없습니다",
          detail: `${flags(probeSubs)} 은(는) --wait-for-model-timeout 이 0보다 커야 동작합니다.`,
          fix: "--wait-for-model-timeout 에 양수를 넣거나 세부 옵션을 빼세요.",
          keys: probeSubs.concat(["wait-for-model-timeout"]),
          src: "endpoint.py _validate_wait_for_model_coherent",
        });
      }
    }

    // =========================================================================
    // 3. 부하 생성(동시성 / 요청률 / 고정 스케줄)
    // =========================================================================
    if (has("prefill-concurrency") && !ownedByYaml && !isTrue("streaming")) {
      add({
        id: "prefill-requires-streaming",
        level: "error",
        title: "--prefill-concurrency 는 스트리밍이 켜져 있어야 합니다",
        detail: "프리필 동시성은 첫 토큰이 오는 시점을 기준으로 제한하는 옵션이라, 스트리밍이 꺼져 있으면 그 시점을 알 수 없습니다.",
        fix: "--streaming 을 켜거나 --prefill-concurrency 를 빼세요.",
        keys: ["prefill-concurrency", "streaming"],
        src: "config.py validate_prefill_requires_streaming",
      });
    }
    if (has("prefill-concurrency") && has("concurrency") && num("prefill-concurrency") > num("concurrency")) {
      add({
        id: "prefill-le-concurrency",
        level: "error",
        title: "--prefill-concurrency 가 --concurrency 보다 큽니다",
        detail: `프리필 동시성(${val("prefill-concurrency")})은 전체 동시성(${val("concurrency")}) 이하여야 합니다.`,
        fix: "프리필 동시성을 낮추거나 전체 동시성을 올리세요.",
        keys: ["prefill-concurrency", "concurrency"],
        src: "phases.py _validate_phase_constraints",
      });
    }

    if (has("num-users") && !has("user-centric-rate")) {
      add({
        id: "num-users-requires-ucr",
        level: "error",
        title: "--num-users 는 --user-centric-rate 와 함께 써야 합니다",
        detail: "가상 사용자 수는 사용자 기준 요청률 모드에서만 의미가 있습니다.",
        fix: "--user-centric-rate 를 지정하거나 --num-users 를 빼고 --concurrency 를 쓰세요.",
        keys: ["num-users", "user-centric-rate"],
        src: "_converter_profiling.py _reject_orphan_load_generator_flags",
      });
    }

    if (has("request-rate") && has("user-centric-rate")) {
      add({
        id: "rate-collision",
        level: "error",
        title: "--request-rate 와 --user-centric-rate 는 같이 못 씁니다",
        detail: "둘 다 '초당 몇 건'을 정하는 옵션이라 서로 덮어씁니다.",
        fix: "둘 중 하나만 쓰세요.",
        keys: ["request-rate", "user-centric-rate"],
        src: "resolver.py _reject_loadgen_target_collisions / _PROF_FIELD_ROUTES",
      });
    }

    if (has("request-rate-ramp-duration") && !rateControlled) {
      add({
        id: "rate-ramp-requires-rate",
        level: "error",
        title: "--request-rate-ramp-duration 은 요청률 모드에서만 씁니다",
        detail: "요청률을 서서히 올리는 옵션이라 --request-rate 나 --user-centric-rate 가 있어야 합니다. 지금은 동시성 모드입니다.",
        fix: "동시성을 서서히 올리려면 --concurrency-ramp-duration 을 쓰세요.",
        keys: ["request-rate-ramp-duration"],
        src: "_converter_profiling.py _reject_orphan_load_generator_flags",
      });
    }

    if (has("request-rate-series")) {
      if (has("request-rate")) {
        add({
          id: "rate-series-vs-rate",
          level: "error",
          title: "--request-rate 와 --request-rate-series 는 같이 못 씁니다",
          detail: "고정 요청률과 시간에 따라 변하는 요청률 표는 서로 배타적입니다.",
          fix: "둘 중 하나만 쓰세요.",
          keys: ["request-rate", "request-rate-series"],
          src: "_converter_profiling.py _apply_profiling_rate_series",
        });
      }
      if (has("user-centric-rate")) {
        add({
          id: "rate-series-vs-ucr",
          level: "error",
          title: "--request-rate-series 는 --user-centric-rate 와 같이 못 씁니다",
          detail: "사용자 기준 요청률 모드는 요청률 표를 지원하지 않습니다.",
          fix: "둘 중 하나만 쓰세요.",
          keys: ["request-rate-series", "user-centric-rate"],
          src: "_converter_profiling.py _apply_profiling_rate_series",
        });
      }
    }

    if (has("arrival-smoothness") && phaseType !== "gamma") {
      add({
        id: "arrival-smoothness-gamma-only",
        level: "error",
        title: "--arrival-smoothness 는 감마 분포에서만 씁니다",
        detail: hasRate
          ? `--arrival-pattern 이 ${val("arrival-pattern") || "poisson"} 이라 사용할 수 없습니다.`
          : "요청 간격의 뭉침 정도를 정하는 옵션이라 --request-rate(요청률 모드)가 먼저 있어야 합니다. 지금은 동시성 모드라 분포 자체가 없습니다.",
        fix: "--arrival-pattern gamma 와 --request-rate 를 함께 지정하거나 --arrival-smoothness 를 빼세요.",
        keys: ["arrival-smoothness", "arrival-pattern"],
        src: "_converter_profiling.py _apply_phase_specific_routes",
      });
    }

    if (has("arrival-pattern") && !hasRate && phaseType === "concurrency") {
      add({
        id: "arrival-pattern-ignored",
        level: "warn",
        title: "--arrival-pattern 이 무시됩니다",
        detail: "요청 도착 분포는 요청률 모드(--request-rate 또는 --user-centric-rate)에서만 쓰입니다. 지금은 동시성 모드라 aiperf가 이 값을 조용히 버립니다.",
        fix: "--request-rate 를 지정하거나 --arrival-pattern 을 빼세요.",
        keys: ["arrival-pattern"],
        src: "_converter_profiling.py _profiling_phase_type",
      });
    }

    if (phaseType === "user_centric") {
      const turnMean = has("conversation-turn-mean") ? num("conversation-turn-mean") : 1;
      if (turnMean < 2) {
        add({
          id: "ucr-requires-multi-turn",
          level: "error",
          title: "--user-centric-rate 는 멀티턴(턴 2회 이상)이 필요합니다",
          detail: "사용자 기준 요청률은 한 사용자가 여러 턴을 이어가는 걸 전제로 합니다. 현재 턴 수는 " + turnMean + " 입니다.",
          fix: "--conversation-turn-mean 을 2 이상으로 올리거나, 단일 턴이면 --request-rate 를 쓰세요.",
          keys: ["user-centric-rate", "conversation-turn-mean"],
          src: "_converter_profiling.py _validate_profiling",
        });
      }
      if (has("num-users") && has("conversation-num") && num("conversation-num") < num("num-users")) {
        add({
          id: "ucr-sessions-ge-users",
          level: "error",
          title: "--conversation-num 이 --num-users 보다 적습니다",
          detail: "사용자마다 최소 한 개의 대화가 필요합니다.",
          fix: "--conversation-num 을 --num-users 이상으로 올리세요.",
          keys: ["conversation-num", "num-users"],
          src: "phases.py validate_user_centric_constraints",
        });
      }
      if (has("num-users") && has("request-count") && num("request-count") < num("num-users")) {
        add({
          id: "ucr-requests-ge-users",
          level: "error",
          title: "--request-count 가 --num-users 보다 적습니다",
          detail: "사용자마다 최소 한 건의 요청이 필요합니다.",
          fix: "--request-count 를 --num-users 이상으로 올리세요.",
          keys: ["request-count", "num-users"],
          src: "phases.py validate_user_centric_constraints",
        });
      }
    }

    if (isTrue("fixed-schedule")) {
      const fsConflicts = present(["request-rate", "user-centric-rate", "num-users", "arrival-smoothness"]);
      if (fsConflicts.length) {
        add({
          id: "fixed-schedule-conflicts",
          level: "error",
          title: "--fixed-schedule 과 요청률 옵션은 같이 못 씁니다",
          detail: `고정 스케줄은 트레이스에 녹화된 시각 그대로 재생하는 모드라, ${flags(fsConflicts)} 처럼 속도를 따로 정하는 옵션과 충돌합니다.`,
          fix: "--fixed-schedule 을 빼거나 요청률 옵션을 빼세요.",
          keys: fsConflicts.concat(["fixed-schedule"]),
          src: "_converter_profiling.py _maybe_auto_promote_trace / FixedSchedulePhase",
        });
      }
      if (isTrue("fixed-schedule-auto-offset") && has("fixed-schedule-start-offset")) {
        add({
          id: "fixed-schedule-auto-offset-mutex",
          level: "error",
          title: "--fixed-schedule-auto-offset 과 시작 오프셋은 같이 못 씁니다",
          detail: "자동 오프셋은 시작 지점을 알아서 정하는 옵션이라 직접 지정한 시작 오프셋과 충돌합니다.",
          fix: "둘 중 하나만 쓰세요.",
          keys: ["fixed-schedule-auto-offset", "fixed-schedule-start-offset"],
          src: "phases.py _validate_fixed_schedule_constraints",
        });
      }
      if (has("fixed-schedule-start-offset") && has("fixed-schedule-end-offset") &&
          num("fixed-schedule-start-offset") > num("fixed-schedule-end-offset")) {
        add({
          id: "fixed-schedule-offset-order",
          level: "error",
          title: "고정 스케줄 시작 오프셋이 끝 오프셋보다 큽니다",
          detail: `시작 ${val("fixed-schedule-start-offset")} > 끝 ${val("fixed-schedule-end-offset")}.`,
          fix: "시작 오프셋을 끝 오프셋 이하로 맞추세요.",
          keys: ["fixed-schedule-start-offset", "fixed-schedule-end-offset"],
          src: "phases.py _validate_fixed_schedule_constraints",
        });
      }
      if (magicListKeys.length) {
        add({
          id: "fixed-schedule-vs-sweep",
          level: "error",
          title: "고정 스케줄에서는 값을 여러 개(스윕) 줄 수 없습니다",
          detail: `${flags(magicListKeys)} 에 콤마로 여러 값을 넣으면 그 수만큼 실행을 반복(스윕)하는데, 고정 스케줄은 녹화된 타이밍을 그대로 재생하는 모드라 같이 쓸 수 없습니다.`,
          fix: "값을 하나만 남기거나 --fixed-schedule 을 빼세요.",
          keys: magicListKeys.concat(["fixed-schedule"]),
          src: "_converter_profiling.py _validate_profiling",
        });
      }
    } else {
      const fsOffsets = present(["fixed-schedule-auto-offset", "fixed-schedule-start-offset", "fixed-schedule-end-offset"]);
      if (fsOffsets.length) {
        add({
          id: "fixed-schedule-offsets-require-mode",
          level: "error",
          title: "고정 스케줄 오프셋만 있고 --fixed-schedule 이 없습니다",
          detail: `${flags(fsOffsets)} 은(는) --fixed-schedule 모드에서만 쓸 수 있습니다.`,
          fix: "--fixed-schedule 을 켜거나 오프셋 옵션을 빼세요.",
          keys: fsOffsets.concat(["fixed-schedule"]),
          src: "_converter_profiling.py _apply_phase_specific_routes",
        });
      }
    }

    if (has("benchmark-grace-period") && !has("benchmark-duration")) {
      add({
        id: "grace-requires-duration",
        level: "error",
        title: "--benchmark-grace-period 는 --benchmark-duration 이 있어야 합니다",
        detail: "여유 시간은 '정해진 시간 동안 부하를 준 뒤' 남은 요청을 기다리는 구간이라, 시간 기준 종료 조건이 없으면 붙일 데가 없습니다.",
        fix: "--benchmark-duration 을 지정하거나 --benchmark-grace-period 를 빼세요.",
        keys: ["benchmark-grace-period", "benchmark-duration"],
        src: "_converter_profiling.py build_profiling",
      });
    }

    if (has("request-cancellation-delay") && !has("request-cancellation-rate")) {
      add({
        id: "cancellation-delay-requires-rate",
        level: "error",
        title: "--request-cancellation-delay 는 --request-cancellation-rate 가 있어야 합니다",
        detail: "취소 비율이 없으면 요청 취소 자체가 꺼져 있어서 지연 값이 쓰일 데가 없습니다.",
        fix: "--request-cancellation-rate 를 0보다 크게 지정하거나 지연 옵션을 빼세요.",
        keys: ["request-cancellation-delay", "request-cancellation-rate"],
        src: "_converter_profiling.py _validate_profiling",
      });
    }

    if (has("trajectory-start-min-ratio") && has("trajectory-start-max-ratio") &&
        num("trajectory-start-min-ratio") > num("trajectory-start-max-ratio")) {
      add({
        id: "trajectory-ratio-order",
        level: "error",
        title: "--trajectory-start-min-ratio 가 max 보다 큽니다",
        detail: `최소 ${val("trajectory-start-min-ratio")} > 최대 ${val("trajectory-start-max-ratio")}.`,
        fix: "최소값을 최대값 이하로 맞추세요.",
        keys: ["trajectory-start-min-ratio", "trajectory-start-max-ratio"],
        src: "phases.py validate_trajectory_start_range",
      });
    }

    if (!ownedByYaml && !has("request-count") && !has("benchmark-duration") && !has("conversation-num") && !isTrue("fixed-schedule")) {
      add({
        id: "no-stop-condition",
        level: "warn",
        title: "종료 조건이 없어 요청 10건만 보내고 끝납니다",
        detail: "--request-count, --benchmark-duration, --conversation-num 중 아무것도 없으면 aiperf가 기본값으로 10건만 보내고 종료합니다. 부하 테스트로는 너무 짧습니다.",
        fix: "--benchmark-duration(초) 이나 --request-count 를 지정하세요.",
        keys: ["request-count", "benchmark-duration"],
        src: "_converter_profiling.py _validate_profiling",
      });
    }

    // =========================================================================
    // 4. 워밍업
    // =========================================================================
    const warmupTriggers = present(WARMUP_TRIGGER_KEYS);
    const warmupSecondary = present(WARMUP_SECONDARY_KEYS);
    if (!warmupTriggers.length) {
      if (has("warmup-grace-period")) {
        add({
          id: "warmup-grace-without-trigger",
          level: "error",
          title: "--warmup-grace-period 만 있고 워밍업을 켜는 옵션이 없습니다",
          detail: "워밍업은 --warmup-request-count, --num-warmup-sessions, --warmup-duration 중 하나가 있어야 실행됩니다.",
          fix: "--warmup-duration 을 지정하거나 --warmup-grace-period 를 빼세요.",
          keys: ["warmup-grace-period"].concat(WARMUP_TRIGGER_KEYS),
          src: "_converter_warmup.py build_warmup",
        });
      }
      if (warmupSecondary.length) {
        add({
          id: "warmup-secondary-ignored",
          level: "warn",
          title: "워밍업 세부 옵션이 전부 무시됩니다",
          detail: `${flags(warmupSecondary)} 을(를) 지정했지만 워밍업을 켜는 옵션(--warmup-request-count / --num-warmup-sessions / --warmup-duration)이 없어서, aiperf는 워밍업 단계를 아예 만들지 않고 이 값들을 조용히 버립니다.`,
          fix: "워밍업을 쓰려면 --warmup-duration 이나 --warmup-request-count 를 함께 지정하세요.",
          keys: warmupSecondary,
          src: "_converter_warmup.py build_warmup",
        });
      }
    } else {
      if (has("warmup-grace-period") && !has("warmup-duration")) {
        add({
          id: "warmup-grace-requires-duration",
          level: "error",
          title: "--warmup-grace-period 는 --warmup-duration 이 있어야 합니다",
          detail: "여유 시간은 시간 기준 워밍업에만 붙일 수 있습니다(요청 수/세션 수 기준에는 붙지 않습니다).",
          fix: "--warmup-duration 을 지정하거나 --warmup-grace-period 를 빼세요.",
          keys: ["warmup-grace-period", "warmup-duration"],
          src: "_converter_warmup.py build_warmup",
        });
      }
      if (has("warmup-prefill-concurrency")) {
        // 워밍업 동시성을 따로 안 주면 aiperf가 1로 잡는다 - 프리필이 1보다 크면 그 자리에서 거부된다.
        const wc = has("warmup-concurrency") ? num("warmup-concurrency") : (has("concurrency") ? num("concurrency") : 1);
        if (num("warmup-prefill-concurrency") > wc) {
          add({
            id: "warmup-prefill-le-concurrency",
            level: "error",
            title: "워밍업 프리필 동시성이 워밍업 동시성보다 큽니다",
            detail: `워밍업 프리필 동시성(${val("warmup-prefill-concurrency")})은 워밍업 동시성(${wc}${has("warmup-concurrency") ? "" : ", 지정 안 해서 기본값"}) 이하여야 합니다.`,
            fix: "--warmup-concurrency 를 올리거나 --warmup-prefill-concurrency 를 낮추세요.",
            keys: ["warmup-prefill-concurrency", "warmup-concurrency"],
            src: "phases.py _validate_phase_constraints (warmup 단계)",
          });
        }
      }
      if (has("warmup-request-rate-ramp-duration") && !has("warmup-request-rate") && !has("request-rate")) {
        add({
          id: "warmup-rate-ramp-requires-rate",
          level: "error",
          title: "--warmup-request-rate-ramp-duration 은 워밍업 요청률이 필요합니다",
          detail: "워밍업이 요청률 모드일 때만 요청률을 서서히 올릴 수 있습니다.",
          fix: "--warmup-request-rate 를 지정하거나 이 옵션을 빼세요.",
          keys: ["warmup-request-rate-ramp-duration", "warmup-request-rate"],
          src: "_converter_warmup.py _warmup_ramps",
        });
      }
    }

    // =========================================================================
    // 5. 텔레메트리 / 내보내기
    // =========================================================================
    if (has("gpu-telemetry") && isTrue("no-gpu-telemetry")) {
      add({
        id: "gpu-telemetry-mutex",
        level: "error",
        title: "--gpu-telemetry 와 --no-gpu-telemetry 를 같이 썼습니다",
        detail: "GPU 수집을 켜는 옵션과 끄는 옵션을 동시에 줄 수 없습니다.",
        fix: "하나만 쓰세요.",
        keys: ["gpu-telemetry", "no-gpu-telemetry"],
        src: "_converter_telemetry.py build_gpu_telemetry",
      });
    }
    if (has("server-metrics") && isTrue("no-server-metrics")) {
      add({
        id: "server-metrics-mutex",
        level: "error",
        title: "--server-metrics 와 --no-server-metrics 를 같이 썼습니다",
        detail: "서버 지표 수집을 켜는 옵션과 끄는 옵션을 동시에 줄 수 없습니다.",
        fix: "하나만 쓰세요.",
        keys: ["server-metrics", "no-server-metrics"],
        src: "_converter_telemetry.py build_server_metrics",
      });
    }
    if (has("network-latency-mean") && isTrue("network-latency-automatic")) {
      add({
        id: "network-latency-mutex",
        level: "error",
        title: "네트워크 지연을 자동 측정과 고정값으로 동시에 지정했습니다",
        detail: "--network-latency-automatic 은 왕복 시간을 직접 재고, --network-latency-mean 은 값을 직접 정합니다. 둘 중 하나만 씁니다.",
        fix: "하나만 쓰세요.",
        keys: ["network-latency-automatic", "network-latency-mean"],
        src: "_converter_telemetry.py build_network_latency",
      });
    }
    if (has("network-latency-ping-interval") && !isTrue("network-latency-automatic")) {
      add({
        id: "network-latency-ping-interval",
        level: "error",
        title: "--network-latency-ping-interval 은 자동 측정에서만 씁니다",
        detail: "측정 주기는 --network-latency-automatic 이 켜져 있을 때만 의미가 있습니다.",
        fix: "--network-latency-automatic 을 켜거나 주기 옵션을 빼세요.",
        keys: ["network-latency-ping-interval", "network-latency-automatic"],
        src: "_converter_telemetry.py build_network_latency",
      });
    }
    const otelSecondary = present(OTEL_SECONDARY_KEYS);
    if (otelSecondary.length && !has("otel-url")) {
      add({
        id: "otel-secondary-requires-url",
        level: "error",
        title: "OTel 세부 옵션만 있고 --otel-url 이 없습니다",
        detail: `${flags(otelSecondary)} 은(는) 수집 서버 주소(--otel-url)가 있어야 동작합니다.`,
        fix: "--otel-url 을 지정하거나 위 옵션을 빼세요.",
        keys: otelSecondary.concat(["otel-url"]),
        src: "_converter_telemetry.py build_otel",
      });
    }
    const mlflowSecondary = present(MLFLOW_SECONDARY_KEYS);
    if (mlflowSecondary.length && !has("mlflow-tracking-uri")) {
      add({
        id: "mlflow-secondary-requires-uri",
        level: "error",
        title: "MLflow 세부 옵션만 있고 --mlflow-tracking-uri 가 없습니다",
        detail: `${flags(mlflowSecondary)} 은(는) MLflow 서버 주소가 있어야 동작합니다.`,
        fix: "--mlflow-tracking-uri 를 지정하거나 위 옵션을 빼세요.",
        keys: mlflowSecondary.concat(["mlflow-tracking-uri"]),
        src: "_converter_telemetry.py build_mlflow",
      });
    }
    const wandbSecondary = present(WANDB_SECONDARY_KEYS);
    if (wandbSecondary.length && !has("wandb-project")) {
      add({
        id: "wandb-secondary-requires-project",
        level: "error",
        title: "W&B 세부 옵션만 있고 --wandb-project 가 없습니다",
        detail: `${flags(wandbSecondary)} 은(는) 프로젝트 이름이 있어야 동작합니다.`,
        fix: "--wandb-project 를 지정하거나 위 옵션을 빼세요.",
        keys: wandbSecondary.concat(["wandb-project"]),
        src: "_converter_telemetry.py build_wandb",
      });
    }
    if (isTrue("export-outputs-json") && has("profile-export-prefix") && String(val("profile-export-prefix")).trim() === "outputs") {
      add({
        id: "outputs-json-prefix-collision",
        level: "error",
        title: "--profile-export-prefix outputs 는 --export-outputs-json 과 파일 이름이 겹칩니다",
        detail: "둘 다 outputs.json 을 만들려고 해서 aiperf가 거부합니다.",
        fix: "다른 접두사를 쓰세요.",
        keys: ["profile-export-prefix", "export-outputs-json"],
        src: "artifacts.py _check_outputs_json_collision",
      });
    }

    // =========================================================================
    // 6. 반복 실행 / 스윕 / 탐색
    // =========================================================================
    const numRuns = has("num-profile-runs") ? num("num-profile-runs") : 1;
    const repeatOnly = present(REPEAT_TRIAL_KEYS);
    if (repeatOnly.length && !(numRuns > 1)) {
      add({
        id: "repeat-trial-flags-need-multiple-runs",
        level: "error",
        title: "반복 실행 전용 옵션인데 실행이 1회뿐입니다",
        detail: `${flags(repeatOnly)} 은(는) 같은 테스트를 여러 번 반복할 때(--num-profile-runs 2 이상) 회차 사이의 동작을 정하는 옵션입니다.`,
        fix: "--num-profile-runs 를 2 이상으로 올리거나 위 옵션을 빼세요.",
        keys: repeatOnly.concat(["num-profile-runs"]),
        src: "_converter_optionals.py _reject_repeat_trial_flags_without_multiple_runs",
      });
    }

    if (has("search-space")) {
      const missing = ["search-metric", "search-direction", "search-max-iterations"].filter((k) => !has(k));
      if (missing.length) {
        add({
          id: "search-space-companions",
          level: "error",
          title: "--search-space 에 필요한 짝 옵션이 빠졌습니다",
          detail: `${flags(missing)} 이(가) 있어야 탐색을 시작할 수 있습니다.`,
          fix: `${flags(missing)} 을(를) 지정하세요.`,
          keys: missing.concat(["search-space"]),
          src: "_converter_optionals.py _check_search_required_companions",
        });
      }
    } else {
      const orphanSearch = present(SEARCH_COMPANION_KEYS);
      if (orphanSearch.length) {
        add({
          id: "search-flags-require-space",
          level: "error",
          title: "--search-* 옵션만 있고 --search-space 가 없습니다",
          detail: `${flags(orphanSearch)} 은(는) 무엇을 탐색할지 정하는 --search-space 가 있어야 동작합니다.`,
          fix: "--search-space 를 지정하거나 위 옵션을 빼세요.",
          keys: orphanSearch.concat(["search-space"]),
          src: "_converter_optionals.py _build_adaptive_search",
        });
      }
    }
    if (has("optuna-acquisition") && has("optuna-sampler") && !sameChoice(val("optuna-sampler"), "botorch")) {
      add({
        id: "optuna-acquisition-requires-botorch",
        level: "error",
        title: "--optuna-acquisition 은 --optuna-sampler botorch 가 필요합니다",
        detail: `지금 --optuna-sampler 가 ${val("optuna-sampler")} 입니다.`,
        fix: "--optuna-sampler 를 botorch 로 바꾸거나 --optuna-acquisition 을 빼세요.",
        keys: ["optuna-acquisition", "optuna-sampler"],
        src: "_converter_optionals.py _validate_acquisition_compat",
      });
    }
    if (sameChoice(val("search-percentile-pooling"), "pooled") && sameChoice(val("search-stat"), "avg")) {
      add({
        id: "pooling-requires-percentile",
        level: "error",
        title: "--search-percentile-pooling pooled 는 백분위 통계가 필요합니다",
        detail: "평균끼리 합치는 건 의미가 없어서 aiperf가 거부합니다. --search-stat 이 p50/p90/p95/p99 여야 합니다.",
        fix: "--search-stat 을 백분위로 바꾸거나 pooling 을 빼세요.",
        keys: ["search-percentile-pooling", "search-stat"],
        src: "_converter_optionals.py _validate_pooling_compat",
      });
    }
    if (has("search-space") && has("convergence-metric")) {
      add({
        id: "search-vs-convergence",
        level: "error",
        title: "--search-* 와 --convergence-metric 은 같이 못 씁니다",
        detail: "베이지안 탐색(바깥 루프)과 회차 수렴 판정(안쪽 루프)은 서로 다른 층위라 조합이 정의되어 있지 않습니다.",
        fix: "둘 중 하나만 쓰세요.",
        keys: ["search-space", "convergence-metric"],
        src: "_converter_optionals.py _reject_search_plus_convergence",
      });
    }
    if (!has("convergence-metric")) {
      const convSecondary = present(["convergence-stat", "convergence-threshold", "convergence-mode"]);
      if (convSecondary.length) {
        add({
          id: "convergence-secondary-ignored",
          level: "warn",
          title: "수렴 판정 세부 옵션이 무시됩니다",
          detail: `${flags(convSecondary)} 은(는) --convergence-metric 이 있어야 쓰입니다. 없으면 조용히 무시됩니다.`,
          fix: "--convergence-metric 을 지정하거나 위 옵션을 빼세요.",
          keys: convSecondary.concat(["convergence-metric"]),
          src: "cli_config.py convergence_mode 도움말",
        });
      }
    } else if (!(numRuns > 1)) {
      add({
        id: "convergence-requires-multiple-runs",
        level: "error",
        title: "--convergence-metric 은 반복 실행이 필요합니다",
        detail: "수렴 판정은 같은 테스트를 여러 번 돌리면서 결과가 안정됐는지 보는 기능이라 --num-profile-runs 가 2 이상이어야 합니다.",
        fix: "--num-profile-runs 를 2 이상으로 올리거나 --convergence-metric 을 빼세요.",
        keys: ["convergence-metric", "num-profile-runs"],
        src: "cli_runner/_strategy.py validate_convergence_config",
      });
    } else if (sameChoice(val("convergence-mode"), "distribution") && sameChoice(val("export-level"), "summary")) {
      add({
        id: "convergence-distribution-export-level",
        level: "error",
        title: "--convergence-mode distribution 은 --export-level summary 와 같이 못 씁니다",
        detail: "분포 비교(KS 검정)를 하려면 요청별 기록이 필요해서 --export-level 이 records 또는 raw 여야 합니다.",
        fix: "--export-level 을 records 로 바꾸거나 다른 수렴 방식을 쓰세요.",
        keys: ["convergence-mode", "export-level"],
        src: "cli_runner/_strategy.py validate_convergence_config",
      });
    }
    if (sameChoice(val("search-percentile-pooling"), "pooled") && sameChoice(val("export-level"), "summary")) {
      add({
        id: "pooling-requires-records",
        level: "error",
        title: "--search-percentile-pooling pooled 는 요청별 기록이 필요합니다",
        detail: "백분위를 합치려면 요청별 기록(JSONL)이 있어야 해서 --export-level 이 records 또는 raw 여야 합니다.",
        fix: "--export-level 을 records 로 바꾸세요.",
        keys: ["search-percentile-pooling", "export-level"],
        src: "cli_config.py search_percentile_pooling 도움말",
      });
    }

    if (has("variant")) {
      const variants = String(val("variant")).split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
      if (variants.length === 1) {
        add({
          id: "variant-single",
          level: "error",
          title: "--variant 는 두 개 이상이어야 합니다",
          detail: "하나짜리 --variant 는 거부됩니다. 한 번만 돌릴 거면 개별 옵션(--concurrency 등)을 직접 쓰세요.",
          fix: "--variant 를 두 개 이상 넣거나 빼세요.",
          keys: ["variant"],
          src: "converter.py _apply_variants_scenario_sweep",
        });
      }
      if (has("search-recipe")) {
        add({
          id: "variant-vs-recipe",
          level: "error",
          title: "--variant 와 --search-recipe 는 같이 못 씁니다",
          detail: "레시피가 스윕 조합을 정하는데 --variant 도 시나리오를 정해서 어느 쪽을 따를지 모호합니다.",
          fix: "하나만 쓰세요.",
          keys: ["variant", "search-recipe"],
          src: "converter.py _apply_variants_scenario_sweep",
        });
      }
      if (magicListKeys.length) {
        add({
          id: "variant-vs-magiclist",
          level: "error",
          title: "--variant 와 값 여러 개(스윕)는 같이 못 씁니다",
          detail: `${flags(magicListKeys)} 에 콤마로 여러 값을 넣으면 그 자체가 스윕입니다. --variant 는 조합을 직접 고르는 방식이라 둘이 충돌합니다.`,
          fix: "값을 하나만 남기거나 --variant 를 빼세요.",
          keys: magicListKeys.concat(["variant"]),
          src: "converter.py _reject_variants_plus_magic_lists",
        });
      }
    }
    if (has("search-recipe") && magicListKeys.length) {
      add({
        id: "recipe-vs-magiclist",
        level: "error",
        title: "--search-recipe 와 값 여러 개(스윕)는 같이 못 씁니다",
        detail: `레시피가 어떤 값들을 돌릴지 이미 정하는데 ${flags(magicListKeys)} 에도 여러 값이 들어 있어 충돌합니다.`,
        fix: "값을 하나만 남기거나 --search-recipe 를 빼세요.",
        keys: magicListKeys.concat(["search-recipe"]),
        src: "converter.py _reject_recipe_plus_magic_lists",
      });
    }
    if (!has("search-recipe")) {
      const recipeOnly = present(RECIPE_ONLY_KEYS);
      if (recipeOnly.length) {
        add({
          id: "recipe-only-flags-ignored",
          level: "warn",
          title: "레시피 전용 옵션이 무시됩니다",
          detail: `${flags(recipeOnly)} 은(는) --search-recipe 를 쓸 때만 읽히는 값입니다. 지금은 조용히 무시됩니다.`,
          fix: "--search-recipe 를 지정하거나 위 옵션을 빼세요.",
          keys: recipeOnly.concat(["search-recipe"]),
          src: "cli_config.py 각 플래그 도움말의 'ignored otherwise'",
        });
      }
    }
    if (!hasSweep) {
      const sweepMeta = present(["parameter-sweep-cooldown-seconds", "parameter-sweep-same-seed", "parameter-sweep-mode", "sweep-type", "no-sweep-table"]);
      if (sweepMeta.length) {
        add({
          id: "sweep-meta-ignored",
          level: "warn",
          title: "스윕 관련 옵션이 무시됩니다",
          detail: `${flags(sweepMeta)} 은(는) 여러 값을 돌려보는 스윕이 있을 때만 쓰입니다. 지금은 스윕이 없어서(옵션 값에 콤마가 없고 --search-space/--search-recipe/--variant 도 없음) 조용히 무시됩니다.`,
          fix: "예를 들어 --concurrency 에 \"10,20,40\" 처럼 여러 값을 넣어 스윕을 만들거나, 위 옵션을 빼세요.",
          keys: sweepMeta,
          src: "converter.py _apply_parameter_sweep_meta_to_sweep (sweep 블록이 없으면 적용 안 됨)",
        });
      }
    }
    if (!has("search-space") && !has("search-recipe")) {
      const slaKeys = present(["search-sla", "search-sla-tier"]);
      if (slaKeys.length) {
        add({
          id: "search-sla-ignored",
          level: "warn",
          title: "탐색 목표(SLA) 옵션이 무시됩니다",
          detail: flags(slaKeys) + " 은(는) 자동 탐색(--search-space 또는 --search-recipe)이 있을 때 합격 기준으로 쓰입니다. 탐색이 없으면 오류 없이 그냥 버려집니다.",
          fix: "--search-space 나 --search-recipe 를 지정하거나 위 옵션을 빼세요.",
          keys: slaKeys.concat(["search-space", "search-recipe"]),
          src: "_converter_optionals.py build_sweep (sweep이 없으면 sla_filters를 실을 곳이 없음)",
        });
      }
    }
    if (hasSweep && sameChoice(val("ui-type"), "dashboard")) {
      add({
        id: "dashboard-vs-sweep",
        level: "warn",
        title: "대시보드 화면은 스윕에서 쓸 수 없습니다",
        detail: "여러 번 반복되는 스윕 결과가 한 화면에서 서로 덮어써지기 때문입니다. 컨트롤패널에서 실행하면 자동으로 일반 화면으로 낮춰서 돌아가지만(터미널에서 직접 돌리면 오류), 지정한 대시보드 화면은 안 나옵니다.",
        fix: "--ui-type 을 simple 이나 none 으로 바꾸세요.",
        keys: ["ui-type"].concat(magicListKeys),
        src: "config.py validate_sweep_no_dashboard_ui",
      });
    }
    if (has("scenario") && hasSweep) {
      add({
        id: "scenario-vs-sweep",
        level: "error",
        title: "--scenario 와 스윕은 같이 못 씁니다",
        detail: "시나리오는 고정된 설정 한 벌을 뜻하는데 스윕은 그걸 여러 갈래로 나눠버려서 서로 맞지 않습니다.",
        fix: "스윕 값을 하나로 줄이거나 --scenario 를 빼세요.",
        keys: ["scenario"].concat(magicListKeys),
        src: "config.py _reject_scenario_with_sweep",
      });
    }

    // =========================================================================
    // 7. 정확도 / 시나리오 / 런타임
    // =========================================================================
    if (!has("accuracy-benchmark")) {
      const acc = present(["accuracy-tasks", "accuracy-n-shots", "accuracy-grader", "accuracy-system-prompt", "accuracy-enable-cot", "accuracy-verbose"]);
      if (acc.length) {
        add({
          id: "accuracy-without-benchmark",
          level: "error",
          title: "--accuracy-benchmark 없이 정확도 옵션만 지정했습니다",
          detail: `${flags(acc)} 만 있으면 정확도 평가 자체가 꺼진 채로 실행되어 결과 파일도 안 나옵니다. aiperf가 미리 막아줍니다.`,
          fix: "--accuracy-benchmark 로 어떤 평가를 할지 고르거나 위 옵션을 빼세요.",
          keys: acc.concat(["accuracy-benchmark"]),
          src: "accuracy.py _require_benchmark_when_accuracy_fields_set",
        });
      }
    }

    if (has("agentic-cache-warmup-duration") && !has("scenario")) {
      add({
        id: "agentic-cache-warmup-requires-scenario",
        level: "error",
        title: "--agentic-cache-warmup-duration 은 에이전트 재생 시나리오에서만 씁니다",
        detail: "이 옵션은 agentic_replay 타이밍 모드에서만 쓰이고, 그 모드는 --scenario 로 켭니다.",
        fix: "--scenario 를 지정하거나 이 옵션을 빼세요.",
        keys: ["agentic-cache-warmup-duration", "scenario"],
        src: "config.py validate_agentic_cache_warmup",
      });
    }
    if (has("cache-bust") && !sameChoice(val("cache-bust"), "none") && !has("scenario")) {
      add({
        id: "cache-bust-requires-agentic",
        level: "warn",
        title: "--cache-bust 가 실제로는 동작하지 않을 수 있습니다",
        detail: "캐시 무력화 표식은 agentic_replay 타이밍 모드(--scenario 로 켜짐)에서만 실제로 붙습니다. 그 모드가 아니면 설정은 통과하지만 아무 일도 일어나지 않습니다.",
        fix: "--scenario 를 지정하거나 --cache-bust 를 빼세요.",
        keys: ["cache-bust", "scenario"],
        src: "config.py validate_cache_bust_compatibility",
      });
    }
    if (has("cache-bust") && !sameChoice(val("cache-bust"), "none") && !ownedByYaml && epType &&
        !sameChoice(epType, "chat") && !sameChoice(epType, "responses")) {
      add({
        id: "cache-bust-endpoint",
        level: "warn",
        title: "--cache-bust 는 chat/responses 엔드포인트에서만 동작합니다",
        detail: `표식을 실어 보낼 시스템 메시지 자리가 있는 엔드포인트가 chat 과 responses 뿐입니다(지금은 ${epType}).`,
        fix: "--endpoint-type 을 chat 이나 responses 로 바꾸거나 --cache-bust 를 빼세요.",
        keys: ["cache-bust", "endpoint-type"],
        src: "config.py validate_cache_bust_compatibility",
      });
    }

    // 내부 통신 방식은 IPC > TCP 주소 > 양쪽 바인딩 순서로 하나만 채택된다(먼저 오는 게 이김).
    if (has("zmq-ipc-path") && (has("zmq-host") || isTrue("zmq-dual-bind"))) {
      const shadowed = ["zmq-host", "zmq-dual-bind"].filter((k) => (k === "zmq-dual-bind" ? isTrue(k) : has(k)));
      add({
        id: "zmq-ipc-wins",
        level: "warn",
        title: "--zmq-ipc-path 가 있으면 다른 내부 통신 옵션은 무시됩니다",
        detail: `내부 통신 방식은 하나만 쓰이는데 IPC 경로가 가장 우선입니다. ${flags(shadowed)} 은(는) 조용히 무시됩니다.`,
        fix: `${flags(shadowed)} 을(를) 쓰려면 --zmq-ipc-path 를 빼세요.`,
        keys: ["zmq-ipc-path"].concat(shadowed),
        src: "_converter_runtime.py _build_communication",
      });
    } else if (has("zmq-host") && isTrue("zmq-dual-bind")) {
      add({
        id: "zmq-host-wins",
        level: "warn",
        title: "--zmq-host 가 있으면 --zmq-dual-bind 는 무시됩니다",
        detail: "내부 통신 방식은 하나만 쓰이는데 TCP 주소가 양쪽 바인딩보다 우선입니다.",
        fix: "--zmq-dual-bind 를 쓰려면 --zmq-host 를 빼세요.",
        keys: ["zmq-host", "zmq-dual-bind"],
        src: "_converter_runtime.py _build_communication",
      });
    }

    if (isTrue("no-server-metrics") && has("server-metrics-formats")) {
      add({
        id: "server-metrics-formats-ignored",
        level: "warn",
        title: "서버 지표 수집을 껐는데 저장 형식을 지정했습니다",
        detail: "--no-server-metrics 로 수집 자체를 끄면 --server-metrics-formats 는 쓰일 데가 없어 무시됩니다.",
        fix: "--no-server-metrics 를 빼거나 형식 옵션을 빼세요.",
        keys: ["no-server-metrics", "server-metrics-formats"],
        src: "_converter_telemetry.py build_server_metrics",
      });
    }

    if (has("api-host") && !has("api-port")) {
      add({
        id: "api-host-requires-port",
        level: "error",
        title: "--api-host 는 --api-port 가 있어야 합니다",
        detail: "주소만 있고 포트가 없으면 API 서버를 띄울 수 없습니다.",
        fix: "--api-port 를 지정하거나 --api-host 를 빼세요.",
        keys: ["api-host", "api-port"],
        src: "_converter_runtime.py build_logging_runtime",
      });
    }

    // =========================================================================
    // 8. 레코딩 설정 파일(--config)이 이기는 옵션들
    // =========================================================================
    if (eff.usesConfigFile && eff.strippedByConfigFile.length) {
      add({
        id: "config-file-owns-keys",
        level: "info",
        title: "설정 파일(--config)이 있어 일부 옵션은 명령어에서 자동으로 빠집니다",
        detail: `${flags(eff.strippedByConfigFile)} 은(는) 설정 파일 안에 이미 들어 있습니다. 같이 보내면 aiperf가 설정 파일 쪽을 쓰기 때문에, 컨트롤패널이 실행 명령어에서 이 옵션들을 빼고 보냅니다.`,
        fix: "이 값들을 바꾸려면 설정 파일(레코딩)을 다시 만들거나 --config 를 빼세요.",
        keys: eff.strippedByConfigFile.slice(),
        src: "command-builder.js CONFIG_CONFLICTING_KEYS",
      });
    }
    if (eff.usesConfigFile && has("concurrency-ramp-duration") && num("concurrency-ramp-duration") > 0 && num("concurrency") > 1) {
      add({
        id: "config-file-ramp-autopatch",
        level: "info",
        title: "설정 파일 실행에도 램프업이 적용됩니다",
        detail: "aiperf 0.13 이상은 --config 와 함께 준 --concurrency-ramp-duration 을 설정 파일의 측정 단계에 그대로 적용합니다. 그보다 오래된 aiperf는 이 값을 무시하므로, 그때는 컨트롤패널이 설정 파일 복사본에 램프업을 넣어 실행합니다.",
        fix: "",
        keys: ["concurrency-ramp-duration", "config"],
        src: "aiperf 0.13+ config/flags/resolver.py _apply_phase_ramp_overrides (#1280); 0.12 이하는 config-ramp.js",
      });
    }

    // =========================================================================
    // 8b. aiperf 0.14에서 새로 생긴 옵션의 짝/충돌
    // =========================================================================
    if (isTrue("per-chunk-usage")) {
      const missing = [];
      if (!isTrue("use-server-token-count")) missing.push("--use-server-token-count");
      if (!eff.usesConfigFile && !isTrue("streaming")) missing.push("--streaming");
      const epType = val("endpoint-type");
      if (!eff.usesConfigFile && epType && epType !== "chat") missing.push("--endpoint-type chat");
      if (missing.length) {
        add({
          id: "per-chunk-usage-requirements",
          level: "error",
          title: "--per-chunk-usage 에 필요한 옵션이 빠졌습니다",
          detail: `청크별 토큰 사용량은 서버가 보고한 값을 쓰는 스트리밍 채팅 요청에서만 의미가 있어서, aiperf가 시작을 거부합니다. 빠진 것: ${missing.join(", ")}.`,
          fix: `${missing.join(", ")} 을(를) 함께 지정하거나 --per-chunk-usage 를 빼세요.`,
          keys: ["per-chunk-usage", "use-server-token-count", "streaming", "endpoint-type"],
          src: "config/endpoint.py (per_chunk_usage 검증)",
        });
      }
    }
    if (has("system-prompt") || has("system-prompt-file")) {
      const clash = [];
      if (has("system-prompt") && has("system-prompt-file")) clash.push("--system-prompt 와 --system-prompt-file");
      const prefixKeys = ["shared-system-prompt-length", "num-prefix-prompts", "prefix-prompt-length"].filter(has);
      if (prefixKeys.length) clash.push(`시스템 프롬프트 옵션과 ${prefixKeys.map((k) => "--" + k).join(", ")}`);
      if (clash.length) {
        add({
          id: "system-prompt-exclusive",
          level: "error",
          title: "시스템 프롬프트 옵션이 겹칩니다",
          detail: `${clash.join("; ")} 은(는) 함께 쓸 수 없습니다. 모두 대화 앞에 붙는 시스템 메시지를 정하는 방법이라 aiperf가 하나만 받습니다.`,
          fix: "실제 프롬프트를 그대로 보내려면 --system-prompt-file 하나만, 길이만 맞춘 합성 문장을 쓰려면 --shared-system-prompt-length 만 남기세요.",
          keys: ["system-prompt", "system-prompt-file", ...prefixKeys],
          src: "config/dataset/system_prompt.py",
        });
      }
    }
    if ((val("auth-type") === "sigv4" || has("sagemaker-endpoint-name")) && !has("aws-region")) {
      add({
        id: "sigv4-requires-region",
        level: "error",
        title: "AWS 리전이 필요합니다",
        detail: "SigV4 서명(SageMaker 엔드포인트 포함)은 리전이 서명 범위에 들어가서, --aws-region 없이는 요청을 만들 수 없습니다.",
        fix: "--aws-region 에 엔드포인트가 있는 리전(예: ap-northeast-2)을 지정하세요.",
        keys: ["aws-region", "auth-type", "sagemaker-endpoint-name"],
        src: "config/endpoint.py (aws_region: Required when auth_type='sigv4')",
      });
    }
    if (has("random-range-ratio") && (!has("prompt-input-tokens-mean") || !has("prompt-output-tokens-mean"))) {
      add({
        id: "random-range-ratio-requires-isl-osl",
        level: "error",
        title: "--random-range-ratio 는 입력·출력 길이를 모두 지정해야 합니다",
        detail: "길이 범위를 평균 기준 비율로 정하는 옵션이라, 기준이 될 입력 길이(--isl)와 출력 길이(--osl)가 둘 다 있어야 합니다. 기본 평균은 없습니다.",
        fix: "--prompt-input-tokens-mean(--isl)과 --prompt-output-tokens-mean(--osl)을 함께 지정하세요.",
        keys: ["random-range-ratio", "prompt-input-tokens-mean", "prompt-output-tokens-mean"],
        src: "--random-range-ratio 도움말 (Requires both --isl and --osl)",
      });
    }
    if (isTrue("end-conversation-on-truncation") && /ignore_eos\s*:\s*true/i.test(String(val("extra-inputs") || ""))) {
      add({
        id: "truncation-end-vs-ignore-eos",
        level: "warn",
        title: "잘린 대화 종료와 ignore_eos 가 함께 켜져 있습니다",
        detail: "ignore_eos:true 는 모든 턴을 출력 길이 상한까지 생성하게 하므로, 모든 턴이 ‘잘린 것’으로 처리되어 멀티턴 대화가 첫 턴에서 끝납니다.",
        fix: "멀티턴 흐름을 측정하려면 ignore_eos:true 를 빼거나 --end-conversation-on-truncation 을 끄세요.",
        keys: ["end-conversation-on-truncation", "extra-inputs"],
        src: "--end-conversation-on-truncation 도움말 (Conflicts with --extra-inputs ignore_eos:true)",
      });
    }

    // =========================================================================
    // 9. 값이 겹쳐 한쪽이 덮이는 경우(참고)
    // =========================================================================
    if (has("num-dataset-entries") && has("conversation-num")) {
      add({
        id: "entries-precedence",
        level: "info",
        title: "데이터 개수는 --num-dataset-entries 가 우선입니다",
        detail: "--conversation-num 도 데이터 개수를 정할 수 있지만, 둘 다 있으면 --num-dataset-entries 가 이깁니다(--conversation-num 은 동시 대화 수로만 쓰입니다).",
        fix: "",
        keys: ["num-dataset-entries", "conversation-num"],
        src: "_converter_dataset.py _resolve_entries",
      });
    }
    if (has("request-count") && has("benchmark-duration")) {
      add({
        id: "two-stop-conditions",
        level: "info",
        title: "종료 조건이 두 개라 먼저 도달하는 쪽에서 끝납니다",
        detail: `요청 ${val("request-count")}건과 ${val("benchmark-duration")}초 중 먼저 채워지는 쪽에서 종료됩니다.`,
        fix: "",
        keys: ["request-count", "benchmark-duration"],
        src: "phases.py BasePhaseConfig",
      });
    }

    const order = { error: 0, warn: 1, info: 2 };
    out.sort((a, b) => order[a.level] - order[b.level]);
    return out;
  }

  function summarize(findings) {
    const counts = { error: 0, warn: 0, info: 0 };
    for (const f of findings || []) counts[f.level] = (counts[f.level] || 0) + 1;
    return counts;
  }

  return { analyze, summarize, buildEffective, CONFIG_OWNED_KEYS };
});
