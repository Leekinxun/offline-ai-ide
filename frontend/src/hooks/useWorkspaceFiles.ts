import React, { useState, useCallback, useRef, useEffect } from "react";
import { FileNode, OpenFile, FileSelectionRange, getLanguage } from "../types";
import { FilePreviewMode } from "../plugins/types";
import { useFileSystem, type DirListingResponse } from "./useFileSystem";
import { normalizeWorkspaceRelativePath, retainOpenFilesAfterTreeRefresh } from "../editor/fileUpdatePolicy";
import {
  pruneNestedPaths,
  remapMovedPath,
} from "../utils/workspacePaths";

export interface EditorNavigationTarget extends FileSelectionRange {
  path: string;
  requestId: number;
}

export interface EditorHighlightTarget extends FileSelectionRange {
  path: string;
  requestId: number;
}

export interface UseWorkspaceFilesOptions {
  workspaceDir: string;
  openFiles: OpenFile[];
  fs: ReturnType<typeof useFileSystem>;
  showToast: (msg: string) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
  setOpenFiles: React.Dispatch<React.SetStateAction<OpenFile[]>>;
  setActiveFilePath: React.Dispatch<React.SetStateAction<string | null>>;
  setDiffViewerPath: React.Dispatch<React.SetStateAction<string | null>>;
  setPreviewModes: React.Dispatch<React.SetStateAction<Record<string, FilePreviewMode>>>;
  setEditorNavigationTarget: React.Dispatch<React.SetStateAction<EditorNavigationTarget | null>>;
  setEditorHighlightTarget: React.Dispatch<React.SetStateAction<EditorHighlightTarget | null>>;
  removeDeletedEntriesFromState: (deletedPaths: string[]) => void;
}

export interface UseWorkspaceFilesReturn {
  fileTree: FileNode[];
  setFileTree: React.Dispatch<React.SetStateAction<FileNode[]>>;
  expandedDirs: Set<string>;
  loadingDirs: Set<string>;
  treeRefreshNonce: number;
  setTreeRefreshNonce: React.Dispatch<React.SetStateAction<number>>;
  lastWorkspaceMtimeRef: React.MutableRefObject<number>;
  lastWatchSeqRef: React.MutableRefObject<number | null>;
  loadTree: () => Promise<void>;
  loadDirectoryChildren: (
    dirPath: string,
    options?: { cursor?: number; append?: boolean; force?: boolean }
  ) => Promise<void>;
  toggleDirectoryExpanded: (dirPath: string, expanded?: boolean) => Promise<void>;
  refreshDirtyDirectories: (dirtyDirs: string[], overflow?: boolean) => Promise<void>;
  syncOpenFilesExistence: (candidatePaths?: string[]) => Promise<void>;
  beginPreserveOpenPath: (path: string) => () => void;
  handleCreateEntry: (path: string, isDirectory: boolean) => Promise<void>;
  handleCopyEntry: (sourcePath: string, targetDirectory: string) => Promise<{ sourcePath: string; path: string; type: FileNode["type"] }>;
  handleDeleteEntry: (path: string) => Promise<void>;
  handleDeleteEntries: (paths: string[]) => Promise<void>;
  updateMovedPathsInEditor: (oldPath: string, newPath: string) => void;
  handleRenameEntry: (oldPath: string, newPath: string) => Promise<void>;
  handleMoveEntry: (sourcePath: string, targetDirectory: string) => Promise<{ sourcePath: string; path: string; type: FileNode["type"] }>;
  handleDownloadEntry: (path: string, type: FileNode["type"]) => Promise<void>;
  handleUploadEntries: (
    files: { path: string; file: File }[],
    options?: { overwrite?: boolean; targetPath?: string }
  ) => Promise<{ uploaded: number; overwritten: number }>;
}

