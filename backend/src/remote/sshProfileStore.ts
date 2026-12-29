import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config.js";
import type { DiscoveredSshHost, HostKeyInfo, SshAuthType, SshProfile } from "./types.js";
import { RemoteSshError } from "./types.js";

interface ProfilesFile {
  schemaVersion: 1;
  profiles: SshProfile[];
}

interface KnownHostRecord {
  hostKey: string; // canonical "host:port" (lowercased)
  algorithm: string;
  fingerprintSha256: string;
  trustedAt: number;
}

interface KnownHostsFile {
  schemaVersion: 1;
  hosts: KnownHostRecord[];
}

function resolveRemoteStoreDir(): string {
  if (process.env.CROWNFORGE_SSH_STORE_DIR) {
    return path.resolve(process.env.CROWNFORGE_SSH_STORE_DIR);
  }
  if (process.env.TEAM_STORE_ROOT) {
    return path.resolve(process.env.TEAM_STORE_ROOT);
  }
  if (process.env.USERS_CONFIG) {
    return path.dirname(path.resolve(process.env.USERS_CONFIG));
  }
  return path.resolve(config.defaultWorkspaceDir, "..");
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

export function canonicalHostKeyId(host: string, port: number): string {
  return `${host.trim().toLowerCase()}:${port}`;
}

export function computeHostKeyFingerprint(keyBuffer: Buffer): {
  algorithm: string;
  fingerprintSha256: string;
} {
  let algorithm = "unknown";
  if (keyBuffer.length >= 4) {
    const algoLen = keyBuffer.readUInt32BE(0);
    if (algoLen > 0 && algoLen <= 128 && 4 + algoLen <= keyBuffer.length) {
      algorithm = keyBuffer.subarray(4, 4 + algoLen).toString("ascii");
    }
  }
  const digest = crypto.createHash("sha256").update(keyBuffer).digest("base64").replace(/=+$/, "");
  return {
    algorithm,
    fingerprintSha256: `SHA256:${digest}`,
  };
}

function matchOpenSshHostPattern(hostToken: string, host: string, port: number): boolean {
  const lowerHost = host.trim().toLowerCase();
  const bracketed = `[${lowerHost}]:${port}`;
  const candidates = hostToken.split(",").map((s) => s.trim()).filter(Boolean);
  for (const candidate of candidates) {
    if (candidate.startsWith("|1|")) {
      const parts = candidate.split("|");
      if (parts.length === 4) {
        try {
          const salt = Buffer.from(parts[2], "base64");
          const expected = parts[3];
          const check = (value: string) =>
            crypto.createHmac("sha1", salt).update(value).digest("base64") === expected;
          if (port === 22 && check(lowerHost)) return true;
          if (check(bracketed)) return true;
        } catch {
          // ignore malformed hashed entry
        }
      }
      continue;
    }
    const lowerCand = candidate.toLowerCase();
    if (port === 22 && lowerCand === lowerHost) return true;
    if (lowerCand === bracketed) return true;
  }
  return false;
}

function readOpenSshKnownHostFingerprints(host: string, port: number): string[] {
  const knownHostsPath = path.join(os.homedir(), ".ssh", "known_hosts");
  if (!fs.existsSync(knownHostsPath)) return [];
  const fingerprints: string[] = [];
  try {
    const raw = fs.readFileSync(knownHostsPath, "utf8");
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("@revoked")) continue;
      const tokens = line.split(/\s+/);
      const offset = tokens[0]?.startsWith("@") ? 1 : 0;
      const hostPattern = tokens[offset];
      const keyBase64 = tokens[offset + 2];
      if (!hostPattern || !keyBase64) continue;
      if (!matchOpenSshHostPattern(hostPattern, host, port)) continue;
      try {
        const keyBuf = Buffer.from(keyBase64, "base64");
        if (keyBuf.length > 8) {
          fingerprints.push(computeHostKeyFingerprint(keyBuf).fingerprintSha256);
        }
      } catch {
        // ignore invalid base64
      }
    }
  } catch {
    // ignore unreadable known_hosts
  }
  return fingerprints;
}

