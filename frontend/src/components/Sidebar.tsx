import React, { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from "react";
import "./Sidebar.css";
import "./ContextMenu.css";
import { FileNode, TeamDetails } from "../types";
import { FILE_TREE_DRAG_TYPE, FileTree } from "./FileTree";
import {
  FilePlus,
  FileUp,
  FolderPlus,
  FolderOpen,
  FolderUp,
  RefreshCw,
  Trash2,
  Pencil,
  Download,
  ChevronRight,
  Folder,
  CheckSquare,
  Search,
  X,
  Copy,
  ClipboardPaste,
} from "lucide-react";
import type {
  CopyEntryResult,
  MoveEntryResult,
  QuickOpenEntry,
  QuickOpenResponse,
  UploadEntriesError,
  UploadEntriesOptions,
  UploadProgress,
  WorkspaceSearchOptions,
  WorkspaceSearchResponse,
} from "../hooks/useFileSystem";
import { useI18n } from "../i18n";
import { ActionConfirmDialog, type ActionConfirmIntent } from "./ActionConfirmDialog";
import { useModalDialogFocus } from "./useModalDialogFocus";

interface SidebarProps {
  tree: FileNode[];
  expandedDirs?: Set<string>;
  loadingDirs?: Set<string>;
  onToggleExpandDir?: (dirPath: string, expanded?: boolean) => Promise<void>;
  onLoadMoreDir?: (dirPath: string, nextCursor: number) => Promise<void>;
  onQuickOpenFiles?: (
    query: string,
    options?: { limit?: number; includeDirectories?: boolean; signal?: AbortSignal }
  ) => Promise<QuickOpenResponse>;
  activeFilePath: string | null;
  visible: boolean;
  onFileSelect: (path: string) => void;
  onCreateEntry: (path: string, isDirectory: boolean) => Promise<void>;
  onCopyEntry: (sourcePath: string, targetDirectory: string) => Promise<CopyEntryResult>;
  onMoveEntry: (sourcePath: string, targetDirectory: string) => Promise<MoveEntryResult>;
  onDeleteEntry: (path: string) => Promise<void>;
  onDeleteEntries: (paths: string[]) => Promise<void>;
  onRenameEntry: (oldPath: string, newPath: string) => Promise<void>;
  onDownloadEntry: (path: string, type: FileNode["type"]) => Promise<void>;
  onUploadEntries: (
    files: UploadedFileInput[],
    options?: UploadEntriesOptions
  ) => Promise<{ uploaded: number; overwritten: number }>;
  onRefreshTree: () => void;
  workspaceDir: string;
  workspaceLocked?: boolean;
  desktopApp: boolean;
  folderPickerBusy: boolean;
  onPickDesktopWorkspace: () => Promise<void>;
  folderOpenRequestId: number;
  onChangeWorkspace: (path: string) => Promise<boolean>;
  onSearchInPath: (path: string) => void;
  onSearchContent: (options: WorkspaceSearchOptions) => Promise<WorkspaceSearchResponse>;
  onCancelContentSearch: () => void;
  token: string;
  activeTeam?: TeamDetails | null;
  style?: React.CSSProperties;
}

interface UploadedFileInput {
  path: string;
  file: File;
}

type SidebarConfirmAction =
  | { kind: "delete"; node: FileNode }
  | { kind: "batch-delete"; paths: string[] }
  | {
      kind: "upload-overwrite" | "upload-retry";
      files: UploadedFileInput[];
      targetPath: string;
      expectedWorkspaceDir: string;
      completedUploaded: number;
      completedBytes: number;
      totalFiles: number;
      totalBytes: number;
    };

interface UploadProgressBase {
  completedFiles: number;
  completedBytes: number;
  totalFiles: number;
  totalBytes: number;
}

type UploadProgressState = "uploading" | "processing" | "awaiting-confirmation" | "failed" | "cancelled" | "complete";

function isMutationJournalEvidenceError(error: UploadEntriesError): boolean {
  return error.code === "mutation_journal_evidence_invalid";
}

function isPathEqualOrDescendant(candidate: string, target: string): boolean {
  return candidate === target || candidate.startsWith(`${target}/`);
}

function collectTreePaths(nodes: FileNode[]): Set<string> {
  const paths = new Set<string>();

  const visit = (entries: FileNode[]) => {
    for (const node of entries) {
      paths.add(node.path);
      if (node.children) {
        visit(node.children);
      }
    }
  };

  visit(nodes);
  return paths;
}

function filterTree(
  nodes: FileNode[],
  query: string,
  contentMatchPaths: ReadonlySet<string> = new Set()
): FileNode[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return nodes;

  return nodes.flatMap((node) => {
    const children = node.children
      ? filterTree(node.children, normalizedQuery, contentMatchPaths)
      : [];
    const matches =
      node.name.toLocaleLowerCase().includes(normalizedQuery) ||
      node.path.toLocaleLowerCase().includes(normalizedQuery) ||
      (node.type === "file" && contentMatchPaths.has(node.path));
    if (!matches && children.length === 0) return [];

    return [{
      ...node,
      children: matches && node.children ? node.children : children,
    }];
  });
}

function buildTreeFromQuickOpenEntries(
  entries: readonly QuickOpenEntry[],
  contentMatchPaths: ReadonlySet<string>
): FileNode[] {
  const roots: FileNode[] = [];
  const dirMap = new Map<string, FileNode>();
  const addedPaths = new Set<string>();

  const ensureDir = (dirPath: string): FileNode => {
    const existing = dirMap.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split("/");
    const name = parts[parts.length - 1];
    const node: FileNode = { name, path: dirPath, type: "directory", children: [], loaded: true };
    dirMap.set(dirPath, node);
    addedPaths.add(dirPath);
    if (parts.length === 1) {
      roots.push(node);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join("/"));
      parent.children = parent.children || [];
      parent.children.push(node);
    }
    return node;
  };

  const insertPath = (relPath: string, type: "file" | "directory") => {
    if (!relPath || addedPaths.has(relPath)) return;
    if (type === "directory") {
      ensureDir(relPath);
      return;
    }
    addedPaths.add(relPath);
    const parts = relPath.split("/");
    const name = parts[parts.length - 1];
    const fileNode: FileNode = { name, path: relPath, type: "file" };
    if (parts.length === 1) {
      roots.push(fileNode);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join("/"));
      parent.children = parent.children || [];
      parent.children.push(fileNode);
    }
  };

  for (const entry of entries) {
    insertPath(entry.path, entry.type);
  }
  for (const matchPath of contentMatchPaths) {
    insertPath(matchPath, "file");
  }

  const sortRecursive = (nodes: FileNode[]) => {
    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });
    for (const node of nodes) {
      if (node.children?.length) sortRecursive(node.children);
    }
  };
  sortRecursive(roots);
  return roots;
}

function countTreeNodes(nodes: FileNode[]): { files: number; folders: number } {
  return nodes.reduce(
    (counts, node) => {
      if (node.type === "directory") {
        counts.folders += 1;
        if (node.children) {
          const nested = countTreeNodes(node.children);
          counts.files += nested.files;
          counts.folders += nested.folders;
        }
      } else {
        counts.files += 1;
      }
      return counts;
    },
    { files: 0, folders: 0 }
  );
}

function sumUploadBytes(files: UploadedFileInput[]): number {
  return files.reduce((total, entry) => total + entry.file.size, 0);
}

function formatUploadBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function clampUploadProgress(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (window.isSecureContext && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the browser-compatible textarea fallback.
  }

  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    const copied = document.execCommand("copy");
    textarea.remove();
    return copied;
  } catch {
    return false;
  }
}

function resolveAbsoluteWorkspacePath(workspaceDir: string, relativePath: string): string {
  const separator = workspaceDir.includes("\\") ? "\\" : "/";
  const base = workspaceDir.replace(/[\\/]+$/, "");
  const suffix = relativePath.split("/").join(separator);
  return base ? `${base}${separator}${suffix}` : `${separator}${suffix}`;
}

