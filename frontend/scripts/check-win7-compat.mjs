import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const [outDir = 'dist', target = 'chrome108'] = process.argv.slice(2);
const assetsDir = path.resolve(__dirname, '..', outDir, 'assets');
const browserLabel = target === 'chrome108' ? 'Chromium 108' : 'Chrome 109 / Firefox 115';

if (!fs.existsSync(assetsDir)) {
  console.error(`${outDir}/assets not found`);
  process.exit(1);
}

const forbiddenJsPatterns = [
  { name: 'Array.prototype.toSorted (Chrome 110+)', re: /\.toSorted\s*\(/ },
  { name: 'Array.prototype.toReversed (Chrome 110+)', re: /\.toReversed\s*\(/ },
  { name: 'Array.prototype.toSpliced (Chrome 110+)', re: /\.toSpliced\s*\(/ },
  { name: 'Object.groupBy (Chrome 117+)', re: /\bObject\.groupBy\s*\(/ },
  { name: 'Map.groupBy (Chrome 117+)', re: /\bMap\.groupBy\s*\(/ },
  { name: 'Promise.withResolvers (Chrome 119+) [runtime polyfilled, check syntax]', re: /\bPromise\.withResolvers\s*\(/ },
];

const forbiddenCssPatterns = [
  { name: 'color-mix() (Chrome 111+)', re: /\bcolor-mix\s*\(/ },
  { name: 'oklch() (Chrome 111+)', re: /\boklch\s*\(/ },
  { name: 'oklab() (Chrome 111+)', re: /\boklab\s*\(/ },
  { name: '@starting-style (Chrome 117+)', re: /@starting-style\b/ },
];

if (target === 'chrome108') {
  forbiddenCssPatterns.push(
    { name: 'lh length unit (Chrome 109+)', re: /\b\d+(?:\.\d+)?lh\b/i },
    { name: 'hyphenate-limit-chars (Chrome 109+)', re: /\bhyphenate-limit-chars\s*:/i },
  );
}

const forbiddenShadowStylePatterns = [
  { name: 'embedded Shadow CSS color-mix() (Chrome 111+)', re: /\bcolor-mix\s*\(/ },
  { name: 'embedded Shadow CSS light-dark() (Chrome 123+)', re: /\blight-dark\s*\((?!\)|\$\{)/ },
  { name: 'embedded Shadow CSS rgb(from ...) (Chrome 119+)', re: /\brgb\s*\(\s*from\b/ },
  { name: 'embedded Shadow CSS native nesting & (Chrome 112+)', re: /&(?:\[data-|:(?:hover|focus-visible|before|after)\b|\s+\[data-)/ },
  ...(target === 'chrome108'
    ? [{ name: 'embedded Shadow CSS lh length unit (Chrome 109+)', re: /(?:\d|\.)\d*lh\b/i }]
    : []),
];

const violations = [];
for (const entry of fs.readdirSync(assetsDir)) {
  const fullPath = path.join(assetsDir, entry);
  const content = fs.readFileSync(fullPath, 'utf8');
  if (entry.endsWith('.js')) {
    for (const pat of forbiddenJsPatterns) {
      if (pat.re.test(content)) {
        violations.push(`${entry}: ${pat.name}`);
      }
    }
    if (entry.startsWith('trees-vendor-') || entry.startsWith('diffs-vendor-')) {
      for (const pat of forbiddenShadowStylePatterns) {
        if (pat.re.test(content)) {
          violations.push(`${entry}: ${pat.name}`);
        }
      }
    }
  } else if (entry.endsWith('.css')) {
    for (const pat of forbiddenCssPatterns) {
      if (pat.re.test(content)) {
        violations.push(`${entry}: ${pat.name}`);
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`Win7 compatibility scan failed (${browserLabel}):`);
  for (const v of violations) {
    console.error(' -', v);
  }
  process.exit(1);
}

console.log(`Win7 compatibility scan passed (${browserLabel}).`);
