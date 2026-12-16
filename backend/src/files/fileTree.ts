import fs from "node:fs";
import path from "node:path";

export interface WorkspaceFileNode {
  name: string;
  path: string;
  type: "file" | "directory";
  children?: WorkspaceFileNode[];
}

export interface BuildFileTreeOptions {
  maxNodes?: number;
  maxDepth?: number;
  maxEntriesPerDir?: number;
}

const DEFAULT_MAX_NODES = 8_000;
const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_MAX_ENTRIES_PER_DIR = 1_500;

// Never show Windows system/recycle metadata folders in the explorer tree.
const IGNORED_SYSTEM_DIR_NAMES = new Set([
  "$recycle.bin",
  "system volume information",
  "config.msi",
  "recovery",
  "msocache",
]);

// Keep these dependency/build folders visible as collapsed nodes, but never
// walk tens of thousands of files inside them (prevents V8 OOM on Win7).
const SHALLOW_DIR_NAMES = new Set([
  "node_modules",
  "__pycache__",
  "venv",
  ".venv",
  "target",
  "bower_components",
  "pods",
  ".gradle",
  ".next",
  ".nuxt",
  ".cache",
  ".pnpm-store",
  ".yarn",
]);

interface QueueItem {
  dirPath: string;
  relPrefix: string;
  depth: number;
  target: WorkspaceFileNode[];
}

function canonicalDirKey(dirPath: string): string | null {
  try {
    const real = fs.realpathSync.native(dirPath);
    return process.platform === "win32" ? real.toLowerCase() : real;
  } catch {
    return null;
  }
}

/**
 * Breadth-first, bounded, symlink/junction-safe workspace tree builder.
 *
 * Uses `readdirSync(..., { withFileTypes: true })` instead of per-entry `statSync`
 * inside `Array.sort`, skips symlinks/NTFS junctions to avoid infinite cycles,
 * avoids recursing into giant dependency folders (`node_modules`, etc.), and
 * enforces strict node/depth caps so switching to a huge directory or drive
 * root on Windows 7 can never exhaust V8 memory (0x80000003).
 */
export function buildWorkspaceFileTree(
  rootDir: string,
  options: BuildFileTreeOptions = {},
): WorkspaceFileNode[] {
  const maxNodes = Math.max(1, options.maxNodes ?? DEFAULT_MAX_NODES);
  const maxDepth = Math.max(0, options.maxDepth ?? DEFAULT_MAX_DEPTH);
  const maxEntriesPerDir = Math.max(1, options.maxEntriesPerDir ?? DEFAULT_MAX_ENTRIES_PER_DIR);

  const rootEntries: WorkspaceFileNode[] = [];
  const visitedDirs = new Set<string>();
  const rootKey = canonicalDirKey(rootDir);
  if (rootKey) visitedDirs.add(rootKey);

  let totalNodes = 0;
  const queue: QueueItem[] = [{ dirPath: rootDir, relPrefix: "", depth: 0, target: rootEntries }];

  for (let head = 0; head < queue.length && totalNodes < maxNodes; head += 1) {
    const { dirPath, relPrefix, depth, target } = queue[head];
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    const filtered: Array<{ name: string; isDirectory: boolean; isSymlink: boolean }> = [];
    for (const dirent of dirents) {
      const name = dirent.name;
      if (!name || name.startsWith(".")) continue;
      const lower = name.toLowerCase();
      if (IGNORED_SYSTEM_DIR_NAMES.has(lower)) continue;

      const isSymlink = dirent.isSymbolicLink();
      let isDirectory = false;
      if (!isSymlink) {
        if (dirent.isDirectory()) {
          isDirectory = true;
        } else if (!dirent.isFile()) {
          // Unknown dirent type on some filesystems: inspect safely without following links.
          try {
            const stat = fs.lstatSync(path.join(dirPath, name));
            if (stat.isSymbolicLink()) continue;
            isDirectory = stat.isDirectory();
          } catch {
            continue;
          }
        }
      }
      filtered.push({ name, isDirectory, isSymlink });
    }

    filtered.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });

    const limit = Math.min(filtered.length, maxEntriesPerDir);
    for (let i = 0; i < limit && totalNodes < maxNodes; i += 1) {
      const item = filtered[i];
      if (item.isSymlink) continue;

      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      totalNodes += 1;

      if (item.isDirectory) {
        const children: WorkspaceFileNode[] = [];
        target.push({ name: item.name, path: rel, type: "directory", children });
        const lower = item.name.toLowerCase();
        if (depth < maxDepth && !SHALLOW_DIR_NAMES.has(lower)) {
          const full = path.join(dirPath, item.name);
          const key = canonicalDirKey(full);
          if (key && !visitedDirs.has(key)) {
            visitedDirs.add(key);
            queue.push({ dirPath: full, relPrefix: rel, depth: depth + 1, target: children });
          }
        }
      } else {
        target.push({ name: item.name, path: rel, type: "file" });
      }
    }
  }

  return rootEntries;
}

