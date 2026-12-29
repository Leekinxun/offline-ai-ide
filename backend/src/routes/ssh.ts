import { Router, type Request, type Response } from "express";
import type { UserSession } from "../auth/sessionManager.js";
import { sessionManager } from "../auth/sessionManager.js";
import { normalizeRemoteAbsolutePath } from "../remote/remotePathGuard.js";
import { browseRemoteDirectories } from "../remote/sftpFileProvider.js";
import { remoteCoreTunnelManager } from "../remote/remoteCoreTunnel.js";
import { sshConnectionPool } from "../remote/sshConnectionPool.js";
import {
  discoverOpenSshConfigHosts,
  listDefaultLocalPrivateKeys,
  sshProfileStore,
} from "../remote/sshProfileStore.js";
import { RemoteSshError, type RemoteWorkspaceTarget, type SshConnectRequest } from "../remote/types.js";

export const sshRouter = Router();

function sendSshError(res: Response, err: unknown): void {
  if (err instanceof RemoteSshError) {
    res.status(err.status).json({
      error: err.message,
      detail: err.message,
      code: err.code,
      ...(err.hostKey ? { hostKey: err.hostKey } : {}),
    });
    return;
  }
  const message = err instanceof Error ? err.message : "SSH operation failed";
  res.status(500).json({ error: message, detail: message, code: "SSH_ERROR" });
}

// GET /api/ssh/profiles
sshRouter.get("/profiles", (req: Request, res: Response) => {
  const session = (req as any).userSession as UserSession;
  return res.json({
    profiles: sshProfileStore.listProfiles(),
    discoveredHosts: discoverOpenSshConfigHosts(),
    defaultPrivateKeys: listDefaultLocalPrivateKeys(),
    activeConnections: sshConnectionPool.listConnections(session.username),
    currentRemoteWorkspace: session.remoteWorkspace || null,
  });
});

// POST /api/ssh/profiles  (save or update profile without password)
sshRouter.post("/profiles", (req: Request, res: Response) => {
  try {
    const profile = sshProfileStore.upsertProfile(req.body || {});
    return res.json({ profile });
  } catch (err) {
    return sendSshError(res, err);
  }
});

// DELETE /api/ssh/profiles/:id
sshRouter.delete("/profiles/:id", (req: Request, res: Response) => {
  const id = String(req.params.id || "").trim();
  if (!id) return res.status(400).json({ error: "Profile id required" });
  const deleted = sshProfileStore.deleteProfile(id);
  if (!deleted) return res.status(404).json({ error: "Profile not found" });
  return res.json({ deleted: true });
});

// POST /api/ssh/connect
sshRouter.post("/connect", async (req: Request, res: Response) => {
  const session = (req as any).userSession as UserSession;
  if (session.isolated) {
    return res.status(403).json({ error: "Isolated windows cannot open SSH connections" });
  }
  const body = (req.body || {}) as SshConnectRequest & { saveProfile?: boolean };
  try {
    let profileId = body.profileId;
    if (body.saveProfile) {
      const saved = sshProfileStore.upsertProfile({
        id: body.profileId,
        name: body.name,
        host: body.host,
        port: body.port,
        username: body.username,
        authType: body.authType,
        privateKeyPath: body.privateKeyPath,
        defaultRemotePath: body.defaultRemotePath,
        accelerateCore: body.accelerateCore,
      });
      profileId = saved.id;
    }

    const connected = await sshConnectionPool.connect(session.username, {
      ...body,
      profileId,
    });
    return res.json({
      ...connected,
      ...(profileId ? { profile: sshProfileStore.getProfile(profileId) } : {}),
    });
  } catch (err) {
    return sendSshError(res, err);
  }
});

// GET /api/ssh/browse?connectionId=...&path=...
sshRouter.get("/browse", async (req: Request, res: Response) => {
  const session = (req as any).userSession as UserSession;
  const connectionId = typeof req.query.connectionId === "string" ? req.query.connectionId.trim() : "";
  const requestedPath = typeof req.query.path === "string" ? req.query.path : undefined;
  if (!connectionId) return res.status(400).json({ error: "connectionId required" });

  const conn = sshConnectionPool.getConnection(connectionId, session.username);
  if (!conn) {
    return res.status(404).json({ error: "SSH connection not found or disconnected", code: "SSH_DISCONNECTED" });
  }
  try {
    const listing = await browseRemoteDirectories(connectionId, requestedPath);
    return res.json(listing);
  } catch (err) {
    return sendSshError(res, err);
  }
});

