use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use core_fs::path_guard::FsError;
use core_fs::quick_open::QuickOpenIndex;
use core_index::IndexManager;
use core_protocol::{
    CopyEntryRequest, CoreErrorBody, CoreErrorCode, CreateEntryRequest, DeleteEntryRequest,
    FindFilesRequest, HealthResponse, IndexDefinitionRequest, IndexInvalidateRequest,
    IndexQueryRequest, IndexRebuildRequest, IndexStatusRequest, IndexUnloadRequest,
    ListDirRequest, MoveEntryRequest, QuickOpenRequest, ReadFileRequest, RenameEntryRequest,
    SearchContentRequest, StatBatchRequest, WatchEventKind, WatchNotifyRequest, WatchPollRequest,
    WatchSubscribeRequest, WatchUnsubscribeRequest, WatchWaitRequest, WriteFileRequest,
    PROTOCOL_VERSION,
};
use core_watch::WatchManager;
use std::io::{self, Read, Write};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Instant;
use tokio::net::TcpListener;
use tokio::sync::Notify;

const TOKEN_HEADER: &str = "x-crownforge-core-token";

struct AppState {
    token: String,
    started_at: Instant,
    quick_open: Arc<QuickOpenIndex>,
    watch: Arc<WatchManager>,
    index: Arc<IndexManager>,
}

struct ApiError(FsError);

