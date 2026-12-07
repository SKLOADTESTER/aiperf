// aiperf profile --help (wide COLUMNS) 텍스트를 구조화된 options-schema.json으로 변환
const fs = require("fs");
const path = require("path");

const inPath = process.argv[2];
const outPath = process.argv[3];
const raw = fs.readFileSync(inPath, "utf8");
const lines = raw.split(/\r?\n/);

function stripBox(line) {
  return line.replace(/^[│┃]\s?/, "").replace(/\s*[│┃]\s*$/, "");
}

const categories = [];
let current = null;
let currentEntry = null;

// rich는 터미널/인코딩에 따라 둥근 모서리(╭╮╰╯) 또는 각진 모서리(┌┐└┘) 박스를 그린다
// (aiperf 0.14를 임베디드 Python에서 파이프로 실행하면 각진 모서리로 나온다) - 둘 다 받는다.
for (const rawLine of lines) {
  const headerMatch = rawLine.match(/^[╭┌]─+\s*(.+?)\s*─*[╮┐]\s*$/);
  if (headerMatch) {
    current = { name: headerMatch[1].trim(), options: [] };
    categories.push(current);
    currentEntry = null;
    continue;
  }
  if (/^[╰└]─+[╯┘]\s*$/.test(rawLine)) {
    current = null;
    currentEntry = null;
    continue;
  }
  if (!current) continue;
  if (!/^[│┃]/.test(rawLine)) continue;

  const content = stripBox(rawLine);
  if (content.trim() === "") continue;

  const flagMatch = content.match(/^(--[\w-]+(?:\s+--?[\w-]+)*)\s{2,}(.*)$/);
  if (flagMatch) {
    const flagNames = flagMatch[1].trim().split(/\s+/);
    currentEntry = { flags: flagNames, help: flagMatch[2].trim() };
    current.options.push(currentEntry);
  } else if (currentEntry) {
    currentEntry.help += " " + content.trim();
  }
}

// [default: ...] / [choices: ...] can contain their own brackets (e.g. [default: []]),
// so strip them structurally from the tail rather than with a bracket-matching regex.
function stripTrailingTag(text, tag) {
  const marker = `[${tag}:`;
  const idx = text.lastIndexOf(marker);
  if (idx === -1 || !text.slice(idx).endsWith("]")) return { text, value: null };
  const inner = text.slice(idx + marker.length, text.length - 1).trim();
  return { text: text.slice(0, idx).trim(), value: inner };
}

function finalize(entry) {
  let help = entry.help.replace(/\s+/g, " ").trim();

  const afterDefault = stripTrailingTag(help, "default");
  help = afterDefault.text;
  let def = afterDefault.value;

  const afterChoices = stripTrailingTag(help, "choices");
  help = afterChoices.text;
  const choices = afterChoices.value ? afterChoices.value.split(",").map((s) => s.trim()) : null;

  let type = "string";
  if (def === "False" || def === "True") type = "boolean";
  else if (def === "[]") type = "list";
  else if (choices) type = "select";
  else if (def && /^-?\d+(\.\d+)?$/.test(def)) type = "number";
  else if (def && /^\[.*\]$/.test(def)) type = "list-default";
  // `--foo --no-foo` 짝이 있는데 [default: ...] 표기가 없는 플래그(예: --auto-plot,
  // --end-conversation-on-truncation)는 값을 받지 않는 3상태 불리언이다(미지정 = aiperf가
  // 상황에 따라 결정). 문자열로 두면 "--auto-plot <값>"처럼 잘못된 명령이 만들어진다.
  if (type === "string" && def === null && entry.flags.includes("--no-" + entry.flags[0].replace(/^--/, ""))) {
    type = "boolean";
  }

  // primary flag = longest-looking canonical one (aiperf lists canonical first typically)
  const primary = entry.flags[0];

  return {
    flags: entry.flags,
    primary,
    type,
    choices,
    default: def,
    help,
  };
}

const schema = categories.map((c) => ({
  category: c.name,
  options: c.options.map(finalize),
}));

fs.writeFileSync(outPath, JSON.stringify(schema, null, 2), "utf8");

const totalOptions = schema.reduce((sum, c) => sum + c.options.length, 0);
console.log(`Parsed ${schema.length} categories, ${totalOptions} options -> ${outPath}`);
