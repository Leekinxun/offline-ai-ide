import path from "node:path";
import { WebSocket } from "ws";
import type { UserSession } from "../auth/sessionManager.js";
import { rustCoreClient } from "../core/rustCoreClient.js";
import { remoteMutationBus } from "../remote/sftpFileProvider.js";
import { remoteCoreTunnelManager } from "../remote/remoteCoreTunnel.js";
import { sshConnectionPool } from "../remote/sshConnectionPool.js";

interface WorkspaceWatchPump {
  workspaceKey: string;
  workspaceDir: string;
  clients: Set<WebSocket>;
  abortController: AbortController;
  latestSeq: number;
  watcherActive: boolean;
  initialized: boolean;
  stopped: boolean;
}

const activePumps = new Map<string, WorkspaceWatchPump>();

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Ignore transient send failures on closing sockets.
  }
}

function stopPump(pump: WorkspaceWatchPump): void {
  if (pump.stopped) return;
  pump.stopped = true;
  pump.abortController.abort();
  if (activePumps.get(pump.workspaceKey) === pump) {
    activePumps.delete(pump.workspaceKey);
  }
}

async function runPumpLoop(pump: WorkspaceWatchPump): Promise<void> {
  try {
    const sub = await rustCoreClient.watchSubscribe(pump.workspaceDir);
    if (pump.stopped || pump.clients.size === 0) return;

    if (!sub) {
      pump.watcherActive = false;
      pump.initialized = true;
      for (const client of pump.clients) {
        sendJson(client, { type: "ready", latestSeq: 0, watcherActive: false });
      }
      stopPump(pump);
      return;
    }

    pump.latestSeq = sub.seq;
    pump.watcherActive = sub.active;
    pump.initialized = true;
    for (const client of pump.clients) {
      sendJson(client, {
        type: "ready",
        latestSeq: pump.latestSeq,
        watcherActive: pump.watcherActive,
      });
    }

    while (!pump.stopped && pump.clients.size > 0) {
      let res;
      try {
        res = await rustCoreClient.watchWait(pump.workspaceDir, pump.latestSeq, {
          timeoutMs: 20_000,
          settleMs: 60,
          signal: pump.abortController.signal,
        });
      } catch (err: any) {
        if (pump.stopped || pump.abortController.signal.aborted || err?.name === "AbortError") {
          break;
        }
        // Brief backoff before retrying after transient sidecar restart.
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }

      if (pump.stopped || pump.clients.size === 0) break;
      if (!res) {
        for (const client of pump.clients) {
          sendJson(client, { type: "ready", latestSeq: pump.latestSeq, watcherActive: false });
        }
        break;
      }

      if (res.changed) {
        pump.latestSeq = res.latestSeq;
        const latestEventMtime = res.events.reduce(
          (max, ev) => Math.max(max, ev.mtimeMs || 0),
          Date.now(),
        );
        const frame = JSON.stringify({
          type: "workspace_changes",
          changed: true,
          latestSeq: res.latestSeq,
          latestMtime: latestEventMtime,
          overflow: res.overflow,
          dirtyDirs: res.dirtyDirs,
          changedFiles: res.changedFiles,
          watcherActive: true,
        });
        for (const client of pump.clients) {
          if (client.readyState === WebSocket.OPEN) {
            try {
              client.send(frame);
            } catch {
              // Ignore closing socket error.
            }
          }
        }
      } else if (res.latestSeq > pump.latestSeq) {
        pump.latestSeq = res.latestSeq;
      }
    }
  } finally {
    stopPump(pump);
  }
}

