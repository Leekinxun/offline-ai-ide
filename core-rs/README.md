# CrownForge Rust Core (`crownforge-core`)

`crownforge-core` is the local Rust sidecar daemon that owns workspace file I/O, native directory watching, content/file search, Quick Open indexing, and the SQLite WAL repository index. Running these workloads outside the Node.js V8 heap eliminates OOM crashes (`0x80000003`) during heavy model writes and directory switches while keeping Windows 7 SP1 x64 support intact.

## Workspace Crates

- `core-protocol`: Shared JSON DTOs for HTTP loopback requests/responses.
- `core-fs`: Safe workspace path guard (blocks symlinks and Windows NTFS junctions/reparse points), lazy paginated `list_dir`, `stat_batch`, guarded `read_file` (10 MB ceiling + NUL binary detection), atomic optimistic-locked `write_file`, and LRU `QuickOpenIndex`.
- `core-watch`: Native `notify` watcher (`FSEvents` / `ReadDirectoryChangesW` / `inotify`) with 200ms coalescing ring buffer and async `Notify` wakeup (`POST /v1/watch/wait`) backing `/ws/files` push.
- `core-search`: Native regex/literal workspace search (UTF-16 column offsets, 1:1 `contextPolicy` filtering) and glob file finder — no external `rg` child process required.
- `core-index`: Bundled SQLite 3 WAL repository index (`.history/repository-index/v1/index.sqlite`, `PRAGMA mmap_size = 0` for Win7) with symbol/import/reference extractors, git-aware ignore policy, optimistic cross-process rebuilds, and 1-hop graph retrieval.
- `core-daemon`: Axum loopback (`127.0.0.1:0`) HTTP server authenticated by per-process 256-bit `X-CrownForge-Core-Token`, with stdin EOF self-shutdown so no orphan daemon processes survive parent exit.

## Building

### Local Host (macOS / Linux / Windows 10+)

```bash
# Builds release binary and stages it into backend/vendor/core/crownforge-core(.exe)
npm run build:core
# Or directly:
node core-rs/scripts/build-core.mjs host
```

Run Rust unit tests:

```bash
cd core-rs && cargo test --workspace
```

### Runtime Environment Controls

- `CROWNFORGE_RUST_CORE=0`: Disable sidecar and fall back to Node.js implementations.
- `CROWNFORGE_CORE_BIN=/path/to/crownforge-core(.exe)`: Override binary discovery path.
- `CROWNFORGE_LEGACY_WINDOWS=1`: Automatically set on Windows 7/8/8.1 (`6.0–6.3`); caps open SQLite workspace indexes to `1` and max indexed files to `20,000`.

### Docker (Linux)

`Dockerfile` includes a `rust-core-builder` stage (`rust:1-slim-bookworm`) that compiles `crownforge-core` with `--locked` and copies it to `/app/vendor/core/crownforge-core` in the runtime image.

### Windows 7 SP1 x64 (`win7-x64`)

Rust 1.78+ dropped Windows 7 as a Tier-1 target for standard `x86_64-pc-windows-msvc` (for example, `std` may import `bcryptprimitives.dll!ProcessPrng` or `GetSystemTimePreciseAsFileTime`, which do not exist on Windows 7). Build `win7-x64` on a Windows host using **either** approach:

1. **MSVC + YY-Thunks (recommended for stable Rust)**:
   - Obtain `YY_Thunks_for_Win7.obj` (x64) from [YY-Thunks](https://github.com/Chuyu-Team/YY-Thunks) (and optionally `VC-LTL`).
   - Run:
     ```powershell
     $env:CROWNFORGE_WIN7_THUNKS_DIR = "C:\path\to\YY-Thunks\objs\x64"
     node core-rs/scripts/build-core.mjs win7-x64
     ```
2. **Rust Nightly Win7 target (`x86_64-win7-windows-msvc`)**:
   ```powershell
   rustup toolchain install nightly
   rustup component add rust-src --toolchain nightly
   $env:CROWNFORGE_WIN7_RUST_TARGET = "x86_64-win7-windows-msvc"
   node core-rs/scripts/build-core.mjs win7-x64
   ```

Both `build-core.mjs win7-x64` and `desktop/scripts/package.mjs win7-x64` automatically run `core-rs/scripts/check-win7-imports.mjs` to parse the PE32+ header and import table, failing the build if `MajorSubsystemVersion.MinorSubsystemVersion > 6.1` or if Win8/10-only DLLs/symbols (e.g. `bcryptprimitives.dll`, `ProcessPrng`, `GetSystemTimePreciseAsFileTime`, `api-ms-win-*`) are imported.

> **Verification note**: Passing the PE import check is a static precondition. Before releasing a `win7-x64` installer, validate `crownforge-core.exe --version` and end-to-end desktop startup, file tree navigation, model file writes, and SQLite indexing on a real Windows 7 SP1 x64 host.
