import React, { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowUp,
  Folder,
  FolderOpen,
  KeyRound,
  Link2,
  Lock,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  Terminal,
  Trash2,
  Unplug,
  X,
} from "lucide-react";
import type { RemoteWorkspaceTarget } from "../types";
import "./RemoteSshModal.css";

interface SshProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: "password" | "privateKey" | "agent";
  privateKeyPath?: string;
  defaultRemotePath: string;
  accelerateCore: boolean;
  lastConnectedAt?: number;
}

interface DiscoveredSshHost {
  alias: string;
  host: string;
  port: number;
  username?: string;
  privateKeyPath?: string;
}

interface ActiveConnection {
  id: string;
  profileId: string;
  host: string;
  port: number;
  username: string;
  homeDir: string;
  connectedAt: number;
}

interface HostKeyPrompt {
  code: "HOST_KEY_UNVERIFIED" | "HOST_KEY_MISMATCH";
  host: string;
  port: number;
  algorithm: string;
  fingerprintSha256: string;
  expectedFingerprintSha256?: string;
}

interface RemoteDirEntry {
  name: string;
  path: string;
}

export interface RemoteSshModalProps {
  visible: boolean;
  token: string;
  currentRemoteWorkspace: RemoteWorkspaceTarget | null;
  onClose: () => void;
  onWorkspaceOpened: (workspaceDir: string, remoteWorkspace: RemoteWorkspaceTarget) => void;
  onReturnToLocal: (disconnectSsh?: boolean) => Promise<void>;
}

