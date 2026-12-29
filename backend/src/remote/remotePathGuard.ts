import path from "node:path";
import { RemoteSshError } from "./types.js";

export const MAX_REMOTE_READ_BYTES = 10 * 1024 * 1024;
export const BINARY_PROBE_BYTES = 8192;

export function normalizeRemoteAbsolutePath(rawPath: string): string {
  if (typeof rawPath !== "string") {
    throw new RemoteSshError(400, "INVALID_PATH", "Remote path must be a string");
  }
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.includes("\0") || /[\r\n]/.test(trimmed)) {
    throw new RemoteSshError(400, "INVALID_PATH", "Remote path contains invalid characters");
  }
  if (!trimmed.startsWith("/")) {
    throw new RemoteSshError(400, "INVALID_PATH", "Remote workspace path must be an absolute POSIX path");
  }
  const segments = trimmed.split("/");
  if (segments.some((seg) => seg === "..")) {
    throw new RemoteSshError(403, "PATH_TRAVERSAL", "Path traversal denied");
  }
  const normalized = path.posix.normalize(trimmed);
  if (!normalized.startsWith("/")) {
    throw new RemoteSshError(400, "INVALID_PATH", "Invalid remote absolute path");
  }
  if (normalized.length > 1 && normalized.endsWith("/")) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

export function normalizeRemoteRelativePath(rawRel: string, allowEmpty = false): string {
  if (typeof rawRel !== "string") {
    throw new RemoteSshError(400, "INVALID_PATH", "Path must be a string");
  }
  const replaced = rawRel.trim().replace(/\\/g, "/");
  if (!replaced || replaced === ".") {
    if (allowEmpty) return "";
    throw new RemoteSshError(400, "INVALID_PATH", "Path is required");
  }
  if (replaced.includes("\0") || /[\r\n]/.test(replaced)) {
    throw new RemoteSshError(400, "INVALID_PATH", "Path contains invalid characters");
  }
  if (replaced.startsWith("/") || /^[A-Za-z]:/.test(replaced)) {
    throw new RemoteSshError(403, "PATH_TRAVERSAL", "Path traversal denied");
  }
  const cleaned = replaced.replace(/^(?:\.\/)+/, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.some((part) => part === "." || part === "..")) {
    throw new RemoteSshError(403, "PATH_TRAVERSAL", "Path traversal denied");
  }
  if (parts.length === 0) {
    if (allowEmpty) return "";
    throw new RemoteSshError(400, "INVALID_PATH", "Path is required");
  }
  return parts.join("/");
}

export function isRemotePathWithinRoot(candidate: string, root: string): boolean {
  const normRoot = normalizeRemoteAbsolutePath(root);
  const normCand = normalizeRemoteAbsolutePath(candidate);
  if (normRoot === "/") return normCand.startsWith("/");
  return normCand === normRoot || normCand.startsWith(`${normRoot}/`);
}

export function joinRemotePath(workspaceRoot: string, relPath: string, allowEmpty = false): string {
  const normRoot = normalizeRemoteAbsolutePath(workspaceRoot);
  const normRel = normalizeRemoteRelativePath(relPath, allowEmpty);
  if (!normRel) return normRoot;
  const joined = normRoot === "/" ? `/${normRel}` : `${normRoot}/${normRel}`;
  if (!isRemotePathWithinRoot(joined, normRoot)) {
    throw new RemoteSshError(403, "PATH_TRAVERSAL", "Path traversal denied");
  }
  return joined;
}

export function isBinaryBuffer(bytes: Buffer): boolean {
  const probeLen = Math.min(bytes.byteLength, BINARY_PROBE_BYTES);
  return bytes.subarray(0, probeLen).includes(0);
}

/** Strict POSIX single-quote escaping safe for any shell command argument. */
export function shellQuotePosix(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
