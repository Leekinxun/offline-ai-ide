export type SshAuthType = "password" | "privateKey" | "agent";

export interface SshProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: SshAuthType;
  privateKeyPath?: string;
  defaultRemotePath: string;
  accelerateCore: boolean;
  createdAt: number;
  updatedAt: number;
  lastConnectedAt?: number;
}

export interface DiscoveredSshHost {
  alias: string;
  host: string;
  port: number;
  username?: string;
  privateKeyPath?: string;
}

export interface HostKeyInfo {
  host: string;
  port: number;
  algorithm: string;
  fingerprintSha256: string;
  status: "trusted" | "unverified" | "mismatch";
  expectedFingerprintSha256?: string;
}

export interface SshConnectRequest {
  profileId?: string;
  name?: string;
  host: string;
  port?: number;
  username: string;
  authType: SshAuthType;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  defaultRemotePath?: string;
  accelerateCore?: boolean;
  /** Explicit SHA-256 fingerprint confirmed by the user after an unverified-host prompt. */
  trustFingerprint?: string;
}

export interface RemoteWorkspaceTarget {
  kind: "ssh";
  profileId: string;
  connectionId: string;
  host: string;
  port: number;
  username: string;
  remotePath: string;
  label: string;
  accelerated: boolean;
}

export interface RemoteConflictSnapshot {
  content: string;
  version: string;
  updatedAt: number;
}

export class RemoteSshError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hostKey?: HostKeyInfo;
  readonly current?: RemoteConflictSnapshot;
  readonly size?: number;
  readonly maxBytes?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    extra?: {
      hostKey?: HostKeyInfo;
      current?: RemoteConflictSnapshot;
      size?: number;
      maxBytes?: number;
    },
  ) {
    super(message);
    this.name = "RemoteSshError";
    this.status = status;
    this.code = code;
    this.hostKey = extra?.hostKey;
    this.current = extra?.current;
    this.size = extra?.size;
    this.maxBytes = extra?.maxBytes;
  }
}