impl From<FsError> for ApiError {
    fn from(value: FsError) -> Self {
        Self(value)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = StatusCode::from_u16(self.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        (status, Json(self.0.body)).into_response()
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

async fn auth_middleware(
    State(state): State<Arc<AppState>>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let provided = request
        .headers()
        .get(TOKEN_HEADER)
        .and_then(|v: &HeaderValue| v.to_str().ok())
        .unwrap_or("");
    if !state.token.is_empty() && !constant_time_eq(provided.as_bytes(), state.token.as_bytes()) {
        let body = CoreErrorBody {
            code: CoreErrorCode::PermissionDenied,
            message: "Unauthorized".to_string(),
            size: None,
            max_bytes: None,
            current: None,
        };
        return (StatusCode::UNAUTHORIZED, Json(body)).into_response();
    }
    next.run(request).await
}

async fn health(State(state): State<Arc<AppState>>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok".to_string(),
        protocol_version: PROTOCOL_VERSION,
        pid: std::process::id(),
        uptime_ms: state.started_at.elapsed().as_millis() as u64,
        watched_workspaces: state.watch.watched_count(),
        cached_quick_open_workspaces: state.quick_open.cached_workspace_count(),
    })
}

async fn handle_list_dir(Json(req): Json<ListDirRequest>) -> Result<impl IntoResponse, ApiError> {
    let res = tokio::task::spawn_blocking(move || core_fs::list_dir(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(res))
}

async fn handle_stat_batch(
    Json(req): Json<StatBatchRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let res = tokio::task::spawn_blocking(move || core_fs::stat_batch(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(res))
}

async fn handle_read_file(Json(req): Json<ReadFileRequest>) -> Result<impl IntoResponse, ApiError> {
    let res = tokio::task::spawn_blocking(move || core_fs::read_file(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(res))
}

async fn handle_write_file(
    State(state): State<Arc<AppState>>,
    Json(req): Json<WriteFileRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let ws = req.workspace_dir.clone();
    let res = tokio::task::spawn_blocking(move || core_fs::write_file(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    let kind = if res.created {
        WatchEventKind::Create
    } else {
        WatchEventKind::Modify
    };
    state.watch.record_mutation(&ws, &res.path, kind);
    if res.created {
        state.quick_open.invalidate(&ws);
    }
    Ok(Json(res))
}

async fn handle_create_entry(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateEntryRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let ws = req.workspace_dir.clone();
    let res = tokio::task::spawn_blocking(move || core_fs::create_entry(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    state
        .watch
        .record_mutation(&ws, &res.path, WatchEventKind::Create);
    state.quick_open.invalidate(&ws);
    Ok(Json(res))
}

async fn handle_delete_entry(
    State(state): State<Arc<AppState>>,
    Json(req): Json<DeleteEntryRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let ws = req.workspace_dir.clone();
    let res = tokio::task::spawn_blocking(move || core_fs::delete_entry(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    state
        .watch
        .record_mutation(&ws, &res.path, WatchEventKind::Delete);
    state.quick_open.invalidate(&ws);
    Ok(Json(res))
}

async fn handle_rename_entry(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RenameEntryRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let ws = req.workspace_dir.clone();
    let old_path = req.old_path.clone();
    let res = tokio::task::spawn_blocking(move || core_fs::rename_entry(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    state
        .watch
        .record_mutation(&ws, &old_path, WatchEventKind::Rename);
    state
        .watch
        .record_mutation(&ws, &res.path, WatchEventKind::Rename);
    state.quick_open.invalidate(&ws);
    Ok(Json(res))
}

async fn handle_move_entry(
    State(state): State<Arc<AppState>>,
    Json(req): Json<MoveEntryRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let ws = req.workspace_dir.clone();
    let source = req.source_path.clone();
    let res = tokio::task::spawn_blocking(move || core_fs::move_entry(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    state
        .watch
        .record_mutation(&ws, &source, WatchEventKind::Rename);
    state
        .watch
        .record_mutation(&ws, &res.path, WatchEventKind::Rename);
    state.quick_open.invalidate(&ws);
    Ok(Json(res))
}

async fn handle_copy_entry(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CopyEntryRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let ws = req.workspace_dir.clone();
    let res = tokio::task::spawn_blocking(move || core_fs::copy_entry(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    state
        .watch
        .record_mutation(&ws, &res.path, WatchEventKind::Create);
    state.quick_open.invalidate(&ws);
    Ok(Json(res))
}

async fn handle_quick_open(
    State(state): State<Arc<AppState>>,
    Json(req): Json<QuickOpenRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let index = Arc::clone(&state.quick_open);
    let res = tokio::task::spawn_blocking(move || index.search(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(res))
}

async fn handle_watch_subscribe(
    State(state): State<Arc<AppState>>,
    Json(req): Json<WatchSubscribeRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let watch = Arc::clone(&state.watch);
    let res = tokio::task::spawn_blocking(move || watch.subscribe(&req.workspace_dir))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(res))
}

async fn handle_watch_unsubscribe(
    State(state): State<Arc<AppState>>,
    Json(req): Json<WatchUnsubscribeRequest>,
) -> impl IntoResponse {
    let watch = Arc::clone(&state.watch);
    let quick_open = Arc::clone(&state.quick_open);
    let index = Arc::clone(&state.index);
    let ws = req.workspace_dir;
    let _ = tokio::task::spawn_blocking(move || {
        watch.unsubscribe(&ws);
        quick_open.invalidate(&ws);
        index.unload(&ws);
    })
    .await;
    Json(serde_json::json!({ "ok": true }))
}

async fn handle_watch_poll(
    State(state): State<Arc<AppState>>,
    Json(req): Json<WatchPollRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let watch = Arc::clone(&state.watch);
    let res = tokio::task::spawn_blocking(move || watch.poll(&req.workspace_dir, req.since_seq))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(res))
}

async fn handle_watch_wait(
    State(state): State<Arc<AppState>>,
    Json(req): Json<WatchWaitRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let ws = req.workspace_dir.clone();
    let since_seq = req.since_seq;
    let timeout_ms = req.timeout_ms.unwrap_or(20_000).clamp(50, 30_000);
    let settle_ms = req.settle_ms.unwrap_or(60).min(500);

    let watch_for_notifier = Arc::clone(&state.watch);
    let ws_for_notifier = ws.clone();
    let notifier =
        tokio::task::spawn_blocking(move || watch_for_notifier.get_notifier(&ws_for_notifier))
            .await
            .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;

    // Register waiter BEFORE checking current ring buffer so no wakeup is missed.
    let notified = notifier.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();

    let watch_poll1 = Arc::clone(&state.watch);
    let ws_poll1 = ws.clone();
    let first = tokio::task::spawn_blocking(move || watch_poll1.poll(&ws_poll1, since_seq))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    if first.changed {
        return Ok(Json(first));
    }

    let woken = tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), notified)
        .await
        .is_ok();
    if woken && settle_ms > 0 {
        tokio::time::sleep(std::time::Duration::from_millis(settle_ms)).await;
    }

    let watch_poll2 = Arc::clone(&state.watch);
    let final_res = tokio::task::spawn_blocking(move || watch_poll2.poll(&ws, since_seq))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(final_res))
}

async fn handle_watch_notify(
    State(state): State<Arc<AppState>>,
    Json(req): Json<WatchNotifyRequest>,
) -> impl IntoResponse {
    state
        .watch
        .record_mutation(&req.workspace_dir, &req.path, req.kind);
    Json(serde_json::json!({ "ok": true }))
}

async fn handle_search_content(
    Json(req): Json<SearchContentRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let res = tokio::task::spawn_blocking(move || core_search::search_content(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(res))
}

async fn handle_search_glob(
    Json(req): Json<FindFilesRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let res = tokio::task::spawn_blocking(move || core_search::find_files(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(res))
}

async fn handle_index_status(
    State(state): State<Arc<AppState>>,
    Json(req): Json<IndexStatusRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let index = Arc::clone(&state.index);
    let res = tokio::task::spawn_blocking(move || index.status(&req.workspace_dir))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(res))
}

async fn handle_index_rebuild(
    State(state): State<Arc<AppState>>,
    Json(req): Json<IndexRebuildRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let index = Arc::clone(&state.index);
    let res = tokio::task::spawn_blocking(move || index.rebuild(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(res))
}

async fn handle_index_invalidate(
    State(state): State<Arc<AppState>>,
    Json(req): Json<IndexInvalidateRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let index = Arc::clone(&state.index);
    let res = tokio::task::spawn_blocking(move || index.invalidate(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(res))
}

async fn handle_index_query(
    State(state): State<Arc<AppState>>,
    Json(req): Json<IndexQueryRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let index = Arc::clone(&state.index);
    let res = tokio::task::spawn_blocking(move || index.query(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(res))
}

async fn handle_index_definition(
    State(state): State<Arc<AppState>>,
    Json(req): Json<IndexDefinitionRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let index = Arc::clone(&state.index);
    let res = tokio::task::spawn_blocking(move || index.find_definition(&req))
        .await
        .map_err(|e| FsError::new(500, CoreErrorCode::IoError, e.to_string()))??;
    Ok(Json(res))
}

async fn handle_index_unload(
    State(state): State<Arc<AppState>>,
    Json(req): Json<IndexUnloadRequest>,
) -> impl IntoResponse {
    let index = Arc::clone(&state.index);
    let ws = req.workspace_dir;
    let _ = tokio::task::spawn_blocking(move || index.unload(&ws)).await;
    Json(serde_json::json!({ "ok": true }))
}

struct CliConfig {
    host: String,
    port: u16,
    token: String,
    watch_stdin: bool,
}

fn parse_cli() -> CliConfig {
    let mut host = "127.0.0.1".to_string();
    let mut port: u16 = 0;
    let mut token_env = "CROWNFORGE_CORE_TOKEN".to_string();
    let mut watch_stdin = true;

    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--version" | "-V" => {
                println!(
                    "crownforge-core {} (protocol {})",
                    env!("CARGO_PKG_VERSION"),
                    PROTOCOL_VERSION
                );
                std::process::exit(0);
            }
            "--host" if i + 1 < args.len() => {
                host = args[i + 1].clone();
                i += 2;
            }
            "--port" if i + 1 < args.len() => {
                port = args[i + 1].parse().unwrap_or(0);
                i += 2;
            }
            "--token-env" if i + 1 < args.len() => {
                token_env = args[i + 1].clone();
                i += 2;
            }
            "--no-stdin-watch" => {
                watch_stdin = false;
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }

    let token = std::env::var(&token_env).unwrap_or_default();
    CliConfig {
        host,
        port,
        token,
        watch_stdin,
    }
}

fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/v1/health", get(health))
        .route("/v1/fs/list-dir", post(handle_list_dir))
        .route("/v1/fs/stat-batch", post(handle_stat_batch))
        .route("/v1/fs/read", post(handle_read_file))
        .route("/v1/fs/write", post(handle_write_file))
        .route("/v1/fs/create", post(handle_create_entry))
        .route("/v1/fs/delete", post(handle_delete_entry))
        .route("/v1/fs/rename", post(handle_rename_entry))
        .route("/v1/fs/move", post(handle_move_entry))
        .route("/v1/fs/copy", post(handle_copy_entry))
        .route("/v1/search/files", post(handle_quick_open))
        .route("/v1/search/content", post(handle_search_content))
        .route("/v1/search/glob", post(handle_search_glob))
        .route("/v1/watch/subscribe", post(handle_watch_subscribe))
        .route("/v1/watch/unsubscribe", post(handle_watch_unsubscribe))
        .route("/v1/watch/poll", post(handle_watch_poll))
        .route("/v1/watch/wait", post(handle_watch_wait))
        .route("/v1/watch/notify", post(handle_watch_notify))
        .route("/v1/index/status", post(handle_index_status))
        .route("/v1/index/rebuild", post(handle_index_rebuild))
        .route("/v1/index/invalidate", post(handle_index_invalidate))
        .route("/v1/index/query", post(handle_index_query))
        .route("/v1/index/definition", post(handle_index_definition))
        .route("/v1/index/unload", post(handle_index_unload))
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            auth_middleware,
        ))
        .layer(axum::extract::DefaultBodyLimit::max(16 * 1024 * 1024))
        .with_state(state)
}

#[tokio::main]
async fn main() {
    let cfg = parse_cli();

    let quick_open = Arc::new(QuickOpenIndex::new());
    let qo_hook = Arc::clone(&quick_open);
    let watch = Arc::new(WatchManager::new(Some(Arc::new(move |root| {
        qo_hook.invalidate_canonical(root);
    }))));

    let index = Arc::new(IndexManager::new());

    let state = Arc::new(AppState {
        token: cfg.token,
        started_at: Instant::now(),
        quick_open,
        watch,
        index,
    });

    let addr: SocketAddr = format!("{}:{}", cfg.host, cfg.port)
        .parse()
        .unwrap_or_else(|_| SocketAddr::from(([127, 0, 0, 1], 0)));
    let listener = TcpListener::bind(addr)
        .await
        .expect("crownforge-core failed to bind loopback TCP listener");
    let local_addr = listener.local_addr().expect("failed to read local addr");

    // Emit single-line ready handshake for the parent Node control plane.
    let handshake = serde_json::json!({
        "type": "ready",
        "host": local_addr.ip().to_string(),
        "port": local_addr.port(),
        "pid": std::process::id(),
        "protocolVersion": PROTOCOL_VERSION
    });
    println!("{}", handshake);
    let _ = io::stdout().flush();

    let shutdown_notify = Arc::new(Notify::new());
    if cfg.watch_stdin {
        let notify_stdin = Arc::clone(&shutdown_notify);
        std::thread::spawn(move || {
            let mut buf = [0u8; 64];
            let mut stdin = io::stdin();
            loop {
                match stdin.read(&mut buf) {
                    Ok(0) | Err(_) => {
                        notify_stdin.notify_waiters();
                        break;
                    }
                    Ok(_) => {}
                }
            }
        });
    }

    let app = build_router(state);
    let shutdown_sig = Arc::clone(&shutdown_notify);
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = shutdown_sig.notified() => {},
                _ = tokio::signal::ctrl_c() => {},
            }
        })
        .await
        .expect("crownforge-core server error");
}
