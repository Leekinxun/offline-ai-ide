use core_fs::path_guard::{
    canonicalize_workspace_root, is_ignored_system_dir, is_reserved_metadata_dir, is_shallow_dir,
    normalize_relative_path, FsError,
};
use core_protocol::{
    WatchChangeEvent, WatchEventKind, WatchPollResponse, WatchSubscribeResponse,
};
use notify::event::{CreateKind, ModifyKind, RemoveKind, RenameMode};
use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::Notify;

const MAX_WATCHED_WORKSPACES: usize = 4;
const RING_CAPACITY: usize = 2_000;
const OVERFLOW_DIRTY_THRESHOLD: usize = 400;

struct EventBuffer {
    seq: u64,
    oldest_seq: u64,
    events: VecDeque<WatchChangeEvent>,
}

impl EventBuffer {
    fn new() -> Self {
        Self {
            seq: 0,
            oldest_seq: 1,
            events: VecDeque::with_capacity(256),
        }
    }

    fn push(&mut self, kind: WatchEventKind, path: String) -> u64 {
        let mtime_ms = now_ms();
        let parent_dir = parent_dir_of(&path);
        // Coalesce identical back-to-back events on the same path.
        if let Some(last) = self.events.back_mut() {
            if last.path == path && last.kind == kind && (mtime_ms - last.mtime_ms).abs() < 200.0 {
                last.mtime_ms = mtime_ms;
                return self.seq;
            }
        }
        self.seq += 1;
        let event = WatchChangeEvent {
            seq: self.seq,
            kind,
            path,
            parent_dir,
            mtime_ms,
        };
        if self.events.len() >= RING_CAPACITY {
            self.events.pop_front();
            if let Some(front) = self.events.front() {
                self.oldest_seq = front.seq;
            }
        } else if self.events.is_empty() {
            self.oldest_seq = self.seq;
        }
        self.events.push_back(event);
        self.seq
    }

    fn poll(&self, since_seq: u64) -> WatchPollResponse {
        if since_seq >= self.seq {
            return WatchPollResponse {
                changed: false,
                latest_seq: self.seq,
                overflow: false,
                dirty_dirs: Vec::new(),
                changed_files: Vec::new(),
                events: Vec::new(),
            };
        }

        let overflow = since_seq > 0 && since_seq + 1 < self.oldest_seq;
        let mut events = Vec::new();
        let mut dirty_dirs = BTreeSet::new();
        let mut changed_files = BTreeSet::new();

        for ev in &self.events {
            if ev.seq > since_seq {
                dirty_dirs.insert(ev.parent_dir.clone());
                if !ev.path.is_empty() && ev.kind != WatchEventKind::DirDirty {
                    changed_files.insert(ev.path.clone());
                }
                events.push(ev.clone());
            }
        }

        let too_many = events.len() > OVERFLOW_DIRTY_THRESHOLD;
        if too_many {
            events.truncate(OVERFLOW_DIRTY_THRESHOLD);
        }

        WatchPollResponse {
            changed: !events.is_empty() || overflow,
            latest_seq: self.seq,
            overflow: overflow || too_many,
            dirty_dirs: dirty_dirs.into_iter().collect(),
            changed_files: changed_files.into_iter().collect(),
            events,
        }
    }
}

struct WatchedWorkspace {
    _watcher: Option<RecommendedWatcher>,
    active: bool,
    buffer: Arc<Mutex<EventBuffer>>,
    notify: Arc<Notify>,
    last_used: Instant,
}

type StructureChangeHook = Arc<dyn Fn(&PathBuf) + Send + Sync>;

pub struct WatchManager {
    workspaces: Mutex<HashMap<PathBuf, WatchedWorkspace>>,
    on_structure_change: Option<StructureChangeHook>,
}

impl Default for WatchManager {
    fn default() -> Self {
        Self::new(None)
    }
}

impl WatchManager {
    pub fn new(on_structure_change: Option<StructureChangeHook>) -> Self {
        Self {
            workspaces: Mutex::new(HashMap::new()),
            on_structure_change,
        }
    }

    pub fn watched_count(&self) -> usize {
        self.workspaces.lock().map(|g| g.len()).unwrap_or(0)
    }

