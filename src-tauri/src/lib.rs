use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use sanity_core::process;
use std::sync::{Mutex, MutexGuard, PoisonError};

mod constants;
mod history;
mod scanjob;
mod video;

use sanity_core::find;
use sanity_watch::{self as watch, is_under, reconcile, DirIndex, WatchSlot};
use sanity_core::scan::{self, ScannedFile};
use sanity_core::wire::{encode, FileData, FLAG_BINARY};
use serde::Serialize;
use tauri::ipc::Response;
use tauri::{Emitter, Manager, State};

use constants::{
    FNV1A_OFFSET, FNV1A_PRIME, PANEL_WIDTH_PERCENTILE, THUMB_CACHE_KEEP, THUMB_CACHE_MAX, WAKE_CHECK_PERIOD,
};

pub(crate) trait Locked<T> {
    fn locked(&self) -> MutexGuard<'_, T>;
}

impl<T> Locked<T> for Mutex<T> {
    fn locked(&self) -> MutexGuard<'_, T> {
        self.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct FileInfo {
    pub path: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub ignored: bool,
    pub lang: u32,
    #[serde(rename = "lineCount")]
    pub line_count: u32,
    #[serde(rename = "maxCols")]
    pub max_cols: u32,
    #[serde(rename = "clipCols")]
    pub clip_cols: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<MediaInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(rename = "sampleCols", skip_serializing_if = "Option::is_none")]
    pub sample_cols: Option<Vec<u16>>,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Image,
    Document,
}

#[derive(Serialize, Clone, Copy, Debug)]
pub struct MediaInfo {
    pub kind: MediaKind,
    pub w: u32,
    pub h: u32,
    pub pages: u32,
}

