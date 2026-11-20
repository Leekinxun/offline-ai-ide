import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const [outDir = "dist"] = process.argv.slice(2);
const assetsDir = path.resolve(__dirname, "..", outDir, "assets");

if (!fs.existsSync(assetsDir)) {
  console.error(`${outDir}/assets not found`);
  process.exit(1);
}

const rawMappingPath = path.resolve(__dirname, "win7-mix-mapping.json");
const rawMapping = JSON.parse(fs.readFileSync(rawMappingPath, "utf8"));

function normalizeKey(s) {
  return s
    .replace(/\s*,\s*/g, ",")
    .replace(/\s*\(\s*/g, "(")
    .replace(/\s*\)\s*/g, ")")
    .replace(/(?<=[(,\s])\.(\d+)/g, "0.$1")
    .replace(/\s+/g, " ")
    .trim();
}

const normMapping = {};
for (const [k, v] of Object.entries(rawMapping)) {
  normMapping[normalizeKey(k)] = v;
  normMapping[normalizeKey(k).replace(/\s*%/g, "%")] = v;
}

const RGB_FALLBACKS = {
  "--accent": "40, 103, 214",
  "--accent-crown": "23, 121, 225",
  "--accent-hover": "31, 87, 188",
  "--danger": "255, 59, 48",
  "--success": "52, 199, 89",
  "--warning": "255, 149, 0",
  "--border": "222, 223, 221",
  "--border-light": "233, 233, 231",
  "--text-primary": "23, 24, 26",
  "--text-secondary": "105, 107, 112",
  "--text-tertiary": "152, 155, 161",
  "--bg-primary": "255, 255, 255",
  "--bg-secondary": "247, 247, 246",
  "--bg-hover": "241, 242, 240",
  "--surface-workbench": "238, 241, 244",
  "--surface-panel": "247, 249, 251",
  "--surface-panel-strong": "255, 255, 255",
  "--surface-quiet": "233, 236, 239",
  "--ink": "14, 18, 23",
  "--ink-muted": "106, 111, 118",
  "--line-subtle": "226, 229, 232",
  "--line-strong": "199, 203, 208",
  "--status-danger-fg": "255, 59, 48",
  "--status-danger-bg": "255, 59, 48",
  "--status-success-fg": "34, 134, 58",
  "--status-success-bg": "52, 199, 89",
  "--status-warning-fg": "199, 119, 0",
  "--status-warning-bg": "255, 149, 0",
  "--status-purple-fg": "88, 86, 214",
  "--status-purple-bg": "88, 86, 214",
};

const HEX_RGB = {
  "#000": "0, 0, 0",
  "#2da44e": "45, 164, 78",
  "#3fb950": "63, 185, 80",
  "#6f5400": "111, 84, 0",
  "#8f1d22": "143, 29, 34",
  "#cf4049": "207, 64, 73",
  "#d29922": "210, 153, 34",
  "#d6a100": "214, 161, 0",
  "#f85149": "248, 81, 73",
};

function hexToRgb(hexStr) {
  let c = hexStr.slice(1);
  if (c.length === 3) {
    c = c.split("").map((x) => x + x).join("");
  }
  const num = parseInt(c, 16);
  return `${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}`;
}

function findMatchingParen(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitMixArgs(argsStr) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (let i = 0; i < argsStr.length; i++) {
    const ch = argsStr[i];
    if (ch === "(") {
      depth++;
      current += ch;
    } else if (ch === ")") {
      depth--;
      current += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseArg(arg) {
  const endMatch = arg.match(/\s+([0-9.]+)%$/);
  if (endMatch && endMatch.index !== undefined) {
    return { color: arg.slice(0, endMatch.index).trim(), pct: parseFloat(endMatch[1]) };
  }
  const startMatch = arg.match(/^([0-9.]+)%\s+(.+)$/);
  if (startMatch) {
    return { color: startMatch[2].trim(), pct: parseFloat(startMatch[1]) };
  }
  return { color: arg.trim(), pct: null };
}

function transformMixExpr(expr) {
  const nk = normalizeKey(expr);
  if (normMapping[nk]) return normMapping[nk];
  const nkNoPctSpaces = nk.replace(/\s*%/g, "%");
  if (normMapping[nkNoPctSpaces]) return normMapping[nkNoPctSpaces];

  const m = expr.match(/^color-mix\(\s*in\s+[a-zA-Z0-9_-]+\s*,\s*(.+)\s*\)$/s);
  if (!m) return expr;
  const args = splitMixArgs(m[1]);
  if (args.length !== 2) return expr;
  const a1 = parseArg(args[0]);
  const a2 = parseArg(args[1]);

  if (a1.color === "transparent" || a2.color === "transparent") {
    const isFirstTransparent = a1.color === "transparent";
    const col = isFirstTransparent ? a2.color : a1.color;
    const pct = isFirstTransparent
      ? a2.pct ?? (a1.pct !== null ? 100 - a1.pct : 50)
      : a1.pct ?? (a2.pct !== null ? 100 - a2.pct : 50);
    const alpha = Math.round((pct / 100) * 10000) / 10000;

    if (col.startsWith("var(") && col.endsWith(")")) {
      const varName = col.slice(4, -1).trim().split(",")[0].trim();
      const fb = RGB_FALLBACKS[varName] || "0, 0, 0";
      return `rgba(var(${varName}-rgb, ${fb}), ${alpha})`;
    }
    if (col.startsWith("#")) {
      const rgb = HEX_RGB[col] || hexToRgb(col);
      return `rgba(${rgb}, ${alpha})`;
    }
    if (col === "black" || col === "#000") return `rgba(0, 0, 0, ${alpha})`;
    if (col === "white" || col === "#fff") return `rgba(255, 255, 255, ${alpha})`;
    if (col === "currentColor") return `rgba(var(--text-primary-rgb, 23, 24, 26), ${alpha})`;
  }
  return expr;
}

function transformCss(css) {
  let result = "";
  let last = 0;
  while (true) {
    const pos = css.indexOf("color-mix(", last);
    if (pos === -1) {
      result += css.slice(last);
      break;
    }
    result += css.slice(last, pos);
    const end = findMatchingParen(css, pos + 9);
    if (end === -1) {
      result += css.slice(pos);
      break;
    }
    const expr = css.slice(pos, end + 1);
    result += transformMixExpr(expr);
    last = end + 1;
  }
  return result;
}

let cssCount = 0;
let jsCount = 0;

for (const entry of fs.readdirSync(assetsDir)) {
  const fullPath = path.join(assetsDir, entry);
  if (entry.endsWith(".css")) {
    const content = fs.readFileSync(fullPath, "utf8");
    if (content.includes("color-mix(")) {
      const transformed = transformCss(content);
      fs.writeFileSync(fullPath, transformed, "utf8");
      cssCount++;
    }
  } else if (entry.endsWith(".js")) {
    const content = fs.readFileSync(fullPath, "utf8");
    if (content.includes(".toSorted") || content.includes("color-mix(")) {
      let transformed = content.replace(/\.toSorted\s*\(/g, ".slice().sort(");
      if (transformed.includes("color-mix(")) {
        transformed = transformCss(transformed);
      }
      fs.writeFileSync(fullPath, transformed, "utf8");
      jsCount++;
    }
  }
}

console.log(`[win7-compat] Post-build transform complete: ${cssCount} CSS files, ${jsCount} JS files adapted.`);