function listingToNodes(
  listing: DirListingResponse,
  previousSiblings?: FileNode[]
): FileNode[] {
  const prevByPath = new Map<string, FileNode>();
  if (previousSiblings) {
    for (const node of previousSiblings) {
      prevByPath.set(node.path, node);
    }
  }
  return listing.entries.map((entry) => {
    const existing = prevByPath.get(entry.path);
    if (entry.type === "directory") {
      return {
        name: entry.name,
        path: entry.path,
        type: "directory" as const,
        hasChildren: entry.hasChildren ?? true,
        mtimeMs: entry.mtimeMs,
        loaded: existing?.loaded ?? false,
        children: existing?.children,
        truncated: existing?.truncated,
        nextCursor: existing?.nextCursor,
        totalCount: existing?.totalCount,
      };
    }
    return {
      name: entry.name,
      path: entry.path,
      type: "file" as const,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
    };
  });
}

function spliceDirectoryChildren(
  nodes: FileNode[],
  targetDir: string,
  listing: DirListingResponse,
  append: boolean
): FileNode[] {
  if (!targetDir) {
    if (append) {
      const existing = new Set(nodes.map((n) => n.path));
      const added = listingToNodes(listing).filter((n) => !existing.has(n.path));
      return [...nodes, ...added];
    }
    return listingToNodes(listing, nodes);
  }
  let changed = false;
  const next = nodes.map((node) => {
    if (node.path === targetDir && node.type === "directory") {
      changed = true;
      const mergedChildren = append
        ? [
            ...(node.children || []),
            ...listingToNodes(listing).filter(
              (entry) => !(node.children || []).some((c) => c.path === entry.path)
            ),
          ]
        : listingToNodes(listing, node.children);
      return {
        ...node,
        loaded: true,
        hasChildren: mergedChildren.length > 0,
        children: mergedChildren,
        truncated: listing.truncated,
        nextCursor: listing.nextCursor,
        totalCount: listing.totalCount,
      };
    }
    if (
      node.type === "directory" &&
      node.children &&
      targetDir.startsWith(`${node.path}/`)
    ) {
      const updatedChildren = spliceDirectoryChildren(
        node.children,
        targetDir,
        listing,
        append
      );
      if (updatedChildren !== node.children) {
        changed = true;
        return { ...node, children: updatedChildren };
      }
    }
    return node;
  });
  return changed ? next : nodes;
}

function findDirectoryNode(nodes: FileNode[], targetDir: string): FileNode | null {
  for (const node of nodes) {
    if (node.path === targetDir) return node;
    if (node.type === "directory" && node.children && targetDir.startsWith(`${node.path}/`)) {
      const found = findDirectoryNode(node.children, targetDir);
      if (found) return found;
    }
  }
  return null;
}

/**
 * 工作区文件树与文件系统增删改查、移动拖拽 Hook（VS Code 风格单层懒加载 + 增量目录刷新）
 */
