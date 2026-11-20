import type { Plugin } from "vite";
import mixMapping from "./win7-mix-mapping.json";

const RGB_FALLBACKS: Record<string, string> = {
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

const HEX_RGB: Record<string, string> = {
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

function hexToRgb(hex: string): string {
  let c = hex.slice(1);
  if (c.length === 3) {
    c = c.split("").map((x) => x + x).join("");
  }
  const num = parseInt(c, 16);
  return `${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}`;
}

function findMatchingParen(text: string, startIndex: number): number {
  let depth = 0;
  for (let i = startIndex; i < text.length; i++) {
    if (text[i] === "(") {
      depth++;
    } else if (text[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitMixArgs(argsStr: string): string[] {
  const parts: string[] = [];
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
  if (current.trim()) {
    parts.push(current.trim());
  }
  return parts;
}

function parseArg(arg: string): { color: string; pct: number | null } {
  const endMatch = arg.match(/\s+([0-9.]+)%$/);
  if (endMatch && endMatch.index !== undefined) {
    return {
      color: arg.slice(0, endMatch.index).trim(),
      pct: parseFloat(endMatch[1]),
    };
  }
  const startMatch = arg.match(/^([0-9.]+)%\s+(.+)$/);
  if (startMatch) {
    return {
      color: startMatch[2].trim(),
      pct: parseFloat(startMatch[1]),
    };
  }
  return { color: arg.trim(), pct: null };
}

export function transformColorMixExpression(fullExpr: string): string {
  const mapped = (mixMapping as Record<string, string>)[fullExpr];
  if (mapped) {
    return mapped;
  }

  const match = fullExpr.match(/^color-mix\(\s*in\s+[a-zA-Z0-9_-]+\s*,\s*(.+)\s*\)$/s);
  if (!match) return fullExpr;

  const args = splitMixArgs(match[1]);
  if (args.length !== 2) return fullExpr;

  const a1 = parseArg(args[0]);
  const a2 = parseArg(args[1]);

  if (a1.color === "transparent" || a2.color === "transparent") {
    let color: string;
    let pct: number;
    if (a2.color === "transparent") {
      color = a1.color;
      pct = a1.pct ?? (a2.pct !== null ? 100 - a2.pct : 50);
    } else {
      color = a2.color;
      pct = a2.pct ?? (a1.pct !== null ? 100 - a1.pct : 50);
    }
    const alpha = Math.round((pct / 100) * 10000) / 10000;

    if (color.startsWith("var(") && color.endsWith(")")) {
      const inner = color.slice(4, -1).trim();
      const varName = inner.split(",")[0].trim();
      const fallbackRgb = RGB_FALLBACKS[varName] || "0, 0, 0";
      return `rgba(var(${varName}-rgb, ${fallbackRgb}), ${alpha})`;
    }
    if (color.startsWith("#")) {
      const rgb = HEX_RGB[color] || hexToRgb(color);
      return `rgba(${rgb}, ${alpha})`;
    }
    if (color === "black" || color === "#000") {
      return `rgba(0, 0, 0, ${alpha})`;
    }
    if (color === "white" || color === "#fff") {
      return `rgba(255, 255, 255, ${alpha})`;
    }
    if (color === "currentColor") {
      return `rgba(var(--text-primary-rgb, 23, 24, 26), ${alpha})`;
    }
  }

  return fullExpr;
}

export function transformColorMix(css: string): string {
  let result = "";
  let lastIndex = 0;
  while (true) {
    const pos = css.indexOf("color-mix(", lastIndex);
    if (pos === -1) {
      result += css.slice(lastIndex);
      break;
    }
    result += css.slice(lastIndex, pos);
    const end = findMatchingParen(css, pos + 9);
    if (end === -1) {
      result += css.slice(pos);
      break;
    }
    const expr = css.slice(pos, end + 1);
    result += transformColorMixExpression(expr);
    lastIndex = end + 1;
  }
  return result;
}

export function transformJsWin7Compat(js: string): string {
  let transformed = js.replace(/\.toSorted\s*\(/g, ".slice().sort(");

  if (transformed.includes("color-mix(")) {
    transformed = transformColorMix(transformed);
  }

  return transformed;
}

export function vitePluginWin7Compat(): Plugin {
  return {
    name: "vite-plugin-win7-compat",
    enforce: "post",
    transform(code, id) {
      if (id.includes(".css") && code.includes("color-mix(")) {
        return {
          code: transformColorMix(code),
          map: null,
        };
      }
      return null;
    },
    renderChunk(code, chunk) {
      if (chunk.fileName.endsWith(".js") && (code.includes(".toSorted") || code.includes("color-mix("))) {
        return {
          code: transformJsWin7Compat(code),
          map: null,
        };
      }
      return null;
    },
    generateBundle(_options, bundle) {
      for (const [fileName, file] of Object.entries(bundle)) {
        if (fileName.endsWith(".css") && "source" in file) {
          const source = typeof file.source === "string" ? file.source : new TextDecoder().decode(file.source);
          if (source.includes("color-mix(")) {
            file.source = transformColorMix(source);
          }
        } else if (fileName.endsWith(".js") && "code" in file) {
          if (file.code.includes(".toSorted") || file.code.includes("color-mix(")) {
            file.code = transformJsWin7Compat(file.code);
          }
        }
      }
    },
  };
}
