import assert from "node:assert/strict";
import test from "node:test";
import { createConsoleStreamDecoder, decodeConsoleBuffer } from "./consoleEncoding.js";

test("decodes Chinese Windows GBK (CP936) cmd.exe output without mojibake", () => {
  // GBK bytes for "Microsoft Windows [版本 6.1.7601]"
  const gbkBanner = Buffer.concat([
    Buffer.from("Microsoft Windows [", "ascii"),
    Buffer.from([0xb0, 0xe6, 0xb1, 0xbe]), // 版本
    Buffer.from(" 6.1.7601]\r\n", "ascii"),
  ]);
  const decoded = decodeConsoleBuffer(gbkBanner, { platform: "win32", fallbackEncoding: "gb18030" });
  assert.equal(decoded, "Microsoft Windows [版本 6.1.7601]\r\n");
});

test("preserves UTF-8 output and handles mixed GBK + UTF-8 lines on Windows", () => {
  const gbkLine = Buffer.concat([
    Buffer.from([0xb2, 0xbb, 0xca, 0xc7, 0xc4, 0xda, 0xb2, 0xbf]), // 不是内部
    Buffer.from("\r\n", "ascii"),
  ]);
  const utf8Line = Buffer.from("git 输出：中文正常\n", "utf8");
  const combined = Buffer.concat([gbkLine, utf8Line]);
  const decoded = decodeConsoleBuffer(combined, { platform: "win32", fallbackEncoding: "gb18030" });
  assert.equal(decoded, "不是内部\r\ngit 输出：中文正常\n");
});

test("streaming decoder handles split multibyte UTF-8 and GBK characters across chunks", () => {
  const decoder = createConsoleStreamDecoder({ platform: "win32", fallbackEncoding: "gb18030" });

  // Split UTF-8 "中文" (6 bytes: E4 B8 AD E6 96 87) across chunks
  const utf8Bytes = Buffer.from("中文", "utf8");
  const part1 = decoder.write(utf8Bytes.subarray(0, 2));
  const part2 = decoder.write(utf8Bytes.subarray(2));
  assert.equal(part1 + part2, "中文");

  // Split GBK "中文" (4 bytes: D6 D0 CE C4) across chunks
  const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
  const g1 = decoder.write(gbkBytes.subarray(0, 1));
  const g2 = decoder.write(gbkBytes.subarray(1, 3));
  const g3 = decoder.write(gbkBytes.subarray(3));
  assert.equal(g1 + g2 + g3 + decoder.end(), "中文");
});
