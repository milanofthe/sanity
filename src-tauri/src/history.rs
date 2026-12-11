use std::collections::HashMap;
use std::sync::Mutex;

use sanity_core::history::{self, Commit, Side, Source};
use sanity_core::scan;
use sanity_core::wire::encode;
use serde::Serialize;
use tauri::ipc::Response;
use tauri::State;

use crate::constants::HISTORY_CACHE_BYTES;
use crate::{blob_version, file_info, framed, has_panel, AppState, FileInfo, Locked};

#[derive(Default)]
pub struct BlobCache {
    held: Mutex<Cached>,
}

#[derive(Default)]
struct Cached {
    by_blob: HashMap<String, (FileInfo, Vec<u8>)>,
    bytes: usize,
}

#[tauri::command]
pub async fn history_log(
    skip: usize,
    limit: usize,
    state: State<'_, AppState>,
) -> Result<Vec<Commit>, String> {
    let root = state.repo.locked().root.clone();
    if root.as_os_str().is_empty() {
        return Ok(Vec::new());
    }
    Ok(history::commits(&root, skip, limit))
}

#[tauri::command]
pub async fn history_step(
    from: Option<String>,
    to: Option<String>,
    state: State<'_, AppState>,
) -> Result<Response, String> {
    let root = state.repo.locked().root.clone();
    if root.as_os_str().is_empty() {
        return Err("no folder open".into());
    }
    let side = |s: Option<String>| s.map(Side::Commit).unwrap_or(Side::Live);
    let step = history::step(&root, &side(from), &side(to)).ok_or("git could not say")?;

    let (rows, payloads) = contents(&state, &root, &step.changed)?;
    pack(&rows, &step.removed, &payloads)
}

type Contents = (Vec<FileInfo>, Vec<(String, Vec<u8>)>);

fn contents(
    state: &State<'_, AppState>,
    root: &std::path::Path,
    changed: &[(String, Source)],
) -> Result<Contents, String> {
    let missing: Vec<String> = {
        let cache = state.history.held.locked();
        changed
            .iter()
            .filter_map(|(_, s)| match s {
                Source::Blob(id) if !cache.by_blob.contains_key(id) => Some(id.clone()),
                _ => None,
            })
            .collect()
    };
    let read = history::blobs(root, &missing);

    let mut rows: Vec<FileInfo> = Vec::new();
    let mut payloads: Vec<(String, Vec<u8>)> = Vec::new();
    {
        let mut cache = state.history.held.locked();
        let repo = state.repo.locked();
        for (path, source) in changed {
            let got = match source {
                Source::Disk => repo.held.get(path).map(|h| (h.row.clone(), h.payload.clone())),
                Source::Blob(id) => {
                    if let Some((row, payload)) = cache.by_blob.get(id) {
                        Some((FileInfo { path: path.clone(), ..row.clone() }, payload.clone()))
                    } else if let Some(bytes) = read.get(id) {
                        let (data, info) =
                            scan::data_from_bytes(path, bytes, bytes.len() as u64, 0);
                        if !has_panel(&data, &info) {
                            None
                        } else {
                            let mut row = file_info(path, &data, &info);
                            if row.media.is_some() {
                                row.version = Some(blob_version(id));
                            }
                            let payload = encode(&data);
                            if cache.bytes + payload.len() > HISTORY_CACHE_BYTES {
                                cache.by_blob.clear();
                                cache.bytes = 0;
                            }
                            cache.bytes += payload.len();
                            cache.by_blob.insert(id.clone(), (row.clone(), payload.clone()));
                            Some((row, payload))
                        }
                    } else {
                        None
                    }
                }
            };
            if let Some((row, payload)) = got {
                rows.push(row);
                payloads.push((path.clone(), payload));
            }
        }
    }
    Ok((rows, payloads))
}

fn pack(rows: &[FileInfo], removed: &[String], payloads: &[(String, Vec<u8>)]) -> Result<Response, String> {
    #[derive(Serialize)]
    struct Header<'a> {
        rows: &'a [FileInfo],
        removed: &'a [String],
    }
    let packed: Vec<(&str, &[u8])> =
        payloads.iter().map(|(p, b)| (p.as_str(), b.as_slice())).collect();
    framed(&Header { rows, removed }, &packed)
}