export const Sidebar: React.FC<SidebarProps> = ({
  tree,
  expandedDirs,
  loadingDirs,
  onToggleExpandDir,
  onLoadMoreDir,
  onQuickOpenFiles,
  activeFilePath,
  visible,
  onFileSelect,
  onCreateEntry,
  onCopyEntry,
  onMoveEntry,
  onDeleteEntry,
  onDeleteEntries,
  onRenameEntry,
  onDownloadEntry,
  onUploadEntries,
  onRefreshTree,
  workspaceDir,
  workspaceLocked = false,
  desktopApp,
  folderPickerBusy,
  onPickDesktopWorkspace,
  folderOpenRequestId,
  onChangeWorkspace,
  onSearchInPath,
  onSearchContent,
  onCancelContentSearch,
  token,
  activeTeam,
  style,
}) => {
  const { t } = useI18n();
  const canEditWorkspace = activeTeam?.role !== "viewer";
  const [dialog, setDialog] = useState<{
    type: "file" | "folder" | "rename";
    parentPath?: string;
    oldPath?: string;
    oldName?: string;
  } | null>(null);
  const [dialogValue, setDialogValue] = useState("");
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    node: FileNode | null;
  } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const [contextMenuPos, setContextMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [folderBrowser, setFolderBrowser] = useState<{
    currentPath: string;
    rootPath: string;
    parentPath: string | null;
    entries: { name: string; path: string }[];
    loading: boolean;
    switching: boolean;
    selectable: boolean;
    canNavigateUp: boolean;
    error: string | null;
  } | null>(null);
  const [folderPathInput, setFolderPathInput] = useState("");
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [multiSelectEnabled, setMultiSelectEnabled] = useState(false);
  const [treeQuery, setTreeQuery] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const [quickOpenMatches, setQuickOpenMatches] = useState<QuickOpenEntry[] | null>(null);
  const [contentMatchPaths, setContentMatchPaths] = useState<Set<string>>(() => new Set());
  const [contentSearchState, setContentSearchState] = useState<"idle" | "loading" | "error">("idle");
  const [rootDropActive, setRootDropActive] = useState(false);
  const [clipboardItem, setClipboardItem] = useState<FileNode | null>(null);
  const [notice, setNotice] = useState<{ tone: "status" | "error"; message: string } | null>(null);
  const [confirmIntent, setConfirmIntent] = useState<ActionConfirmIntent | null>(null);
  const [confirmAction, setConfirmAction] = useState<SidebarConfirmAction | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [uploadProgressState, setUploadProgressState] = useState<UploadProgressState>("uploading");
  const uploadInProgressRef = useRef(false);
  const uploadPendingRef = useRef(false);
  const dialogInputRef = useRef<HTMLInputElement>(null);
  const folderPathInputRef = useRef<HTMLInputElement>(null);
  const treeSearchInputRef = useRef<HTMLInputElement>(null);
  const fileUploadInputRef = useRef<HTMLInputElement>(null);
  const folderUploadInputRef = useRef<HTMLInputElement>(null);
  const uploadTargetPathRef = useRef("");
  const lastFolderOpenRequestId = useRef(folderOpenRequestId);
  const selectedPathSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);
  const createDialogRef = useModalDialogFocus<HTMLDivElement>({ open: Boolean(dialog), onClose: () => setDialog(null), initialFocusRef: dialogInputRef });
  const folderDialogRef = useModalDialogFocus<HTMLDivElement>({ open: Boolean(folderBrowser), onClose: () => setFolderBrowser(null), initialFocusRef: folderPathInputRef });

  const reportUploadProgress = useCallback((base: UploadProgressBase, progress: UploadProgress) => {
    setUploadProgressState(progress.phase === "complete" ? "complete" : progress.phase);
    setUploadProgress({
      uploadedBytes: Math.max(0, Math.min(base.completedBytes + progress.uploadedBytes, base.totalBytes)),
      totalBytes: base.totalBytes,
      completedFiles: Math.max(0, Math.min(base.completedFiles + progress.completedFiles, base.totalFiles)),
      totalFiles: base.totalFiles,
      phase: progress.phase,
    });
  }, []);

  const setUploadProgressBase = useCallback((
    base: UploadProgressBase,
    phase: UploadProgress["phase"] = "uploading",
    state: UploadProgressState = phase === "complete" ? "complete" : phase
  ) => {
    setUploadProgressState(state);
    setUploadProgress({
      uploadedBytes: Math.max(0, Math.min(base.completedBytes, base.totalBytes)),
      totalBytes: base.totalBytes,
      completedFiles: Math.max(0, Math.min(base.completedFiles, base.totalFiles)),
      totalFiles: base.totalFiles,
      phase,
    });
  }, []);

  useEffect(() => {
    if (dialog && dialogInputRef.current) {
      dialogInputRef.current.focus();
    }
  }, [dialog]);

  useEffect(() => {
    const availablePaths = collectTreePaths(tree);
    setSelectedPaths((prev) => prev.filter((path) => availablePaths.has(path)));
  }, [tree]);

  useEffect(() => {
    const handleClick = () => setContextMenu(null);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setContextMenu(null);
    };
    document.addEventListener("click", handleClick);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("click", handleClick);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  useLayoutEffect(() => {
    if (!contextMenu) {
      setContextMenuPos(null);
      return;
    }
    const margin = 8;
    const menuEl = contextMenuRef.current;
    const width = menuEl?.offsetWidth ?? 180;
    const height = menuEl?.offsetHeight ?? 240;
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    const maxTop = Math.max(margin, window.innerHeight - height - margin);
    setContextMenuPos({
      left: Math.min(Math.max(margin, contextMenu.x), maxLeft),
      top: Math.min(Math.max(margin, contextMenu.y), maxTop),
    });
  }, [contextMenu]);

  useEffect(() => {
    setSelectedPaths([]);
    setMultiSelectEnabled(false);
    setTreeQuery("");
    setQuickOpenMatches(null);
    setContentMatchPaths(new Set());
    setContentSearchState("idle");
    setClipboardItem(null);
  }, [workspaceDir]);

  useEffect(() => {
    const query = treeQuery.trim();
    if (!visible || !query || !onQuickOpenFiles) {
      setQuickOpenMatches(null);
      return;
    }
    const controller = new AbortController();
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const res = await onQuickOpenFiles(query, {
          limit: 150,
          includeDirectories: true,
          signal: controller.signal,
        });
        if (active) setQuickOpenMatches(res.entries);
      } catch {
        if (active && !controller.signal.aborted) setQuickOpenMatches(null);
      }
    }, 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [onQuickOpenFiles, treeQuery, visible]);

  useEffect(() => {
    const query = treeQuery.trim();
    if (!visible || !query) {
      onCancelContentSearch();
      setContentMatchPaths(new Set());
      setContentSearchState("idle");
      return;
    }

    setContentMatchPaths(new Set());
    setContentSearchState("loading");
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const response = await onSearchContent({ query });
        if (!active) return;
        setContentMatchPaths(new Set(response.results.map((result) => result.path)));
        setContentSearchState("idle");
      } catch (error) {
        if (
          !active ||
          (error instanceof DOMException && error.name === "AbortError")
        ) {
          return;
        }
        setContentMatchPaths(new Set());
        setContentSearchState("error");
      }
    }, 250);

    return () => {
      active = false;
      window.clearTimeout(timer);
      onCancelContentSearch();
    };
  }, [onCancelContentSearch, onSearchContent, treeQuery, visible]);

  useEffect(() => {
    if (folderUploadInputRef.current) {
      folderUploadInputRef.current.setAttribute("webkitdirectory", "");
      folderUploadInputRef.current.setAttribute("directory", "");
    }
  }, [visible]);

  const handleContextMenu = useCallback(
    (position: { clientX: number; clientY: number }, node: FileNode) => {
      if (selectedPathSet.size > 0 && !selectedPathSet.has(node.path)) {
        setSelectedPaths([node.path]);
      }
      setContextMenu({ x: position.clientX, y: position.clientY, node });
    },
    [selectedPathSet]
  );

  const handleRootContextMenu = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, node: null });
  }, []);

  const handleCreateFile = useCallback(
    (parentPath: string = "") => {
      if (!canEditWorkspace) return;
      setDialog({ type: "file", parentPath });
      setDialogValue("");
      setContextMenu(null);
    },
    [canEditWorkspace]
  );

  const handleCreateFolder = useCallback(
    (parentPath: string = "") => {
      if (!canEditWorkspace) return;
      setDialog({ type: "folder", parentPath });
      setDialogValue("");
      setContextMenu(null);
    },
    [canEditWorkspace]
  );

  const handleRename = useCallback((node: FileNode) => {
    if (!canEditWorkspace) return;
    setDialog({ type: "rename", oldPath: node.path, oldName: node.name });
    setDialogValue(node.name);
    setContextMenu(null);
  }, [canEditWorkspace]);

  const requestConfirmation = useCallback((action: SidebarConfirmAction, intent: Omit<ActionConfirmIntent, "id">) => {
    if (action.kind === "upload-overwrite" || action.kind === "upload-retry") {
      uploadPendingRef.current = true;
      setUploadProgressState("awaiting-confirmation");
    }
    setConfirmAction(action);
    setConfirmError(null);
    const id = action.kind === "delete" ? action.node.path : action.kind === "batch-delete" ? action.paths.join("|") : `${action.expectedWorkspaceDir}:${action.targetPath}:${action.files.map((file) => file.path).join("|")}`;
    setConfirmIntent({ ...intent, id: `${action.kind}:${id}` });
  }, []);

  const requestUploadOverwrite = useCallback((
    files: UploadedFileInput[],
    targetPath: string,
    expectedWorkspaceDir: string,
    completedUploaded: number,
    completedBytes: number,
    totalFiles: number,
    totalBytes: number,
    conflicts: string[]
  ) => {
    requestConfirmation(
      { kind: "upload-overwrite", files, targetPath, expectedWorkspaceDir, completedUploaded, completedBytes, totalFiles, totalBytes },
      { title: t("sidebar.uploadOverwriteTitle"), description: t("sidebar.confirmUploadOverwrite", {
        count: conflicts.length,
        sample: conflicts.slice(0, 3).join(", "),
        completed: completedUploaded,
        remaining: files.length,
      }), confirmLabel: t("sidebar.overwrite"), tone: "danger" }
    );
  }, [requestConfirmation, t]);

  const requestUploadRetry = useCallback((
    files: UploadedFileInput[],
    targetPath: string,
    expectedWorkspaceDir: string,
    completedUploaded: number,
    completedBytes: number,
    totalFiles: number,
    totalBytes: number,
    reason: string,
    uncertain: boolean
  ) => {
    requestConfirmation(
      { kind: "upload-retry", files, targetPath, expectedWorkspaceDir, completedUploaded, completedBytes, totalFiles, totalBytes },
      { title: t("sidebar.uploadRetryTitle"), description: t("sidebar.confirmUploadRetry", {
        reason,
        completed: completedUploaded,
        remaining: files.length,
        uncertainty: uncertain ? ` ${t("sidebar.uploadBatchUncertain")}` : "",
      }), confirmLabel: t("sidebar.retryRemaining"), tone: "primary" }
    );
  }, [requestConfirmation, t]);

  const executeConfirmedAction = useCallback(async () => {
    const action = confirmAction;
    if (!action) return;
    const isUpload = action.kind === "upload-overwrite" || action.kind === "upload-retry";
    if (isUpload && uploadInProgressRef.current) {
      setConfirmError(t("sidebar.uploadBusy"));
      return;
    }
    if (isUpload) {
      uploadInProgressRef.current = true;
      setUploadBusy(true);
      setUploadProgressBase({
        completedFiles: action.completedUploaded,
        completedBytes: action.completedBytes,
        totalFiles: action.totalFiles,
        totalBytes: action.totalBytes,
      });
    }
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      if (action.kind === "delete") {
        await onDeleteEntry(action.node.path);
        setSelectedPaths((current) => current.filter((path) => !isPathEqualOrDescendant(path, action.node.path)));
      } else if (action.kind === "batch-delete") {
        await onDeleteEntries(action.paths);
        setSelectedPaths([]);
      } else {
        const result = await onUploadEntries(action.files, {
          targetPath: action.targetPath,
          expectedWorkspaceDir: action.expectedWorkspaceDir,
          overwrite: action.kind === "upload-overwrite",
          overwriteFirstBatchOnly: action.kind === "upload-overwrite",
          onProgress: (progress) => reportUploadProgress({
            completedFiles: action.completedUploaded,
            completedBytes: action.completedBytes,
            totalFiles: action.totalFiles,
            totalBytes: action.totalBytes,
          }, progress),
        });
        setUploadProgressBase({
          completedFiles: action.totalFiles,
          completedBytes: action.totalBytes,
          totalFiles: action.totalFiles,
          totalBytes: action.totalBytes,
        }, "complete");
        setNotice({ tone: "status", message: t("sidebar.uploadComplete", {
          count: action.completedUploaded + result.uploaded,
        }) });
      }
      onRefreshTree();
      setConfirmAction(null);
      setConfirmIntent(null);
      if (isUpload) uploadPendingRef.current = false;
    } catch (error) {
      const fallback = action.kind === "delete" ? t("sidebar.operationFailed") : action.kind === "batch-delete" ? t("sidebar.batchDeleteFailed") : t("sidebar.uploadFailed");
      if (isUpload) {
        const uploadError = error as UploadEntriesError;
        const completed = action.completedUploaded + (uploadError.completedUploaded || 0);
        const remaining = uploadError.remainingFiles || action.files;
        const completedBytes = action.completedBytes + sumUploadBytes(action.files) - sumUploadBytes(remaining);
        setUploadProgressBase({
          completedFiles: completed,
          completedBytes,
          totalFiles: action.totalFiles,
          totalBytes: action.totalBytes,
        }, "uploading", "failed");
        onRefreshTree();
        setNotice(null);
        if (uploadError.code === "UPLOAD_WORKSPACE_CHANGED") {
          uploadPendingRef.current = false;
          setConfirmAction(null);
          setConfirmIntent(null);
          setNotice({ tone: "error", message: t("sidebar.uploadWorkspaceChanged", { completed }) });
        } else if (uploadError.code === "UPLOAD_CONFLICT") {
          requestUploadOverwrite(remaining, action.targetPath, action.expectedWorkspaceDir, completed, completedBytes, action.totalFiles, action.totalBytes, uploadError.conflicts || []);
        } else if (isMutationJournalEvidenceError(uploadError)) {
          uploadPendingRef.current = false;
          setConfirmAction(null);
          setConfirmIntent(null);
          setNotice({ tone: "error", message: t("sidebar.uploadPartialFailure", {
            reason: error instanceof Error ? error.message : fallback,
            completed,
            remaining: remaining.length,
          }) });
        } else if (uploadError.batchMayHaveUploaded) {
          requestUploadRetry(remaining, action.targetPath, action.expectedWorkspaceDir, completed, completedBytes, action.totalFiles, action.totalBytes,
            error instanceof Error ? error.message : fallback, true);
        } else {
          setConfirmAction({ ...action, files: remaining, completedUploaded: completed, completedBytes });
          setConfirmError(t("sidebar.uploadCannotRetry", {
            reason: error instanceof Error ? error.message : fallback,
            completed,
          }));
        }
      } else {
        setConfirmError(error instanceof Error ? error.message : fallback);
      }
    } finally {
      setConfirmBusy(false);
      if (isUpload) {
        uploadInProgressRef.current = false;
        setUploadBusy(false);
      }
    }
  }, [confirmAction, onDeleteEntries, onDeleteEntry, onRefreshTree, onUploadEntries, reportUploadProgress, requestUploadOverwrite, requestUploadRetry, setUploadProgressBase, t]);

  const handleDelete = useCallback(
    (node: FileNode) => {
      if (!canEditWorkspace) return;
      setContextMenu(null);
      requestConfirmation({ kind: "delete", node }, { title: t("common.delete"), description: t("sidebar.confirmDelete", { name: node.name }), confirmLabel: t("common.delete"), tone: "danger" });
    },
    [canEditWorkspace, requestConfirmation, t]
  );

  const handleToggleSelection = useCallback((path: string, selected: boolean) => {
    setSelectedPaths((prev) => {
      if (selected) {
        return prev.includes(path) ? prev : [...prev, path];
      }
      return prev.filter((item) => item !== path);
    });
  }, []);

  const handleToggleMultiSelect = useCallback(() => {
    setMultiSelectEnabled((prev) => {
      const next = !prev;
      if (!next) {
        setSelectedPaths([]);
      }
      return next;
    });
  }, []);

  const handleBatchDelete = useCallback(() => {
    if (!canEditWorkspace) return;
    if (selectedPaths.length === 0) return;

    setContextMenu(null);
    requestConfirmation({ kind: "batch-delete", paths: [...selectedPaths] }, { title: t("sidebar.deleteSelected"), description: t("sidebar.confirmBatchDelete", { count: selectedPaths.length, suffix: selectedPaths.length > 1 ? "s" : "" }), confirmLabel: t("common.delete"), tone: "danger" });
  }, [canEditWorkspace, requestConfirmation, selectedPaths, t]);

  const handleDownload = useCallback(
    async (path: string, type: FileNode["type"]) => {
      setContextMenu(null);
      try {
        await onDownloadEntry(path, type);
      } catch (e) {
        setNotice({ tone: "error", message: e instanceof Error ? e.message : t("sidebar.downloadFailed") });
      }
    },
    [onDownloadEntry, t]
  );

  const handleCopy = useCallback(
    (node: FileNode) => {
      if (!canEditWorkspace) return;
      setClipboardItem({ name: node.name, path: node.path, type: node.type });
      setContextMenu(null);
    },
    [canEditWorkspace]
  );

  const handleCopyPath = useCallback(
    async (node: FileNode) => {
      setContextMenu(null);
      const copied = await copyTextToClipboard(
        resolveAbsoluteWorkspacePath(workspaceDir, node.path)
      );
      if (!copied) {
        setNotice({ tone: "error", message: t("sidebar.copyPathFailed") });
      } else {
        setNotice({ tone: "status", message: t("sidebar.copyPathSuccess") });
      }
    },
    [t, workspaceDir]
  );

  const handlePaste = useCallback(
    async (targetDirectory: string) => {
      if (!canEditWorkspace || !clipboardItem) return;
      setContextMenu(null);
      try {
        await onCopyEntry(clipboardItem.path, targetDirectory);
        onRefreshTree();
      } catch (error) {
        const copyError = error as Error & { code?: string };
        if (copyError.code === "COPY_CONFLICT") {
          setNotice({ tone: "error", message: t("sidebar.copyConflict", {
              name: clipboardItem.name,
              target: targetDirectory || t("sidebar.workspaceRoot"),
            }) });
          return;
        }
        if (copyError.code === "COPY_INTO_SELF") {
          setNotice({ tone: "error", message: t("sidebar.copyIntoSelf") });
          return;
        }
        if (copyError.code === "COPY_SOURCE_NOT_FOUND") {
          setNotice({ tone: "error", message: t("sidebar.copySourceMissing") });
          return;
        }
        if (
          copyError.code === "COPY_TARGET_NOT_FOUND" ||
          copyError.code === "COPY_TARGET_NOT_DIRECTORY"
        ) {
          setNotice({ tone: "error", message: t("sidebar.copyTargetMissing") });
          return;
        }
        if (copyError.code === "COPY_UNSUPPORTED_ENTRY") {
          setNotice({ tone: "error", message: t("sidebar.copyUnsupported") });
          return;
        }
        setNotice({ tone: "error", message: copyError.message || t("sidebar.copyFailed") });
      }
    },
    [canEditWorkspace, clipboardItem, onCopyEntry, onRefreshTree, t]
  );

  const handleUploadFiles = useCallback(
    async (
      fileList: FileList | null,
      preserveRelativePath: boolean,
      targetPath = ""
    ) => {
      if (!canEditWorkspace || !fileList || fileList.length === 0) return;
      if (uploadInProgressRef.current || uploadPendingRef.current) {
        setNotice({ tone: "error", message: t("sidebar.uploadBusy") });
        return;
      }
      uploadInProgressRef.current = true;
      setUploadBusy(true);
      setNotice({ tone: "status", message: t("sidebar.uploadInProgress") });
      const expectedWorkspaceDir = workspaceDir;
      let activeUploadBase: UploadProgressBase | null = null;

      try {
        const files = Array.from(fileList).map((file) => ({
            path:
              preserveRelativePath && file.webkitRelativePath
                ? file.webkitRelativePath.replace(/\\/g, "/")
                : file.name,
            file,
          }));
        const totalFiles = files.length;
        const totalBytes = sumUploadBytes(files);
        const baseProgress = {
          completedFiles: 0,
          completedBytes: 0,
          totalFiles,
          totalBytes,
        };
        activeUploadBase = baseProgress;
        setUploadProgressBase(baseProgress);

        try {
          const result = await onUploadEntries(files, {
            targetPath,
            expectedWorkspaceDir,
            onProgress: (progress) => reportUploadProgress(baseProgress, progress),
          });
          onRefreshTree();
          setUploadProgressBase({
            completedFiles: totalFiles,
            completedBytes: totalBytes,
            totalFiles,
            totalBytes,
          }, "complete");
          setNotice({ tone: "status", message: t("sidebar.uploadComplete", { count: result.uploaded }) });
        } catch (e) {
          const uploadError = e as UploadEntriesError;
          if (uploadError.code !== "UPLOAD_CONFLICT") {
            throw e;
          }

          const remaining = uploadError.remainingFiles || files;
          const completed = uploadError.completedUploaded || 0;
          const completedBytes = totalBytes - sumUploadBytes(remaining);
          setUploadProgressBase({
            completedFiles: completed,
            completedBytes,
            totalFiles,
            totalBytes,
          }, "uploading", "awaiting-confirmation");
          onRefreshTree();
          setNotice(null);
          requestUploadOverwrite(remaining, targetPath, expectedWorkspaceDir, completed, completedBytes, totalFiles, totalBytes, uploadError.conflicts || []);
          return;
        }
      } catch (e) {
        const uploadError = e as UploadEntriesError;
        onRefreshTree();
        const remainingFiles = Array.isArray(uploadError.remainingFiles) ? uploadError.remainingFiles : null;
        const totalFiles = activeUploadBase?.totalFiles ?? fileList.length;
        const totalBytes = activeUploadBase?.totalBytes ?? Array.from(fileList).reduce((total, file) => total + file.size, 0);
        const completed = uploadError.completedUploaded || 0;
        const completedBytes = remainingFiles ? totalBytes - sumUploadBytes(remainingFiles) : activeUploadBase?.completedBytes ?? 0;
        setUploadProgressBase({
          completedFiles: completed,
          completedBytes,
          totalFiles,
          totalBytes,
        }, "uploading", "failed");
        if (uploadError.code === "UPLOAD_WORKSPACE_CHANGED") {
          setNotice({ tone: "error", message: t("sidebar.uploadWorkspaceChanged", {
            completed,
          }) });
        } else if (isMutationJournalEvidenceError(uploadError)) {
          setNotice({ tone: "error", message: t("sidebar.uploadPartialFailure", {
            reason: e instanceof Error ? e.message : t("sidebar.uploadFailed"),
            completed,
            remaining: remainingFiles ? remainingFiles.length : totalFiles - completed,
          }) });
        } else if (Array.isArray(uploadError.remainingFiles) && uploadError.batchMayHaveUploaded) {
          setNotice(null);
          requestUploadRetry(uploadError.remainingFiles, targetPath, expectedWorkspaceDir,
            completed,
            completedBytes,
            totalFiles,
            totalBytes,
            e instanceof Error ? e.message : t("sidebar.uploadFailed"), true);
        } else if (Array.isArray(uploadError.remainingFiles)) {
          setNotice({ tone: "error", message: t("sidebar.uploadPartialFailure", {
            reason: e instanceof Error ? e.message : t("sidebar.uploadFailed"),
            completed,
            remaining: uploadError.remainingFiles.length,
          }) });
        } else {
          setNotice({ tone: "error", message: e instanceof Error ? e.message : t("sidebar.uploadFailed") });
        }
      } finally {
        uploadInProgressRef.current = false;
        setUploadBusy(false);
        if (fileUploadInputRef.current) {
          fileUploadInputRef.current.value = "";
        }
        if (folderUploadInputRef.current) {
          folderUploadInputRef.current.value = "";
        }
      }
    },
    [canEditWorkspace, onRefreshTree, onUploadEntries, reportUploadProgress, requestUploadOverwrite, requestUploadRetry, setUploadProgressBase, t, workspaceDir]
  );

  const openUploadPicker = useCallback(
    (targetPath: string, preserveRelativePath: boolean) => {
      if (!canEditWorkspace) return;
      if (uploadInProgressRef.current || uploadPendingRef.current) {
        setNotice({ tone: "error", message: t("sidebar.uploadBusy") });
        return;
      }
      uploadTargetPathRef.current = targetPath;
      const input = preserveRelativePath
        ? folderUploadInputRef.current
        : fileUploadInputRef.current;
      input?.click();
      setContextMenu(null);
    },
    [canEditWorkspace, t]
  );

  const handleDroppedFiles = useCallback(
    (targetPath: string, fileList: FileList) => {
      setRootDropActive(false);
      void handleUploadFiles(fileList, false, targetPath);
    },
    [handleUploadFiles]
  );

  const handleMoveEntry = useCallback(
    async (sourcePath: string, targetDirectory: string) => {
      setRootDropActive(false);
      const separatorIndex = sourcePath.lastIndexOf("/");
      const currentDirectory = separatorIndex >= 0 ? sourcePath.slice(0, separatorIndex) : "";
      if (currentDirectory === targetDirectory) return;

      try {
        await onMoveEntry(sourcePath, targetDirectory);
        onRefreshTree();
      } catch (error) {
        const moveError = error as Error & { code?: string };
        if (moveError.code === "MOVE_CONFLICT") {
          setNotice({ tone: "error", message: t("sidebar.moveConflict") });
          return;
        }
        if (moveError.code === "MOVE_INTO_SELF") {
          setNotice({ tone: "error", message: t("sidebar.moveIntoSelf") });
          return;
        }
        if (
          moveError.code === "MOVE_SOURCE_NOT_FOUND" ||
          moveError.code === "MOVE_TARGET_NOT_FOUND" ||
          moveError.code === "MOVE_TARGET_NOT_DIRECTORY"
        ) {
          setNotice({ tone: "error", message: t("sidebar.moveTargetMissing") });
          return;
        }
        setNotice({ tone: "error", message: moveError.message || t("sidebar.moveFailed") });
      }
    },
    [onMoveEntry, onRefreshTree, t]
  );

  const handleDialogSubmit = useCallback(async () => {
    if (!canEditWorkspace) return;
    if (!dialog || !dialogValue.trim()) return;
    try {
      if (dialog.type === "rename" && dialog.oldPath) {
        const parts = dialog.oldPath.split("/");
        parts[parts.length - 1] = dialogValue.trim();
        await onRenameEntry(dialog.oldPath, parts.join("/"));
      } else {
        const parent = dialog.parentPath || "";
        const path = parent ? `${parent}/${dialogValue.trim()}` : dialogValue.trim();
        await onCreateEntry(path, dialog.type === "folder");
      }
      onRefreshTree();
    } catch (e) {
      setNotice({ tone: "error", message: e instanceof Error ? e.message : t("sidebar.operationFailed") });
    }
    setDialog(null);
  }, [canEditWorkspace, dialog, dialogValue, onCreateEntry, onRenameEntry, onRefreshTree, t]);

  // --- Folder browser ---
  const fetchDirectories = useCallback(
    async (dir: string): Promise<boolean> => {
      setFolderBrowser((prev) => ({
        currentPath: prev?.currentPath || dir,
        rootPath: prev?.rootPath || "",
        parentPath: prev?.parentPath || null,
        entries: prev?.entries || [],
        loading: true,
        switching: false,
        selectable: false,
        canNavigateUp: prev?.canNavigateUp || false,
        error: null,
      }));
      setFolderPathInput(dir);
      try {
        const query = dir ? `?path=${encodeURIComponent(dir)}` : "";
        const res = await fetch(
          `/api/auth/workspace/list${query}`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || t("sidebar.failedToListDirectories"));
        }
        setFolderBrowser({
          currentPath: data.path || dir,
          rootPath: data.rootPath || data.path || dir,
          parentPath: typeof data.parentPath === "string" ? data.parentPath : null,
          entries: data.entries,
          loading: false,
          switching: false,
          selectable: Boolean(data.selectable),
          canNavigateUp: Boolean(data.canNavigateUp),
          error: null,
        });
        setFolderPathInput(data.path || dir);
        return true;
      } catch (error) {
        setFolderBrowser((prev) =>
          prev
            ? {
                ...prev,
                loading: false,
                selectable: false,
                error: error instanceof Error
                  ? error.message
                  : t("sidebar.failedToListDirectories"),
              }
            : null
        );
        return false;
      }
    },
    [t, token]
  );

  const openFolderBrowser = useCallback(() => {
    if (workspaceLocked || folderPickerBusy) return;
    if (desktopApp) {
      void onPickDesktopWorkspace();
      return;
    }
    fetchDirectories("");
  }, [desktopApp, fetchDirectories, folderPickerBusy, onPickDesktopWorkspace, workspaceLocked]);

  useEffect(() => {
    if (folderOpenRequestId === lastFolderOpenRequestId.current) return;
    lastFolderOpenRequestId.current = folderOpenRequestId;
    openFolderBrowser();
  }, [folderOpenRequestId, openFolderBrowser]);

  const handleFolderSelect = useCallback(
    async (path: string) => {
      setFolderBrowser((current) => current
        ? { ...current, switching: true, error: null }
        : current);
      const changed = await onChangeWorkspace(path);
      if (changed) {
        setFolderBrowser(null);
        void onRefreshTree();
        return;
      }
      setFolderBrowser((current) => current
        ? {
            ...current,
            switching: false,
            error: t("sidebar.workspaceSwitchFailed"),
          }
        : current);
    },
    [onChangeWorkspace, onRefreshTree, t]
  );

  // 确认打开文件夹：自动处理用户手动输入路径未先点“前往”的情况
  const handleConfirmOpenFolder = useCallback(async () => {
    if (!folderBrowser) return;
    const trimmedInput = folderPathInput.trim();
    if (trimmedInput && trimmedInput !== folderBrowser.currentPath) {
      const ok = await fetchDirectories(trimmedInput);
      if (!ok) return;
      await handleFolderSelect(trimmedInput);
    } else {
      if (!folderBrowser.selectable || folderBrowser.error) return;
      await handleFolderSelect(folderBrowser.currentPath);
    }
  }, [fetchDirectories, folderBrowser, folderPathInput, handleFolderSelect]);

  const handleFolderNavigate = useCallback(
    (path: string) => {
      fetchDirectories(path);
    },
    [fetchDirectories]
  );

  const handleFolderUp = useCallback(() => {
    if (!folderBrowser?.canNavigateUp || !folderBrowser.parentPath) return;
    fetchDirectories(folderBrowser.parentPath);
  }, [folderBrowser, fetchDirectories]);

  const workspaceName = workspaceDir.split(/[\\/]/).filter(Boolean).pop() || workspaceDir;
  const filteredTree = useMemo(() => {
    if (!treeQuery.trim()) return tree;
    if (quickOpenMatches !== null) {
      return buildTreeFromQuickOpenEntries(quickOpenMatches, contentMatchPaths);
    }
    return filterTree(tree, treeQuery, contentMatchPaths);
  }, [contentMatchPaths, quickOpenMatches, tree, treeQuery]);
  const treeStats = useMemo(() => countTreeNodes(filteredTree), [filteredTree]);
  const uploadUnavailable = uploadBusy || confirmAction?.kind === "upload-overwrite" || confirmAction?.kind === "upload-retry";
  const uploadPercent = useMemo(() => {
    if (!uploadProgress) return 0;
    if (uploadProgress.phase === "complete") return 100;
    const rawPercent = uploadProgress.totalBytes > 0
      ? (uploadProgress.uploadedBytes / uploadProgress.totalBytes) * 100
      : uploadProgress.totalFiles > 0
        ? (uploadProgress.completedFiles / uploadProgress.totalFiles) * 100
        : 0;
    return Math.min(99, Math.floor(clampUploadProgress(rawPercent)));
  }, [uploadProgress]);
  const uploadStatusKey = uploadProgress?.phase === "complete"
    ? "sidebar.uploadProgressComplete"
    : uploadProgressState === "awaiting-confirmation"
      ? "sidebar.uploadProgressAwaitingConfirmation"
    : uploadProgressState === "failed"
      ? "sidebar.uploadProgressFailed"
    : uploadProgressState === "cancelled"
      ? "sidebar.uploadProgressCancelled"
    : uploadProgress?.phase === "processing"
      ? "sidebar.uploadProgressProcessing"
      : "sidebar.uploadProgressUploading";
  const uploadProgressClass = uploadProgress?.phase === "complete"
    ? "complete"
    : uploadProgressState;

  if (!visible) return null;

  return (
    <div className="sidebar workspace-drawer" style={style} tabIndex={-1} data-workspace-drawer="sidebar">
      {/* 隐藏上传 input 保持可用 */}
      <input
        ref={fileUploadInputRef}
        className="sidebar-hidden-file-input"
        type="file"
        multiple
        onChange={(e) =>
          void handleUploadFiles(
            e.target.files,
            false,
            uploadTargetPathRef.current
          )
        }
      />
      <input
        ref={folderUploadInputRef}
        className="sidebar-hidden-file-input"
        type="file"
        multiple
        {...({ webkitdirectory: "", directory: "" } as any)}
        onChange={(e) =>
          void handleUploadFiles(
            e.target.files,
            true,
            uploadTargetPathRef.current
          )
        }
      />

      {/* 文件操作栏 */}
      <div className="sidebar-compact-header">
        <div className="sidebar-compact-title-group">
          <span className="sidebar-compact-badge">{t("sidebar.explorer")}</span>
        </div>
        <div className="sidebar-compact-actions">
          <button
            type="button"
            className="sidebar-compact-btn"
            title={t("sidebar.newFile")}
            aria-label={t("sidebar.newFile")}
            onClick={() => handleCreateFile()}
            disabled={!canEditWorkspace}
          >
            <FilePlus size={15} />
          </button>
          <button
            type="button"
            className="sidebar-compact-btn"
            title={t("sidebar.newFolder")}
            aria-label={t("sidebar.newFolder")}
            onClick={() => handleCreateFolder()}
            disabled={!canEditWorkspace}
          >
            <FolderPlus size={15} />
          </button>
          <button
            type="button"
            className="sidebar-compact-btn"
            title={t("sidebar.uploadFiles")}
            aria-label={t("sidebar.uploadFiles")}
            onClick={() => openUploadPicker("", false)}
            disabled={!canEditWorkspace || uploadUnavailable}
          >
            <FileUp size={15} />
          </button>
          <button
            type="button"
            className="sidebar-compact-btn"
            title={t("sidebar.uploadFolder")}
            aria-label={t("sidebar.uploadFolder")}
            onClick={() => openUploadPicker("", true)}
            disabled={!canEditWorkspace || uploadUnavailable}
          >
            <FolderUp size={15} />
          </button>
          <button
            type="button"
            className="sidebar-compact-btn"
            title={t("common.refresh")}
            aria-label={t("common.refresh")}
            onClick={onRefreshTree}
          >
            <RefreshCw size={14} />
          </button>
          <button
            type="button"
            className={`sidebar-compact-btn${filterOpen || treeQuery ? " active" : ""}`}
            title={t("sidebar.filterPlaceholder")}
            aria-label={t("sidebar.filterPlaceholder")}
            onClick={() => {
              setFilterOpen((prev) => !prev);
              if (!filterOpen) {
                setTimeout(() => {
                  treeSearchInputRef.current?.focus();
                  treeSearchInputRef.current?.select();
                }, 50);
              }
            }}
          >
            <Search size={14} />
          </button>
          <button
            type="button"
            className={`sidebar-compact-btn${multiSelectEnabled ? " active" : ""}`}
            title={t("sidebar.toggleMultiSelect")}
            aria-label={t("sidebar.toggleMultiSelect")}
            onClick={handleToggleMultiSelect}
          >
            <CheckSquare size={14} />
          </button>
          {selectedPaths.length > 0 && (
            <button
              type="button"
              className="sidebar-compact-btn"
              title={t("sidebar.deleteSelectedCount", { count: selectedPaths.length })}
              aria-label={t("sidebar.deleteSelected")}
              onClick={() => void handleBatchDelete()}
              disabled={!canEditWorkspace}
              style={{ color: "var(--danger)" }}
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </div>

      <button
        type="button"
        className="sidebar-open-folder"
        data-workspace-open-folder="true"
        onClick={openFolderBrowser}
        disabled={workspaceLocked || folderPickerBusy}
        aria-label={t("sidebar.openFolder")}
        title={workspaceDir}
      >
        <span className="sidebar-open-folder-label">
          <FolderOpen size={16} aria-hidden="true" />
          <span>{t("sidebar.openFolder")}</span>
          <ChevronRight size={14} aria-hidden="true" />
        </span>
        <span className="sidebar-open-folder-current">
          <strong className="sidebar-compact-workspace-name">{workspaceName}</strong>
          <span>{workspaceDir}</span>
        </span>
      </button>

      {/* 紧凑微型过滤胶囊栏 */}
      {(filterOpen || treeQuery) && (
        <div className="sidebar-compact-filter-bar">
          <div className="sidebar-compact-search-box">
            <Search size={13} aria-hidden="true" />
            <input
              ref={treeSearchInputRef}
              className="sidebar-compact-search-input"
              type="search"
              value={treeQuery}
              onChange={(event) => setTreeQuery(event.target.value)}
              placeholder={t("sidebar.filterPlaceholder")}
              aria-label={t("sidebar.filterPlaceholder")}
            />
            {treeQuery && (
              <button
                type="button"
                className="sidebar-compact-btn"
                style={{ width: 18, height: 18 }}
                onClick={() => setTreeQuery("")}
                title={t("common.clear")}
                aria-label={t("common.clear")}
              >
                <X size={12} />
              </button>
            )}
          </div>
          <span
            className="sidebar-compact-meta-pill"
            title={`${treeStats.folders} ${t("sidebar.folders")}, ${treeStats.files} ${t("sidebar.files")}`}
          >
            {treeStats.files}
          </span>
        </div>
      )}
      {notice && (
        <div className={notice.tone === "error" ? "delivery-inline-error" : "checkpoint-notice"} role={notice.tone === "error" ? "alert" : "status"} aria-live={notice.tone === "error" ? "assertive" : "polite"}>
          <span>{notice.message}</span>
          <button type="button" className="sidebar-action-btn" onClick={() => setNotice(null)} aria-label={t("common.close")}><X size={13} /></button>
        </div>
      )}
      {uploadProgress && (
        <div className={`sidebar-upload-progress is-${uploadProgressClass}`}>
          <div className="sidebar-upload-progress-header">
            <strong>{t("sidebar.uploadProgressTitle")}</strong>
            <span>{uploadPercent}%</span>
          </div>
          <div
            className="sidebar-upload-progress-track"
            role="progressbar"
            aria-label={t("sidebar.uploadProgressLabel")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={uploadPercent}
          >
            <span style={{ width: `${uploadPercent}%` }} />
          </div>
          <div className="sidebar-upload-progress-meta">
            <span role="status" aria-live="polite">{t(uploadStatusKey)}</span>
            <span>{t("sidebar.uploadProgressCount", {
              completed: uploadProgress.completedFiles,
              total: uploadProgress.totalFiles,
            })}</span>
            <span>{t("sidebar.uploadProgressBytes", {
              uploaded: formatUploadBytes(uploadProgress.uploadedBytes),
              total: formatUploadBytes(uploadProgress.totalBytes),
            })}</span>
          </div>
        </div>
      )}
      {clipboardItem && (
        <div className="sidebar-clipboard-bar" role="status">
          <Copy size={14} aria-hidden="true" />
          <span title={clipboardItem.path}>
            {t("sidebar.clipboardItem", { name: clipboardItem.name })}
          </span>
          <button
            type="button"
            onClick={() => setClipboardItem(null)}
            title={t("sidebar.clearClipboard")}
            aria-label={t("sidebar.clearClipboard")}
          >
            <X size={13} />
          </button>
        </div>
      )}
      {selectedPaths.length > 0 && (
        <div className="sidebar-selection-bar">
          <span className="sidebar-selection-text">
            {t("sidebar.selectedCount", { count: selectedPaths.length })}
          </span>
          <div className="sidebar-selection-actions">
            <button
              className="sidebar-selection-btn danger"
              onClick={() => void handleBatchDelete()}
              disabled={!canEditWorkspace}
            >
              {t("common.delete")}
            </button>
            <button
              className="sidebar-selection-btn"
              onClick={() => setSelectedPaths([])}
            >
              {t("common.clear")}
            </button>
          </div>
        </div>
      )}
      <div
        className={`file-tree${rootDropActive ? " drop-target" : ""}`}
        onContextMenu={handleRootContextMenu}
        onDragOver={(event) => {
          if (!canEditWorkspace) return;
          const isWorkspaceEntry = event.dataTransfer.types.includes(FILE_TREE_DRAG_TYPE);
          const isExternalFile = event.dataTransfer.types.includes("Files");
          if (!isWorkspaceEntry && !isExternalFile) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = isWorkspaceEntry ? "move" : "copy";
          setRootDropActive(true);
        }}
        onDragLeave={(event) => {
          if (
            event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget)
          ) {
            return;
          }
          setRootDropActive(false);
        }}
        onDrop={(event) => {
          if (!canEditWorkspace) return;
          const sourcePath = event.dataTransfer.getData(FILE_TREE_DRAG_TYPE);
          if (!sourcePath && event.dataTransfer.files.length === 0) return;
          event.preventDefault();
          event.stopPropagation();
          setRootDropActive(false);
          if (sourcePath) {
            void handleMoveEntry(sourcePath, "");
          } else {
            handleDroppedFiles("", event.dataTransfer.files);
          }
        }}
      >
        {rootDropActive && (
          <div className="sidebar-drop-hint" aria-hidden="true">
            <FileUp size={16} /> {t("sidebar.dropFilesHere")}
          </div>
        )}
        {filteredTree.length > 0 ? (
          <FileTree
            nodes={filteredTree}
            expandedDirs={expandedDirs}
            loadingDirs={loadingDirs}
            onToggleExpand={onToggleExpandDir}
            onLoadMore={onLoadMoreDir}
            activeFilePath={activeFilePath}
            selectedPaths={selectedPathSet}
            multiSelectEnabled={multiSelectEnabled}
            canEditWorkspace={canEditWorkspace}
            claims={activeTeam?.claims}
            presence={activeTeam?.presence}
            filterQuery={treeQuery}
            onFileSelect={onFileSelect}
            onToggleSelect={handleToggleSelection}
            onDownload={handleDownload}
            onContextMenu={handleContextMenu}
            onRootContextMenu={(pos) => {
              setContextMenu({ x: pos.clientX, y: pos.clientY, node: null });
            }}
            onDropFiles={handleDroppedFiles}
            onMoveEntry={(sourcePath, targetDirectory) => {
              void handleMoveEntry(sourcePath, targetDirectory);
            }}
          />
        ) : (
          <div className="sidebar-tree-empty">
            <Search size={18} aria-hidden="true" />
            <strong>
              {treeQuery && contentSearchState === "loading"
                ? t("sidebar.searchingContents")
                : treeQuery
                  ? t("sidebar.noMatches")
                  : t("sidebar.emptyWorkspace")}
            </strong>
            <span>
              {treeQuery && contentSearchState === "loading"
                ? t("sidebar.searchingContentsHint")
                : treeQuery
                  ? t("sidebar.noMatchesHint")
                  : t("sidebar.emptyWorkspaceHint")}
            </span>
          </div>
        )}
      </div>
      {!canEditWorkspace && (
        <div className="sidebar-readonly-banner">{t("team.readOnlyHint")}</div>
      )}

      {/* Context Menu */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="context-menu"
          style={{
            left: contextMenuPos?.left ?? contextMenu.x,
            top: contextMenuPos?.top ?? contextMenu.y,
          }}
        >
          {contextMenu.node ? (
            <>
              <button
                className="context-menu-item"
                onClick={() => {
                  handleToggleSelection(
                    contextMenu.node!.path,
                    !selectedPathSet.has(contextMenu.node!.path)
                  );
                  setMultiSelectEnabled(true);
                  setContextMenu(null);
                }}
              >
                <CheckSquare size={14} />{" "}
                {selectedPathSet.has(contextMenu.node.path)
                  ? t("sidebar.unselectItem")
                  : t("sidebar.selectItem")}
              </button>
              <div className="context-menu-separator" />
              {contextMenu.node.type === "directory" && (
                <>
                  <button
                    className="context-menu-item"
                    onClick={() => {
                      onSearchInPath(contextMenu.node!.path);
                      setContextMenu(null);
                    }}
                  >
                    <Search size={14} /> {t("sidebar.findInFolder")}
                  </button>
                  <button
                    className="context-menu-item"
                    onClick={() => handleCreateFile(contextMenu.node!.path)}
                    disabled={!canEditWorkspace}
                  >
                    <FilePlus size={14} /> {t("sidebar.newFile")}
                  </button>
                  <button
                    className="context-menu-item"
                    onClick={() => handleCreateFolder(contextMenu.node!.path)}
                    disabled={!canEditWorkspace}
                  >
                    <FolderPlus size={14} /> {t("sidebar.newFolder")}
                  </button>
                  <button
                    className="context-menu-item"
                    onClick={() => openUploadPicker(contextMenu.node!.path, false)}
                    disabled={!canEditWorkspace || uploadUnavailable}
                  >
                    <FileUp size={14} /> {t("sidebar.uploadFiles")}
                  </button>
                  <button
                    className="context-menu-item"
                    onClick={() => openUploadPicker(contextMenu.node!.path, true)}
                    disabled={!canEditWorkspace || uploadUnavailable}
                  >
                    <FolderUp size={14} /> {t("sidebar.uploadFolder")}
                  </button>
                  <div className="context-menu-separator" />
                </>
              )}
              <button
                className="context-menu-item"
                onClick={() => handleCopy(contextMenu.node!)}
                disabled={!canEditWorkspace}
              >
                <Copy size={14} /> {t("sidebar.copyItem")}
              </button>
              <button
                className="context-menu-item"
                onClick={() => void handleCopyPath(contextMenu.node!)}
              >
                <Copy size={14} /> {t("sidebar.copyPath")}
              </button>
              {contextMenu.node.type === "directory" && (
                <button
                  className="context-menu-item"
                  onClick={() => void handlePaste(contextMenu.node!.path)}
                  disabled={!canEditWorkspace || !clipboardItem}
                >
                  <ClipboardPaste size={14} /> {t("sidebar.pasteItem")}
                </button>
              )}
              <div className="context-menu-separator" />
              <button
                className="context-menu-item"
                onClick={() =>
                  void handleDownload(contextMenu.node!.path, contextMenu.node!.type)
                }
              >
                <Download size={14} />{" "}
                {contextMenu.node.type === "directory"
                  ? t("sidebar.downloadFolder")
                  : t("sidebar.downloadFile")}
              </button>
              <button
                className="context-menu-item"
                onClick={() => handleRename(contextMenu.node!)}
                disabled={!canEditWorkspace}
              >
                <Pencil size={14} /> {t("common.rename")}
              </button>
              <button
                className="context-menu-item danger"
                onClick={() => handleDelete(contextMenu.node!)}
                disabled={!canEditWorkspace}
              >
                <Trash2 size={14} /> {t("common.delete")}
              </button>
            </>
          ) : (
            <>
              <button
                className="context-menu-item"
                onClick={() => {
                  onSearchInPath("");
                  setContextMenu(null);
                }}
              >
                <Search size={14} /> {t("sidebar.findInWorkspace")}
              </button>
              <div className="context-menu-separator" />
              <button
                className="context-menu-item"
                onClick={() => handleCreateFile()}
                disabled={!canEditWorkspace}
              >
                <FilePlus size={14} /> {t("sidebar.newFile")}
              </button>
              <button
                className="context-menu-item"
                onClick={() => handleCreateFolder()}
                disabled={!canEditWorkspace}
              >
                <FolderPlus size={14} /> {t("sidebar.newFolder")}
              </button>
              <button
                className="context-menu-item"
                onClick={() => openUploadPicker("", false)}
                disabled={!canEditWorkspace || uploadUnavailable}
              >
                <FileUp size={14} /> {t("sidebar.uploadFiles")}
              </button>
              <button
                className="context-menu-item"
                onClick={() => openUploadPicker("", true)}
                disabled={!canEditWorkspace || uploadUnavailable}
              >
                <FolderUp size={14} /> {t("sidebar.uploadFolder")}
              </button>
              <div className="context-menu-separator" />
              <button
                className="context-menu-item"
                onClick={() => void handlePaste("")}
                disabled={!canEditWorkspace || !clipboardItem}
              >
                <ClipboardPaste size={14} /> {t("sidebar.pasteItem")}
              </button>
              <button
                className="context-menu-item"
                onClick={() => {
                  onRefreshTree();
                  setContextMenu(null);
                }}
              >
                <RefreshCw size={14} /> {t("common.refresh")}
              </button>
            </>
          )}
        </div>
      )}

      {/* Create/Rename Dialog */}
      {dialog && (
        <div className="dialog-overlay" onClick={() => setDialog(null)}>
          <div ref={createDialogRef} className="dialog" role="dialog" aria-modal="true" aria-labelledby="sidebar-entry-dialog-title" tabIndex={-1} onClick={(e) => e.stopPropagation()}>
            <div className="dialog-title" id="sidebar-entry-dialog-title">
              {dialog.type === "file"
                ? t("sidebar.dialogNewFile")
                : dialog.type === "folder"
                ? t("sidebar.dialogNewFolder")
                : t("sidebar.dialogRename")}
            </div>
            <input
              ref={dialogInputRef}
              className="dialog-input"
              placeholder={
                dialog.type === "rename"
                  ? t("sidebar.newName")
                  : t("sidebar.enterName")
              }
              value={dialogValue}
              onChange={(e) => setDialogValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleDialogSubmit();
                if (e.key === "Escape") setDialog(null);
              }}
            />
            <div className="dialog-actions">
              <button className="dialog-btn" onClick={() => setDialog(null)}>
                {t("common.cancel")}
              </button>
              <button
                className="dialog-btn primary"
                onClick={handleDialogSubmit}
              >
                {dialog.type === "rename" ? t("common.rename") : t("common.create")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Folder Browser Dialog */}
      {folderBrowser && (
        <div className="dialog-overlay" onClick={() => setFolderBrowser(null)}>
          <div
            ref={folderDialogRef}
            className="dialog folder-browser"
            role="dialog"
            aria-modal="true"
            aria-labelledby="sidebar-folder-dialog-title"
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-title" id="sidebar-folder-dialog-title">{t("sidebar.openFolder")}</div>
            <div className="folder-browser-breadcrumb">
              <button
                className="folder-browser-up"
                onClick={handleFolderUp}
                title={t("sidebar.goUp")}
                disabled={!folderBrowser.canNavigateUp}
              >
                ..
              </button>
              <input
                ref={folderPathInputRef}
                className="folder-browser-path"
                value={folderPathInput}
                aria-label={t("sidebar.workspacePath")}
                onChange={(event) => {
                  setFolderPathInput(event.target.value);
                  if (folderBrowser.error) {
                    setFolderBrowser((prev) => (prev ? { ...prev, error: null } : null));
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && folderPathInput.trim()) {
                    void fetchDirectories(folderPathInput.trim());
                  }
                }}
              />
              <button
                type="button"
                className="folder-browser-go"
                onClick={() => void fetchDirectories(folderPathInput.trim())}
                disabled={!folderPathInput.trim() || folderBrowser.loading}
              >
                {t("sidebar.goToPath")}
              </button>
            </div>
            {folderBrowser.error && (
              <div className="folder-browser-error" role="alert">{folderBrowser.error}</div>
            )}
            <div className="folder-browser-list">
              {folderBrowser.loading ? (
                <div className="folder-browser-loading">{t("common.loading")}</div>
              ) : folderBrowser.entries.length === 0 ? (
                <div className="folder-browser-empty">{t("sidebar.noSubdirectories")}</div>
              ) : (
                folderBrowser.entries.map((entry) => (
                  <button
                    type="button"
                    key={entry.path}
                    className="folder-browser-item"
                    onClick={() => handleFolderNavigate(entry.path)}
                  >
                    <Folder size={14} />
                    <span>{entry.name}</span>
                    <ChevronRight size={12} className="folder-browser-chevron" />
                  </button>
                ))
              )}
            </div>
            <div className="dialog-actions">
              <button
                className="dialog-btn"
                onClick={() => setFolderBrowser(null)}
              >
                {t("common.cancel")}
              </button>
              <button
                className="dialog-btn primary"
                onClick={() => void handleConfirmOpenFolder()}
                disabled={
                  folderBrowser.loading ||
                  folderBrowser.switching ||
                  Boolean(folderBrowser.error) ||
                  (!folderBrowser.selectable && folderPathInput.trim() === folderBrowser.currentPath)
                }
              >
                {folderBrowser.switching ? t("sidebar.switchingWorkspace") : t("sidebar.openThisFolder")}
              </button>
            </div>
          </div>
        </div>
      )}
      <ActionConfirmDialog
        intent={confirmIntent}
        busy={confirmBusy}
        error={confirmError}
        onClose={() => {
          const cancelledUpload =
            (confirmAction?.kind === "upload-overwrite" || confirmAction?.kind === "upload-retry") &&
            uploadProgressState === "awaiting-confirmation";
          uploadPendingRef.current = false;
          setConfirmIntent(null);
          setConfirmAction(null);
          setConfirmError(null);
          if (cancelledUpload) setUploadProgressState("cancelled");
        }}
        onConfirm={() => executeConfirmedAction()}
      />
    </div>
  );
};
