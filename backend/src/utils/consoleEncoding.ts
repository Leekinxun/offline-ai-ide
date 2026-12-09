import { StringDecoder } from "node:string_decoder";

const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

function resolveWindowsFallbackEncoding(locale?: string): string {
  const override = process.env.CROWNFORGE_WINDOWS_CONSOLE_ENCODING?.trim();
  if (override) return override;
  const normalized = (
    locale ||
    process.env.LC_ALL ||
    process.env.LANG ||
    Intl.DateTimeFormat().resolvedOptions().locale ||
    ""
  ).toLowerCase();
  if (/^zh[-_](tw|hk|mo|hant)/.test(normalized)) return "big5";
  if (/^zh\b/.test(normalized)) return "gb18030";
  if (/^ja\b/.test(normalized)) return "shift_jis";
  if (/^ko\b/.test(normalized)) return "euc-kr";
  // Default to gb18030 when a Windows buffer fails strict UTF-8 unless a western
  // locale is explicitly requested? No: gb18030 is a strict superset of ASCII
  // and handles Chinese Windows 7 hosts even when Electron reports en-US.
  return "gb18030";
}

function createFallbackDecoder(encoding: string): TextDecoder {
  try {
    return new TextDecoder(encoding, { fatal: false });
  } catch {
    return new TextDecoder("gb18030", { fatal: false });
  }
}

/**
 * Returns the number of trailing bytes (0..3) that form an incomplete UTF-8
 * codepoint at the end of `buf`. Returns 0 if the tail is complete or invalid.
 */
function trailingIncompleteUtf8Bytes(buf: Uint8Array): number {
  const len = buf.length;
  if (len === 0) return 0;
  // Walk back up to 3 bytes looking for a UTF-8 lead byte.
  const maxCheck = Math.min(3, len);
  for (let back = 1; back <= maxCheck; back += 1) {
    const byte = buf[len - back];
    if ((byte & 0x80) === 0) return 0; // ASCII terminates cleanly
    if ((byte & 0xc0) === 0x80) continue; // continuation byte
    // Found a lead byte at `len - back`. Determine expected sequence length.
    let expected = 0;
    if ((byte & 0xe0) === 0xc0) expected = 2;
    else if ((byte & 0xf0) === 0xe0) expected = 3;
    else if ((byte & 0xf8) === 0xf0) expected = 4;
    else return 0; // invalid UTF-8 lead byte
    return back < expected ? back : 0;
  }
  return 0;
}

/**
 * Returns true if the buffer ends with a single dangling GBK/GB18030 lead byte
 * (an odd run of high bytes `>= 0x81` at the end of the chunk).
 */
function hasTrailingDanglingDoubleByteLead(buf: Uint8Array): boolean {
  let run = 0;
  for (let i = buf.length - 1; i >= 0; i -= 1) {
    if (buf[i] >= 0x81 && buf[i] <= 0xfe) {
      run += 1;
    } else {
      break;
    }
  }
  return run % 2 === 1;
}

function decodeLineBytes(bytes: Uint8Array, fallbackDecoder: TextDecoder): string {
  if (bytes.length === 0) return "";
  try {
    return UTF8_FATAL.decode(bytes);
  } catch {
    return fallbackDecoder.decode(bytes);
  }
}

/**
 * Decode a complete console output buffer.
 * On non-Windows platforms this is standard UTF-8.
 * On Windows, valid UTF-8 is preserved as UTF-8 while legacy OEM/GBK (CP936)
 * lines from `cmd.exe` / Win32 tools are decoded with the fallback codepage
 * instead of turning into U+FFFD mojibake.
 */
export function decodeConsoleBuffer(
  buffer: Buffer | Uint8Array,
  options?: { platform?: NodeJS.Platform; fallbackEncoding?: string; locale?: string },
): string {
  if (!buffer.length) return "";
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") {
    return Buffer.isBuffer(buffer) ? buffer.toString("utf8") : new TextDecoder("utf-8").decode(buffer);
  }
  try {
    return UTF8_FATAL.decode(buffer);
  } catch {
    const fallbackDecoder = createFallbackDecoder(
      options?.fallbackEncoding || resolveWindowsFallbackEncoding(options?.locale),
    );
    // Decode line-by-line so mixed UTF-8 (git/node/python) and GBK (cmd.exe/Win32)
    // lines in the same buffer each render cleanly.
    let result = "";
    let start = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      if (buffer[i] === 0x0a) {
        result += decodeLineBytes(buffer.subarray(start, i + 1), fallbackDecoder);
        start = i + 1;
      }
    }
    if (start < buffer.length) {
      result += decodeLineBytes(buffer.subarray(start), fallbackDecoder);
    }
    return result;
  }
}

export interface ConsoleTextDecoder {
  write(chunk: Buffer): string;
  end(): string;
}

/**
 * Stateful streaming decoder for terminal / child-process pipes.
 * On POSIX, delegates directly to Node's `StringDecoder("utf8")`.
 * On Windows, transparently decodes both UTF-8 and legacy OEM/GBK (CP936)
 * while safely buffering incomplete multi-byte characters across chunk boundaries.
 */
export function createConsoleStreamDecoder(options?: {
  platform?: NodeJS.Platform;
  fallbackEncoding?: string;
  locale?: string;
}): ConsoleTextDecoder {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") {
    const utf8 = new StringDecoder("utf8");
    return {
      write: (chunk: Buffer) => utf8.write(chunk),
      end: () => utf8.end(),
    };
  }

  const fallbackEncoding = options?.fallbackEncoding || resolveWindowsFallbackEncoding(options?.locale);
  const fallbackDecoder = createFallbackDecoder(fallbackEncoding);
  let pending: Buffer = Buffer.alloc(0);

  return {
    write(chunk: Buffer): string {
      if (!chunk.length) return "";
      const combined = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      pending = Buffer.alloc(0);

      // Fast path: whole chunk is valid ASCII / UTF-8.
      try {
        return UTF8_FATAL.decode(combined);
      } catch {
        // Check if the only failure is an incomplete UTF-8 sequence at the tail.
        const incompleteUtf8 = trailingIncompleteUtf8Bytes(combined);
        if (incompleteUtf8 > 0) {
          const prefix = combined.subarray(0, combined.length - incompleteUtf8);
          try {
            const decoded = prefix.length ? UTF8_FATAL.decode(prefix) : "";
            pending = Buffer.from(combined.subarray(combined.length - incompleteUtf8));
            return decoded;
          } catch {
            // Prefix itself is not valid UTF-8 -> treat as legacy OEM/GBK below.
          }
        }
      }

      // Legacy OEM/GBK path: hold a trailing single dangling lead byte if present.
      let decodeSlice = combined;
      if (hasTrailingDanglingDoubleByteLead(combined)) {
        pending = Buffer.from(combined.subarray(combined.length - 1));
        decodeSlice = combined.subarray(0, combined.length - 1);
      }
      if (!decodeSlice.length) return "";

      return decodeConsoleBuffer(decodeSlice, { platform: "win32", fallbackEncoding });
    },
    end(): string {
      if (!pending.length) return "";
      const rest = pending;
      pending = Buffer.alloc(0);
      return decodeLineBytes(rest, fallbackDecoder);
    },
  };
}