export function useWorkspaceFiles(options: UseWorkspaceFilesOptions): UseWorkspaceFilesReturn {
  const {
    workspaceDir,
    openFiles,
    fs,
    showToast,
    t,
    setOpenFiles,
    setActiveFilePath,
    setDiffViewerPath,
    setPreviewModes,
    setEditorNavigationTarget,
    setEditorHighlightTarget,
    removeDeletedEntriesFromState,
  } = options;

  const [fileTree, setFileTree] = useState<FileNode[]>([]);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [treeRefreshNonce, setTreeRefreshNonce] = useState(0);
  const lastWorkspaceMtimeRef = useRef(0);
  const lastWatchSeqRef = useRef<number | null>(null);
  const openFilesRef = useRef(openFiles);
  openFilesRef.current = openFiles;
  const fileTreeRef = useRef(fileTree);
  fileTreeRef.current = fileTree;
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const treeScopeRef = useRef({ workspaceDir, request: 0, pendingPaths: new Map<string, number>() });
  if (treeScopeRef.current.workspaceDir !== workspaceDir) {
    treeScopeRef.current = { workspaceDir, request: 0, pendingPaths: new Map() };
    lastWatchSeqRef.current = null;
  }

  useEffect(() => {
    setExpandedDirs(new Set());
    setLoadingDirs(new Set());
    lastWatchSeqRef.current = null;
  }, [workspaceDir]);

  const beginPreserveOpenPath = useCallback((rawPath: string) => {
    const scope = treeScopeRef.current;
    const path = normalizeWorkspaceRelativePath(rawPath, workspaceDir);
    if (!path || scope.workspaceDir !== workspaceDir) return () => {};
    scope.pendingPaths.set(path, (scope.pendingPaths.get(path) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (scope.pendingPaths.get(path) || 1) - 1;
      if (remaining) scope.pendingPaths.set(path, remaining); else scope.pendingPaths.delete(path);
    };
  }, [workspaceDir]);

  const syncOpenFilesExistence = useCallback(async (candidatePaths?: string[]) => {
    const scope = treeScopeRef.current;
    if (scope.workspaceDir !== workspaceDir) return;
    const currentOpen = openFilesRef.current;
    if (currentOpen.length === 0) return;

    const normalizedOpen = currentOpen.map((file) =>
      normalizeWorkspaceRelativePath(file.path, workspaceDir)
    );
    const toCheck = candidatePaths && candidatePaths.length > 0
      ? normalizedOpen.filter((p) => candidatePaths.includes(p))
      : normalizedOpen;
    if (toCheck.length === 0) return;

    try {
      const stats = await fs.statBatch(toCheck);
      if (scope !== treeScopeRef.current) return;
      const checkedMap = new Map(stats.map((s) => [normalizeWorkspaceRelativePath(s.path, workspaceDir), s.exists]));
      const visiblePaths = new Set<string>();
      for (const p of normalizedOpen) {
        // Any file not in `toCheck` (untouched) or confirmed existing stays open.
        if (!checkedMap.has(p) || checkedMap.get(p) === true) {
          visiblePaths.add(p);
        }
      }
      const pendingPaths = new Set(scope.pendingPaths.keys());
      const availablePaths = new Set(visiblePaths);
      for (const file of retainOpenFilesAfterTreeRefresh(openFilesRef.current, visiblePaths, workspaceDir, pendingPaths)) {
        availablePaths.add(normalizeWorkspaceRelativePath(file.path, workspaceDir));
      }
      const retainPath = (path: string | null) =>
        path && availablePaths.has(normalizeWorkspaceRelativePath(path, workspaceDir)) ? path : null;
      setOpenFiles((previous) =>
        scope === treeScopeRef.current
          ? retainOpenFilesAfterTreeRefresh(previous, visiblePaths, workspaceDir, pendingPaths)
          : previous
      );
      setActiveFilePath((path) => (scope === treeScopeRef.current ? retainPath(path) : path));
      setDiffViewerPath((path) => (scope === treeScopeRef.current ? retainPath(path) : path));
      setPreviewModes((previousModes) => {
        if (scope !== treeScopeRef.current) return previousModes;
        return Object.fromEntries(
          Object.entries(previousModes).filter(([path]) =>
            availablePaths.has(normalizeWorkspaceRelativePath(path, workspaceDir))
          )
        );
      });
    } catch {
      // Best-effort stat batch; never close tabs on transient errors.
    }
  }, [fs, setActiveFilePath, setDiffViewerPath, setOpenFiles, setPreviewModes, workspaceDir]);

  const loadDirectoryChildren = useCallback(
    async (
      dirPath: string,
      opts?: { cursor?: number; append?: boolean; force?: boolean }
    ) => {
      const scope = treeScopeRef.current;
      if (scope.workspaceDir !== workspaceDir) return;
      const normalized = dirPath ? normalizeWorkspaceRelativePath(dirPath, workspaceDir) : "";

      if (!opts?.force && !opts?.append && normalized) {
        const existing = findDirectoryNode(fileTreeRef.current, normalized);
        if (existing?.loaded) return;
      }

      setLoadingDirs((prev) => {
        if (prev.has(normalized)) return prev;
        const next = new Set(prev);
        next.add(normalized);
        return next;
      });
      try {
        const listing = await fs.fetchDirChildren(normalized, {
          cursor: opts?.cursor,
        });
        if (scope !== treeScopeRef.current) return;
        setFileTree((prev) =>
          spliceDirectoryChildren(prev, normalized, listing, Boolean(opts?.append))
        );
        lastWorkspaceMtimeRef.current = Date.now();
        setTreeRefreshNonce((prev) => prev + 1);
      } catch {
        // Silently ignore missing/deleted subdirectory during lazy load.
      } finally {
        setLoadingDirs((prev) => {
          if (!prev.has(normalized)) return prev;
          const next = new Set(prev);
          next.delete(normalized);
          return next;
        });
      }
    },
    [fs, workspaceDir]
  );

  const toggleDirectoryExpanded = useCallback(
    async (dirPath: string, explicitExpanded?: boolean) => {
      const normalized = normalizeWorkspaceRelativePath(dirPath, workspaceDir);
      if (!normalized) return;
      const currentlyExpanded = expandedDirsRef.current.has(normalized);
      const nextExpanded = explicitExpanded ?? !currentlyExpanded;
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        if (nextExpanded) next.add(normalized);
        else next.delete(normalized);
        return next;
      });
      if (nextExpanded) {
        await loadDirectoryChildren(normalized);
      }
    },
    [loadDirectoryChildren, workspaceDir]
  );

  const loadTree = useCallback(async () => {
    const scope = treeScopeRef.current;
    if (scope.workspaceDir !== workspaceDir) return;
    const request = ++scope.request;
    const isCurrent = () => scope === treeScopeRef.current && request === scope.request;
    try {
      // Single-level root listing first (never walks the full workspace).
      const rootListing = await fs.fetchDirChildren("");
      if (!isCurrent()) return;
      setFileTree((previous) =>
        isCurrent() ? spliceDirectoryChildren(previous, "", rootListing, false) : previous
      );

      // Refresh only currently-expanded directories (sorted shallowest-first).
      const expanded = Array.from(expandedDirsRef.current)
        .sort((a, b) => a.split("/").length - b.split("/").length);
      for (const dir of expanded) {
        if (!isCurrent()) return;
        try {
          const listing = await fs.fetchDirChildren(dir);
          if (!isCurrent()) return;
          setFileTree((previous) =>
            isCurrent() ? spliceDirectoryChildren(previous, dir, listing, false) : previous
          );
        } catch {
          // Directory was deleted or moved; prune it from expanded set.
          setExpandedDirs((prev) => {
            if (!prev.has(dir)) return prev;
            const next = new Set(prev);
            next.delete(dir);
            return next;
          });
        }
      }

      if (!isCurrent()) return;
      lastWorkspaceMtimeRef.current = Date.now();
      setTreeRefreshNonce((prev) => prev + 1);
      void syncOpenFilesExistence();
    } catch {
      if (isCurrent()) showToast(t("app.failedToLoadFileTree"));
    }
  }, [fs, showToast, syncOpenFilesExistence, t, workspaceDir]);

  const refreshDirtyDirectories = useCallback(
    async (dirtyDirs: string[], overflow?: boolean) => {
      if (overflow) {
        await loadTree();
        return;
      }
      const scope = treeScopeRef.current;
      if (scope.workspaceDir !== workspaceDir) return;
      const expanded = expandedDirsRef.current;
      const targets = Array.from(
        new Set(
          dirtyDirs
            .map((dir) => normalizeWorkspaceRelativePath(dir, workspaceDir))
            .filter((dir) => dir === "" || expanded.has(dir))
        )
      ).sort((a, b) => a.split("/").length - b.split("/").length);

      for (const dir of targets) {
        if (scope !== treeScopeRef.current) return;
        await loadDirectoryChildren(dir, { force: true });
      }
    },
    [loadDirectoryChildren, loadTree, workspaceDir]
  );

  const handleCreateEntry = useCallback(
    async (path: string, isDirectory: boolean) => {
      await fs.createEntry(path, isDirectory);
    },
    [fs]
  );

  const handleCopyEntry = useCallback(
    async (sourcePath: string, targetDirectory: string) => {
      const result = await fs.copyEntry(sourcePath, targetDirectory);
      showToast(t("app.copiedEntry", { path: result.path }));
      return result;
    },
    [fs, showToast, t]
  );

  const handleDeleteEntry = useCallback(
    async (path: string) => {
      const deletedPaths: string[] = [];
      try {
        await fs.deleteEntry(path);
        deletedPaths.push(path);
      } finally {
        if (deletedPaths.length > 0) {
          removeDeletedEntriesFromState(deletedPaths);
        }
      }
    },
    [fs, removeDeletedEntriesFromState]
  );

  const handleDeleteEntries = useCallback(
    async (paths: string[]) => {
      const targets = pruneNestedPaths(paths);
      const deletedPaths: string[] = [];

      try {
        for (const path of targets) {
          await fs.deleteEntry(path);
          deletedPaths.push(path);
        }
      } finally {
        if (deletedPaths.length > 0) {
          removeDeletedEntriesFromState(deletedPaths);
        }
      }
    },
    [fs, removeDeletedEntriesFromState]
  );

  const updateMovedPathsInEditor = useCallback((oldPath: string, newPath: string) => {
    setPreviewModes((current) => {
      let changed = false;
      const next: typeof current = {};
      for (const [previewPath, mode] of Object.entries(current)) {
        const remappedPath = remapMovedPath(previewPath, oldPath, newPath);
        next[remappedPath] = mode;
        changed ||= remappedPath !== previewPath;
      }
      return changed ? next : current;
    });

    setOpenFiles((prev) =>
      prev.map((file) => {
        const path = remapMovedPath(file.path, oldPath, newPath);
        return path !== file.path
          ? {
              ...file,
              path,
              name: path.split("/").pop() || path,
              language: getLanguage(path.split("/").pop() || ""),
            }
          : file;
      })
    );

    setActiveFilePath((current) =>
      current ? remapMovedPath(current, oldPath, newPath) : current
    );

    setEditorNavigationTarget((current) =>
      current
        ? { ...current, path: remapMovedPath(current.path, oldPath, newPath) }
        : current
    );

    setEditorHighlightTarget((current) =>
      current
        ? { ...current, path: remapMovedPath(current.path, oldPath, newPath) }
        : current
    );
  }, [setActiveFilePath, setEditorHighlightTarget, setEditorNavigationTarget, setOpenFiles, setPreviewModes]);

  const handleRenameEntry = useCallback(
    async (oldPath: string, newPath: string) => {
      await fs.renameEntry(oldPath, newPath);
      updateMovedPathsInEditor(oldPath, newPath);
    },
    [fs, updateMovedPathsInEditor]
  );

  const handleMoveEntry = useCallback(
    async (sourcePath: string, targetDirectory: string) => {
      const result = await fs.moveEntry(sourcePath, targetDirectory);
      if (result.sourcePath !== result.path) {
        updateMovedPathsInEditor(result.sourcePath, result.path);
        showToast(t("app.movedEntry", { path: result.path }));
      }
      return result;
    },
    [fs, showToast, t, updateMovedPathsInEditor]
  );

  const handleDownloadEntry = useCallback(
    async (path: string, type: FileNode["type"]) => {
      const filename = await fs.downloadEntry(path, type);
      showToast(t("app.downloaded", { filename }));
    },
    [fs, showToast, t]
  );

  const handleUploadEntries = useCallback(
    async (
      files: { path: string; file: File }[],
      options?: { overwrite?: boolean; targetPath?: string }
    ) => {
      const result = await fs.uploadEntries(files, options);
      showToast(t("app.uploaded", { count: result.uploaded }));
      return result;
    },
    [fs, showToast, t]
  );

  return {
    fileTree,
    setFileTree,
    expandedDirs,
    loadingDirs,
    treeRefreshNonce,
    setTreeRefreshNonce,
    lastWorkspaceMtimeRef,
    lastWatchSeqRef,
    loadTree,
    loadDirectoryChildren,
    toggleDirectoryExpanded,
    refreshDirtyDirectories,
    syncOpenFilesExistence,
    beginPreserveOpenPath,
    handleCreateEntry,
    handleCopyEntry,
    handleDeleteEntry,
    handleDeleteEntries,
    updateMovedPathsInEditor,
    handleRenameEntry,
    handleMoveEntry,
    handleDownloadEntry,
    handleUploadEntries,
  };
}
