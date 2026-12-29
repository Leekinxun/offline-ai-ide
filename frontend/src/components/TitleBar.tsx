import React from "react";
import {
  Command,
  FolderOpen,
  LogOut,
  Maximize2,
  MessageSquare,
  Minimize2,
  Minus,
  Moon,
  PanelLeft,
  Plus,
  Server,
  Settings,
  Smartphone,
  Sun,
  Unplug,
  ZoomIn,
  Globe,
} from "lucide-react";
import { useI18n } from "../i18n";
import { BrandMark } from "./BrandMark";
import type { AgentMode, RemoteWorkspaceTarget } from "../types";
import "./TitleBar.css";
import "./UserPopover.css";

export interface TitleBarProps {
  productName: string;
  workspaceDir: string;
  agentMode: AgentMode;
  workbenchTaskTitle?: string | null;
  isStreaming?: boolean;
  sidebarOffset?: number;
  platform: {
    isWeb: boolean;
    isMacOS: boolean;
    os: string;
    host: string;
  };
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  onOpenCommandPalette: (target: "commands" | "files") => void;
  sidebarVisible: boolean;
  onToggleSidebar: () => void;
  workspaceView: "files" | "chat";
  editorAssistantVisible: boolean;
  chatVisible: boolean;
  onToggleAiAssistant: () => void;
  webPreviewVisible?: boolean;
  onToggleWebPreview?: () => void;
  username: string;
  isAdmin?: boolean;
  teamRole?: string | null;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  zoomPercent: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetZoom: () => void;
  onOpenSettings: () => void;
  desktopApp?: boolean;
  remoteWorkspace?: RemoteWorkspaceTarget | null;
  onOpenRemoteSsh?: () => void;
  onReturnToLocalWorkspace?: () => void;
  onOpenMobilePairing?: () => void;
  onPickDesktopWorkspace?: () => void;
  onLogout?: () => void;
}

