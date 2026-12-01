import type { Plugin } from "vite";
import { transformSync as esbuildTransformSync } from "esbuild";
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

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "(" || ch === "[") {
      depth++;
      current += ch;
    } else if (ch === ")" || ch === "]") {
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

function resolveLightDarkCalls(input: string, mode: "light" | "dark"): string {
  let text = input;
  // Resolve from innermost/sequentially until no light-dark( calls remain.
  for (let guard = 0; guard < 16 && text.includes("light-dark("); guard++) {
    let result = "";
    let last = 0;
    let changed = false;
    while (true) {
      const pos = text.indexOf("light-dark(", last);
      if (pos === -1) {
        result += text.slice(last);
        break;
      }
      result += text.slice(last, pos);
      const end = findMatchingParen(text, pos + "light-dark".length);
      if (end === -1) {
        result += text.slice(pos);
        break;
      }
      const inner = text.slice(pos + "light-dark(".length, end);
      const args = splitTopLevelCommas(inner);
      if (args.length === 2) {
        result += mode === "light" ? args[0] : args[1];
        changed = true;
      } else {
        result += text.slice(pos, end + 1);
      }
      last = end + 1;
    }
    text = result;
    if (!changed) break;
  }
  return text;
}

function resolveRelativeRgbCalls(css: string, mode: "light" | "dark"): string {
  let result = "";
  let last = 0;
  while (true) {
    const pos = css.indexOf("rgb(from ", last);
    if (pos === -1) {
      result += css.slice(last);
      break;
    }
    result += css.slice(last, pos);
    const end = findMatchingParen(css, pos + 3);
    if (end === -1) {
      result += css.slice(pos);
      break;
    }
    const expr = css.slice(pos, end + 1);
    const alphaMatch = expr.match(/\/\s*([0-9.]+)\s*\)$/);
    const alpha = alphaMatch ? alphaMatch[1] : "0.18";
    if (expr.includes("deletion")) {
      result += mode === "dark" ? `rgba(255, 103, 98, ${alpha})` : `rgba(255, 46, 63, ${alpha})`;
    } else if (expr.includes("addition")) {
      result += mode === "dark" ? `rgba(94, 204, 113, ${alpha})` : `rgba(13, 190, 78, ${alpha})`;
    } else {
      result += mode === "dark" ? `rgba(105, 177, 255, ${alpha})` : `rgba(0, 159, 255, ${alpha})`;
    }
    last = end + 1;
  }
  return result;
}

function resolveShadowColorMix(css: string, mode: "light" | "dark"): string {
  const resolveSingle = (expr: string): string => {
    const firstPass = transformColorMixExpression(expr);
    if (!firstPass.includes("color-mix(")) return firstPass;

    const normalized = expr.replace(/\s+/g, " ").trim();
    const m = normalized.match(/^color-mix\(\s*in\s+[a-zA-Z0-9_-]+\s*,\s*(.+)\s*\)$/);
    if (!m) return expr;
    const args = splitMixArgs(m[1]);
    if (args.length !== 2) return expr;

    const a1 = parseArg(args[0]);
    const a2 = parseArg(args[1]);
    const joined = `${a1.color} | ${a2.color}`;

    if (joined.includes("--trees-fg-muted") && joined.includes("transparent")) {
      return mode === "dark" ? "rgba(173, 173, 177, 0.25)" : "rgba(132, 132, 138, 0.25)";
    }
    if (joined.includes("currentColor") && joined.includes("transparent")) {
      return mode === "dark" ? "rgba(220, 224, 232, 0.5)" : "rgba(108, 108, 113, 0.5)";
    }
    if (joined.includes("--trees-accent")) {
      const alpha = mode === "dark" ? 0.16 : 0.12;
      return `rgba(var(--accent-rgb, 40, 103, 214), ${alpha})`;
    }
    if (joined.includes("--trees-fg") && joined.includes("--trees-bg")) {
      return mode === "dark" ? "rgba(173, 173, 177, 0.28)" : "rgba(108, 108, 113, 0.25)";
    }
    if (joined.includes("--trees-search-fg")) {
      return "var(--trees-fg-muted, #84848a)";
    }
    if (joined.includes("--diffs-deletion-base")) {
      return mode === "dark" ? "rgba(255, 103, 98, 0.16)" : "rgba(255, 46, 63, 0.12)";
    }
    if (joined.includes("--diffs-addition-base")) {
      return mode === "dark" ? "rgba(94, 204, 113, 0.16)" : "rgba(13, 190, 78, 0.12)";
    }
    if (joined.includes("--diffs-selection-base")) {
      return "var(--diffs-selection-base, #009fff)";
    }
    if (joined.includes("--diffs-fg") && joined.includes("--diffs-bg")) {
      return mode === "dark" ? "rgba(255, 255, 255, 0.55)" : "rgba(0, 0, 0, 0.5)";
    }
    if (joined.includes("--diffs-mixer")) {
      return mode === "dark" ? "rgba(255, 255, 255, 0.06)" : "rgba(0, 0, 0, 0.04)";
    }
    if (joined.includes("--diffs-bg-context")) {
      return "var(--diffs-bg-context, var(--diffs-bg))";
    }
    if (joined.includes("transparent")) {
      return mode === "dark" ? "rgba(255, 255, 255, 0.12)" : "rgba(0, 0, 0, 0.08)";
    }
    // Generic non-transparent fallback: keep the dominant color operand.
    if (a1.pct !== null && a1.pct < 50) return a2.color;
    return a1.color;
  };

  let text = css;
  for (let guard = 0; guard < 8 && text.includes("color-mix("); guard++) {
    let result = "";
    let last = 0;
    let changed = false;
    while (true) {
      const pos = text.indexOf("color-mix(", last);
      if (pos === -1) {
        result += text.slice(last);
        break;
      }
      result += text.slice(last, pos);
      const end = findMatchingParen(text, pos + "color-mix".length);
      if (end === -1) {
        result += text.slice(pos);
        break;
      }
      const expr = text.slice(pos, end + 1);
      // If there's a nested color-mix inside, wait for inner resolution or resolve inner first.
      const innerIdx = expr.indexOf("color-mix(", 10);
      if (innerIdx !== -1) {
        result += expr.slice(0, innerIdx);
        last = pos + innerIdx;
        continue;
      }
      const replaced = resolveSingle(expr);
      result += replaced;
      if (replaced !== expr) changed = true;
      last = end + 1;
    }
    text = result;
    if (!changed) break;
  }
  return text;
}

