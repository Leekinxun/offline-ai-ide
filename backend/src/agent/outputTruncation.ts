import { decodeConsoleBuffer } from "../utils/consoleEncoding.js";

/**
 * Utilities for bounded head+tail truncation so long build/test outputs preserve
 * both initial context and trailing error summaries/stack traces.
 */

export function truncateHeadTail(
  text: string,
  maxChars: number,
  headRatio = 0.25
): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars < 80) return text.slice(-maxChars);

  const clampedRatio = Math.max(0.1, Math.min(0.5, headRatio));
  const preliminaryOmitted = text.length - maxChars;
  const marker = `\n... [truncated ${preliminaryOmitted} chars; showing head and tail] ...\n`;
  if (marker.length >= maxChars) return text.slice(-maxChars);

  const available = maxChars - marker.length;
  const headChars = Math.max(1, Math.floor(available * clampedRatio));
  const tailChars = Math.max(1, available - headChars);
  const actualOmitted = Math.max(0, text.length - headChars - tailChars);
  const finalMarker = `\n... [truncated ${actualOmitted} chars; showing head and tail] ...\n`;
  if (finalMarker.length + headChars + tailChars <= maxChars) {
    return `${text.slice(0, headChars)}${finalMarker}${text.slice(-tailChars)}`;
  }
  const adjustedTail = Math.max(1, maxChars - finalMarker.length - headChars);
  return `${text.slice(0, headChars)}${finalMarker}${text.slice(-adjustedTail)}`;
}

/**
 * Byte-bounded stream collector that retains the beginning and the rolling end
 * of process output without allocating unbounded memory.
 */
export class BoundedOutputBuffer {
  private readonly headBudget: number;
  private readonly tailBudget: number;
  private readonly headChunks: Buffer[] = [];
  private headBytes = 0;
  private readonly tailChunks: Buffer[] = [];
  private tailBytes = 0;
  private totalBytes = 0;
  private truncated = false;

  constructor(private readonly maxBytes: number, headRatio = 0.25) {
    const safeMax = Math.max(1, Math.floor(maxBytes));
    const clampedRatio = Math.max(0.1, Math.min(0.5, headRatio));
    // Reserve ~96 bytes for the omission marker when truncation happens.
    const usable = safeMax > 192 ? safeMax - 96 : safeMax;
    this.headBudget = safeMax > 192 ? Math.max(32, Math.floor(usable * clampedRatio)) : safeMax;
    this.tailBudget = safeMax > 192 ? Math.max(32, usable - this.headBudget) : 0;
  }

  append(chunk: Buffer): void {
    if (!chunk.length) return;
    this.totalBytes += chunk.length;

    let offset = 0;
    if (!this.truncated && this.headBytes < this.headBudget) {
      const take = Math.min(chunk.length, this.headBudget - this.headBytes);
      this.headChunks.push(Buffer.from(chunk.subarray(0, take)));
      this.headBytes += take;
      offset = take;
    }

    if (offset >= chunk.length) return;
    if (this.tailBudget <= 0) {
      this.truncated = true;
      return;
    }

    const remainder = chunk.subarray(offset);
    if (!this.truncated && this.headBytes + this.tailBytes + remainder.length <= this.maxBytes) {
      this.tailChunks.push(Buffer.from(remainder));
      this.tailBytes += remainder.length;
      return;
    }

    this.truncated = true;
    if (remainder.length >= this.tailBudget) {
      this.tailChunks.length = 0;
      this.tailChunks.push(Buffer.from(remainder.subarray(remainder.length - this.tailBudget)));
      this.tailBytes = this.tailBudget;
      return;
    }

    this.tailChunks.push(Buffer.from(remainder));
    this.tailBytes += remainder.length;
    while (this.tailBytes > this.tailBudget && this.tailChunks.length > 0) {
      const overflow = this.tailBytes - this.tailBudget;
      const first = this.tailChunks[0];
      if (first.length <= overflow) {
        this.tailChunks.shift();
        this.tailBytes -= first.length;
      } else {
        this.tailChunks[0] = first.subarray(overflow);
        this.tailBytes -= overflow;
      }
    }
  }

  toString(): string {
    if (!this.truncated) {
      const all = this.tailChunks.length ? [...this.headChunks, ...this.tailChunks] : this.headChunks;
      return decodeConsoleBuffer(Buffer.concat(all));
    }
    const head = decodeConsoleBuffer(Buffer.concat(this.headChunks));
    const tail = decodeConsoleBuffer(Buffer.concat(this.tailChunks));
    const omittedBytes = Math.max(0, this.totalBytes - this.headBytes - this.tailBytes);
    const marker = `\n... [truncated ${omittedBytes} bytes; showing head and tail] ...\n`;
    const combined = `${head}${marker}${tail}`;
    return combined.length <= this.maxBytes ? combined : truncateHeadTail(combined, this.maxBytes);
  }
}