    pub fn subscribe(&self, workspace_dir: &str) -> Result<WatchSubscribeResponse, FsError> {
        let root = canonicalize_workspace_root(workspace_dir)?;
        let mut guard = self.workspaces.lock().unwrap();
        if let Some(existing) = guard.get_mut(&root) {
            existing.last_used = Instant::now();
            let seq = existing.buffer.lock().map(|b| b.seq).unwrap_or(0);
            return Ok(WatchSubscribeResponse {
                workspace_dir: root.to_string_lossy().into_owned(),
                seq,
                active: existing.active,
            });
        }

        // Enforce LRU workspace limit so OS watch descriptors never leak.
        while guard.len() >= MAX_WATCHED_WORKSPACES {
            let oldest = guard
                .iter()
                .min_by_key(|(_, ws)| ws.last_used)
                .map(|(k, _)| k.clone());
            if let Some(key) = oldest {
                guard.remove(&key);
            } else {
                break;
            }
        }

        let buffer = Arc::new(Mutex::new(EventBuffer::new()));
        let notify = Arc::new(Notify::new());
        let cb_buffer = Arc::clone(&buffer);
        let cb_notify = Arc::clone(&notify);
        let cb_root = root.clone();
        let cb_hook = self.on_structure_change.clone();

        let watcher_result = RecommendedWatcher::new(
            move |res: notify::Result<Event>| {
                let Ok(event) = res else {
                    return;
                };
                let Some(mapped_kind) = map_event_kind(&event.kind) else {
                    return;
                };
                let mut pushed_any = false;
                let mut structure_changed = false;
                if let Ok(mut buf) = cb_buffer.lock() {
                    for raw_path in &event.paths {
                        let Some(rel) = relative_if_watched(&cb_root, raw_path) else {
                            continue;
                        };
                        buf.push(mapped_kind, rel);
                        pushed_any = true;
                        if matches!(
                            mapped_kind,
                            WatchEventKind::Create
                                | WatchEventKind::Delete
                                | WatchEventKind::Rename
                        ) {
                            structure_changed = true;
                        }
                    }
                }
                if pushed_any {
                    cb_notify.notify_waiters();
                }
                if structure_changed {
                    if let Some(hook) = &cb_hook {
                        hook(&cb_root);
                    }
                }
            },
            Config::default(),
        );

        let (watcher_opt, active) = match watcher_result {
            Ok(mut watcher) => match watcher.watch(&root, RecursiveMode::Recursive) {
                Ok(()) => (Some(watcher), true),
                Err(_) => (None, false),
            },
            Err(_) => (None, false),
        };

        let seq = buffer.lock().map(|b| b.seq).unwrap_or(0);
        guard.insert(
            root.clone(),
            WatchedWorkspace {
                _watcher: watcher_opt,
                active,
                buffer,
                notify,
                last_used: Instant::now(),
            },
        );

        Ok(WatchSubscribeResponse {
            workspace_dir: root.to_string_lossy().into_owned(),
            seq,
            active,
        })
    }

    pub fn unsubscribe(&self, workspace_dir: &str) {
        if let Ok(root) = canonicalize_workspace_root(workspace_dir) {
            if let Ok(mut guard) = self.workspaces.lock() {
                if let Some(removed) = guard.remove(&root) {
                    removed.notify.notify_waiters();
                }
            }
        }
    }

    /// Returns the workspace's event notifier (auto-subscribing if needed) for async long-poll wait.
    pub fn get_notifier(&self, workspace_dir: &str) -> Result<Arc<Notify>, FsError> {
        let root = canonicalize_workspace_root(workspace_dir)?;
        {
            let mut guard = self.workspaces.lock().unwrap();
            if let Some(existing) = guard.get_mut(&root) {
                existing.last_used = Instant::now();
                return Ok(Arc::clone(&existing.notify));
            }
        }
        let _ = self.subscribe(workspace_dir)?;
        let guard = self.workspaces.lock().unwrap();
        Ok(guard
            .get(&root)
            .map(|ws| Arc::clone(&ws.notify))
            .unwrap_or_else(|| Arc::new(Notify::new())))
    }

    pub fn poll(&self, workspace_dir: &str, since_seq: u64) -> Result<WatchPollResponse, FsError> {
        let root = canonicalize_workspace_root(workspace_dir)?;
        let buffer = {
            let mut guard = self.workspaces.lock().unwrap();
            if let Some(existing) = guard.get_mut(&root) {
                existing.last_used = Instant::now();
                Arc::clone(&existing.buffer)
            } else {
                drop(guard);
                let _ = self.subscribe(workspace_dir)?;
                let guard = self.workspaces.lock().unwrap();
                match guard.get(&root) {
                    Some(ws) => Arc::clone(&ws.buffer),
                    None => {
                        return Ok(WatchPollResponse {
                            changed: false,
                            latest_seq: since_seq,
                            overflow: false,
                            dirty_dirs: Vec::new(),
                            changed_files: Vec::new(),
                            events: Vec::new(),
                        });
                    }
                }
            }
        };

        let buf = buffer.lock().unwrap();
        Ok(buf.poll(since_seq))
    }