function replaceLhUnits(css: string, kind: "trees" | "diffs"): string {
  if (kind === "trees") {
    return css
      .replace(/--truncate-internal-single-line-height\s*:\s*1lh\b/g, "--truncate-internal-single-line-height: var(--trees-row-height, 29px)")
      .replace(/var\(\s*--truncate-fade-marker-width\s*,\s*0?\.2lh\s*\)/g, "var(--truncate-fade-marker-width, 4px)")
      .replace(/@container\s+measure\s*\(\s*height\s*>\s*1lh\s*\)/g, "@container measure (height > 30px)")
      .replace(/(?<![a-zA-Z0-9_-])(-?(?:\d+\.?\d*|\.\d+))lh\b/g, (_m, n) => {
        const val = parseFloat(n);
        if (val === 1) return "var(--trees-row-height, 29px)";
        if (val === -1) return "calc(-1 * var(--trees-row-height, 29px))";
        return `calc(${n} * var(--trees-row-height, 29px))`;
      });
  }
  return css.replace(/(?<![a-zA-Z0-9_-])(-?(?:\d+\.?\d*|\.\d+))lh\b/g, (_m, n) => {
    const val = parseFloat(n);
    if (val === 1) return "var(--diffs-line-height, 20px)";
    if (val === -1) return "calc(-1 * var(--diffs-line-height, 20px))";
    return `calc(${n} * var(--diffs-line-height, 20px))`;
  });
}

function scopeSelectorForDarkTheme(selector: string): string {
  const trimmed = selector.trim();
  if (trimmed === ":host") {
    return ':host-context([data-theme="dark"]), :host([data-theme="dark"])';
  }
  return splitTopLevelCommas(trimmed)
    .map((part) => {
      if (part === ":host") return ':host-context([data-theme="dark"]), :host([data-theme="dark"])';
      if (part.startsWith(":host(")) return `:host-context([data-theme="dark"])${part.slice(":host".length)}`;
      return `:host-context([data-theme="dark"]) ${part}`;
    })
    .join(", ");
}

function splitDeclarations(body: string): string[] {
  const decls: string[] = [];
  let depth = 0;
  let inQuote: string | null = null;
  let current = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inQuote) {
      current += ch;
      if (ch === "\\" && i + 1 < body.length) {
        current += body[++i];
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      current += ch;
    } else if (ch === "(" || ch === "[") {
      depth++;
      current += ch;
    } else if (ch === ")" || ch === "]") {
      depth--;
      current += ch;
    } else if (ch === ";" && depth === 0) {
      if (current.trim()) decls.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) decls.push(current.trim());
  return decls;
}

