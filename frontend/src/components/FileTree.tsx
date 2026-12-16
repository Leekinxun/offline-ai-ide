import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  File,
  FileCode2,
  FileJson,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
} from "lucide-react";
import "./FileTree.css";
import { FileNode, TeamClaim, TeamPresence } from "../types";
import { useI18n } from "../i18n";

export const FILE_TREE_DRAG_TYPE = "application/x-crewforge-file-path";

const ROW_HEIGHT = 28;
const OVERSCAN_ROWS = 10;

interface FileTreeProps {
  nodes: FileNode[];
  activeFilePath: string | null;
  selectedPaths: Set<string>;
  multiSelectEnabled: boolean;
  canEditWorkspace?: boolean;
  expandedDirs?: Set<string>;
  loadingDirs?: Set<string>;
  onToggleExpand?: (dirPath: string, expanded?: boolean) => void | Promise<void>;
  onLoadMore?: (dirPath: string, nextCursor: number) => void | Promise<void>;
  onFileSelect: (path: string) => void;
  onToggleSelect: (path: string, selected: boolean) => void;
  onDownload: (path: string, type: FileNode["type"]) => void;
  onContextMenu: (position: { clientX: number; clientY: number }, node: FileNode) => void;
  onRootContextMenu?: (position: { clientX: number; clientY: number }) => void;
  onDropFiles: (targetPath: string, files: FileList) => void;
  onMoveEntry: (sourcePath: string, targetDirectory: string) => void;
  claims?: TeamClaim[];
  presence?: TeamPresence[];
  filterQuery?: string;
}

type FlatRow =
  | {
      kind: "node";
      key: string;
      node: FileNode;
      depth: number;
      parentPath: string;
      expanded: boolean;
      loading: boolean;
    }
  | {
      kind: "load-more";
      key: string;
      dirPath: string;
      nextCursor: number;
      remaining: number;
      depth: number;
    };

function pickFileIcon(name: string) {
  const lower = name.toLowerCase();
  if (lower.endsWith(".json") || lower.endsWith(".jsonc")) {
    return <FileJson size={14} className="cf-tree-icon cf-tree-icon-json" aria-hidden="true" />;
  }
  if (
    lower.endsWith(".ts") ||
    lower.endsWith(".tsx") ||
    lower.endsWith(".js") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs") ||
    lower.endsWith(".rs") ||
    lower.endsWith(".py") ||
    lower.endsWith(".go") ||
    lower.endsWith(".java") ||
    lower.endsWith(".c") ||
    lower.endsWith(".cpp") ||
    lower.endsWith(".h") ||
    lower.endsWith(".css") ||
    lower.endsWith(".html") ||
    lower.endsWith(".sh")
  ) {
    return <FileCode2 size={14} className="cf-tree-icon cf-tree-icon-code" aria-hidden="true" />;
  }
  if (lower.endsWith(".md") || lower.endsWith(".txt") || lower.endsWith(".log") || lower.endsWith(".toml") || lower.endsWith(".yml") || lower.endsWith(".yaml")) {
    return <FileText size={14} className="cf-tree-icon cf-tree-icon-text" aria-hidden="true" />;
  }
  return <File size={14} className="cf-tree-icon cf-tree-icon-file" aria-hidden="true" />;
}