export function discoverOpenSshConfigHosts(): DiscoveredSshHost[] {
  const sshConfigPath = path.join(os.homedir(), ".ssh", "config");
  if (!fs.existsSync(sshConfigPath)) return [];
  const results: DiscoveredSshHost[] = [];
  try {
    const raw = fs.readFileSync(sshConfigPath, "utf8");
    let current: {
      aliases: string[];
      host?: string;
      port: number;
      username?: string;
      privateKeyPath?: string;
    } | null = null;

    const flush = () => {
      if (!current) return;
      for (const alias of current.aliases) {
        if (!alias || /[*?!]/.test(alias)) continue;
        results.push({
          alias,
          host: current.host || alias,
          port: current.port,
          ...(current.username ? { username: current.username } : {}),
          ...(current.privateKeyPath ? { privateKeyPath: current.privateKeyPath } : {}),
        });
      }
      current = null;
    };

    for (const rawLine of raw.split(/\r?\n/)) {
      const stripped = rawLine.replace(/#.*$/, "").trim();
      if (!stripped) continue;
      const match = stripped.match(/^([A-Za-z0-9_]+)(?:\s*=?\s*)(.+)$/);
      if (!match) continue;
      const key = match[1].toLowerCase();
      const val = match[2].trim().replace(/^["']|["']$/g, "");
      if (key === "host") {
        flush();
        current = { aliases: val.split(/\s+/).filter(Boolean), port: 22 };
      } else if (current) {
        if (key === "hostname") current.host = val;
        else if (key === "user") current.username = val;
        else if (key === "port") {
          const parsed = Number(val);
          if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) current.port = parsed;
        } else if (key === "identityfile" && !current.privateKeyPath) {
          current.privateKeyPath = val.startsWith("~/")
            ? path.join(os.homedir(), val.slice(2))
            : val;
        }
      }
    }
    flush();
  } catch {
    // ignore unreadable ~/.ssh/config
  }
  return results.slice(0, 100);
}

export function listDefaultLocalPrivateKeys(): string[] {
  const sshDir = path.join(os.homedir(), ".ssh");
  const candidates = ["id_ed25519", "id_rsa", "id_ecdsa"];
  const found: string[] = [];
  for (const name of candidates) {
    const full = path.join(sshDir, name);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        found.push(full);
      }
    } catch {
      // ignore
    }
  }
  return found;
}

export function sanitizeProfileInput(input: {
  id?: string;
  name?: string;
  host?: string;
  port?: number;
  username?: string;
  authType?: string;
  privateKeyPath?: string;
  defaultRemotePath?: string;
  accelerateCore?: boolean;
}): Omit<SshProfile, "id" | "createdAt" | "updatedAt" | "lastConnectedAt"> {
  const host = typeof input.host === "string" ? input.host.trim() : "";
  if (!host || host.length > 255 || /[\s/\\@:?#\0]/.test(host)) {
    throw new RemoteSshError(400, "INVALID_HOST", "Invalid SSH hostname or IP address");
  }
  const port = input.port === undefined ? 22 : Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RemoteSshError(400, "INVALID_PORT", "SSH port must be between 1 and 65535");
  }
  const username = typeof input.username === "string" ? input.username.trim() : "";
  if (!username || username.length > 128 || /[\s\0\r\n]/.test(username)) {
    throw new RemoteSshError(400, "INVALID_USERNAME", "SSH username is required");
  }
  const authType: SshAuthType =
    input.authType === "privateKey" || input.authType === "agent" ? input.authType : "password";
  let privateKeyPath: string | undefined;
  if (typeof input.privateKeyPath === "string" && input.privateKeyPath.trim()) {
    const rawKey = input.privateKeyPath.trim();
    privateKeyPath = rawKey.startsWith("~/")
      ? path.join(os.homedir(), rawKey.slice(2))
      : rawKey;
  }
  const rawDefaultPath = typeof input.defaultRemotePath === "string" ? input.defaultRemotePath.trim() : "";
  const defaultRemotePath = rawDefaultPath && rawDefaultPath.startsWith("/") ? rawDefaultPath : "";
  const name = (typeof input.name === "string" && input.name.trim())
    ? input.name.trim().slice(0, 80)
    : `${username}@${host}${port !== 22 ? `:${port}` : ""}`;

  return {
    name,
    host,
    port,
    username,
    authType,
    ...(privateKeyPath ? { privateKeyPath } : {}),
    defaultRemotePath,
    accelerateCore: Boolean(input.accelerateCore),
  };
}

export class SshProfileStore {
  private get profilesPath(): string {
    return path.join(resolveRemoteStoreDir(), "ssh-profiles.json");
  }

  private get knownHostsPath(): string {
    return path.join(resolveRemoteStoreDir(), "ssh-known-hosts.json");
  }

  private readProfilesFile(): ProfilesFile {
    try {
      if (!fs.existsSync(this.profilesPath)) {
        return { schemaVersion: 1, profiles: [] };
      }
      const parsed = JSON.parse(fs.readFileSync(this.profilesPath, "utf8")) as Partial<ProfilesFile>;
      return {
        schemaVersion: 1,
        profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [],
      };
    } catch {
      return { schemaVersion: 1, profiles: [] };
    }
  }