    pub fn record_mutation(&self, workspace_dir: &str, path: &str, kind: WatchEventKind) {
        let Ok(root) = canonicalize_workspace_root(workspace_dir) else {
            return;
        };
        let Ok(rel) = normalize_relative_path(path, true) else {
            return;
        };
        if !rel.is_empty() && should_ignore_rel_path(&rel) {
            return;
        }
        let entry = {
            let guard = self.workspaces.lock().unwrap();
            guard
                .get(&root)
                .map(|ws| (Arc::clone(&ws.buffer), Arc::clone(&ws.notify)))
        };
        if let Some((buf_arc, notify)) = entry {
            if let Ok(mut buf) = buf_arc.lock() {
                buf.push(kind, rel);
            }
            notify.notify_waiters();
        }
        if matches!(
            kind,
            WatchEventKind::Create | WatchEventKind::Delete | WatchEventKind::Rename
        ) {
            if let Some(hook) = &self.on_structure_change {
                hook(&root);
            }
        }
    }
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn parent_dir_of(rel_path: &str) -> String {
    match rel_path.rsplit_once('/') {
        Some((parent, _)) => parent.to_string(),
        None => String::new(),
    }
}

fn map_event_kind(kind: &EventKind) -> Option<WatchEventKind> {
    match kind {
        EventKind::Create(CreateKind::File | CreateKind::Folder | CreateKind::Any | CreateKind::Other) => {
            Some(WatchEventKind::Create)
        }
        EventKind::Remove(RemoveKind::File | RemoveKind::Folder | RemoveKind::Any | RemoveKind::Other) => {
            Some(WatchEventKind::Delete)
        }
        EventKind::Modify(ModifyKind::Name(RenameMode::Any | RenameMode::Both | RenameMode::From | RenameMode::To | RenameMode::Other)) => {
            Some(WatchEventKind::Rename)
        }
        EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Any | ModifyKind::Other) => Some(WatchEventKind::Modify),
        // Ignore pure metadata/access events (e.g. atime updates) to prevent spurious UI refreshes.
        EventKind::Access(_) | EventKind::Modify(ModifyKind::Metadata(_)) | EventKind::Other => None,
        EventKind::Any => Some(WatchEventKind::DirDirty),
    }
}

fn should_ignore_rel_path(rel: &str) -> bool {
    for segment in rel.split('/') {
        if segment.is_empty() {
            continue;
        }
        if segment.starts_with('.') {
            return true;
        }
        if is_ignored_system_dir(segment)
            || is_reserved_metadata_dir(segment)
            || is_shallow_dir(segment)
        {
            return true;
        }
    }
    false
}

fn relative_if_watched(canonical_root: &Path, raw_path: &Path) -> Option<String> {
    let stripped = match raw_path.strip_prefix(canonical_root) {
        Ok(rel) => rel.to_path_buf(),
        Err(_) => {
            // On macOS, /var vs /private/var can differ on uncanonicalized event paths.
            let canonical_event = dunce::canonicalize(raw_path).ok()?;
            canonical_event.strip_prefix(canonical_root).ok()?.to_path_buf()
        }
    };
    let rel = stripped.to_string_lossy().replace('\\', "/");
    if rel.is_empty() || should_ignore_rel_path(&rel) {
        return None;
    }
    Some(rel)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::Duration;

    fn temp_workspace(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "cf-core-watch-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn poll_reports_recorded_and_os_changes_while_ignoring_node_modules() {
        let ws = temp_workspace("basic");
        fs::create_dir_all(ws.join("node_modules/pkg")).unwrap();
        let ws_str = ws.to_string_lossy().into_owned();

        let mgr = WatchManager::new(None);
        let sub = mgr.subscribe(&ws_str).unwrap();
        assert_eq!(sub.seq, 0);

        mgr.record_mutation(&ws_str, "node_modules/pkg/a.js", WatchEventKind::Create);
        let ignored = mgr.poll(&ws_str, 0).unwrap();
        assert!(!ignored.changed);

        mgr.record_mutation(&ws_str, "src/app.ts", WatchEventKind::Modify);
        let polled = mgr.poll(&ws_str, 0).unwrap();
        assert!(polled.changed);
        assert_eq!(polled.dirty_dirs, vec!["src"]);
        assert_eq!(polled.changed_files, vec!["src/app.ts"]);

        let next = mgr.poll(&ws_str, polled.latest_seq).unwrap();
        assert!(!next.changed);

        // Also test live OS file event delivery.
        fs::write(ws.join("live.txt"), "hello").unwrap();
        let mut saw_live = false;
        for _ in 0..30 {
            std::thread::sleep(Duration::from_millis(50));
            let res = mgr.poll(&ws_str, polled.latest_seq).unwrap();
            if res.changed_files.iter().any(|p| p == "live.txt") {
                saw_live = true;
                break;
            }
        }
        assert!(saw_live, "expected OS watcher to deliver live.txt creation");

        mgr.unsubscribe(&ws_str);
        assert_eq!(mgr.watched_count(), 0);
        let _ = fs::remove_dir_all(&ws);
    }
}
