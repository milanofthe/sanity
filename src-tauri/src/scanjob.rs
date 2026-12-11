use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use sanity_core::constants::PANEL_WIDTH_PERCENTILE;
use sanity_core::scan::{self, width_percentile};
use serde::Serialize;
use tauri::ipc::Response;
use tauri::{Emitter, Manager, State};

use crate::constants::{CORES_PER_SCAN_READER, IGNORED_CAP, SAMPLE_COLS};
use crate::{
    framed, groups_from, has_panel, ignored_info, lang_by_extension, start_watch, AppState,
    FileInfo, Held, Locked, MediaInfo, Repo, ScanResult,
};

static CURRENT_SCAN: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub struct ScanJob(Mutex<Progress>);

#[derive(Default)]
struct Progress {
    scan: u64,
    ready: Vec<(FileInfo, Vec<u8>)>,
    dropped: Vec<String>,
    read: usize,
    total: usize,
    done: bool,
    // Also sent as an event, which a window misses before it listens, https://github.com/milanofthe/sanity/issues/42
    watch_error: Option<String>,
}

#[tauri::command]
pub async fn scan_start(
    path: String,
    include_ignored: Option<bool>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<ScanResult, String> {
    let started = std::time::Instant::now();
    let root = PathBuf::from(&path);
    if !root.is_dir() {
        return Err(format!("not a directory: {path}"));
    }
    let listed = scan::list_files(&root).map_err(|e| e.to_string())?;
    let (extra, ignored_total) = if include_ignored.unwrap_or(false) {
        scan::git_ignored_files(&root, IGNORED_CAP)
    } else {
        (Vec::new(), scan::git_ignored_files(&root, 0).1)
    };

    let mut rows: Vec<FileInfo> = Vec::with_capacity(listed.len());
    let mut to_read: Vec<String> = Vec::with_capacity(listed.len());
    let mut binary = 0u32;
    let mut skipped = HashSet::new();
    for (rel, est) in listed.iter().zip(scan::estimate_all(&root, &listed)) {
        let Some(est) = est else { continue };
        if est.binary {
            binary += 1;
            skipped.insert(rel.clone());
            continue;
        }
        rows.push(estimated_row(rel, &est));
        to_read.push(rel.clone());
    }
    let placeholders: Vec<FileInfo> = extra.iter().map(|rel| ignored_info(rel)).collect();
    let files: Vec<FileInfo> = rows.into_iter().chain(placeholders.iter().cloned()).collect();

    *state.watch.0.locked() = None;
    {
        let mut repo = state.repo.locked();
        *repo = Repo::default();
        repo.root = root.clone();
        repo.placeholders = placeholders;
        repo.binary = binary;
        repo.skipped = skipped;
        repo.ignored_total = ignored_total as u32;
        repo.ignored_shown = extra.len() as u32;
    }
    let id = CURRENT_SCAN.fetch_add(1, Ordering::SeqCst) + 1;
    *state.scan.0.locked() = Progress {
        scan: id,
        total: to_read.len(),
        ..Progress::default()
    };
    std::thread::spawn(move || read_behind(app, root, to_read, id));

    Ok(ScanResult {
        root: path,
        groups: groups_from(&files),
        files,
        binary,
        ignored_total: ignored_total as u32,
        ignored_shown: extra.len() as u32,
        elapsed_ms: started.elapsed().as_millis() as u32,
    })
}

fn estimated_row(rel: &str, est: &scan::Estimate) -> FileInfo {
    FileInfo {
        path: rel.to_string(),
        ignored: false,
        lang: lang_by_extension(rel),
        line_count: est.line_count,
        max_cols: width_percentile(&est.line_cols, PANEL_WIDTH_PERCENTILE),
        clip_cols: est.line_cols.iter().copied().max().unwrap_or(0) as u32,
        media: est.media.map(MediaInfo::from),
        version: est.media.map(|_| format!("{}-{}", est.mtime, est.byte_len)),
        sample_cols: est.media.is_none().then(|| thin(&est.line_cols, SAMPLE_COLS)),
    }
}

fn thin(v: &[u16], n: usize) -> Vec<u16> {
    if v.len() <= n {
        return v.to_vec();
    }
    (0..n).map(|k| v[k * v.len() / n]).collect()
}

fn read_behind(app: tauri::AppHandle, root: PathBuf, paths: Vec<String>, id: u64) {
    let state = app.state::<AppState>();
    let held: Mutex<Vec<(String, Held)>> = Mutex::new(Vec::with_capacity(paths.len()));
    let skipped: Mutex<Vec<String>> = Mutex::new(Vec::new());
    scan::read_each(
        &root,
        &paths,
        std::thread::available_parallelism().map(|n| n.get() - (n.get() / CORES_PER_SCAN_READER).max(1)).unwrap_or(0),
        || CURRENT_SCAN.load(Ordering::SeqCst) == id,
        |i, read| {
            let rel = &paths[i];
            let kept = read.filter(|(data, info)| has_panel(data, info)).map(|(data, info)| Held::read(rel, &data, &info));
            let mut p = state.scan.0.locked();
            if p.scan != id {
                return;
            }
            p.read += 1;
            match kept {
                Some(h) => {
                    p.ready.push((h.row.clone(), h.payload.clone()));
                    held.locked().push((rel.clone(), h));
                }
                None => {
                    p.dropped.push(rel.clone());
                    skipped.locked().push(rel.clone());
                }
            }
        },
    );
    if CURRENT_SCAN.load(Ordering::SeqCst) != id {
        return;
    }
    {
        let mut repo = state.repo.locked();
        repo.skipped.extend(skipped.into_inner().unwrap_or_else(std::sync::PoisonError::into_inner));
        for (rel, h) in held.into_inner().unwrap_or_else(std::sync::PoisonError::into_inner) {
            repo.hold(rel, h);
        }
    }
    match start_watch(&app, &root) {
        Ok(w) => {
            *state.watch.0.locked() = Some(w);
        }
        Err(e) => {
            state.scan.0.locked().watch_error = Some(e.clone());
            let _ = app.emit("sanity://watch-failed", e);
        }
    }
    let mut p = state.scan.0.locked();
    if p.scan == id {
        p.done = true;
    }
}

pub fn finished(state: &AppState) -> bool {
    state.scan.0.locked().done
}

#[tauri::command]
pub fn scan_next(state: State<'_, AppState>) -> Result<Response, String> {
    #[derive(Serialize)]
    struct Header<'a> {
        rows: &'a [FileInfo],
        dropped: &'a [String],
        read: usize,
        total: usize,
        done: bool,
        #[serde(rename = "watchError", skip_serializing_if = "Option::is_none")]
        watch_error: Option<String>,
    }
    let (ready, dropped, read, total, done, watch_error) = {
        let mut p = state.scan.0.locked();
        (std::mem::take(&mut p.ready), std::mem::take(&mut p.dropped), p.read, p.total, p.done, p.watch_error.clone())
    };
    let rows: Vec<FileInfo> = ready.iter().map(|(r, _)| r.clone()).collect();
    let packed: Vec<(&str, &[u8])> =
        ready.iter().map(|(r, b)| (r.path.as_str(), b.as_slice())).collect();
    framed(&Header { rows: &rows, dropped: &dropped, read, total, done, watch_error }, &packed)
}