  private readKnownHostsFile(): KnownHostsFile {
    try {
      if (!fs.existsSync(this.knownHostsPath)) {
        return { schemaVersion: 1, hosts: [] };
      }
      const parsed = JSON.parse(fs.readFileSync(this.knownHostsPath, "utf8")) as Partial<KnownHostsFile>;
      return {
        schemaVersion: 1,
        hosts: Array.isArray(parsed.hosts) ? parsed.hosts : [],
      };
    } catch {
      return { schemaVersion: 1, hosts: [] };
    }
  }

  listProfiles(): SshProfile[] {
    return this.readProfilesFile().profiles.sort(
      (a, b) => (b.lastConnectedAt || b.updatedAt) - (a.lastConnectedAt || a.updatedAt),
    );
  }

  getProfile(id: string): SshProfile | undefined {
    return this.readProfilesFile().profiles.find((p) => p.id === id);
  }

  upsertProfile(input: {
    id?: string;
    name?: string;
    host: string;
    port?: number;
    username: string;
    authType: SshAuthType;
    privateKeyPath?: string;
    defaultRemotePath?: string;
    accelerateCore?: boolean;
  }): SshProfile {
    const clean = sanitizeProfileInput(input);
    const data = this.readProfilesFile();
    const now = Date.now();
    const existingIdx = input.id ? data.profiles.findIndex((p) => p.id === input.id) : -1;

    if (existingIdx >= 0) {
      const updated: SshProfile = {
        ...data.profiles[existingIdx],
        ...clean,
        updatedAt: now,
      };
      data.profiles[existingIdx] = updated;
      atomicWriteJson(this.profilesPath, data);
      return updated;
    }

    const created: SshProfile = {
      id: input.id && /^[A-Za-z0-9_-]{4,64}$/.test(input.id) ? input.id : crypto.randomUUID(),
      ...clean,
      createdAt: now,
      updatedAt: now,
    };
    data.profiles.push(created);
    atomicWriteJson(this.profilesPath, data);
    return created;
  }

  touchLastConnected(id: string, defaultRemotePath?: string): void {
    const data = this.readProfilesFile();
    const profile = data.profiles.find((p) => p.id === id);
    if (!profile) return;
    profile.lastConnectedAt = Date.now();
    if (defaultRemotePath && defaultRemotePath.startsWith("/")) {
      profile.defaultRemotePath = defaultRemotePath;
    }
    atomicWriteJson(this.profilesPath, data);
  }

  deleteProfile(id: string): boolean {
    const data = this.readProfilesFile();
    const before = data.profiles.length;
    data.profiles = data.profiles.filter((p) => p.id !== id);
    if (data.profiles.length === before) return false;
    atomicWriteJson(this.profilesPath, data);
    return true;
  }

  verifyHostKey(host: string, port: number, keyBuffer: Buffer): HostKeyInfo {
    const { algorithm, fingerprintSha256 } = computeHostKeyFingerprint(keyBuffer);
    const keyId = canonicalHostKeyId(host, port);

    const store = this.readKnownHostsFile();
    const saved = store.hosts.find((entry) => entry.hostKey === keyId);
    if (saved) {
      if (saved.fingerprintSha256 === fingerprintSha256) {
        return { host, port, algorithm, fingerprintSha256, status: "trusted" };
      }
      return {
        host,
        port,
        algorithm,
        fingerprintSha256,
        status: "mismatch",
        expectedFingerprintSha256: saved.fingerprintSha256,
      };
    }

    const openSshFingerprints = readOpenSshKnownHostFingerprints(host, port);
    if (openSshFingerprints.length > 0) {
      if (openSshFingerprints.includes(fingerprintSha256)) {
        return { host, port, algorithm, fingerprintSha256, status: "trusted" };
      }
      return {
        host,
        port,
        algorithm,
        fingerprintSha256,
        status: "mismatch",
        expectedFingerprintSha256: openSshFingerprints[0],
      };
    }

    return { host, port, algorithm, fingerprintSha256, status: "unverified" };
  }

  trustHostKey(host: string, port: number, algorithm: string, fingerprintSha256: string): void {
    const keyId = canonicalHostKeyId(host, port);
    const store = this.readKnownHostsFile();
    const idx = store.hosts.findIndex((entry) => entry.hostKey === keyId);
    const next: KnownHostRecord = {
      hostKey: keyId,
      algorithm,
      fingerprintSha256,
      trustedAt: Date.now(),
    };
    if (idx >= 0) store.hosts[idx] = next;
    else store.hosts.push(next);
    atomicWriteJson(this.knownHostsPath, store);
  }
}

export const sshProfileStore = new SshProfileStore();