export const TitleBar: React.FC<TitleBarProps> = ({
  productName,
  workspaceDir,
  agentMode,
  workbenchTaskTitle,
  isStreaming,
  sidebarOffset,
  platform,
  isFullscreen,
  onToggleFullscreen,
  onOpenCommandPalette,
  sidebarVisible,
  onToggleSidebar,
  workspaceView,
  editorAssistantVisible,
  chatVisible,
  onToggleAiAssistant,
  webPreviewVisible = false,
  onToggleWebPreview,
  username,
  isAdmin,
  teamRole,
  theme,
  onToggleTheme,
  zoomPercent,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  onOpenSettings,
  desktopApp,
  remoteWorkspace,
  onOpenRemoteSsh,
  onReturnToLocalWorkspace,
  onOpenMobilePairing,
  onPickDesktopWorkspace,
  onLogout,
}) => {
  const { t } = useI18n();
  const displayWorkspaceSubtitle = remoteWorkspace ? remoteWorkspace.label : workspaceDir;

  return (
    <div className="titlebar">
      {/* 左侧：品牌与工作区完整路径（宽度随左侧侧边栏拖动联动对齐，胶囊始终位于拖动栏右侧） */}
      <div className="titlebar-left">
        <div
          className="titlebar-brand-slot"
          style={sidebarOffset && sidebarOffset > 50 ? { minWidth: `${sidebarOffset + 36}px` } : undefined}
        >
          <BrandMark
            size={26}
            title={productName}
            subtitle={displayWorkspaceSubtitle}
            className="titlebar-brand"
          />
        </div>
        {remoteWorkspace && onOpenRemoteSsh && (
          <div className="titlebar-remote-pill">
            <button
              type="button"
              className="titlebar-remote-pill-main"
              onClick={onOpenRemoteSsh}
              title={`已连接远程 SSH：${remoteWorkspace.label}`}
            >
              <span className="titlebar-remote-dot" />
              <Server size={13} />
              <span className="titlebar-remote-label">
                {remoteWorkspace.accelerated ? "SSH+Rust" : "SSH"} · {remoteWorkspace.username}@{remoteWorkspace.host}
              </span>
            </button>
            {onReturnToLocalWorkspace && (
              <button
                type="button"
                className="titlebar-remote-pill-exit"
                onClick={onReturnToLocalWorkspace}
                title="断开并返回本地工作区"
                aria-label="返回本地工作区"
              >
                <Unplug size={12} />
              </button>
            )}
          </div>
        )}
        {workbenchTaskTitle && (
          <div
            className="workbench-task-pill"
            aria-live="polite"
          >
            <span className="workbench-task-mode">
              {t(`chat.mode.${agentMode}.label`)}
            </span>
            <span className="workbench-task-title" title={workbenchTaskTitle}>
              {workbenchTaskTitle}
            </span>
            {isStreaming && (
              <span className="workbench-task-streaming">
                <i />
                {t("chat.runPreparing")}
              </span>
            )}
          </div>
        )}
      </div>

      {/* 右侧：命令面板（极简化图标，悬停快捷键） + 视口切换 + 用户菜单 */}
      <div className="titlebar-right">
        {onOpenRemoteSsh && (
          <button
            type="button"
            className={`titlebar-btn${remoteWorkspace ? " active" : ""}`}
            onClick={onOpenRemoteSsh}
            title={remoteWorkspace ? `远程 SSH：${remoteWorkspace.label}` : "连接远程 SSH 服务器"}
            aria-label="连接远程 SSH 服务器"
          >
            <Server size={16} />
          </button>
        )}
        <button
          type="button"
          className="titlebar-btn"
          onClick={() => onOpenCommandPalette("commands")}
          title={`${t("command.commandPalette")} (${platform.isMacOS ? "⌘⇧P" : "Ctrl+Shift+P"})`}
          aria-label={t("command.commandPalette")}
          data-drawer-trigger="command"
        >
          <Command size={17.5} strokeWidth={2.0} />
        </button>

        {platform.isWeb && (
          <button
            type="button"
            className={`titlebar-btn${isFullscreen ? " active" : ""}`}
            onClick={onToggleFullscreen}
            title={isFullscreen ? "退出全屏" : "全屏模式 (F11)"}
            aria-label={isFullscreen ? "退出全屏" : "全屏模式"}
          >
            {isFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
        )}
        <button
          type="button"
          className={`titlebar-btn${sidebarVisible ? " active" : ""}`}
          onClick={onToggleSidebar}
          title={t("app.toggleSidebar")}
          aria-label={t("app.toggleSidebar")}
          aria-pressed={workspaceView === "files" && sidebarVisible}
          data-drawer-trigger="sidebar"
        >
          <PanelLeft size={16} />
        </button>
        <button
          type="button"
          className={`titlebar-btn${(workspaceView === "files" ? editorAssistantVisible : chatVisible) ? " active" : ""}`}
          onClick={onToggleAiAssistant}
          title={t("app.toggleAiChat")}
          aria-label={t("app.toggleAiChat")}
          aria-pressed={workspaceView === "files" ? editorAssistantVisible : chatVisible}
          data-drawer-trigger="chat"
        >
          <MessageSquare size={16} />
        </button>
        {onToggleWebPreview && (
          <button
            type="button"
            className={`titlebar-btn${webPreviewVisible ? " active" : ""}`}
            onClick={onToggleWebPreview}
            title={t("preview.title")}
            aria-label={t("preview.title")}
            aria-pressed={webPreviewVisible}
          >
            <Globe size={16} />
          </button>
        )}
        <details className="titlebar-user-menu">
          <summary className="titlebar-btn titlebar-user-btn" title={username} aria-label={username}>
            <span className="user-avatar" aria-hidden="true">
              {username.slice(0, 1).toUpperCase()}
            </span>
          </summary>
          <div className="titlebar-user-popover user-popover-shell">
            <div className="user-popover-header">
              <div className="user-popover-avatar">
                {username.slice(0, 1).toUpperCase()}
              </div>
              <div className="user-popover-info">
                <div className="user-popover-name-row">
                  <span className="user-popover-name">{username}</span>
                  <span className="user-popover-badge">{isAdmin ? "管理员" : (teamRole || "成员")}</span>
                </div>
                <span className="user-popover-sub">本地离线编码环境</span>
              </div>
            </div>
            <div className="user-popover-divider" />
            <button type="button" onClick={onToggleTheme}>
              {theme === "light" ? <Moon size={15} /> : <Sun size={15} />}
              <span>
                {t(theme === "light" ? "app.switchToDarkTheme" : "app.switchToLightTheme")}
              </span>
              <span className="user-popover-hint">{theme === "light" ? "深色" : "浅色"}</span>
            </button>
            <div className="user-popover-zoom-row">
              <span className="user-popover-zoom-label">
                <ZoomIn size={15} />
                <span>缩放 ({zoomPercent}%)</span>
              </span>
              <div className="user-popover-zoom-actions">
                <button
                  type="button"
                  className="user-popover-zoom-btn"
                  onClick={onZoomOut}
                  title="缩小 (Ctrl -)"
                  aria-label="缩小"
                >
                  <Minus size={11} strokeWidth={2.2} />
                </button>
                {zoomPercent !== 100 && (
                  <button
                    type="button"
                    className="user-popover-zoom-btn reset"
                    onClick={onResetZoom}
                    title="重置 (Ctrl 0)"
                  >
                    重置
                  </button>
                )}
                <button
                  type="button"
                  className="user-popover-zoom-btn"
                  onClick={onZoomIn}
                  title="放大 (Ctrl +)"
                  aria-label="放大"
                >
                  <Plus size={11} strokeWidth={2.2} />
                </button>
              </div>
            </div>
            <button type="button" onClick={onOpenSettings}>
              <Settings size={15} />
              <span>{t("app.settings")}</span>
              <kbd className="user-popover-kbd">Ctrl+,</kbd>
            </button>
            {!desktopApp && onOpenMobilePairing && (
              <button type="button" onClick={onOpenMobilePairing}>
                <Smartphone size={15} />
                <span>手机控制台</span>
              </button>
            )}
            <div className="user-popover-divider" />
            {onOpenRemoteSsh && (
              <button type="button" onClick={onOpenRemoteSsh}>
                <Server size={15} />
                <span>{remoteWorkspace ? "管理远程 SSH…" : "连接远程 SSH…"}</span>
              </button>
            )}
            {desktopApp ? (
              onPickDesktopWorkspace && (
                <button type="button" onClick={() => void onPickDesktopWorkspace()}>
                  <FolderOpen size={15} />
                  <span>打开工作区…</span>
                </button>
              )
            ) : (
              onLogout && (
                <button type="button" className="user-popover-logout" onClick={onLogout}>
                  <LogOut size={15} />
                  <span>{t("app.logout")}</span>
                </button>
              )
            )}
          </div>
        </details>
      </div>
    </div>
  );
};