export const FileTree: React.FC<FileTreeProps> = ({
  nodes,
  activeFilePath,
  selectedPaths,
  multiSelectEnabled,
  canEditWorkspace = true,
  expandedDirs: controlledExpandedDirs,
  loadingDirs,
  onToggleExpand,
  onLoadMore,
  onFileSelect,
  onToggleSelect,
  onDownload,
  onContextMenu,
  onRootContextMenu,
  onDropFiles,
  onMoveEntry,
  claims,
  presence,
  filterQuery,
}) => {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [localExpanded, setLocalExpanded] = useState<Set<string>>(() => new Set());
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);
  const [focusedIndex, setFocusedIndex] = useState<number>(-1);
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null);

  const isFiltering = Boolean(filterQuery?.trim());
  const effectiveExpanded = controlledExpandedDirs ?? localExpanded;

  const claimsByPath = useMemo(() => {
    const map = new Map<string, TeamClaim>();
    if (claims) {
      for (const claim of claims) map.set(claim.path, claim);
    }
    return map;
  }, [claims]);

  const viewersByPath = useMemo(() => {
    const map = new Map<string, number>();
    if (presence) {
      for (const entry of presence) {
        if (entry.activeFilePath) {
          map.set(entry.activeFilePath, (map.get(entry.activeFilePath) || 0) + 1);
        }
      }
    }
    return map;
  }, [presence]);

  const flatRows = useMemo<FlatRow[]>(() => {
    const rows: FlatRow[] = [];
    const visit = (entries: readonly FileNode[], depth: number, parentPath: string) => {
      for (const node of entries) {
        const isDir = node.type === "directory";
        const expanded = isDir && (isFiltering || effectiveExpanded.has(node.path));
        const loading = isDir && Boolean(loadingDirs?.has(node.path));
        rows.push({
          kind: "node",
          key: node.path,
          node,
          depth,
          parentPath,
          expanded,
          loading,
        });
        if (expanded && node.children && node.children.length > 0) {
          visit(node.children, depth + 1, node.path);
          if (!isFiltering && node.truncated && typeof node.nextCursor === "number") {
            const remaining = Math.max(0, (node.totalCount ?? node.children.length) - node.children.length);
            rows.push({
              kind: "load-more",
              key: `__more__:${node.path}:${node.nextCursor}`,
              dirPath: node.path,
              nextCursor: node.nextCursor,
              remaining,
              depth: depth + 1,
            });
          }
        }
      }
    };
    visit(nodes, 0, "");
    return rows;
  }, [effectiveExpanded, isFiltering, loadingDirs, nodes]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const updateHeight = () => {
      const h = el.clientHeight;
      if (h > 0) setViewportHeight(h);
    };
    updateHeight();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(updateHeight);
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", updateHeight);
    return () => window.removeEventListener("resize", updateHeight);
  }, []);

  const handleToggleDirectory = useCallback(
    (dirPath: string, explicit?: boolean) => {
      if (isFiltering) return;
      if (onToggleExpand) {
        void onToggleExpand(dirPath, explicit);
        return;
      }
      setLocalExpanded((prev) => {
        const next = new Set(prev);
        const shouldExpand = explicit ?? !next.has(dirPath);
        if (shouldExpand) next.add(dirPath);
        else next.delete(dirPath);
        return next;
      });
    },
    [isFiltering, onToggleExpand]
  );

  const toggleSelection = useCallback(
    (node: FileNode) => {
      if (!canEditWorkspace) return;
      onToggleSelect(node.path, !selectedPaths.has(node.path));
    },
    [canEditWorkspace, onToggleSelect, selectedPaths]
  );

  const activateNode = useCallback(
    (node: FileNode, selectMode: boolean) => {
      if (selectMode) {
        toggleSelection(node);
      } else if (node.type === "file") {
        onFileSelect(node.path);
      } else {
        handleToggleDirectory(node.path);
      }
    },
    [handleToggleDirectory, onFileSelect, toggleSelection]
  );

  const scrollIndexIntoView = useCallback((index: number) => {
    const el = scrollRef.current;
    if (!el || index < 0) return;
    const rowTop = index * ROW_HEIGHT;
    const rowBottom = rowTop + ROW_HEIGHT;
    if (rowTop < el.scrollTop) {
      el.scrollTop = rowTop;
    } else if (rowBottom > el.scrollTop + el.clientHeight) {
      el.scrollTop = rowBottom - el.clientHeight;
    }
  }, []);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (flatRows.length === 0) return;
      const currentIdx = focusedIndex >= 0 && focusedIndex < flatRows.length ? focusedIndex : 0;
      const currentRow = flatRows[currentIdx];

      if (event.key === "ArrowDown") {
        event.preventDefault();
        const next = Math.min(flatRows.length - 1, currentIdx + 1);
        setFocusedIndex(next);
        scrollIndexIntoView(next);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        const prev = Math.max(0, currentIdx - 1);
        setFocusedIndex(prev);
        scrollIndexIntoView(prev);
        return;
      }
      if (currentRow.kind === "load-more") {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          void onLoadMore?.(currentRow.dirPath, currentRow.nextCursor);
        }
        return;
      }

      const node = currentRow.node;
      if (event.altKey && event.key.toLowerCase() === "d") {
        event.preventDefault();
        void onDownload(node.path, node.type);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === " ") {
        event.preventDefault();
        toggleSelection(node);
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activateNode(node, multiSelectEnabled || event.ctrlKey || event.metaKey);
        return;
      }
      if (event.key === "ArrowRight" && node.type === "directory") {
        event.preventDefault();
        if (!currentRow.expanded) {
          handleToggleDirectory(node.path, true);
        } else if (currentIdx + 1 < flatRows.length) {
          setFocusedIndex(currentIdx + 1);
          scrollIndexIntoView(currentIdx + 1);
        }
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (node.type === "directory" && currentRow.expanded && !isFiltering) {
          handleToggleDirectory(node.path, false);
        } else if (currentRow.parentPath) {
          const parentIdx = flatRows.findIndex(
            (r) => r.kind === "node" && r.node.path === currentRow.parentPath
          );
          if (parentIdx >= 0) {
            setFocusedIndex(parentIdx);
            scrollIndexIntoView(parentIdx);
          }
        }
      }
    },
    [
      activateNode,
      flatRows,
      focusedIndex,
      handleToggleDirectory,
      isFiltering,
      multiSelectEnabled,
      onDownload,
      onLoadMore,
      scrollIndexIntoView,
      toggleSelection,
    ]
  );

  const totalHeight = flatRows.length * ROW_HEIGHT;
  const startIndex = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN_ROWS);
  const endIndex = Math.min(
    flatRows.length,
    Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN_ROWS
  );
  const visibleSlice = flatRows.slice(startIndex, endIndex);

  return (
    <div
      ref={scrollRef}
      className="crewforge-file-tree-shell cf-virtual-tree"
      role="tree"
      aria-label={t("sidebar.explorer")}
      tabIndex={0}
      data-multi-select={multiSelectEnabled ? "true" : "false"}
      data-read-only={!canEditWorkspace ? "true" : "false"}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      onKeyDown={handleKeyDown}
      onContextMenu={(event) => {
        if ((event.target as HTMLElement)?.closest("[data-tree-row]")) return;
        if (onRootContextMenu) {
          event.preventDefault();
          event.stopPropagation();
          onRootContextMenu({ clientX: event.clientX, clientY: event.clientY });
        }
      }}
    >
      <div className="cf-virtual-tree-spacer" style={{ height: totalHeight }}>
        {visibleSlice.map((row, offset) => {
          const index = startIndex + offset;
          const translateY = index * ROW_HEIGHT;

          if (row.kind === "load-more") {
            return (
              <div
                key={row.key}
                className="cf-tree-row cf-tree-load-more"
                style={{
                  transform: `translateY(${translateY}px)`,
                  paddingLeft: `${12 + row.depth * 14}px`,
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  void onLoadMore?.(row.dirPath, row.nextCursor);
                }}
              >
                <span>
                  {row.remaining > 0 ? `加载更多 (${row.remaining})...` : "加载更多..."}
                </span>
              </div>
            );
          }

          const { node, depth, expanded, loading } = row;
          const isDir = node.type === "directory";
          const isActive = activeFilePath === node.path;
          const isSelected = selectedPaths.has(node.path);
          const isFocused = focusedIndex === index;
          const isDropTarget = isDir && dropTargetPath === node.path;
          const claim = claimsByPath.get(node.path);
          const viewers = viewersByPath.get(node.path) || 0;
          const downloadLabel = t(isDir ? "sidebar.downloadFolder" : "sidebar.downloadFile");
          const canExpand = isDir && (node.hasChildren !== false || (node.children?.length ?? 0) > 0);

          return (
            <div
              key={row.key}
              data-tree-row="true"
              data-item-path={node.path}
              data-item-type={isDir ? "folder" : "file"}
              role="treeitem"
              aria-expanded={isDir ? expanded : undefined}
              aria-selected={isSelected || isActive}
              aria-level={depth + 1}
              draggable={canEditWorkspace}
              className={[
                "cf-tree-row",
                isActive ? "is-active" : "",
                isSelected ? "is-selected" : "",
                isFocused ? "is-focused" : "",
                isDropTarget ? "is-drop-target" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              style={{
                transform: `translateY(${translateY}px)`,
                paddingLeft: `${8 + depth * 14}px`,
              }}
              onClick={(event) => {
                event.stopPropagation();
                setFocusedIndex(index);
                activateNode(node, multiSelectEnabled || event.ctrlKey || event.metaKey);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setFocusedIndex(index);
                onContextMenu({ clientX: event.clientX, clientY: event.clientY }, node);
              }}
              onDragStart={(event) => {
                event.stopPropagation();
                if (!canEditWorkspace) {
                  event.preventDefault();
                  return;
                }
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData(FILE_TREE_DRAG_TYPE, node.path);
                event.dataTransfer.setData("text/plain", node.path);
              }}
              onDragEnd={(event) => {
                event.stopPropagation();
                setDropTargetPath(null);
              }}
              onDragOver={(event) => {
                if (!canEditWorkspace || !isDir) return;
                const internal = event.dataTransfer.types.includes(FILE_TREE_DRAG_TYPE);
                const external = event.dataTransfer.types.includes("Files");
                if (!internal && !external) return;
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = internal ? "move" : "copy";
                if (dropTargetPath !== node.path) setDropTargetPath(node.path);
              }}
              onDragLeave={(event) => {
                if (
                  !(event.relatedTarget instanceof Node) ||
                  !event.currentTarget.contains(event.relatedTarget)
                ) {
                  if (dropTargetPath === node.path) setDropTargetPath(null);
                }
              }}
              onDrop={(event) => {
                if (!canEditWorkspace || !isDir) return;
                const sourcePath = event.dataTransfer.getData(FILE_TREE_DRAG_TYPE);
                if (!sourcePath && event.dataTransfer.files.length === 0) return;
                event.preventDefault();
                event.stopPropagation();
                setDropTargetPath(null);
                if (sourcePath) onMoveEntry(sourcePath, node.path);
                else onDropFiles(node.path, event.dataTransfer.files);
              }}
            >
              <span className="cf-tree-twistie" aria-hidden="true">
                {isDir ? (
                  loading ? (
                    <Loader2 size={12} className="cf-tree-spin" />
                  ) : canExpand ? (
                    expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />
                  ) : null
                ) : null}
              </span>
              <span className="cf-tree-kind-icon" aria-hidden="true">
                {isDir ? (
                  expanded ? (
                    <FolderOpen size={14} className="cf-tree-icon cf-tree-icon-folder" />
                  ) : (
                    <Folder size={14} className="cf-tree-icon cf-tree-icon-folder" />
                  )
                ) : (
                  pickFileIcon(node.name)
                )}
              </span>
              <span className="cf-tree-label" title={node.path}>
                {node.name}
              </span>
              <span className="cf-tree-actions">
                {(claim || viewers > 0) && (
                  <span className="cf-tree-presence" title={claim ? claim.username : `${viewers}`}>
                    {claim ? `✋ ${claim.username}` : `${viewers} 👀`}
                  </span>
                )}
                <button
                  type="button"
                  tabIndex={-1}
                  className="cf-tree-action-btn cf-tree-select-btn"
                  title={`${t("sidebar.selectForBatchDelete")} (Control/Command+Space)`}
                  disabled={!canEditWorkspace}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleSelection(node);
                  }}
                >
                  {isSelected ? "☑" : "☐"}
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  className="cf-tree-action-btn cf-tree-download-btn"
                  title={`${downloadLabel} (Alt+D)`}
                  onClick={(event) => {
                    event.stopPropagation();
                    void onDownload(node.path, node.type);
                  }}
                >
                  <Download size={12} aria-hidden="true" />
                </button>
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
};