export function handleFilesWs(ws: WebSocket, session: UserSession): void {
  const remote = session.remoteWorkspace;
  if (remote) {
    const coreClient = remoteCoreTunnelManager.getClient(remote.connectionId);
    if (coreClient) {
      let stopped = false;
      const controller = new AbortController();
      const cleanupCoreWatch = () => {
        stopped = true;
        controller.abort();
      };
      ws.once("close", cleanupCoreWatch);
      ws.once("error", cleanupCoreWatch);
      void (async () => {
        try {
          const sub = await coreClient.watchSubscribe(remote.remotePath);
          if (stopped) return;
          let seq = sub.seq;
          sendJson(ws, { type: "ready", latestSeq: seq, watcherActive: sub.active, remote: true, accelerated: true });
          while (!stopped && coreClient.isActive()) {
            const res = await coreClient.watchWait(remote.remotePath, seq, {
              timeoutMs: 20_000,
              settleMs: 60,
              signal: controller.signal,
            });
            if (stopped) break;
            if (res.changed) {
              seq = res.latestSeq;
              const latestMtime = res.events.reduce((max, ev) => Math.max(max, ev.mtimeMs || 0), Date.now());
              sendJson(ws, {
                type: "workspace_changes",
                changed: true,
                latestSeq: res.latestSeq,
                latestMtime,
                overflow: res.overflow,
                dirtyDirs: res.dirtyDirs,
                changedFiles: res.changedFiles,
                watcherActive: true,
                remote: true,
                accelerated: true,
              });
            } else if (res.latestSeq > seq) {
              seq = res.latestSeq;
            }
          }
        } catch {
          if (!stopped) {
            sendJson(ws, { type: "ready", latestSeq: 0, watcherActive: false, remote: true });
          }
        }
      })();
      return;
    }

    const seq = remoteMutationBus.currentSeq(remote);
    const connected = sshConnectionPool.isConnected(remote.connectionId);
    sendJson(ws, { type: "ready", latestSeq: seq, watcherActive: connected, remote: true });
    if (!connected) return;

    const unsubscribe = remoteMutationBus.subscribe(remote, (event) => {
      sendJson(ws, {
        type: "workspace_changes",
        changed: true,
        latestSeq: event.seq,
        latestMtime: event.latestMtime,
        overflow: false,
        dirtyDirs: event.dirtyDirs,
        changedFiles: event.changedFiles,
        watcherActive: true,
        remote: true,
      });
    });
    const offDisconnect = sshConnectionPool.onDisconnect((disconnectedId) => {
      if (disconnectedId === remote.connectionId) {
        sendJson(ws, { type: "ready", latestSeq: remoteMutationBus.currentSeq(remote), watcherActive: false, remote: true });
      }
    });
    const cleanupRemote = () => {
      unsubscribe();
      offDisconnect();
    };
    ws.once("close", cleanupRemote);
    ws.once("error", cleanupRemote);
    return;
  }

  const workspaceDir = session.workspaceDir;
  const workspaceKey = path.resolve(workspaceDir);

  if (!rustCoreClient.isAvailable()) {
    sendJson(ws, { type: "ready", latestSeq: 0, watcherActive: false });
    return;
  }

  let pump = activePumps.get(workspaceKey);
  if (!pump || pump.stopped) {
    pump = {
      workspaceKey,
      workspaceDir,
      clients: new Set([ws]),
      abortController: new AbortController(),
      latestSeq: 0,
      watcherActive: false,
      initialized: false,
      stopped: false,
    };
    activePumps.set(workspaceKey, pump);
    void runPumpLoop(pump);
  } else {
    pump.clients.add(ws);
    if (pump.initialized) {
      sendJson(ws, {
        type: "ready",
        latestSeq: pump.latestSeq,
        watcherActive: pump.watcherActive,
      });
    }
  }

  const boundPump = pump;
  const cleanup = () => {
    boundPump.clients.delete(ws);
    if (boundPump.clients.size === 0) {
      stopPump(boundPump);
    }
  };

  ws.once("close", cleanup);
  ws.once("error", cleanup);
}

export function shutdownFileWatchStreams(): void {
  for (const pump of Array.from(activePumps.values())) {
    stopPump(pump);
  }
  activePumps.clear();
}