function transformShadowBlocksForTheme(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    const braceStart = css.indexOf("{", i);
    if (braceStart === -1) {
      out += css.slice(i);
      break;
    }
    const header = css.slice(i, braceStart);
    const trimmedHeader = header.trim();

    // Find matching closing brace
    let depth = 1;
    let j = braceStart + 1;
    let inQuote: string | null = null;
    for (; j < css.length && depth > 0; j++) {
      const ch = css[j];
      if (inQuote) {
        if (ch === "\\" && j + 1 < css.length) j++;
        else if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === '"' || ch === "'") inQuote = ch;
      else if (ch === "{") depth++;
      else if (ch === "}") depth--;
    }
    const braceEnd = j - 1;
    const body = css.slice(braceStart + 1, braceEnd);

    // At-rules with nested blocks (@layer, @media, @supports, @container)
    if (trimmedHeader.startsWith("@")) {
      out += `${header}{${transformShadowBlocksForTheme(body)}}`;
      i = braceEnd + 1;
      continue;
    }

    const hasThemeDependent = body.includes("light-dark(") || body.includes("rgb(from ") || body.includes("color-mix(");
    if (!hasThemeDependent) {
      out += `${header}{${body}}`;
      i = braceEnd + 1;
      continue;
    }

    const decls = splitDeclarations(body);
    const lightDecls: string[] = [];
    const darkDecls: string[] = [];
    for (const decl of decls) {
      const needsTheme = decl.includes("light-dark(") || decl.includes("rgb(from ") || decl.includes("color-mix(");
      if (!needsTheme) {
        lightDecls.push(decl);
        continue;
      }
      const lightResolved = resolveShadowColorMix(
        resolveRelativeRgbCalls(resolveLightDarkCalls(decl, "light"), "light"),
        "light",
      );
      const darkResolved = resolveShadowColorMix(
        resolveRelativeRgbCalls(resolveLightDarkCalls(decl, "dark"), "dark"),
        "dark",
      );
      lightDecls.push(lightResolved);
      if (darkResolved !== lightResolved) {
        darkDecls.push(darkResolved);
      }
    }

    out += `${header}{\n  ${lightDecls.join(";\n  ")};\n}`;
    if (darkDecls.length > 0) {
      const darkSelector = scopeSelectorForDarkTheme(trimmedHeader);
      out += `\n${darkSelector} {\n  ${darkDecls.join(";\n  ")};\n}`;
    }
    i = braceEnd + 1;
  }
  return out;
}

export function downgradeShadowCssForChrome108(rawCss: string, kind: "trees" | "diffs"): string {
  // 1. Flatten all native CSS nesting (&) targeting Chromium 108 via esbuild.
  const flattened = esbuildTransformSync(rawCss, {
    loader: "css",
    target: ["chrome108"],
    minify: false,
  }).code;

  // 2. Replace lh units (Chromium 109+).
  const noLh = replaceLhUnits(flattened, kind);

  // 3. Lower light-dark() (Chrome 123+), rgb(from ...) (Chrome 119+), and color-mix() (Chrome 111+)
  //    while emitting matching :host-context([data-theme="dark"]) overrides.
  const themed = transformShadowBlocksForTheme(noLh);

  // 4. Re-parse & minify with esbuild targeting chrome108 to guarantee syntactic validity.
  return esbuildTransformSync(themed, {
    loader: "css",
    target: ["chrome108"],
    minify: true,
  }).code;
}

export function vitePluginWin7Compat(): Plugin {
  return {
    name: "vite-plugin-win7-compat",
    enforce: "post",
    transform(code, id) {
      const normalizedId = id.replace(/\\/g, "/");
      const shadowStyleMatch = normalizedId.match(/\/@pierre\/(trees|diffs)\/dist\/style\.js(?:$|\?)/);
      if (shadowStyleMatch) {
        const kind = shadowStyleMatch[1] as "trees" | "diffs";
        const literalMatch = code.match(/(var\s+style_default\s*=\s*)("(?:[^"\\]|\\.)*")(\s*;)/);
        if (literalMatch) {
          const rawCss = JSON.parse(literalMatch[2]) as string;
          const downgraded = downgradeShadowCssForChrome108(rawCss, kind);
          const replaced =
            code.slice(0, literalMatch.index!) +
            `${literalMatch[1]}${JSON.stringify(downgraded)}${literalMatch[3]}` +
            code.slice(literalMatch.index! + literalMatch[0].length);
          return { code: replaced, map: null };
        }
      }
      if (normalizedId.includes("/@pierre/diffs/dist/") && code.includes("1lh")) {
        return {
          code: code.replace(/\*\s*1lh\b/g, "* var(--diffs-line-height, 20px)"),
          map: null,
        };
      }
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
