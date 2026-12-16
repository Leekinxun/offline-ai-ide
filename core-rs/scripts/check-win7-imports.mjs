#!/usr/bin/env node
/**
 * Pure Node.js PE32/PE32+ Import Table & Subsystem validator for Windows 7 SP1 x64 binaries.
 * Fails closed if the binary requires a Windows 8+/10+ subsystem version or directly imports
 * known Win8+/Win10-only DLLs or kernel symbols without YY-Thunks/VC-LTL shimming.
 */
import fs from "node:fs";
import path from "node:path";

const DISALLOWED_WIN10_DLLS = new Set([
  "bcryptprimitives.dll",
  "api-ms-win-core-synch-l1-2-0.dll",
  "api-ms-win-core-path-l1-1-0.dll",
  "api-ms-win-core-realtime-l1-1-1.dll",
  "api-ms-win-core-com-l1-1-1.dll",
  "icu.dll",
  "icuuc.dll",
  "icuin.dll",
]);

const DISALLOWED_WIN10_SYMBOLS = new Set([
  "GetSystemTimePreciseAsFileTime",
  "WaitOnAddress",
  "WakeByAddressSingle",
  "WakeByAddressAll",
  "ProcessPrng",
  "CreateFile2",
  "SetThreadDescription",
  "GetThreadDescription",
  "PathCchCanonicalizeEx",
  "PrefetchVirtualMemory",
  "GetSystemCpuSetInformation",
  "CreatePseudoConsole",
  "ResizePseudoConsole",
  "ClosePseudoConsole",
]);

function readCString(buf, offset) {
  let end = offset;
  while (end < buf.length && buf[end] !== 0) end += 1;
  return buf.subarray(offset, end).toString("ascii");
}

export function inspectPeImports(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error(`Not a valid PE file (missing MZ header): ${filePath}`);
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 24 > buf.length || buf.readUInt32LE(peOffset) !== 0x00004550) {
    throw new Error(`Not a valid PE file (missing PE signature): ${filePath}`);
  }

  const numberOfSections = buf.readUInt16LE(peOffset + 6);
  const sizeOfOptionalHeader = buf.readUInt16LE(peOffset + 20);
  const optOffset = peOffset + 24;
  const magic = buf.readUInt16LE(optOffset);
  const isPe32Plus = magic === 0x20b;
  if (magic !== 0x10b && !isPe32Plus) {
    throw new Error(`Unsupported PE optional header magic: 0x${magic.toString(16)}`);
  }

  const majorSubsystemVersion = buf.readUInt16LE(optOffset + 48);
  const minorSubsystemVersion = buf.readUInt16LE(optOffset + 50);

  const dataDirOffset = optOffset + (isPe32Plus ? 112 : 96);
  const importTableRva = buf.readUInt32LE(dataDirOffset + 8);
  const importTableSize = buf.readUInt32LE(dataDirOffset + 12);

  const sectionsOffset = optOffset + sizeOfOptionalHeader;
  const sections = [];
  for (let i = 0; i < numberOfSections; i += 1) {
    const off = sectionsOffset + i * 40;
    sections.push({
      virtualSize: buf.readUInt32LE(off + 8),
      virtualAddress: buf.readUInt32LE(off + 12),
      sizeOfRawData: buf.readUInt32LE(off + 16),
      pointerToRawData: buf.readUInt32LE(off + 20),
    });
  }

  const rvaToOffset = (rva) => {
    for (const sec of sections) {
      const span = Math.max(sec.virtualSize, sec.sizeOfRawData);
      if (rva >= sec.virtualAddress && rva < sec.virtualAddress + span) {
        return sec.pointerToRawData + (rva - sec.virtualAddress);
      }
    }
    return -1;
  };

  const imports = new Map();
  if (importTableRva > 0 && importTableSize > 0) {
    let descOff = rvaToOffset(importTableRva);
    while (descOff >= 0 && descOff + 20 <= buf.length) {
      const originalFirstThunk = buf.readUInt32LE(descOff);
      const nameRva = buf.readUInt32LE(descOff + 12);
      const firstThunk = buf.readUInt32LE(descOff + 16);
      if (originalFirstThunk === 0 && nameRva === 0 && firstThunk === 0) break;

      const dllNameOff = rvaToOffset(nameRva);
      const dllName = dllNameOff >= 0 ? readCString(buf, dllNameOff) : "(unknown)";
      const symbols = imports.get(dllName) || [];

      const thunkRva = originalFirstThunk || firstThunk;
      let thunkOff = rvaToOffset(thunkRva);
      const entrySize = isPe32Plus ? 8 : 4;
      while (thunkOff >= 0 && thunkOff + entrySize <= buf.length) {
        if (isPe32Plus) {
          const val = buf.readBigUInt64LE(thunkOff);
          if (val === 0n) break;
          const isOrdinal = (val & (1n << 63n)) !== 0n;
          if (!isOrdinal) {
            const hintNameOff = rvaToOffset(Number(val & 0x7fffffffn));
            if (hintNameOff >= 0 && hintNameOff + 2 < buf.length) {
              symbols.push(readCString(buf, hintNameOff + 2));
            }
          }
        } else {
          const val = buf.readUInt32LE(thunkOff);
          if (val === 0) break;
          const isOrdinal = (val & 0x80000000) !== 0;
          if (!isOrdinal) {
            const hintNameOff = rvaToOffset(val & 0x7fffffff);
            if (hintNameOff >= 0 && hintNameOff + 2 < buf.length) {
              symbols.push(readCString(buf, hintNameOff + 2));
            }
          }
        }
        thunkOff += entrySize;
      }
      imports.set(dllName, symbols);
      descOff += 20;
    }
  }

  return { majorSubsystemVersion, minorSubsystemVersion, imports };
}

export function assertWin7CompatiblePe(filePath) {
  const { majorSubsystemVersion, minorSubsystemVersion, imports } = inspectPeImports(filePath);
  const violations = [];

  if (majorSubsystemVersion > 6 || (majorSubsystemVersion === 6 && minorSubsystemVersion > 1)) {
    violations.push(
      `PE subsystem version is ${majorSubsystemVersion}.${minorSubsystemVersion} (must be <= 6.1 for Windows 7)`
    );
  }

  for (const [dll, symbols] of imports.entries()) {
    if (DISALLOWED_WIN10_DLLS.has(dll.toLowerCase())) {
      violations.push(`Disallowed Win8+/Win10 DLL import: ${dll}`);
    }
    for (const sym of symbols) {
      if (DISALLOWED_WIN10_SYMBOLS.has(sym)) {
        violations.push(`Disallowed Win8+/Win10 symbol import: ${dll}!${sym}`);
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Windows 7 compatibility check failed for ${path.basename(filePath)}:\n- ${violations.join("\n- ")}`
    );
  }

  return { majorSubsystemVersion, minorSubsystemVersion, dllCount: imports.size };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const target = process.argv[2];
  if (!target) {
    console.error("Usage: node check-win7-imports.mjs <path-to-exe>");
    process.exit(2);
  }
  try {
    const info = assertWin7CompatiblePe(path.resolve(target));
    console.log(
      `Win7 PE check passed: subsystem ${info.majorSubsystemVersion}.${info.minorSubsystemVersion}, ${info.dllCount} imported DLLs.`
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