export interface LazyDirEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  size?: number;
  mtimeMs: number;
  hasChildren?: boolean;
}

export interface LazyDirListing {
  path: string;
  entries: LazyDirEntry[];
  totalCount: number;
  truncated: boolean;
  nextCursor?: number;
}

function dirHasVisibleChild(dirPath: string, includeHidden: boolean): boolean {
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const dirent of dirents) {
    const name = dirent.name;
    if (!name || (!includeHidden && name.startsWith("."))) continue;
    if (IGNORED_SYSTEM_DIR_NAMES.has(name.toLowerCase())) continue;
    if (dirent.isSymbolicLink()) continue;
    if (dirent.isDirectory() || dirent.isFile()) return true;
  }
  return false;
}

/** Single-level lazy directory listing (Node fallback when Rust core is disabled). */
export function listWorkspaceDirectory(
  rootDir: string,
  relPath = "",
  options: { cursor?: number; limit?: number; includeHidden?: boolean } = {},
): LazyDirListing {
  const normalizedRel = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const targetDir = normalizedRel ? path.join(rootDir, normalizedRel) : rootDir;
  const includeHidden = Boolean(options.includeHidden);
  const dirents = fs.readdirSync(targetDir, { withFileTypes: true });

  const raw: Array<{
    name: string;
    lower: string;
    path: string;
    full: string;
    type: "file" | "directory";
    size?: number;
    mtimeMs: number;
  }> = [];

  for (const dirent of dirents) {
    const name = dirent.name;
    if (!name || (!includeHidden && name.startsWith("."))) continue;
    if (IGNORED_SYSTEM_DIR_NAMES.has(name.toLowerCase())) continue;
    if (dirent.isSymbolicLink()) continue;

    const full = path.join(targetDir, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    const type = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : null;
    if (!type) continue;

    raw.push({
      name,
      lower: name.toLowerCase(),
      path: normalizedRel ? `${normalizedRel}/${name}` : name,
      full,
      type,
      ...(type === "file" ? { size: stat.size } : {}),
      mtimeMs: stat.mtimeMs,
    });
  }

  raw.sort((a, b) => {
    if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
    return a.lower.localeCompare(b.lower);
  });

  const totalCount = raw.length;
  const limit = Math.max(1, Math.min(options.limit ?? 1_000, 5_000));
  const start = Math.max(0, Math.min(options.cursor ?? 0, totalCount));
  const end = Math.min(start + limit, totalCount);
  const truncated = end < totalCount;

  const entries: LazyDirEntry[] = raw.slice(start, end).map((item) => ({
    name: item.name,
    path: item.path,
    type: item.type,
    ...(item.size !== undefined ? { size: item.size } : {}),
    mtimeMs: item.mtimeMs,
    ...(item.type === "directory"
      ? {
          hasChildren: SHALLOW_DIR_NAMES.has(item.lower)
            ? true
            : dirHasVisibleChild(item.full, includeHidden),
        }
      : {}),
  }));

  return {
    path: normalizedRel,
    entries,
    totalCount,
    truncated,
    ...(truncated ? { nextCursor: end } : {}),
  };
}