// POST /api/ssh/workspace/open  { connectionId, remotePath, label? }
sshRouter.post("/workspace/open", async (req: Request, res: Response) => {
  const session = (req as any).userSession as UserSession;
  if (session.isolated) {
    return res.status(403).json({ error: "Isolated Vibe windows cannot switch to remote workspaces" });
  }
  const connectionId = typeof req.body?.connectionId === "string" ? req.body.connectionId.trim() : "";
  const rawRemotePath = typeof req.body?.remotePath === "string" ? req.body.remotePath.trim() : "";
  if (!connectionId) return res.status(400).json({ error: "connectionId required" });

  const conn = sshConnectionPool.getConnection(connectionId, session.username);
  if (!conn) {
    return res.status(404).json({ error: "SSH connection not found or disconnected", code: "SSH_DISCONNECTED" });
  }

  try {
    const requestedPath = rawRemotePath === "~" || !rawRemotePath
      ? conn.homeDir || "/"
      : normalizeRemoteAbsolutePath(rawRemotePath);

    // Verify target path exists and is readable as a directory before switching session.
    const verified = await browseRemoteDirectories(connectionId, requestedPath);
    const profile = sshProfileStore.getProfile(conn.profileId);
    const hostDisplay = profile?.name || `${conn.username}@${conn.host}${conn.port !== 22 ? `:${conn.port}` : ""}`;
    const label = typeof req.body?.label === "string" && req.body.label.trim()
      ? req.body.label.trim()
      : `${hostDisplay}:${verified.path}`;

    let accelerated = Boolean(remoteCoreTunnelManager.getClient(conn.id));
    if (!accelerated && (Boolean(req.body?.accelerateCore) || Boolean(profile?.accelerateCore))) {
      const accel = await remoteCoreTunnelManager.ensureAccelerated(conn.id);
      accelerated = accel.accelerated;
    }

    const target: RemoteWorkspaceTarget = {
      kind: "ssh",
      profileId: conn.profileId,
      connectionId: conn.id,
      host: conn.host,
      port: conn.port,
      username: conn.username,
      remotePath: verified.path,
      label,
      accelerated,
    };

    const switched = sessionManager.openRemoteSshWorkspace(session.token, target);
    if (!switched) {
      return res.status(403).json({ error: "Unable to open remote workspace" });
    }
    if (profile) {
      sshProfileStore.touchLastConnected(profile.id, verified.path);
    }
    return res.json(switched);
  } catch (err) {
    return sendSshError(res, err);
  }
});

// POST /api/ssh/accelerate  { connectionId }
sshRouter.post("/accelerate", async (req: Request, res: Response) => {
  const session = (req as any).userSession as UserSession;
  const connectionId = typeof req.body?.connectionId === "string" ? req.body.connectionId.trim() : "";
  if (!connectionId) return res.status(400).json({ error: "connectionId required" });

  const conn = sshConnectionPool.getConnection(connectionId, session.username);
  if (!conn) {
    return res.status(404).json({ error: "SSH connection not found or disconnected", code: "SSH_DISCONNECTED" });
  }
  const result = await remoteCoreTunnelManager.ensureAccelerated(connectionId);
  if (result.accelerated && session.remoteWorkspace && session.remoteWorkspace.connectionId === connectionId) {
    session.remoteWorkspace.accelerated = true;
  }
  return res.json(result);
});

// POST /api/ssh/workspace/local  { disconnect?: boolean }
sshRouter.post("/workspace/local", (req: Request, res: Response) => {
  const session = (req as any).userSession as UserSession;
  const activeConnId = session.remoteWorkspace?.connectionId;
  const disconnect = Boolean(req.body?.disconnect);

  const restored = sessionManager.closeRemoteWorkspace(session.token);
  if (!restored) {
    return res.status(400).json({ error: "Unable to restore local workspace" });
  }
  if (disconnect && activeConnId) {
    sshConnectionPool.disconnect(activeConnId, session.username);
  }
  return res.json(restored);
});

// POST /api/ssh/disconnect  { connectionId }
sshRouter.post("/disconnect", (req: Request, res: Response) => {
  const session = (req as any).userSession as UserSession;
  const connectionId = typeof req.body?.connectionId === "string" ? req.body.connectionId.trim() : "";
  if (!connectionId) return res.status(400).json({ error: "connectionId required" });

  let restored: { workspaceDir: string; remoteWorkspace: null } | null = null;
  if (session.remoteWorkspace?.connectionId === connectionId) {
    restored = sessionManager.closeRemoteWorkspace(session.token);
  }
  const disconnected = sshConnectionPool.disconnect(connectionId, session.username);
  return res.json({
    disconnected,
    ...(restored ? restored : {}),
  });
});
