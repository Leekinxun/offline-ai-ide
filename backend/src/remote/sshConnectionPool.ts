import crypto from "node:crypto";
import fs from "node:fs";
import type { Duplex } from "node:stream";
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from "ssh2";
import type { TerminalProcess } from "../run/terminalSessions.js";
import { shellQuotePosix } from "./remotePathGuard.js";
import { sshProfileStore } from "./sshProfileStore.js";
import { RemoteSshError, type HostKeyInfo, type SshConnectRequest } from "./types.js";

export interface ActiveSshConnection {
  id: string;
  ownerUsername: string;
  profileId: string;
  host: string;
  port: number;
  username: string;
  connectedAt: number;
  lastActivityAt: number;
  homeDir: string;
  client: Client;
  sftp?: SFTPWrapper;
  sftpPromise?: Promise<SFTPWrapper>;
  closed: boolean;
}

export interface ExecCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal?: string;
  truncated: boolean;
}

type DisconnectListener = (connectionId: string, reason: string) => void;

const CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const DEFAULT_EXEC_MAX_BYTES = 4 * 1024 * 1024;
const MAX_CONNECTIONS_PER_USER = 8;

function resolveAgentSocket(): string | undefined {
  if (process.env.SSH_AUTH_SOCK) return process.env.SSH_AUTH_SOCK;
  if (process.platform === "win32") return "pageant";
  return undefined;
}

export class SshConnectionPool {
  private readonly connections = new Map<string, ActiveSshConnection>();
  private readonly disconnectListeners = new Set<DisconnectListener>();

  onDisconnect(listener: DisconnectListener): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  private emitDisconnect(connectionId: string, reason: string): void {
    for (const listener of this.disconnectListeners) {
      try { listener(connectionId, reason); } catch { /* ignore */ }
    }
  }

  listConnections(ownerUsername: string): Array<{
    id: string;
    profileId: string;
    host: string;
    port: number;
    username: string;
    homeDir: string;
    connectedAt: number;
  }> {
    const list: Array<{
      id: string;
      profileId: string;
      host: string;
      port: number;
      username: string;
      homeDir: string;
      connectedAt: number;
    }> = [];
    for (const conn of this.connections.values()) {
      if (conn.closed || conn.ownerUsername !== ownerUsername) continue;
      list.push({
        id: conn.id,
        profileId: conn.profileId,
        host: conn.host,
        port: conn.port,
        username: conn.username,
        homeDir: conn.homeDir,
        connectedAt: conn.connectedAt,
      });
    }
    return list;
  }

  getConnection(connectionId: string, ownerUsername?: string): ActiveSshConnection | undefined {
    const conn = this.connections.get(connectionId);
    if (!conn || conn.closed) return undefined;
    if (ownerUsername && conn.ownerUsername !== ownerUsername) return undefined;
    return conn;
  }

  isConnected(connectionId: string): boolean {
    const conn = this.connections.get(connectionId);
    return Boolean(conn && !conn.closed);
  }