impl From<sanity_core::media::Media> for MediaInfo {
    fn from(m: sanity_core::media::Media) -> Self {
        use sanity_core::media::Media;
        match m {
            Media::Image { w, h } => MediaInfo { kind: MediaKind::Image, w, h, pages: 0 },
            Media::Document { pages, w, h } => MediaInfo { kind: MediaKind::Document, w, h, pages },
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct GroupInfo {
    pub id: String,
    pub files: u32,
    pub lines: u32,
    pub lang: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct ScanResult {
    pub root: String,
    pub files: Vec<FileInfo>,
    pub groups: Vec<GroupInfo>,
    pub binary: u32,
    #[serde(rename = "ignoredTotal")]
    pub ignored_total: u32,
    #[serde(rename = "ignoredShown")]
    pub ignored_shown: u32,
    #[serde(rename = "elapsedMs")]
    pub elapsed_ms: u32,
}

#[derive(Default)]
pub struct Repo {
    root: PathBuf,
    held: HashMap<String, Held>,
    dirs: DirIndex,
    placeholders: Vec<FileInfo>,
    ignored_total: u32,
    ignored_shown: u32,
    binary: u32,
    skipped: HashSet<String>,
}

struct Held {
    row: FileInfo,
    payload: Vec<u8>,
    stamp: (u128, u64),
}

impl Held {
    fn read(rel: &str, data: &FileData, info: &ScannedFile) -> Held {
        Held { row: file_info(rel, data, info), payload: encode(data), stamp: (info.mtime, info.byte_len) }
    }

    fn same_content(&self, now: &Held) -> bool {
        now.row.media.is_none() && self.payload == now.payload
    }
}

impl Repo {
    fn hold(&mut self, rel: String, held: Held) {
        self.skipped.remove(&rel);
        self.dirs.add(&rel);
        if let Some(replaced) = self.held.insert(rel, held) {
            self.dirs.remove(&replaced.row.path);
        }
    }

    fn forget(&mut self, rel: &str) {
        if self.held.remove(rel).is_some() {
            self.dirs.remove(rel);
        }
    }

    fn rows(&self) -> Vec<FileInfo> {
        let mut rows: Vec<FileInfo> =
            self.held.values().map(|h| h.row.clone()).chain(self.placeholders.iter().cloned()).collect();
        rows.sort_by(|a, b| a.path.cmp(&b.path));
        rows
    }
}

#[derive(Default)]
pub struct AppState {
    repo: Mutex<Repo>,
    watch: WatchSlot,
    // A raw body carries no arguments, so the path comes first, https://v2.tauri.app/reference/javascript/api/namespacecore/
    save_to: Mutex<Option<PathBuf>>,
    history: history::BlobCache,
    video: video::VideoSlot,
    scan: scanjob::ScanJob,
}

impl AppState {
    fn take_staged(&self) -> Option<PathBuf> {
        self.save_to.locked().take()
    }
}

// Mirrors `widthPercentile` in web/src/lib/canvas/data/synth.ts, so that a synthetic repo lays out as a real one.
fn width_percentile(line_cols: &[u16], p: f64) -> u32 {
    let mut v: Vec<u16> = line_cols.iter().copied().filter(|&c| c > 0).collect();
    if v.is_empty() {
        return 1;
    }
    v.sort_unstable();
    let idx = (((v.len() - 1) as f64) * p).floor() as usize;
    v[idx].max(1) as u32
}

fn extension_of(path: &str) -> String {
    sanity_core::lang::extension_of(path)
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_else(|| "(none)".to_string())
}

fn lang_by_extension(rel: &str) -> u32 {
    sanity_core::lang::lang_id_for_extension(rel.rsplit('.').next().filter(|e| !e.contains('/')).unwrap_or(""))
}

fn has_panel(data: &FileData, info: &ScannedFile) -> bool {
    data.flags & FLAG_BINARY == 0 || info.media.is_some()
}

fn groups_from<'a>(files: impl IntoIterator<Item = &'a FileInfo>) -> Vec<GroupInfo> {
    let mut groups: Vec<GroupInfo> = Vec::new();
    for f in files {
        let ext = extension_of(&f.path);
        match groups.iter_mut().find(|g| g.id == ext) {
            Some(g) => {
                g.files += 1;
                g.lines += f.line_count;
                if g.lang == 0 {
                    g.lang = f.lang;
                }
            }
            None => groups.push(GroupInfo {
                id: ext,
                files: 1,
                lines: f.line_count,
                lang: f.lang,
            }),
        }
    }
    groups.sort_by_key(|g| std::cmp::Reverse(g.lines));
    groups
}

fn file_info(rel: &str, data: &FileData, info: &ScannedFile) -> FileInfo {
    FileInfo {
        path: rel.to_string(),
        ignored: false,
        lang: data.lang_id,
        line_count: info.line_count,
        max_cols: width_percentile(&data.line_cols, PANEL_WIDTH_PERCENTILE),
        clip_cols: info.max_cols,
        media: info.media.map(MediaInfo::from),
        version: info.media.map(|_| format!("{}-{}", info.mtime, info.byte_len)),
        sample_cols: None,
    }
}

fn ignored_info(rel: &str) -> FileInfo {
    FileInfo {
        path: rel.to_string(),
        ignored: true,
        lang: lang_by_extension(rel),
        line_count: 0,
        max_cols: 0,
        clip_cols: 0,
        media: None,
        version: None,
        sample_cols: None,
    }
}

fn write_atomic(path: &Path, bytes: &[u8]) -> bool {
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    std::fs::write(&tmp, bytes).is_ok() && std::fs::rename(&tmp, path).is_ok()
}

fn thumb_cache_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_cache_dir().ok()?.join("thumbs");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

fn thumb_key(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    let stamp = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let mut hash = FNV1A_OFFSET;
    for b in path.as_os_str().as_encoded_bytes() {
        hash = (hash ^ *b as u64).wrapping_mul(FNV1A_PRIME);
    }
    for b in stamp.to_le_bytes().iter().chain(meta.len().to_le_bytes().iter()) {
        hash = (hash ^ *b as u64).wrapping_mul(FNV1A_PRIME);
    }
    Some(format!("{hash:016x}.png"))
}

fn trim_thumb_cache(dir: &Path) {
    let mut entries: Vec<(std::time::SystemTime, u64, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            Some((meta.modified().ok()?, meta.len(), e.path()))
        })
        .collect();
    let mut total: u64 = entries.iter().map(|(_, len, _)| len).sum();
    if total <= THUMB_CACHE_MAX {
        return;
    }
    entries.sort_by_key(|(when, _, _)| *when);
    for (_, len, path) in entries {
        if total <= THUMB_CACHE_KEEP {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(len);
        }
    }
}

// Decoded here, because 119 screenshots take 241 ms and 1 MB here against 2.1 s and 41 MB through WebKit.
#[tauri::command]
async fn thumbs(
    paths: Vec<String>,
    versions: Option<Vec<Option<String>>>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, String> {
    let root = {
        let repo = state.repo.locked();
        repo.root.clone()
    };
    if root.as_os_str().is_empty() {
        return Err("no folder open".into());
    }
    let root_canonical = root.canonicalize().map_err(|e| e.to_string())?;
    let inside: Vec<Option<PathBuf>> = paths
        .iter()
        .map(|rel| {
            let full = root.join(rel).canonicalize().ok()?;
            full.starts_with(&root_canonical).then_some(full)
        })
        .collect();

    let blob_of = |i: usize| {
        versions.as_ref().and_then(|v| version_blob(v.get(i)?.as_deref())).map(str::to_string)
    };

    let cache = thumb_cache_dir(&app);
    let mut held: Vec<Option<Vec<u8>>> = Vec::with_capacity(paths.len());
    let mut keys: Vec<Option<PathBuf>> = Vec::with_capacity(paths.len());
    let mut todo: Vec<PathBuf> = Vec::new();
    let mut blobs_todo: Vec<String> = Vec::new();
    for (i, full) in inside.iter().enumerate() {
        let blob = blob_of(i);
        let key = match &blob {
            Some(id) => cache.as_ref().map(|dir| dir.join(format!("blob-{id}.png"))),
            None => full
                .as_ref()
                .zip(cache.as_ref())
                .and_then(|(f, dir)| thumb_key(f).map(|k| dir.join(k))),
        };
        let hit = key.as_ref().and_then(|k| std::fs::read(k).ok());
        if hit.is_none() {
            match (&blob, full) {
                (Some(id), _) => blobs_todo.push(id.clone()),
                (None, Some(f)) => todo.push(f.clone()),
                (None, None) => {}
            }
        }
        keys.push(key);
        held.push(hit);
    }

    let made = sanity_core::thumb::thumbnails(&todo, sanity_core::constants::THUMB_MAX);
    let mut fresh = made.into_iter();
    let blob_bytes = sanity_core::history::blobs(&root, &blobs_todo);
    let mut wrote = false;
    let mut out: Vec<u8> = Vec::new();
    out.extend_from_slice(&(paths.len() as u32).to_le_bytes());
    for (i, rel) in paths.iter().enumerate() {
        let mut data = held[i].take().unwrap_or_default();
        let made = if !data.is_empty() {
            None
        } else if let Some(id) = blob_of(i) {
            blob_bytes
                .get(&id)
                .and_then(|b| sanity_core::thumb::thumbnail(b, sanity_core::constants::THUMB_MAX))
        } else if inside[i].is_some() {
            fresh.next().flatten()
        } else {
            None
        };
        if let Some(png) = made {
            if let Some(key) = &keys[i] {
                wrote |= write_atomic(key, &png);
            }
            data = png;
        }
        out.extend_from_slice(&(rel.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(rel.as_bytes());
        out.extend_from_slice(&data);
    }
    if wrote {
        if let Some(dir) = &cache {
            trim_thumb_cache(dir);
        }
    }
    Ok(Response::new(out))
}

fn blob_version(id: &str) -> String {
    format!("blob:{id}")
}

fn version_blob(version: Option<&str>) -> Option<&str> {
    let id = version?.strip_prefix("blob:")?;
    (id.len() >= 40 && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_hexdigit())).then_some(id)
}

fn picture_bytes(root: &Path, rel: &str, version: Option<&str>) -> Result<Vec<u8>, String> {
    if let Some(id) = version_blob(version) {
        return sanity_core::history::blobs(root, &[id.to_string()])
            .remove(id)
            .ok_or_else(|| format!("{rel}: {id} is not in the repository"));
    }
    std::fs::read(contained(root, rel)?).map_err(|e| e.to_string())
}

fn contained(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let canonical = root.join(rel).canonicalize().map_err(|e| e.to_string())?;
    let root_canonical = root.canonicalize().map_err(|e| e.to_string())?;
    if !canonical.starts_with(&root_canonical) {
        return Err("path outside the open folder".into());
    }
    Ok(canonical)
}

#[tauri::command]
async fn file_bytes(
    path: String,
    version: Option<String>,
    state: State<'_, AppState>,
) -> Result<Response, String> {
    let root = {
        let repo = state.repo.locked();
        repo.root.clone()
    };
    if root.as_os_str().is_empty() {
        return Err("no folder open".into());
    }
    Ok(Response::new(picture_bytes(&root, &path, version.as_deref())?))
}

#[tauri::command]
async fn pdf_page(
    path: String,
    width: u32,
    page: Option<u32>,
    version: Option<String>,
    state: State<'_, AppState>,
) -> Result<Response, String> {
    let root = {
        let repo = state.repo.locked();
        repo.root.clone()
    };
    if root.as_os_str().is_empty() {
        return Err("no folder open".into());
    }
    let t = std::time::Instant::now();
    let bytes = picture_bytes(&root, &path, version.as_deref())?;
    let png = sanity_core::pdf::render_page(&path, &bytes, page.unwrap_or(0) as usize, width)?;
    if watch_log() {
        eprintln!("pdf_page {path} page {} at {width} px: {:.1} ms", page.unwrap_or(0), t.elapsed().as_secs_f64() * 1000.0);
    }
    Ok(Response::new(png))
}

pub fn pack_payloads(payloads: &[(&str, &[u8])]) -> Result<Vec<u8>, String> {
    let index: Vec<(&str, u32)> = payloads.iter().map(|(p, b)| (*p, b.len() as u32)).collect();
    let header = serde_json::to_vec(&index).map_err(|e| e.to_string())?;

    let total: usize = payloads.iter().map(|(_, b)| b.len()).sum();
    let mut out = Vec::with_capacity(8 + header.len() + total);
    out.extend_from_slice(&(header.len() as u32).to_le_bytes());
    out.extend_from_slice(&(payloads.len() as u32).to_le_bytes());
    out.extend_from_slice(&header);
    for (_, b) in payloads {
        out.extend_from_slice(b);
    }
    Ok(out)
}

fn framed(header: &impl Serialize, payloads: &[(&str, &[u8])]) -> Result<Response, String> {
    let header = serde_json::to_vec(header).map_err(|e| e.to_string())?;
    let mut out = (header.len() as u32).to_le_bytes().to_vec();
    out.extend_from_slice(&header);
    out.extend_from_slice(&pack_payloads(payloads)?);
    Ok(Response::new(out))
}

fn watch_log() -> bool {
    std::env::var("SANITY_WATCH_LOG").is_ok()
}

#[tauri::command]
async fn refresh_files(
    paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Response, String> {
    let (root, stamps): (PathBuf, HashMap<String, (u128, u64)>) = {
        let repo = state.repo.locked();
        let stamps =
            paths.iter().filter_map(|p| repo.held.get(p).map(|h| (p.clone(), h.stamp))).collect();
        (repo.root.clone(), stamps)
    };
    if root.as_os_str().is_empty() {
        return Err("no folder open".into());
    }
    let root_canonical = root.canonicalize().map_err(|e| e.to_string())?;

    let mut fresh: Vec<(String, Held)> = Vec::with_capacity(paths.len());
    let mut binary: Vec<String> = Vec::new();
    let mut unchanged = 0usize;
    for rel in &paths {
        let Ok(canonical) = root.join(rel).canonicalize() else { continue };
        if !canonical.starts_with(&root_canonical) {
            continue;
        }
        let now = scan::stamp_of(&root, rel);
        if let (Some(now), Some(was)) = (now, stamps.get(rel)) {
            if now == *was {
                unchanged += 1;
                continue;
            }
        }

        let Some((data_one, info)) = scan::read_file(&root, rel) else { continue };
        if !has_panel(&data_one, &info) {
            binary.push(rel.clone());
            continue;
        }
        fresh.push((rel.clone(), Held::read(rel, &data_one, &info)));
    }

    let mut out: Vec<(String, Vec<u8>)> = Vec::with_capacity(fresh.len());
    let mut same = 0usize;
    {
        let mut repo = state.repo.locked();
        repo.skipped.extend(binary);
        for (rel, h) in fresh {
            if let Some(was) = repo.held.get_mut(&rel) {
                if was.same_content(&h) {
                    was.stamp = h.stamp;
                    same += 1;
                    continue;
                }
            }
            out.push((rel.clone(), h.payload.clone()));
            repo.hold(rel, h);
        }
    }
    if watch_log() {
        eprintln!(
            "refresh_files: {} of {} paths sent, {unchanged} unchanged by timestamp, {same} by content",
            out.len(),
            paths.len(),
        );
    }

    #[derive(Serialize)]
    struct Header {
        rows: Vec<FileInfo>,
        groups: Vec<GroupInfo>,
    }
    let header = {
        let repo = state.repo.locked();
        let rows = out.iter().filter_map(|(p, _)| repo.held.get(p).map(|h| h.row.clone())).collect();
        let groups = groups_from(repo.held.values().map(|h| &h.row).chain(repo.placeholders.iter()));
        Header { rows, groups }
    };
    let out: Vec<(&str, &[u8])> = out.iter().map(|(p, b)| (p.as_str(), b.as_slice())).collect();
    framed(&header, &out)
}

#[tauri::command]
async fn repo_index(state: State<'_, AppState>) -> Result<ScanResult, String> {
    let repo = state.repo.locked();
    let files = repo.rows();
    if watch_log() {
        eprintln!("repo_index: {} files (relayout)", files.len());
    }
    Ok(ScanResult {
        root: repo.root.to_string_lossy().into_owned(),
        groups: groups_from(&files),
        files,
        binary: repo.binary,
        ignored_total: repo.ignored_total,
        ignored_shown: repo.ignored_shown,
        elapsed_ms: 0,
    })
}

fn start_watch(app: &tauri::AppHandle, root: &Path) -> Result<watch::Watch, String> {
    let handle = app.clone();

    let log = watch_log();

    watch::start(root.to_path_buf(), move |batch| {
        let batch = settle_batch(&handle, batch);
        if batch.is_empty() {
            return;
        }
        if log {
            eprintln!(
                "watch: {} changed, {} removed {:?}",
                batch.changed.len(),
                batch.removed.len(),
                &batch.changed[..batch.changed.len().min(4)],
            );
        }
        let _ = handle.emit("sanity://changed", batch);
    })
}

fn settle_batch(app: &tauri::AppHandle, batch: watch::Batch) -> watch::Batch {
    let state: State<'_, AppState> = app.state();
    let (root, mut removed, unknown, to_list) = {
        let repo = state.repo.locked();
        let mut removed = Vec::new();
        let mut to_list = batch.dirs.clone();
        for p in &batch.removed {
            if repo.held.contains_key(p) {
                removed.push(p.clone());
            } else if repo.dirs.holds(p) {
                to_list.push(p.clone());
            }
        }
        let unknown: Vec<String> =
            batch.changed.iter().filter(|p| !repo.held.contains_key(*p)).cloned().collect();
        (repo.root.clone(), removed, unknown, to_list)
    };

    let ignored = scan::ignored_paths(&root, &unknown);
    let mut changed: Vec<String> =
        batch.changed.into_iter().filter(|p| !ignored.contains(p)).collect();

    for dir in &to_list {
        let listed = scan::list_files_under(&root, dir);
        let repo = state.repo.locked();
        let held = repo.held.keys().map(String::as_str).filter(|p| is_under(dir, p));
        let (present, gone) = reconcile(listed, held);
        changed.extend(present);
        removed.extend(gone);
    }

    changed.sort();
    changed.dedup();
    removed.sort();
    removed.dedup();
    watch::Batch { changed, removed, dirs: Vec::new() }
}

#[tauri::command]
async fn resync_watch(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    if !scanjob::finished(&state) {
        return Ok(());
    }
    let root = state.repo.locked().root.clone();
    if root.as_os_str().is_empty() {
        return Err("no folder open".into());
    }
    let fresh = start_watch(&app, &root)?;
    *state.watch.0.locked() = Some(fresh);
    let batch = settle_batch(&app, watch::Batch { dirs: vec![String::new()], ..Default::default() });
    if !batch.is_empty() {
        app.emit("sanity://changed", batch).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn check_watch(
    restart: bool,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<u32, String> {
    if !scanjob::finished(&state) {
        return Ok(0);
    }
    let (root, stamps, skipped) = {
        let repo = state.repo.locked();
        let stamps: Vec<(String, (u128, u64))> =
            repo.held.iter().map(|(p, h)| (p.clone(), h.stamp)).collect();
        (repo.root.clone(), stamps, repo.skipped.clone())
    };
    if root.as_os_str().is_empty() {
        return Ok(0);
    }
    let listed = scan::list_files(&root).map_err(|e| e.to_string())?;
    let (mut changed, mut removed) =
        differences(&stamps, listed, &skipped, |p| scan::stamp_of(&root, p));
    let found = changed.len() + removed.len();
    if restart || found > 0 {
        *state.watch.0.locked() = Some(start_watch(&app, &root)?);
    }
    if found > 0 {
        if watch_log() {
            eprintln!("check_watch: {} changed, {} removed that the watch did not report", changed.len(), removed.len());
        }
        changed.sort();
        removed.sort();
        app.emit("sanity://changed", watch::Batch { changed, removed, dirs: Vec::new() })
            .map_err(|e| e.to_string())?;
    }
    Ok(found as u32)
}

fn differences(
    held: &[(String, (u128, u64))],
    listed: Vec<String>,
    skipped: &HashSet<String>,
    stamp_of: impl Fn(&str) -> Option<(u128, u64)>,
) -> (Vec<String>, Vec<String>) {
    let listed: HashSet<String> = listed.into_iter().collect();
    let mut changed = Vec::new();
    let mut removed = Vec::new();
    for (path, was) in held {
        match listed.contains(path).then(|| stamp_of(path)).flatten() {
            None => removed.push(path.clone()),
            Some(now) if now != *was => changed.push(path.clone()),
            Some(_) => {}
        }
    }
    let known: HashSet<&str> = held.iter().map(|(p, _)| p.as_str()).collect();
    changed.extend(listed.into_iter().filter(|p| {
        !known.contains(p.as_str()) && !skipped.contains(p) && stamp_of(p).is_some()
    }));
    (changed, removed)
}

// Instant does not count a sleep on every platform, https://doc.rust-lang.org/std/time/struct.Instant.html
fn check_after_sleep(app: tauri::AppHandle) {
    let _ = std::thread::Builder::new().name("sanity-wake".into()).spawn(move || {
        let mut wall = std::time::SystemTime::now();
        let mut mono = std::time::Instant::now();
        loop {
            std::thread::sleep(WAKE_CHECK_PERIOD);
            let slept = wall.elapsed().unwrap_or_default().saturating_sub(mono.elapsed());
            wall = std::time::SystemTime::now();
            mono = std::time::Instant::now();
            if slept > WAKE_CHECK_PERIOD {
                let _ = app.emit("sanity://woke", slept.as_secs());
            }
        }
    });
}

#[tauri::command]
async fn stop_watch(state: State<'_, AppState>) -> Result<(), String> {
    if watch_log() {
        eprintln!("stop_watch");
    }
    *state.watch.0.locked() = None;
    Ok(())
}

#[tauri::command]
fn log_line(message: String) {
    if watch_log() {
        eprintln!("ui: {message}");
    }
}

#[tauri::command]
async fn drop_files(paths: Vec<String>, state: State<'_, AppState>) -> Result<(), String> {
    let mut repo = state.repo.locked();
    for path in &paths {
        repo.forget(path);
        repo.placeholders.retain(|f| f.path != *path);
    }
    Ok(())
}

const TERMINAL_EDITORS: &[&str] = &["vi", "vim", "nvim", "nano", "emacs", "helix", "hx", "micro"];

fn is_terminal_editor(program: &str) -> bool {
    TERMINAL_EDITORS.contains(&program.rsplit('/').next().unwrap_or(program))
}

fn in_folder(path: &str, state: &AppState) -> Result<PathBuf, String> {
    let root = state.repo.locked().root.clone();
    contained(&root, path)
}

#[tauri::command]
async fn open_in_editor(path: String, state: State<'_, AppState>) -> Result<String, String> {
    let canonical = in_folder(&path, &state)?;

    let configured = ["SANITY_EDITOR", "VISUAL", "EDITOR"]
        .iter()
        .filter_map(|k| std::env::var(k).ok())
        .find(|v| !v.trim().is_empty());

    if let Some(cmd) = configured {
        let mut parts = cmd.split_whitespace();
        let program = parts.next().unwrap_or_default().to_string();
        if !is_terminal_editor(&program) {
            let args: Vec<String> = parts.map(str::to_string).collect();
            let spawned: Result<String, String> = process::command(&program)
                .args(&args)
                .arg(&canonical)
                .spawn()
                .map(|_| program.clone())
                .map_err(|e| format!("{program}: {e}"));
            if spawned.is_ok() {
                return spawned;
            }
        }
    }

    platform_open(&canonical)
}

#[cfg(target_os = "macos")]
fn platform_open(path: &Path) -> Result<String, String> {
    process::command("open")
        .arg(path)
        .spawn()
        .map(|_| "open".to_string())
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
fn platform_open(path: &Path) -> Result<String, String> {
    process::command("xdg-open")
        .arg(path)
        .spawn()
        .map(|_| "xdg-open".to_string())
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "windows")]
fn platform_open(path: &Path) -> Result<String, String> {
    process::command("cmd")
        .args(["/C", "start", ""])
        .arg(path)
        .spawn()
        .map(|_| "start".to_string())
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn show_in_folder(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let file = in_folder(&path, &state)?;
    reveal(&file).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn reveal(file: &Path) -> std::io::Result<()> {
    process::command("open").arg("-R").arg(file).spawn().map(drop)
}

// Explorer parses its own command line, https://doc.rust-lang.org/std/os/windows/process/trait.CommandExt.html#tymethod.raw_arg
#[cfg(target_os = "windows")]
fn reveal(file: &Path) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    process::command("explorer")
        .raw_arg(format!("/select,\"{}\"", plain(file.to_path_buf())))
        .spawn()
        .map(drop)
}

// Not every file manager implements https://www.freedesktop.org/wiki/Specifications/file-manager-interface/
#[cfg(target_os = "linux")]
fn reveal(file: &Path) -> std::io::Result<()> {
    let dir = file.parent().unwrap_or(file);
    process::command("xdg-open").arg(dir).spawn().map(drop)
}

// The DMA-BUF renderer leaves the window blank on the NVIDIA driver, https://bugs.webkit.org/show_bug.cgi?id=261874
#[cfg(target_os = "linux")]
fn prefer_software_compositing() {
    const VAR: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
    if std::env::var_os(VAR).is_none() && Path::new("/sys/module/nvidia").exists() {
        // No other thread exists yet, https://doc.rust-lang.org/std/env/fn.set_var.html#safety
        std::env::set_var(VAR, "1");
    }
}

// GStreamer keeps one registry per user, shared with the system's GStreamer, https://gstreamer.freedesktop.org/documentation/gstreamer/running.html
#[cfg(target_os = "linux")]
fn own_gstreamer_registry() {
    const VAR: &str = "GST_REGISTRY_1_0";
    if std::env::var_os("APPDIR").is_none()
        || std::env::var_os(VAR).is_some()
        || std::env::var_os("GST_REGISTRY").is_some()
    {
        return;
    }
    let cache = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")));
    if let Some(cache) = cache {
        // No other thread exists yet, https://doc.rust-lang.org/std/env/fn.set_var.html#safety
        std::env::set_var(VAR, cache.join("sanity").join("gstreamer-registry.bin"));
    }
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Startup {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lod: Option<String>,
}

fn plain(p: PathBuf) -> String {
    let s = p.to_string_lossy().into_owned();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.to_owned(),
        _ => s,
    }
}

// AppRun changes the working directory, https://docs.appimage.org/packaging-guide/environment-variables.html
fn folder_to_open(
    args: impl Iterator<Item = String>,
    fallback: Option<String>,
    owd: Option<PathBuf>,
) -> Option<PathBuf> {
    let resolve = |a: String| match &owd {
        Some(owd) => owd.join(a),
        None => PathBuf::from(a),
    };
    args.filter(|a| !a.starts_with('-')).map(resolve).chain(fallback.map(resolve)).find(|p| p.is_dir())
}

#[tauri::command]
fn startup() -> Startup {
    let repo = folder_to_open(
        std::env::args().skip(1),
        std::env::var("SANITY_OPEN").ok(),
        std::env::var_os("OWD").map(PathBuf::from),
    )
    .map(|p| plain(p.canonicalize().unwrap_or(p)));
    let lod = std::env::var("SANITY_LOD").ok().filter(|v| !v.trim().is_empty());
    Startup { repo, lod }
}

#[tauri::command]
async fn file_text(
    path: String,
    at: Option<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let root = {
        let repo = state.repo.locked();
        repo.root.clone()
    };
    match at {
        Some(sha) => sanity_core::history::file_at(&root, &sha, &path)
            .map(|bytes| scan::display_text(&path, &bytes))
            .ok_or_else(|| format!("{path} is not in {sha}")),
        None => read_text(&root, &path),
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FoundFile {
    path: String,
    at: Vec<u32>,
    more: u32,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FoundResult {
    files: Vec<FoundFile>,
    shown: u32,
    total: u32,
    elapsed_ms: u32,
}

// Reads the tree on every call, because 18.6 MB over 1062 files take 7 to 8 ms warm on eight cores.
#[tauri::command]
async fn find_text(
    query: String,
    cap: usize,
    state: State<'_, AppState>,
) -> Result<FoundResult, String> {
    let (root, paths) = {
        let repo = state.repo.locked();
        (
            repo.root.clone(),
            repo.rows().into_iter().map(|f| f.path).collect::<Vec<_>>(),
        )
    };
    if root.as_os_str().is_empty() {
        return Err("no folder open".into());
    }
    let started = std::time::Instant::now();
    let found = find::find_in_files(&root, &paths, &query, cap.max(1));

    let mut shown = 0u32;
    let mut total = 0u32;
    let files = found
        .into_iter()
        .map(|f| {
            shown += f.hits.len() as u32;
            total += f.hits.len() as u32 + f.more;
            let mut at = Vec::with_capacity(f.hits.len() * 2);
            for h in &f.hits {
                at.push(h.line);
                at.push(h.col);
            }
            FoundFile { path: f.path, at, more: f.more }
        })
        .collect();
    Ok(FoundResult {
        files,
        shown,
        total,
        elapsed_ms: started.elapsed().as_millis() as u32,
    })
}

#[tauri::command]
fn stage_save(path: String, state: State<'_, AppState>) -> Result<(), String> {
    if path.is_empty() {
        return Err("stage_save needs a path".into());
    }
    *state.save_to.locked() = Some(PathBuf::from(path));
    Ok(())
}

#[tauri::command]
fn save_png(request: tauri::ipc::Request<'_>, state: State<'_, AppState>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("save_png expects the image as a raw body".into());
    };
    write_image(state.take_staged(), bytes)
}

#[tauri::command]
fn video_open(state: State<'_, AppState>) -> Result<(), String> {
    let path = state.take_staged().ok_or("no file was chosen for the video")?;
    state.video.open(path)
}

#[tauri::command]
fn video_write(request: tauri::ipc::Request<'_>, state: State<'_, AppState>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("video_write expects a raw body".into());
    };
    state.video.write(bytes)
}

#[tauri::command]
fn video_close(keep: bool, state: State<'_, AppState>) -> Result<Option<String>, String> {
    state.video.close(keep)
}

fn write_image(path: Option<PathBuf>, bytes: &[u8]) -> Result<String, String> {
    let path = path.ok_or("no file was chosen for the image")?;
    if bytes.is_empty() {
        return Err("the image arrived empty".into());
    }
    std::fs::write(&path, bytes).map_err(|e| format!("{}: {e}", path.display()))?;
    eprintln!("sanity: wrote {} bytes to {}", bytes.len(), path.display());
    Ok(path.display().to_string())
}

fn read_text(root: &Path, rel: &str) -> Result<String, String> {
    let bytes = std::fs::read(contained(root, rel)?).map_err(|e| e.to_string())?;
    Ok(scan::display_text(rel, &bytes))
}

fn log_panics(path: PathBuf) {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let when = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let thread = std::thread::current();
        let entry = format!(
            "--- {when} (unix seconds), sanity {}, thread {}\n{info}\n{}\n",
            env!("CARGO_PKG_VERSION"),
            thread.name().unwrap_or("unnamed"),
            std::backtrace::Backtrace::force_capture(),
        );
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            use std::io::Write;
            let _ = f.write_all(entry.as_bytes());
        }
        default(info);
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    prefer_software_compositing();
    #[cfg(target_os = "linux")]
    own_gstreamer_registry();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            if let Ok(dir) = app.path().app_log_dir() {
                log_panics(dir.join("panic.log"));
            }
            check_after_sleep(app.handle().clone());
            app.manage(AppState::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            scanjob::scan_start,
            scanjob::scan_next,
            file_text,
            file_bytes,
            thumbs,
            pdf_page,
            find_text,
            startup,
            open_in_editor,
            show_in_folder,
            refresh_files,
            stop_watch,
            resync_watch,
            check_watch,
            drop_files,
            repo_index,
            stage_save,
            save_png,
            video_open,
            video_write,
            video_close,
            log_line,
            history::history_log,
            history::history_step
        ])
        .run(tauri::generate_context!())
        .expect("error while running sanity");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_is_named_as_the_folder_dialog_names_it() {
        assert_eq!(plain(r"\\?\C:\Repositories\sanity".into()), r"C:\Repositories\sanity");
        assert_eq!(plain(r"\\?\UNC\host\share".into()), r"\\?\UNC\host\share");
        assert_eq!(plain("/home/me/repo".into()), "/home/me/repo");
    }

    #[test]
    fn a_comparison_finds_what_the_watch_missed_and_nothing_else() {
        let held = vec![
            ("same.rs".to_string(), (1, 10)),
            ("edited.rs".to_string(), (1, 10)),
            ("gone.rs".to_string(), (1, 10)),
        ];
        let held = [held, vec![("deleted.rs".to_string(), (1, 10))]].concat();
        let listed = ["same.rs", "edited.rs", "new.rs", "logo.bin", "deleted.rs", "stale.rs"]
            .map(String::from)
            .to_vec();
        let skipped: HashSet<String> = ["logo.bin".to_string()].into();
        let (changed, removed) = differences(&held, listed, &skipped, |p| match p {
            "edited.rs" => Some((2, 12)),
            "deleted.rs" | "stale.rs" => None,
            _ => Some((1, 10)),
        });
        let mut changed = changed;
        changed.sort();
        let mut removed = removed;
        removed.sort();
        assert_eq!(changed, ["edited.rs", "new.rs"]);
        assert_eq!(removed, ["deleted.rs", "gone.rs"]);
    }

    #[test]
    fn only_an_object_id_is_taken_for_a_blob() {
        let id = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(version_blob(Some(&blob_version(id))), Some(id));
        assert_eq!(version_blob(Some("1712345678-2048")), None);
        assert_eq!(version_blob(Some("blob:--upload-pack=x")), None);
        assert_eq!(version_blob(Some("blob:HEAD")), None);
        assert_eq!(version_blob(None), None);
    }

    #[test]
    fn a_picture_at_a_commit_is_read_from_the_commit() {
        let dir = std::env::temp_dir().join(format!("sanity-picture-at-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let git = |args: &[&str]| {
            assert!(sanity_core::process::git(&dir).args(args).output().unwrap().status.success(), "git {args:?}");
        };
        git(&["init", "-q"]);
        std::fs::write(dir.join("a.png"), b"as it was").unwrap();
        git(&["add", "-A"]);
        git(&["-c", "user.email=x@y", "-c", "user.name=Ada", "commit", "-qm", "one"]);
        let id = String::from_utf8(
            sanity_core::process::git(&dir).args(["rev-parse", "HEAD:a.png"]).output().unwrap().stdout,
        )
        .unwrap()
        .trim()
        .to_string();
        std::fs::write(dir.join("a.png"), b"as it is").unwrap();
        assert_eq!(picture_bytes(&dir, "a.png", None).unwrap(), b"as it is");
        std::fs::remove_file(dir.join("a.png")).unwrap();
        let version = format!("blob:{id}");
        assert_eq!(picture_bytes(&dir, "a.png", Some(&version)).unwrap(), b"as it was");
        assert!(picture_bytes(&dir, "a.png", None).is_err());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_thumbnail_key_follows_the_file_it_is_for() {
        let dir = std::env::temp_dir().join("sanity-thumb-key");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("picture.png");
        std::fs::write(&path, b"one").unwrap();
        let first = thumb_key(&path).unwrap();
        assert_eq!(first, thumb_key(&path).unwrap());
        std::thread::sleep(std::time::Duration::from_millis(10));
        std::fs::write(&path, b"two").unwrap();
        assert_ne!(first, thumb_key(&path).unwrap());
        let other = dir.join("other.png");
        std::fs::write(&other, b"two").unwrap();
        assert_ne!(thumb_key(&path).unwrap(), thumb_key(&other).unwrap());
        assert!(thumb_key(&dir.join("missing.png")).is_none());
    }

    #[test]
    fn an_image_needs_a_path_and_some_bytes() {
        assert!(write_image(None, b"png").is_err());
        let dir = std::env::temp_dir().join("sanity-write-image-test");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("out.png");
        assert!(write_image(Some(file.clone()), b"").is_err());
        assert!(!file.exists(), "an empty image must not leave a file behind");

        let written = write_image(Some(file.clone()), b"\x89PNG-ish").unwrap();
        assert_eq!(written, file.display().to_string());
        assert_eq!(std::fs::read(&file).unwrap(), b"\x89PNG-ish");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn terminal_editors_are_recognised_by_basename() {
        for cmd in ["vim", "/usr/bin/vim", "/opt/homebrew/bin/nvim"] {
            assert!(is_terminal_editor(cmd), "{cmd} should be terminal");
        }
        for cmd in ["code", "/usr/local/bin/code", "subl", "zed"] {
            assert!(!is_terminal_editor(cmd), "{cmd} should not be terminal");
        }
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sanity-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    const NOTEBOOK: &str = r#"{"cells": [{"cell_type": "code", "source": ["import numpy as np\n"]}],
        "metadata": {"language_info": {"file_extension": ".py"}}}"#;

    #[test]
    fn a_lock_survives_a_panic_while_it_is_held() {
        let lock = Mutex::new(1);
        let _ = std::panic::catch_unwind(|| {
            let _held = lock.locked();
            panic!("a panic while the lock is held, on purpose");
        });
        assert!(lock.is_poisoned());
        *lock.locked() += 1;
        assert_eq!(*lock.locked(), 2);
    }

    #[test]
    fn a_path_outside_the_folder_is_refused() {
        let dir = scratch("contained");
        std::fs::create_dir_all(dir.join("root")).unwrap();
        std::fs::write(dir.join("root/inside.rs"), b"x").unwrap();
        std::fs::write(dir.join("outside.rs"), b"x").unwrap();
        let root = dir.join("root");
        assert!(contained(&root, "inside.rs").is_ok());
        assert!(contained(&root, "../outside.rs").is_err());
        assert!(read_text(&root, "../outside.rs").is_err());
        assert!(picture_bytes(&root, "../outside.rs", None).is_err());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_notebook_is_read_as_its_cells() {
        let dir = scratch("notebook-text");
        std::fs::write(dir.join("nb.ipynb"), NOTEBOOK).unwrap();
        let text = read_text(&dir, "nb.ipynb").unwrap();
        assert!(text.contains("import numpy as np") && !text.contains("cell_type"), "{text}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_notebook_row_takes_the_language_of_its_cells() {
        let (data, info) = scan::data_from_bytes("nb.ipynb", NOTEBOOK.as_bytes(), NOTEBOOK.len() as u64, 0);
        let row = file_info("nb.ipynb", &data, &info);
        assert_eq!(row.lang, sanity_core::lang::lang_id_for_extension("py"));
        assert_ne!(row.lang, lang_by_extension("nb.ipynb"));
    }

    #[test]
    fn a_panel_is_sized_by_the_percentile_and_clipped_at_the_longest_line() {
        let text = format!("{}{}\n", "short line\n".repeat(19), "x".repeat(200));
        let (data, info) = scan::data_from_bytes("a.txt", text.as_bytes(), text.len() as u64, 0);
        let row = file_info("a.txt", &data, &info);
        assert_eq!(row.max_cols, 10);
        assert_eq!(row.clip_cols, 200);
    }

    fn held(path: &str, payload: &[u8], media: Option<MediaInfo>) -> Held {
        Held {
            row: FileInfo { media, ..ignored_info(path) },
            payload: payload.to_vec(),
            stamp: (0, payload.len() as u64),
        }
    }

    #[test]
    fn a_picture_with_the_same_payload_is_not_taken_for_the_same_content() {
        let text = held("a.rs", b"payload", None);
        assert!(text.same_content(&held("a.rs", b"payload", None)));
        assert!(!text.same_content(&held("a.rs", b"other", None)));
        let size = Some(MediaInfo { kind: MediaKind::Image, w: 4, h: 4, pages: 0 });
        assert!(!held("a.png", b"", size).same_content(&held("a.png", b"", size)));
    }

    #[test]
    fn holding_a_file_again_counts_its_directory_once() {
        let mut repo = Repo::default();
        repo.hold("d/a.rs".into(), held("d/a.rs", b"one", None));
        repo.hold("d/a.rs".into(), held("d/a.rs", b"two", None));
        repo.forget("d/a.rs");
        assert!(!repo.dirs.holds("d"));
    }

    #[test]
    fn a_group_takes_the_first_language_named_in_it() {
        let row = |path: &str, lang: u32| FileInfo { lang, ..ignored_info(path) };
        let groups = groups_from(&[row("a.ipynb", 0), row("b.ipynb", 7), row("c.ipynb", 9)]);
        assert_eq!(groups[0].lang, 7);
    }

    #[test]
    fn a_staged_path_is_written_to_once() {
        let state = AppState::default();
        *state.save_to.locked() = Some(PathBuf::from("out.png"));
        assert_eq!(state.take_staged(), Some(PathBuf::from("out.png")));
        assert_eq!(state.take_staged(), None);
    }

    #[test]
    fn an_unexpanded_field_code_does_not_hide_the_folder_after_it() {
        let dir = scratch("field-code");
        let args = ["%F".to_string(), dir.display().to_string()];
        assert_eq!(folder_to_open(args.into_iter(), None, None), Some(dir.clone()));
        assert_eq!(folder_to_open(["%F".to_string()].into_iter(), Some(dir.display().to_string()), None), Some(dir.clone()));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_relative_folder_is_taken_against_the_original_working_directory() {
        let owd = scratch("owd");
        std::fs::create_dir_all(owd.join("repo")).unwrap();
        assert_eq!(folder_to_open(["repo".to_string()].into_iter(), None, Some(owd.clone())), Some(owd.join("repo")));
        std::fs::remove_dir_all(&owd).ok();
    }

    #[test]
    fn extensions_handle_dotfiles_and_paths() {
        assert_eq!(extension_of("src/main.rs"), "rs");
        assert_eq!(extension_of("web/src/App.svelte"), "svelte");
        assert_eq!(extension_of("Makefile"), "(none)");
        assert_eq!(extension_of(".gitignore"), "(none)");
        assert_eq!(extension_of("a/.env"), "(none)");
        assert_eq!(extension_of("x/y.MD"), "md");
    }

    #[test]
    fn percentile_ignores_blank_lines() {
        let cols: Vec<u16> = vec![0, 0, 20, 22, 24, 21, 23, 20, 22, 300];
        let p = width_percentile(&cols, 0.9);
        assert!(p < 100, "percentile {p} followed the outlier");
        assert!(p >= 20);
    }

    #[test]
    fn percentile_of_empty_is_one() {
        assert_eq!(width_percentile(&[], 0.9), 1);
        assert_eq!(width_percentile(&[0, 0], 0.9), 1);
    }

    fn payload_fixture() -> Vec<(&'static str, &'static [u8])> {
        vec![("src/a.rs", &[1, 2, 3, 4]), ("b.ts", &[9]), ("c/d/e.py", &[7, 7, 7])]
    }

    #[test]
    fn payload_packing_is_self_consistent() {
        let payloads = payload_fixture();
        let packed = pack_payloads(&payloads).unwrap();

        let header_len = u32::from_le_bytes(packed[0..4].try_into().unwrap()) as usize;
        let count = u32::from_le_bytes(packed[4..8].try_into().unwrap()) as usize;
        assert_eq!(count, payloads.len());

        let index: Vec<(String, u32)> =
            serde_json::from_slice(&packed[8..8 + header_len]).unwrap();
        assert_eq!(index.len(), payloads.len());

        let mut offset = 8 + header_len;
        for ((path, bytes), (ipath, ilen)) in payloads.iter().zip(index.iter()) {
            assert_eq!(path, ipath);
            assert_eq!(*ilen as usize, bytes.len());
            assert_eq!(&packed[offset..offset + bytes.len()], *bytes);
            offset += bytes.len();
        }
        assert_eq!(offset, packed.len(), "no trailing bytes");
    }

    #[test]
    fn payload_golden() {
        let packed = pack_payloads(&payload_fixture()).unwrap();
        let hex: String = packed.iter().map(|b| format!("{b:02x}")).collect();
        println!("payload golden {} bytes: {hex}", packed.len());
        assert_eq!(
            hex,
            "2a000000030000005b5b227372632f612e7273222c345d2c5b22622e7473222c315d2c\
             5b22632f642f652e7079222c335d5d0102030409070707",
            "the blob that web/src/lib/sources/payload.test.ts unpacks"
        );
    }

    #[test]
    fn packing_an_empty_repo_is_valid() {
        let packed = pack_payloads(&[]).unwrap();
        let header_len = u32::from_le_bytes(packed[0..4].try_into().unwrap()) as usize;
        assert_eq!(u32::from_le_bytes(packed[4..8].try_into().unwrap()), 0);
        let index: Vec<(String, u32)> =
            serde_json::from_slice(&packed[8..8 + header_len]).unwrap();
        assert!(index.is_empty());
    }
}