export const RemoteSshModal: React.FC<RemoteSshModalProps> = ({
  visible,
  token,
  currentRemoteWorkspace,
  onClose,
  onWorkspaceOpened,
  onReturnToLocal,
}) => {
  const [loading, setLoading] = useState(false);
  const [profiles, setProfiles] = useState<SshProfile[]>([]);
  const [discoveredHosts, setDiscoveredHosts] = useState<DiscoveredSshHost[]>([]);
  const [defaultKeys, setDefaultKeys] = useState<string[]>([]);
  const [activeConnections, setActiveConnections] = useState<ActiveConnection[]>([]);

  // Form state
  const [selectedProfileId, setSelectedProfileId] = useState<string | undefined>(undefined);
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("22");
  const [username, setUsername] = useState("root");
  const [authType, setAuthType] = useState<"password" | "privateKey" | "agent">("password");
  const [password, setPassword] = useState("");
  const [privateKeyPath, setPrivateKeyPath] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [defaultRemotePath, setDefaultRemotePath] = useState("");
  const [accelerateCore, setAccelerateCore] = useState(false);
  const [saveProfile, setSaveProfile] = useState(true);

  const [connecting, setConnecting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPrompt | null>(null);

  // Connected browser view
  const [browsingConn, setBrowsingConn] = useState<ActiveConnection | null>(null);
  const [browsePath, setBrowsePath] = useState("/");
  const [browseParent, setBrowseParent] = useState<string | null>(null);
  const [browseEntries, setBrowseEntries] = useState<RemoteDirEntry[]>([]);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [openingWorkspace, setOpeningWorkspace] = useState(false);

  const authHeaders = useCallback(
    () => ({
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    }),
    [token],
  );

  const fetchOverview = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const res = await fetch("/api/ssh/profiles", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return;
      const data = await res.json();
      setProfiles(Array.isArray(data.profiles) ? data.profiles : []);
      setDiscoveredHosts(Array.isArray(data.discoveredHosts) ? data.discoveredHosts : []);
      setDefaultKeys(Array.isArray(data.defaultPrivateKeys) ? data.defaultPrivateKeys : []);
      setActiveConnections(Array.isArray(data.activeConnections) ? data.activeConnections : []);
    } catch {
      // ignore transient load error
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (!visible) return;
    setErrorMsg(null);
    setHostKeyPrompt(null);
    void fetchOverview();
  }, [visible, fetchOverview]);

  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible, onClose]);

  const loadRemoteDir = useCallback(
    async (connectionId: string, dirPath?: string) => {
      setBrowseLoading(true);
      setErrorMsg(null);
      try {
        const params = new URLSearchParams({ connectionId });
        if (dirPath) params.set("path", dirPath);
        const res = await fetch(`/api/ssh/browse?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await res.json();
        if (!res.ok) {
          setErrorMsg(data.error || data.detail || "无法读取远端目录");
          return;
        }
        setBrowsePath(data.path || "/");
        setBrowseParent(data.parentPath ?? null);
        setBrowseEntries(Array.isArray(data.entries) ? data.entries : []);
      } catch (err: any) {
        setErrorMsg(err?.message || "读取远端目录失败");
      } finally {
        setBrowseLoading(false);
      }
    },
    [token],
  );

  const selectProfile = (profile: SshProfile) => {
    setBrowsingConn(null);
    setHostKeyPrompt(null);
    setErrorMsg(null);
    setSelectedProfileId(profile.id);
    setName(profile.name);
    setHost(profile.host);
    setPort(String(profile.port));
    setUsername(profile.username);
    setAuthType(profile.authType);
    setPrivateKeyPath(profile.privateKeyPath || "");
    setDefaultRemotePath(profile.defaultRemotePath || "");
    setAccelerateCore(Boolean(profile.accelerateCore));
    setPassword("");
    setPassphrase("");
    setSaveProfile(true);
  };

  const selectDiscovered = (item: DiscoveredSshHost) => {
    setBrowsingConn(null);
    setHostKeyPrompt(null);
    setErrorMsg(null);
    setSelectedProfileId(undefined);
    setName(item.alias);
    setHost(item.host);
    setPort(String(item.port || 22));
    setUsername(item.username || "root");
    setAuthType(item.privateKeyPath ? "privateKey" : "password");
    setPrivateKeyPath(item.privateKeyPath || "");
    setDefaultRemotePath("");
    setPassword("");
    setPassphrase("");
    setSaveProfile(true);
  };

  const resetNewForm = () => {
    setBrowsingConn(null);
    setHostKeyPrompt(null);
    setErrorMsg(null);
    setSelectedProfileId(undefined);
    setName("");
    setHost("");
    setPort("22");
    setUsername("root");
    setAuthType("password");
    setPassword("");
    setPrivateKeyPath(defaultKeys[0] || "");
    setPassphrase("");
    setDefaultRemotePath("");
    setAccelerateCore(false);
    setSaveProfile(true);
  };

  const enterConnectionBrowser = (conn: ActiveConnection, initialPath?: string) => {
    setBrowsingConn(conn);
    setHostKeyPrompt(null);
    setErrorMsg(null);
    const targetPath = initialPath && initialPath.startsWith("/") ? initialPath : conn.homeDir || "/";
    setBrowsePath(targetPath);
    void loadRemoteDir(conn.id, targetPath);
  };

  const handleConnect = async (trustFingerprint?: string) => {
    if (!host.trim() || !username.trim()) {
      setErrorMsg("请填写服务器地址和用户名");
      return;
    }
    if (authType === "password" && !password) {
      setErrorMsg("请输入 SSH 登录密码（密码仅保存在当前内存会话中）");
      return;
    }
    if (authType === "privateKey" && !privateKeyPath.trim()) {
      setErrorMsg("请填写本机私钥文件路径");
      return;
    }

    setConnecting(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/ssh/connect", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          profileId: selectedProfileId,
          name: name.trim() || undefined,
          host: host.trim(),
          port: Number(port) || 22,
          username: username.trim(),
          authType,
          password: authType === "password" ? password : undefined,
          privateKeyPath: authType === "privateKey" ? privateKeyPath.trim() : undefined,
          passphrase: authType === "privateKey" && passphrase ? passphrase : undefined,
          defaultRemotePath: defaultRemotePath.trim() || undefined,
          accelerateCore,
          saveProfile,
          ...(trustFingerprint ? { trustFingerprint } : {}),
        }),
      });
      const data = await res.json();

      if (res.status === 409 && (data.code === "HOST_KEY_UNVERIFIED" || data.code === "HOST_KEY_MISMATCH") && data.hostKey) {
        setHostKeyPrompt({
          code: data.code,
          host: data.hostKey.host,
          port: data.hostKey.port,
          algorithm: data.hostKey.algorithm,
          fingerprintSha256: data.hostKey.fingerprintSha256,
          expectedFingerprintSha256: data.hostKey.expectedFingerprintSha256,
        });
        return;
      }

      if (!res.ok) {
        setErrorMsg(data.error || data.detail || "SSH 连接失败");
        return;
      }

      setHostKeyPrompt(null);
      setPassword("");
      setPassphrase("");
      const conn: ActiveConnection = {
        id: data.connectionId,
        profileId: data.profileId,
        host: data.host,
        port: data.port,
        username: data.username,
        homeDir: data.homeDir || "/",
        connectedAt: Date.now(),
      };
      await fetchOverview();
      enterConnectionBrowser(conn, defaultRemotePath.trim() || conn.homeDir);
    } catch (err: any) {
      setErrorMsg(err?.message || "网络异常，连接失败");
    } finally {
      setConnecting(false);
    }
  };

  const handleOpenRemoteWorkspace = async () => {
    if (!browsingConn) return;
    setOpeningWorkspace(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/ssh/workspace/open", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          connectionId: browsingConn.id,
          remotePath: browsePath.trim() || browsingConn.homeDir || "/",
          accelerateCore,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || data.detail || "无法打开远端工作区");
        return;
      }
      onWorkspaceOpened(data.workspaceDir, data.remoteWorkspace);
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || "打开远端工作区失败");
    } finally {
      setOpeningWorkspace(false);
    }
  };

  const handleDeleteProfile = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await fetch(`/api/ssh/profiles/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (selectedProfileId === id) resetNewForm();
      await fetchOverview();
    } catch {
      // ignore
    }
  };

  const handleDisconnectConnection = async (connectionId: string) => {
    try {
      const res = await fetch("/api/ssh/disconnect", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ connectionId }),
      });
      const data = await res.json();
      if (browsingConn?.id === connectionId) setBrowsingConn(null);
      if (currentRemoteWorkspace?.connectionId === connectionId && typeof data.workspaceDir === "string") {
        await onReturnToLocal(false);
      }
      await fetchOverview();
    } catch {
      // ignore
    }
  };

  if (!visible) return null;

  return (
    <div className="remote-ssh-backdrop" onClick={onClose} role="presentation">
      <div
        className="remote-ssh-modal"
        role="dialog"
        aria-modal="true"
        aria-label="连接远程 SSH 服务器"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="remote-ssh-header">
          <div className="remote-ssh-title">
            <Server size={18} />
            <span>远程 SSH 工作区</span>
            {currentRemoteWorkspace && (
              <span className="remote-ssh-active-tag" title={currentRemoteWorkspace.label}>
                已挂载：{currentRemoteWorkspace.label}
              </span>
            )}
          </div>
          <div className="remote-ssh-header-actions">
            {currentRemoteWorkspace && (
              <button
                type="button"
                className="remote-ssh-btn secondary"
                onClick={async () => {
                  await onReturnToLocal(false);
                  onClose();
                }}
              >
                <Unplug size={14} />
                <span>返回本地工作区</span>
              </button>
            )}
            <button type="button" className="remote-ssh-icon-btn" onClick={onClose} aria-label="关闭">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="remote-ssh-body">
          {/* 左侧：已连接 / 已保存 / ~/.ssh/config */}
          <aside className="remote-ssh-sidebar">
            <div className="remote-ssh-sidebar-top">
              <button type="button" className="remote-ssh-new-btn" onClick={resetNewForm}>
                <Plus size={14} />
                <span>新建 SSH 连接</span>
              </button>
              <button
                type="button"
                className="remote-ssh-icon-btn"
                onClick={() => void fetchOverview()}
                title="刷新"
                disabled={loading}
              >
                <RefreshCw size={14} />
              </button>
            </div>

            {activeConnections.length > 0 && (
              <div className="remote-ssh-section">
                <div className="remote-ssh-section-title">已建立连接</div>
                {activeConnections.map((conn) => (
                  <div
                    key={conn.id}
                    className={`remote-ssh-item${browsingConn?.id === conn.id ? " active" : ""}`}
                    onClick={() => enterConnectionBrowser(conn)}
                  >
                    <span className="remote-ssh-dot online" />
                    <div className="remote-ssh-item-meta">
                      <div className="remote-ssh-item-name">
                        {conn.username}@{conn.host}
                      </div>
                      <div className="remote-ssh-item-sub">
                        端口 {conn.port} · 点击浏览目录
                      </div>
                    </div>
                    <button
                      type="button"
                      className="remote-ssh-item-action"
                      title="断开连接"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDisconnectConnection(conn.id);
                      }}
                    >
                      <Unplug size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="remote-ssh-section">
              <div className="remote-ssh-section-title">已保存服务器</div>
              {profiles.length === 0 ? (
                <div className="remote-ssh-empty">暂无已保存配置</div>
              ) : (
                profiles.map((p) => {
                  const live = activeConnections.find((c) => c.profileId === p.id);
                  return (
                    <div
                      key={p.id}
                      className={`remote-ssh-item${selectedProfileId === p.id && !browsingConn ? " active" : ""}`}
                      onClick={() => {
                        if (live) enterConnectionBrowser(live, p.defaultRemotePath || live.homeDir);
                        else selectProfile(p);
                      }}
                    >
                      <span className={`remote-ssh-dot${live ? " online" : ""}`} />
                      <div className="remote-ssh-item-meta">
                        <div className="remote-ssh-item-name">{p.name}</div>
                        <div className="remote-ssh-item-sub">
                          {p.username}@{p.host}:{p.port}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="remote-ssh-item-action"
                        title="删除配置"
                        onClick={(e) => void handleDeleteProfile(p.id, e)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            {discoveredHosts.length > 0 && (
              <div className="remote-ssh-section">
                <div className="remote-ssh-section-title">本机 ~/.ssh/config</div>
                {discoveredHosts.map((h) => (
                  <div
                    key={`${h.alias}-${h.host}-${h.port}`}
                    className="remote-ssh-item"
                    onClick={() => selectDiscovered(h)}
                  >
                    <Terminal size={13} className="remote-ssh-config-icon" />
                    <div className="remote-ssh-item-meta">
                      <div className="remote-ssh-item-name">{h.alias}</div>
                      <div className="remote-ssh-item-sub">
                        {h.username ? `${h.username}@` : ""}
                        {h.host}:{h.port}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </aside>

          {/* 右侧：连接表单 或 远端目录浏览 */}
          <main className="remote-ssh-main">
            {errorMsg && (
              <div className="remote-ssh-alert error" role="alert">
                <AlertTriangle size={15} />
                <span>{errorMsg}</span>
              </div>
            )}

            {hostKeyPrompt && (
              <div className={`remote-ssh-hostkey${hostKeyPrompt.code === "HOST_KEY_MISMATCH" ? " danger" : ""}`}>
                <div className="remote-ssh-hostkey-title">
                  <ShieldAlert size={16} />
                  <span>
                    {hostKeyPrompt.code === "HOST_KEY_MISMATCH"
                      ? "警告：服务器公钥指纹已变更！"
                      : "首次连接：请核对服务器公钥指纹"}
                  </span>
                </div>
                <p className="remote-ssh-hostkey-desc">
                  目标主机：<code>{hostKeyPrompt.host}:{hostKeyPrompt.port}</code>（{hostKeyPrompt.algorithm}）
                </p>
                <div className="remote-ssh-fingerprint">{hostKeyPrompt.fingerprintSha256}</div>
                {hostKeyPrompt.expectedFingerprintSha256 && (
                  <p className="remote-ssh-hostkey-desc">
                    历史可信指纹：<code>{hostKeyPrompt.expectedFingerprintSha256}</code>
                  </p>
                )}
                <div className="remote-ssh-hostkey-actions">
                  <button
                    type="button"
                    className="remote-ssh-btn primary"
                    disabled={connecting}
                    onClick={() => void handleConnect(hostKeyPrompt.fingerprintSha256)}
                  >
                    信任此指纹并继续连接
                  </button>
                  <button
                    type="button"
                    className="remote-ssh-btn secondary"
                    onClick={() => setHostKeyPrompt(null)}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}

            {browsingConn ? (
              <div className="remote-ssh-browser">
                <div className="remote-ssh-browser-banner">
                  <div className="remote-ssh-browser-conn">
                    <span className="remote-ssh-dot online" />
                    <strong>
                      {browsingConn.username}@{browsingConn.host}:{browsingConn.port}
                    </strong>
                    <span className="remote-ssh-badge">纯 SSH/SFTP 直连</span>
                  </div>
                  <button
                    type="button"
                    className="remote-ssh-btn secondary small"
                    onClick={() => void handleDisconnectConnection(browsingConn.id)}
                  >
                    断开
                  </button>
                </div>

                <div className="remote-ssh-path-bar">
                  <button
                    type="button"
                    className="remote-ssh-icon-btn"
                    title="返回上级目录"
                    disabled={!browseParent || browseLoading}
                    onClick={() => browseParent && void loadRemoteDir(browsingConn.id, browseParent)}
                  >
                    <ArrowUp size={15} />
                  </button>
                  <input
                    type="text"
                    value={browsePath}
                    onChange={(e) => setBrowsePath(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void loadRemoteDir(browsingConn.id, browsePath);
                    }}
                    placeholder="/home/user/project"
                  />
                  <button
                    type="button"
                    className="remote-ssh-btn secondary small"
                    disabled={browseLoading}
                    onClick={() => void loadRemoteDir(browsingConn.id, browsePath)}
                  >
                    跳转
                  </button>
                </div>

                <div className="remote-ssh-dir-list">
                  {browseLoading ? (
                    <div className="remote-ssh-empty">正在读取远端目录…</div>
                  ) : browseEntries.length === 0 ? (
                    <div className="remote-ssh-empty">当前目录无子文件夹，可直接打开此目录</div>
                  ) : (
                    browseEntries.map((entry) => (
                      <button
                        key={entry.path}
                        type="button"
                        className="remote-ssh-dir-row"
                        onClick={() => void loadRemoteDir(browsingConn.id, entry.path)}
                      >
                        <Folder size={15} />
                        <span>{entry.name}</span>
                      </button>
                    ))
                  )}
                </div>

                <div className="remote-ssh-footer">
                  <span className="remote-ssh-footer-hint">
                    选择要打开的项目根目录（不向远端写入隐藏状态文件）
                  </span>
                  <button
                    type="button"
                    className="remote-ssh-btn primary"
                    disabled={openingWorkspace || browseLoading}
                    onClick={() => void handleOpenRemoteWorkspace()}
                  >
                    <FolderOpen size={15} />
                    <span>{openingWorkspace ? "正在打开…" : "打开此远端目录"}</span>
                  </button>
                </div>
              </div>
            ) : (
              <form
                className="remote-ssh-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleConnect();
                }}
              >
                <div className="remote-ssh-grid">
                  <label className="remote-ssh-field span-2">
                    <span>名称（可选）</span>
                    <input
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="例如：生产测试机 / GPU 服务器"
                    />
                  </label>
                  <label className="remote-ssh-field">
                    <span>服务器地址 *</span>
                    <input
                      type="text"
                      value={host}
                      onChange={(e) => setHost(e.target.value)}
                      placeholder="192.168.1.100 或 example.com"
                      required
                    />
                  </label>
                  <label className="remote-ssh-field">
                    <span>端口</span>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={port}
                      onChange={(e) => setPort(e.target.value)}
                    />
                  </label>
                  <label className="remote-ssh-field">
                    <span>用户名 *</span>
                    <input
                      type="text"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="root / ubuntu"
                      required
                    />
                  </label>
                  <label className="remote-ssh-field">
                    <span>默认远端目录（可选）</span>
                    <input
                      type="text"
                      value={defaultRemotePath}
                      onChange={(e) => setDefaultRemotePath(e.target.value)}
                      placeholder="留空则默认进入远端家目录"
                    />
                  </label>
                </div>

                <div className="remote-ssh-auth-tabs" role="tablist">
                  <button
                    type="button"
                    className={authType === "password" ? "active" : ""}
                    onClick={() => setAuthType("password")}
                  >
                    <Lock size={14} />
                    <span>密码登录</span>
                  </button>
                  <button
                    type="button"
                    className={authType === "privateKey" ? "active" : ""}
                    onClick={() => {
                      setAuthType("privateKey");
                      if (!privateKeyPath && defaultKeys[0]) setPrivateKeyPath(defaultKeys[0]);
                    }}
                  >
                    <KeyRound size={14} />
                    <span>私钥文件</span>
                  </button>
                  <button
                    type="button"
                    className={authType === "agent" ? "active" : ""}
                    onClick={() => setAuthType("agent")}
                  >
                    <Link2 size={14} />
                    <span>SSH Agent</span>
                  </button>
                </div>

                {authType === "password" && (
                  <label className="remote-ssh-field">
                    <span>SSH 密码（仅内存会话使用，不落盘保存）</span>
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="请输入密码"
                      autoComplete="off"
                    />
                  </label>
                )}

                {authType === "privateKey" && (
                  <>
                    <label className="remote-ssh-field">
                      <span>本机私钥路径</span>
                      <input
                        type="text"
                        value={privateKeyPath}
                        onChange={(e) => setPrivateKeyPath(e.target.value)}
                        placeholder="~/.ssh/id_ed25519 或 C:\Users\...\id_rsa"
                      />
                    </label>
                    {defaultKeys.length > 0 && (
                      <div className="remote-ssh-key-chips">
                        {defaultKeys.map((keyPath) => (
                          <button
                            key={keyPath}
                            type="button"
                            className="remote-ssh-chip"
                            onClick={() => setPrivateKeyPath(keyPath)}
                          >
                            {keyPath}
                          </button>
                        ))}
                      </div>
                    )}
                    <label className="remote-ssh-field">
                      <span>私钥口令（如私钥未加密请留空）</span>
                      <input
                        type="password"
                        value={passphrase}
                        onChange={(e) => setPassphrase(e.target.value)}
                        placeholder="Passphrase（可选）"
                        autoComplete="off"
                      />
                    </label>
                  </>
                )}

                {authType === "agent" && (
                  <p className="remote-ssh-note">
                    将使用本机正在运行的 SSH Agent（Linux/macOS 读取 <code>SSH_AUTH_SOCK</code>，Windows 支持 Pageant）。
                  </p>
                )}

                <label className="remote-ssh-checkbox">
                  <input
                    type="checkbox"
                    checked={accelerateCore}
                    onChange={(e) => setAccelerateCore(e.target.checked)}
                  />
                  <span>启用远端 Rust 极速引擎（按需推送 Linux 静态二进制，提供真 inotify 与极速搜索；断连自动退出）</span>
                </label>

                <label className="remote-ssh-checkbox">
                  <input
                    type="checkbox"
                    checked={saveProfile}
                    onChange={(e) => setSaveProfile(e.target.checked)}
                  />
                  <span>保存此服务器地址与用户名（密码与口令不会写入磁盘）</span>
                </label>

                <div className="remote-ssh-footer">
                  <span className="remote-ssh-footer-hint">
                    零侵入直连，兼容 Windows 7 桌面端
                  </span>
                  <button
                    type="submit"
                    className="remote-ssh-btn primary"
                    disabled={connecting}
                  >
                    <Server size={15} />
                    <span>{connecting ? "正在连接…" : "连接并浏览目录"}</span>
                  </button>
                </div>
              </form>
            )}
          </main>
        </div>
      </div>
    </div>
  );
};