  async connect(
    ownerUsername: string,
    input: SshConnectRequest,
  ): Promise<{
    connectionId: string;
    profileId: string;
    host: string;
    port: number;
    username: string;
    homeDir: string;
  }> {
    const existingForUser = this.listConnections(ownerUsername);
    if (existingForUser.length >= MAX_CONNECTIONS_PER_USER) {
      throw new RemoteSshError(429, "SSH_CONNECTION_LIMIT", "Too many active SSH connections; disconnect one first");
    }

    const profile = input.profileId ? sshProfileStore.getProfile(input.profileId) : undefined;
    const host = (input.host || profile?.host || "").trim();
    const port = input.port ?? profile?.port ?? 22;
    const username = (input.username || profile?.username || "").trim();
    const authType = input.authType || profile?.authType || "password";
    const privateKeyPath = input.privateKeyPath ?? profile?.privateKeyPath;

    if (!host || !username) {
      throw new RemoteSshError(400, "INVALID_REQUEST", "SSH host and username are required");
    }

    const connectConfig: ConnectConfig = {
      host,
      port,
      username,
      readyTimeout: CONNECT_TIMEOUT_MS,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      tryKeyboard: authType === "password",
    };

    if (authType === "password") {
      if (!input.password) {
        throw new RemoteSshError(400, "PASSWORD_REQUIRED", "SSH password is required");
      }
      connectConfig.password = input.password;
    } else if (authType === "privateKey") {
      if (!privateKeyPath) {
        throw new RemoteSshError(400, "PRIVATE_KEY_REQUIRED", "Private key path is required");
      }
      try {
        connectConfig.privateKey = fs.readFileSync(privateKeyPath);
      } catch (error: any) {
        throw new RemoteSshError(
          400,
          "PRIVATE_KEY_UNREADABLE",
          `Cannot read private key file: ${error?.message || privateKeyPath}`,
        );
      }
      if (input.passphrase) {
        connectConfig.passphrase = input.passphrase;
      }
    } else if (authType === "agent") {
      const agent = resolveAgentSocket();
      if (!agent) {
        throw new RemoteSshError(400, "SSH_AGENT_UNAVAILABLE", "SSH agent is not available on this host");
      }
      connectConfig.agent = agent;
    }

    let rejectedHostKey: HostKeyInfo | undefined;
    let verifiedHostKey: HostKeyInfo | undefined;

    connectConfig.hostVerifier = (key: Buffer | string) => {
      const keyBuf = Buffer.isBuffer(key) ? key : Buffer.from(key, "binary");
      const check = sshProfileStore.verifyHostKey(host, port, keyBuf);
      if (check.status === "trusted") {
        verifiedHostKey = check;
        return true;
      }
      if (
        input.trustFingerprint &&
        input.trustFingerprint.trim() === check.fingerprintSha256
      ) {
        sshProfileStore.trustHostKey(host, port, check.algorithm, check.fingerprintSha256);
        verifiedHostKey = { ...check, status: "trusted" };
        return true;
      }
      rejectedHostKey = check;
      return false;
    };

    const client = new Client();

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) {
          try { client.end(); } catch { /* ignore */ }
          reject(err);
        } else {
          resolve();
        }
      };

      client.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) => {
        if (authType === "password" && input.password) {
          finish(prompts.map(() => input.password!));
        } else {
          finish([]);
        }
      });

      client.once("ready", () => done());
      client.once("error", (err: Error & { level?: string; code?: string }) => {
        if (rejectedHostKey) {
          const isMismatch = rejectedHostKey.status === "mismatch";
          done(
            new RemoteSshError(
              409,
              isMismatch ? "HOST_KEY_MISMATCH" : "HOST_KEY_UNVERIFIED",
              isMismatch
                ? `SSH host key for ${host}:${port} has changed! Verify the server before trusting.`
                : `SSH host key for ${host}:${port} is not trusted yet.`,
              { hostKey: rejectedHostKey },
            ),
          );
          return;
        }
        const level = err.level || "";
        if (level === "client-authentication" || /All configured authentication methods failed/i.test(err.message)) {
          done(new RemoteSshError(401, "SSH_AUTH_FAILED", "SSH authentication failed. Check username, password, or private key."));
          return;
        }
        if (/Timed out/i.test(err.message) || err.code === "ETIMEDOUT") {
          done(new RemoteSshError(504, "SSH_TIMEOUT", `SSH connection to ${host}:${port} timed out`));
          return;
        }
        done(new RemoteSshError(502, "SSH_CONNECT_FAILED", `SSH connection failed: ${err.message}`));
      });

      client.once("close", () => {
        if (!settled) {
          if (rejectedHostKey) {
            const isMismatch = rejectedHostKey.status === "mismatch";
            done(
              new RemoteSshError(
                409,
                isMismatch ? "HOST_KEY_MISMATCH" : "HOST_KEY_UNVERIFIED",
                isMismatch
                  ? `SSH host key for ${host}:${port} has changed!`
                  : `SSH host key for ${host}:${port} is not trusted yet.`,
                { hostKey: rejectedHostKey },
              ),
            );
          } else {
            done(new RemoteSshError(502, "SSH_CLOSED", "SSH connection closed before authentication completed"));
          }
        }
      });

      try {
        client.connect(connectConfig);
      } catch (err: any) {
        done(new RemoteSshError(400, "SSH_CONFIG_ERROR", err?.message || "Invalid SSH configuration"));
      }
    });

    const connectionId = crypto.randomUUID();
    const profileId = profile?.id || `ad-hoc:${host}:${port}:${username}`;
    const conn: ActiveSshConnection = {
      id: connectionId,
      ownerUsername,
      profileId,
      host,
      port,
      username,
      connectedAt: Date.now(),
      lastActivityAt: Date.now(),
      homeDir: "/",
      client,
      closed: false,
    };

    const markClosed = (reason: string) => {
      if (conn.closed) return;
      conn.closed = true;
      conn.sftp = undefined;
      conn.sftpPromise = undefined;
      this.connections.delete(connectionId);
      this.emitDisconnect(connectionId, reason);
    };

    client.on("close", () => markClosed("closed"));
    client.on("end", () => markClosed("ended"));
    client.on("error", () => markClosed("error"));

    this.connections.set(connectionId, conn);

    // Resolve the remote user's home directory via SFTP realpath(".").
    try {
      const sftp = await this.getSftp(connectionId);
      const resolvedHome = await new Promise<string>((resolve) => {
        sftp.realpath(".", (err, absPath) => {
          if (err || !absPath || !absPath.startsWith("/")) resolve("/");
          else resolve(absPath);
        });
      });
      conn.homeDir = resolvedHome;
    } catch {
      conn.homeDir = "/";
    }

    if (profile) {
      sshProfileStore.touchLastConnected(profile.id);
    }

    void verifiedHostKey;
    return {
      connectionId,
      profileId,
      host,
      port,
      username,
      homeDir: conn.homeDir,
    };
  }

  async getSftp(connectionId: string): Promise<SFTPWrapper> {
    const conn = this.getConnection(connectionId);
    if (!conn) {
      throw new RemoteSshError(503, "SSH_DISCONNECTED", "SSH connection is not active");
    }
    conn.lastActivityAt = Date.now();
    if (conn.sftp) return conn.sftp;
    if (conn.sftpPromise) return conn.sftpPromise;

    conn.sftpPromise = new Promise<SFTPWrapper>((resolve, reject) => {
      conn.client.sftp((err, sftp) => {
        if (err || !sftp) {
          conn.sftpPromise = undefined;
          reject(new RemoteSshError(502, "SFTP_INIT_FAILED", `Failed to open SFTP subsystem: ${err?.message || "unknown error"}`));
          return;
        }
        conn.sftp = sftp;
        sftp.once("close", () => {
          if (conn.sftp === sftp) {
            conn.sftp = undefined;
            conn.sftpPromise = undefined;
          }
        });
        sftp.on("error", () => {
          if (conn.sftp === sftp) {
            conn.sftp = undefined;
            conn.sftpPromise = undefined;
          }
        });
        resolve(sftp);
      });
    });

    return conn.sftpPromise;
  }

  async execCommand(
    connectionId: string,
    command: string,
    options?: {
      cwd?: string;
      timeoutMs?: number;
      maxBytes?: number;
      signal?: AbortSignal;
      onOutputChunk?: (chunk: string) => void;
    },
  ): Promise<ExecCommandResult> {
    const conn = this.getConnection(connectionId);
    if (!conn) {
      throw new RemoteSshError(503, "SSH_DISCONNECTED", "SSH connection is not active");
    }
    conn.lastActivityAt = Date.now();
    const timeoutMs = options?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const maxBytes = options?.maxBytes ?? DEFAULT_EXEC_MAX_BYTES;
    const fullCommand = options?.cwd
      ? `cd ${shellQuotePosix(options.cwd)} && ${command}`
      : command;

    return new Promise<ExecCommandResult>((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(new RemoteSshError(499, "ABORTED", "Remote command cancelled"));
        return;
      }
      conn.client.exec(fullCommand, (err, stream: ClientChannel) => {
        if (err) {
          reject(new RemoteSshError(502, "SSH_EXEC_FAILED", `Remote exec failed: ${err.message}`));
          return;
        }

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutLen = 0;
        let stderrLen = 0;
        let truncated = false;
        let finished = false;
        let exitCode: number | null = null;
        let exitSignal: string | undefined;

        const cleanup = () => {
          clearTimeout(timer);
          options?.signal?.removeEventListener("abort", onAbort);
        };

        const finish = (error?: Error) => {
          if (finished) return;
          finished = true;
          cleanup();
          if (error) {
            try { stream.close(); } catch { /* ignore */ }
            reject(error);
            return;
          }
          resolve({
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
            exitCode,
            ...(exitSignal ? { signal: exitSignal } : {}),
            truncated,
          });
        };

        const onAbort = () => {
          try { stream.signal("INT"); } catch { /* ignore */ }
          try { stream.close(); } catch { /* ignore */ }
          finish(new RemoteSshError(499, "ABORTED", "Remote command cancelled"));
        };
        options?.signal?.addEventListener("abort", onAbort, { once: true });

        const timer = setTimeout(() => {
          try { stream.signal("KILL"); } catch { /* ignore */ }
          try { stream.close(); } catch { /* ignore */ }
          finish(new RemoteSshError(504, "SSH_EXEC_TIMEOUT", `Remote command timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();

        stream.on("data", (chunk: Buffer) => {
          if (stdoutLen < maxBytes) {
            const take = chunk.subarray(0, Math.max(0, maxBytes - stdoutLen));
            stdoutChunks.push(take);
            stdoutLen += take.length;
            if (take.length > 0 && options?.onOutputChunk) {
              try { options.onOutputChunk(take.toString("utf8")); } catch { /* ignore */ }
            }
            if (take.length < chunk.length) truncated = true;
          } else {
            truncated = true;
          }
        });

        stream.stderr.on("data", (chunk: Buffer) => {
          if (stderrLen < maxBytes) {
            const take = chunk.subarray(0, Math.max(0, maxBytes - stderrLen));
            stderrChunks.push(take);
            stderrLen += take.length;
            if (take.length > 0 && options?.onOutputChunk) {
              try { options.onOutputChunk(take.toString("utf8")); } catch { /* ignore */ }
            }
          }
        });

        stream.on("exit", (code: number | null, signal?: string) => {
          exitCode = code ?? null;
          exitSignal = signal;
        });

        stream.once("error", (streamErr: Error) => {
          finish(new RemoteSshError(502, "SSH_EXEC_ERROR", streamErr.message));
        });

        stream.once("close", (code?: number | null, signal?: string) => {
          if (exitCode === null && code !== undefined) exitCode = code;
          if (!exitSignal && signal) exitSignal = signal;
          finish();
        });
      });
    });
  }

  openPtyShell(
    connectionId: string,
    options: { cwd?: string; cols?: number; rows?: number } = {},
  ): TerminalProcess {
    const conn = this.getConnection(connectionId);
    if (!conn) {
      throw new RemoteSshError(503, "SSH_DISCONNECTED", "SSH connection is not active");
    }
    conn.lastActivityAt = Date.now();

    let channel: ClientChannel | null = null;
    let closed = false;
    let currentCols = options.cols ?? 80;
    let currentRows = options.rows ?? 24;
    const pendingWrites: string[] = [];
    const dataListeners: Array<(data: string) => void> = [];
    const exitListeners: Array<(code: number | null, signal?: number | string) => void> = [];

    const emitData = (data: string) => {
      if (!data) return;
      for (const listener of dataListeners) {
        try { listener(data); } catch { /* ignore */ }
      }
    };
    const emitExit = (code: number | null, signal?: number | string) => {
      if (closed) return;
      closed = true;
      for (const listener of exitListeners) {
        try { listener(code, signal); } catch { /* ignore */ }
      }
    };

    const ptyOpts = {
      term: "xterm-256color",
      cols: currentCols,
      rows: currentRows,
    };

    conn.client.shell(ptyOpts, (err, stream) => {
      if (err || !stream) {
        emitData(`\r\n[SSH] Failed to start remote shell: ${err?.message || "unknown error"}\r\n`);
        emitExit(1, "ssh_shell_error");
        return;
      }
      if (closed) {
        try { stream.close(); } catch { /* ignore */ }
        return;
      }
      channel = stream;
      try { stream.setWindow(currentRows, currentCols, 0, 0); } catch { /* ignore */ }

      if (options.cwd && options.cwd.startsWith("/")) {
        // Move into the selected remote workspace directory cleanly.
        stream.write(`cd ${shellQuotePosix(options.cwd)} && clear\n`);
      }

      for (const chunk of pendingWrites.splice(0)) {
        try { stream.write(chunk); } catch { /* ignore */ }
      }

      stream.on("data", (chunk: Buffer) => {
        conn.lastActivityAt = Date.now();
        emitData(chunk.toString("utf8"));
      });
      stream.stderr?.on("data", (chunk: Buffer) => {
        emitData(chunk.toString("utf8"));
      });
      stream.once("exit", (code: number | null, signal?: string) => {
        emitExit(code ?? 0, signal);
      });
      stream.once("close", (code?: number | null, signal?: string) => {
        emitExit(code ?? 0, signal);
      });
      stream.once("error", () => {
        emitExit(1, "ssh_stream_error");
      });
    });

    const offDisconnect = this.onDisconnect((disconnectedId) => {
      if (disconnectedId === connectionId) {
        emitData("\r\n[SSH] Remote connection closed.\r\n");
        emitExit(null, "ssh_disconnected");
      }
    });

    return {
      pid: 0,
      write: (data: string) => {
        if (closed) return;
        if (channel) {
          try { channel.write(data); } catch { /* ignore */ }
        } else {
          pendingWrites.push(data);
        }
      },
      resize: (cols: number, rows: number) => {
        currentCols = cols;
        currentRows = rows;
        if (channel && !closed) {
          try { channel.setWindow(rows, cols, 0, 0); } catch { /* ignore */ }
        }
      },
      terminate: () => {
        offDisconnect();
        if (closed) return;
        closed = true;
        if (channel) {
          try { channel.signal("HUP"); } catch { /* ignore */ }
          try { channel.end(); } catch { /* ignore */ }
          try { channel.close(); } catch { /* ignore */ }
          channel = null;
        }
      },
      onData: (listener) => {
        dataListeners.push(listener);
      },
      onExit: (listener) => {
        exitListeners.push(listener);
        if (closed) listener(null, "closed");
      },
    };
  }

  openRawExecChannel(connectionId: string, command: string): Promise<ClientChannel> {
    const conn = this.getConnection(connectionId);
    if (!conn) {
      return Promise.reject(new RemoteSshError(503, "SSH_DISCONNECTED", "SSH connection is not active"));
    }
    conn.lastActivityAt = Date.now();
    return new Promise<ClientChannel>((resolve, reject) => {
      conn.client.exec(command, (err, stream) => {
        if (err || !stream) {
          reject(new RemoteSshError(502, "SSH_EXEC_FAILED", `Failed to open SSH exec channel: ${err?.message || "unknown"}`));
          return;
        }
        resolve(stream);
      });
    });
  }

  forwardOut(connectionId: string, remotePort: number, remoteHost = "127.0.0.1"): Promise<Duplex> {
    const conn = this.getConnection(connectionId);
    if (!conn) {
      return Promise.reject(new RemoteSshError(503, "SSH_DISCONNECTED", "SSH connection is not active"));
    }
    return new Promise<Duplex>((resolve, reject) => {
      conn.client.forwardOut("127.0.0.1", 0, remoteHost, remotePort, (err, stream) => {
        if (err || !stream) {
          reject(new RemoteSshError(502, "SSH_TUNNEL_FAILED", `SSH port forward failed: ${err?.message || "unknown"}`));
          return;
        }
        resolve(stream);
      });
    });
  }

  disconnect(connectionId: string, ownerUsername?: string): boolean {
    const conn = this.getConnection(connectionId, ownerUsername);
    if (!conn) return false;
    conn.closed = true;
    conn.sftp = undefined;
    conn.sftpPromise = undefined;
    this.connections.delete(connectionId);
    try { conn.client.end(); } catch { /* ignore */ }
    this.emitDisconnect(connectionId, "user_disconnect");
    return true;
  }

  disconnectAll(): void {
    for (const conn of Array.from(this.connections.values())) {
      conn.closed = true;
      try { conn.client.end(); } catch { /* ignore */ }
    }
    this.connections.clear();
  }
}

export const sshConnectionPool = new SshConnectionPool();
