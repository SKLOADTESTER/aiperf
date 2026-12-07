// options-schema.json에 각 옵션의 사용 예시(example)를 채워 넣는다.
// 1순위: help 텍스트 안에 이미 있는 "(e.g., ...)" 패턴을 그대로 사용
// 2순위: 타입(boolean/select/number/list/string)에 맞춰 합성
const fs = require("fs");
const path = require("path");

const schemaPath = path.join(__dirname, "..", "data", "options-schema.json");
const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));

function extractInlineExample(help) {
  const m = help.match(/\(e\.g\.,?\s*([^)]+)\)/i);
  if (!m) return null;
  return m[1].trim();
}

function synthesize(option) {
  const flag = option.primary;
  switch (option.type) {
    case "boolean":
      return `${flag}`;
    case "select":
      return `${flag} ${option.choices[0]}`;
    case "number": {
      const sample = option.default && option.default !== "None" ? option.default : "10";
      return `${flag} ${sample}`;
    }
    case "list":
    case "list-default":
      return `${flag} value1 ${flag} value2`;
    default: {
      const sample = option.default && option.default !== "None" && !option.default.startsWith("[")
        ? option.default
        : "<value>";
      return `${flag} ${sample}`;
    }
  }
}

let count = 0;
for (const cat of schema) {
  for (const opt of cat.options) {
    const inline = extractInlineExample(opt.help);
    opt.example = inline ? (inline.startsWith("--") ? inline : `${opt.primary} ${inline}`) : synthesize(opt);
    opt.exampleSource = inline ? "help-text" : "generated";
    count++;
  }
}

fs.writeFileSync(schemaPath, JSON.stringify(schema, null, 2), "utf8");
console.log(`Enriched ${count} options with examples -> ${schemaPath}`);
