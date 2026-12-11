use std::collections::HashSet;
use std::path::{Path, PathBuf};
use crate::process;

use crate::constants::{
    BINARY_SNIFF_BYTES, ESTIMATE_HEAD_BYTES, ESTIMATE_WINDOWS, ESTIMATE_WINDOW_BYTES,
    MAX_READ_BYTES, PROBE_BYTES,
};
use crate::lang::{extension_of, grammar_for_extension};
use crate::tokenize::tokenize;
use crate::wire::{pack_span, FileData, Kind, LineState, FLAG_BINARY, FLAG_NO_GRAMMAR,
                  FLAG_TRUNCATED, MAX_COLS, MAX_SPAN_LEN};

pub const TAB_WIDTH: u32 = 4;

#[derive(Debug, Clone)]
pub struct ScannedFile {
    pub path: String,
    pub line_count: u32,
    pub max_cols: u32,
    pub media: Option<crate::media::Media>,
    pub byte_len: u64,
    pub mtime: u128,
}

#[derive(Debug)]
pub enum ScanError {
    Io(std::io::Error),
    NotADirectory(PathBuf),
}

impl std::fmt::Display for ScanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ScanError::Io(e) => write!(f, "io error: {e}"),
            ScanError::NotADirectory(p) => write!(f, "not a directory: {}", p.display()),
        }
    }
}

impl std::error::Error for ScanError {}

impl From<std::io::Error> for ScanError {
    fn from(e: std::io::Error) -> Self {
        ScanError::Io(e)
    }
}

pub fn git_listed_files(root: &Path) -> Option<Vec<String>> {
    let out = process::git(root)
        .args(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(
        out.stdout
            .split(|&b| b == 0)
            .filter(|s| !s.is_empty())
            .map(|s| String::from_utf8_lossy(s).into_owned())
            .collect(),
    )
}

pub fn git_ignored_files(root: &Path, cap: usize) -> (Vec<String>, usize) {
    let Ok(out) = process::git(root)
        .args(["ls-files", "-z", "--others", "--ignored", "--exclude-standard"])
        .output()
    else {
        return (Vec::new(), 0);
    };
    if !out.status.success() {
        return (Vec::new(), 0);
    }
    let all: Vec<String> = out
        .stdout
        .split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| String::from_utf8_lossy(s).into_owned())
        .collect();
    let total = all.len();
    let mut kept = all;
    kept.truncate(cap);
    (kept, total)
}

fn walk_without_git(root: &Path) -> Result<Vec<String>, ScanError> {
    const SKIP_DIRS: &[&str] = &[
        ".git", "node_modules", "target", "dist", "build", ".venv", "venv",
        "__pycache__", ".next", ".cache", ".pytest_cache", ".mypy_cache",
    ];

    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let ty = entry.file_type()?;
            if ty.is_dir() {
                if !SKIP_DIRS.contains(&name.as_str()) {
                    stack.push(entry.path());
                }
            } else if ty.is_file() {
                if let Ok(rel) = entry.path().strip_prefix(root) {
                    out.push(rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }
    out.sort();
    Ok(out)
}

fn read_at(path: &Path, at: u64, n: usize) -> Option<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    file.seek(SeekFrom::Start(at)).ok()?;
    let mut buf = Vec::with_capacity(n);
    file.take(n as u64).read_to_end(&mut buf).ok()?;
    Some(buf)
}

fn read_head(path: &Path, n: usize) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).ok()?;
    let mut buf = vec![0u8; n];
    let mut filled = 0usize;
    while filled < n {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(got) => filled += got,
            Err(_) => return None,
        }
    }
    buf.truncate(filled);
    Some(buf)
}

pub fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(BINARY_SNIFF_BYTES).any(|&b| b == 0)
}

fn line_metrics(line: &str) -> (u32, u32) {
    let mut col = 0u32;
    let mut indent = None;
    for ch in line.chars() {
        match ch {
            '\t' => col += TAB_WIDTH - (col % TAB_WIDTH),
            ' ' => col += 1,
            _ => {
                if indent.is_none() {
                    indent = Some(col);
                }
                col += 1;
            }
        }
    }
    (col, indent.unwrap_or(0))
}

pub fn plain_file_data(text: &str) -> FileData {
    let mut f = FileData { lang_id: 0, flags: 0, ..Default::default() };
    let mut truncated = false;

    for line in text.lines() {
        f.span_start.push(f.spans.len() as u32);
        let (cols, indent) = line_metrics(line);
        let clipped = cols.min(MAX_COLS);
        if cols > MAX_COLS {
            truncated = true;
        }
        f.line_cols.push(clipped as u16);
        f.line_indent.push(indent.min(u8::MAX as u32) as u8);
        f.line_state.push(LineState::Unchanged as u8);

        if clipped > indent {
            let mut start = indent;
            while start < clipped {
                let len = (clipped - start).min(MAX_SPAN_LEN);
                f.spans.push(pack_span(start, len, Kind::Plain));
                start += len;
            }
        }
    }
    f.span_start.push(f.spans.len() as u32);
    if truncated {
        f.flags |= FLAG_TRUNCATED;
    }
    f
}

fn binary_file_data() -> FileData {
    let mut f = FileData { flags: FLAG_BINARY, ..Default::default() };
    f.span_start.push(0);
    f
}

pub fn display_text(rel: &str, bytes: &[u8]) -> String {
    let raw = String::from_utf8_lossy(bytes);
    match notebook_of(rel, &raw) {
        Some(nb) => nb.source,
        None => raw.into_owned(),
    }
}

fn notebook_of(rel: &str, text: &str) -> Option<crate::notebook::Notebook> {
    if !crate::notebook::is_notebook(rel) {
        return None;
    }
    crate::notebook::parse(text)
}

pub fn read_file(root: &Path, rel: &str) -> Option<(FileData, ScannedFile)> {
    let full = root.join(rel);
    let mtime_before_read = mtime_of(&full);
    let size = std::fs::metadata(&full).ok()?.len();
    let bytes = if size > MAX_READ_BYTES {
        read_head(&full, PROBE_BYTES)?
    } else {
        std::fs::read(&full).ok()?
    };
    Some(data_from_bytes(rel, &bytes, size, mtime_before_read))
}

pub fn data_from_bytes(rel: &str, bytes: &[u8], byte_len: u64, mtime: u128) -> (FileData, ScannedFile) {
    if let Some(media) = crate::media::probe(rel, bytes) {
        return (
            binary_file_data(),
            ScannedFile {
                path: rel.to_string(),
                line_count: 0,
                max_cols: 0,
                media: Some(media),
                byte_len,
                mtime,
            },
        );
    }

    if byte_len > MAX_READ_BYTES || looks_binary(bytes) {
        return (
            binary_file_data(),
            ScannedFile {
                path: rel.to_string(),
                line_count: 0,
                max_cols: 0,
                media: None,
                byte_len,
                mtime,
            },
        );
    }

    let raw = String::from_utf8_lossy(bytes);
    let notebook = notebook_of(rel, &raw);
    let text: &str = notebook.as_ref().map(|nb| nb.source.as_str()).unwrap_or(&raw);
    let ext = extension_of(rel);
    let plain = || {
        let mut d = plain_file_data(text);
        d.flags |= FLAG_NO_GRAMMAR;
        d
    };
    let coloured = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if let Some(nb) = notebook.as_ref() {
            crate::notebook::tokenize(nb)
        } else if let Some(grammar) = ext.and_then(grammar_for_extension) {
            tokenize(text, grammar)
        } else if let Some((id, _, syn)) = ext.and_then(crate::lang::syntax_for_extension) {
            crate::simple::lex(text, id, syn)
        } else {
            plain()
        }
    }));
    let data = coloured.unwrap_or_else(|_| plain());
    let scanned = ScannedFile {
        path: rel.to_string(),
        line_count: data.line_count() as u32,
        max_cols: data.line_cols.iter().copied().max().unwrap_or(0) as u32,
        media: None,
        byte_len,
        mtime,
    };
    (data, scanned)
}

pub fn width_percentile(line_cols: &[u16], p: f64) -> u32 {
    let mut v: Vec<u16> = line_cols.iter().copied().filter(|&c| c > 0).collect();
    if v.is_empty() {
        return 1;
    }
    v.sort_unstable();
    let idx = (((v.len() - 1) as f64) * p).floor() as usize;
    v[idx].max(1) as u32
}

pub fn mtime_of(path: &Path) -> u128 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

pub fn stamp_of(root: &Path, rel: &str) -> Option<(u128, u64)> {
    let m = std::fs::metadata(root.join(rel)).ok()?;
    let t = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some((t, m.len()))
}

pub fn read_all(root: &Path, paths: &[String]) -> Vec<Option<(FileData, ScannedFile)>> {
    let out: Vec<std::sync::Mutex<Option<(FileData, ScannedFile)>>> =
        (0..paths.len()).map(|_| std::sync::Mutex::new(None)).collect();
    read_each(root, paths, 0, || true, |i, read| *out[i].lock().unwrap() = read);
    out.into_iter().map(|m| m.into_inner().unwrap()).collect()
}

pub fn read_each(
    root: &Path,
    paths: &[String],
    spare_cores: usize,
    go_on: impl Fn() -> bool + Sync,
    done: impl Fn(usize, Option<(FileData, ScannedFile)>) + Sync,
) {
    let size = |i: usize| std::fs::metadata(root.join(&paths[i])).map(|m| m.len()).unwrap_or(0);
    each_across_cores(paths.len(), spare_cores, size, |i| {
        if go_on() {
            done(i, read_file(root, &paths[i]));
        }
    });
}

fn each_across_cores(n: usize, spare_cores: usize, weight: impl Fn(usize) -> u64, job: impl Fn(usize) + Sync) {
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    let threads = cores.saturating_sub(spare_cores).clamp(1, 16);
    if threads <= 1 || n < 8 {
        (0..n).for_each(job);
        return;
    }
    let order = heaviest_first(n, weight);
    let next = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| loop {
                let k = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let Some(&i) = order.get(k) else { break };
                job(i);
            });
        }
    });
}

// Contiguous slices per thread put rapidmesh's dozen mesh files of 1 to 2 MB on one or two
// threads, which took 2.6 s while the other threads had long finished.
fn heaviest_first(n: usize, weight: impl Fn(usize) -> u64) -> Vec<usize> {
    let mut order: Vec<(u64, usize)> = (0..n).map(|i| (weight(i), i)).collect();
    order.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    order.into_iter().map(|(_, i)| i).collect()
}

#[derive(Debug, Clone)]
pub struct Estimate {
    pub byte_len: u64,
    pub mtime: u128,
    pub binary: bool,
    pub media: Option<crate::media::Media>,
    pub line_count: u32,
    pub line_cols: Vec<u16>,
}

fn width_of(line: &str) -> u16 {
    let (cols, _) = line_metrics(line.trim_end_matches('\r'));
    cols.min(MAX_COLS) as u16
}

pub fn estimate(root: &Path, rel: &str) -> Option<Estimate> {
    let full = root.join(rel);
    let meta = std::fs::metadata(&full).ok()?;
    let byte_len = meta.len();
    let mtime = mtime_of(&full);
    let head = read_head(&full, ESTIMATE_HEAD_BYTES)?;
    let media = if crate::office::is_office(rel) {
        Some(crate::media::Media::Document { pages: 0, w: 0, h: 0 })
    } else {
        crate::media::probe(rel, &head)
    };
    if media.is_some() {
        return Some(Estimate { byte_len, mtime, binary: false, media, line_count: 0, line_cols: Vec::new() });
    }
    if byte_len > MAX_READ_BYTES || looks_binary(&head) {
        return Some(Estimate { byte_len, mtime, binary: true, media: None, line_count: 0, line_cols: Vec::new() });
    }
    if crate::notebook::is_notebook(rel) && byte_len <= MAX_READ_BYTES {
        let bytes = std::fs::read(&full).ok()?;
        if let Some(nb) = crate::notebook::parse(&String::from_utf8_lossy(&bytes)) {
            let line_cols: Vec<u16> = nb.source.lines().map(width_of).collect();
            let line_count = line_cols.len().max(1) as u32;
            return Some(Estimate { byte_len, mtime, binary: false, media: None, line_count, line_cols });
        }
    }
    let whole = head.len() as u64 >= byte_len;
    let text = String::from_utf8_lossy(&head);
    let mut lines: Vec<&str> = text.split('\n').collect();
    let one_line_longer_than_the_head = !whole && lines.len() == 1;
    if lines.last().is_some_and(|l| l.is_empty()) || (!whole && !one_line_longer_than_the_head) {
        lines.pop();
    }
    let mut line_cols: Vec<u16> = lines.iter().map(|l| width_of(l)).collect();
    let line_count = if whole {
        line_cols.len() as u32
    } else {
        let (mut bytes, mut breaks) = if one_line_longer_than_the_head {
            (head.len() as f64, 0.0)
        } else {
            (lines.iter().map(|l| l.len() + 1).sum::<usize>() as f64, lines.len() as f64)
        };
        let rest = byte_len.saturating_sub(ESTIMATE_HEAD_BYTES as u64);
        for k in 1..=ESTIMATE_WINDOWS as u64 {
            let at = ESTIMATE_HEAD_BYTES as u64 + rest * k / (ESTIMATE_WINDOWS as u64 + 1);
            if at + (ESTIMATE_WINDOW_BYTES as u64) > byte_len {
                continue;
            }
            if let Some(window) = read_at(&full, at, ESTIMATE_WINDOW_BYTES) {
                bytes += window.len() as f64;
                breaks += window.iter().filter(|&&b| b == b'\n').count() as f64;
                let text = String::from_utf8_lossy(&window);
                let mut parts: Vec<&str> = text.split('\n').collect();
                if parts.len() > 2 {
                    parts.pop();
                    line_cols.extend(parts[1..].iter().map(|l| width_of(l)));
                }
            }
        }
        ((byte_len as f64) * breaks / bytes.max(1.0)).round().max(1.0) as u32
    };
    Some(Estimate { byte_len, mtime, binary: false, media: None, line_count: line_count.max(1), line_cols })
}

pub fn estimate_all(root: &Path, paths: &[String]) -> Vec<Option<Estimate>> {
    let out: Vec<std::sync::Mutex<Option<Estimate>>> =
        (0..paths.len()).map(|_| std::sync::Mutex::new(None)).collect();
    each_across_cores(paths.len(), 0, |_| 0, |i| *out[i].lock().unwrap() = estimate(root, &paths[i]));
    out.into_iter().map(|m| m.into_inner().unwrap()).collect()
}

// A filter that drew generated files as placeholders was removed in favour of the file type
// picker, although a docs repository measured 98 percent generated by line count.
pub fn list_files(root: &Path) -> Result<Vec<String>, ScanError> {
    if !root.is_dir() {
        return Err(ScanError::NotADirectory(root.to_path_buf()));
    }
    match git_listed_files(root) {
        Some(v) => Ok(v),
        None => walk_without_git(root),
    }
}

pub fn list_files_under(root: &Path, dir: &str) -> Vec<String> {
    let listed = if dir.is_empty() {
        list_files(root).unwrap_or_default()
    } else {
        let out = process::git(root)
            .args(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--"])
            .arg(dir)
            .output();
        match out {
            Ok(out) if out.status.success() => out
                .stdout
                .split(|&b| b == 0)
                .filter(|s| !s.is_empty())
                .map(|s| String::from_utf8_lossy(s).into_owned())
                .collect(),
            _ => walk_without_git(&root.join(dir))
                .unwrap_or_default()
                .into_iter()
                .map(|p| format!("{dir}/{p}"))
                .collect(),
        }
    };
    listed.into_iter().filter(|p| root.join(p).is_file()).collect()
}

pub(crate) fn git_stdin(root: &Path, args: &[&str], paths: &[String], sep: u8) -> Option<Vec<u8>> {
    if paths.is_empty() {
        return None;
    }
    let mut child = process::git(root)
        .args(args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;

    let stdin = child.stdin.take();
    let mut buf = Vec::with_capacity(paths.iter().map(|p| p.len() + 1).sum());
    for p in paths {
        buf.extend_from_slice(p.as_bytes());
        buf.push(sep);
    }
    let writer = std::thread::spawn(move || {
        if let Some(mut s) = stdin {
            use std::io::Write;
            let _ = s.write_all(&buf);
            let _ = s.flush();
        }
    });

    let out = child.wait_with_output().ok();
    let _ = writer.join();
    out.map(|o| o.stdout)
}

pub fn ignored_paths(root: &Path, paths: &[String]) -> HashSet<String> {
    let mut out = HashSet::new();
    let Some(stdout) = git_stdin(root, &["check-ignore", "--stdin", "-z"], paths, 0) else {
        return out;
    };
    for field in stdout.split(|&b| b == 0) {
        if field.is_empty() {
            continue;
        }
        out.insert(String::from_utf8_lossy(field).into_owned());
    }
    out
}


#[cfg(test)]
mod tests {
    use super::*;

    const WIDTHS_OF_THE_TYPESCRIPT_TEST: &[(&[u16], f64, u32)] = &[
        (&[0, 0, 20, 22, 24, 21, 23, 20, 22, 300], 0.9, 24),
        (&[5, 1, 3, 2, 4, 0, 7, 6, 9, 8, 10], 0.9, 9),
        (&[3, 1, 2], 0.5, 2),
        (&[], 0.9, 1),
        (&[0, 0], 0.9, 1),
    ];

    #[test]
    fn width_percentile_agrees_with_width_percentile_in_synth_ts() {
        for &(cols, p, expected) in WIDTHS_OF_THE_TYPESCRIPT_TEST {
            assert_eq!(width_percentile(cols, p), expected, "{cols:?} at {p}");
        }
    }

    #[test]
    fn an_estimate_is_exact_for_a_small_file_and_close_for_a_large_one() {
        let dir = std::env::temp_dir().join(format!("sanity-estimate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("small.rs"), "fn a() {}\n\tlet x = 1;\n").unwrap();
        let big: String = (0..5000).map(|i| format!("line number {i:05} of the file\n")).collect();
        std::fs::write(dir.join("big.txt"), &big).unwrap();
        std::fs::write(dir.join("one.json"), format!("[{}]", "1,".repeat(20000))).unwrap();
        std::fs::write(dir.join("blob.bin"), [0u8, 1, 2, 3]).unwrap();

        let small = estimate(&dir, "small.rs").unwrap();
        assert_eq!(small.line_count, 2);
        assert_eq!(small.line_cols, vec![9, 14]);
        let big = estimate(&dir, "big.txt").unwrap();
        assert!((big.line_count as i64 - 5000).abs() <= 5, "{} lines", big.line_count);
        assert_eq!(estimate(&dir, "one.json").unwrap().line_count, 1);
        assert!(estimate(&dir, "blob.bin").unwrap().binary);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_notebook_is_read_as_its_cells() {
        let dir = std::env::temp_dir().join("sanity-notebook-scan-test");
        std::fs::create_dir_all(&dir).unwrap();
        let long = "A".repeat(4000);
        let doc = format!(
            r#"{{"cells": [
                 {{"cell_type": "markdown", "source": ["Heading of a cell\n"]}},
                 {{"cell_type": "code", "source": ["import numpy as np\n", "x = 1\n"],
                   "outputs": [{{"output_type": "display_data",
                                "data": {{"image/png": "{long}"}}}}]}}
               ], "metadata": {{"language_info": {{"file_extension": ".py"}}}}}}"#
        );
        std::fs::write(dir.join("nb.ipynb"), doc).unwrap();

        let (data, scanned) = read_file(&dir, "nb.ipynb").expect("reads");
        assert_eq!(scanned.line_count, 5, "heading, blank, two lines of code, one output");
        assert!(scanned.max_cols < 40, "no base64 line survived: {} columns", scanned.max_cols);
        assert!(data.validate().is_ok());
        let last = data.line_count() - 1;
        let s0 = data.span_start[last] as usize;
        let s1 = data.span_start[last + 1] as usize;
        assert_eq!(s1 - s0, 1);
        assert_eq!(crate::wire::span_kind(data.spans[s0]), Kind::Comment as u8);
        assert_eq!(estimate(&dir, "nb.ipynb").unwrap().line_count, scanned.line_count);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_ignored_list_is_capped_and_says_how_many_there_were() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap();
        let (few, total) = git_ignored_files(root, 5);
        assert!(total > 5, "expected ignored files in the repository, got {total}");
        assert_eq!(few.len(), 5);
        assert!(few.iter().all(|p| !p.is_empty()));
        let (none, same) = git_ignored_files(root, 0);
        assert!(none.is_empty());
        assert_eq!(same, total);
    }

    #[test]
    fn git_reports_ignored_paths_and_leaves_tracked_ones() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap();
        if !root.join(".git").exists() {
            return;
        }
        let probe = vec![
            "target/debug/whatever".to_string(),
            "crates/sanity-core/src/scan.rs".to_string(),
        ];
        let ignored = ignored_paths(root, &probe);
        assert!(ignored.contains("target/debug/whatever"), "target should be ignored");
        assert!(!ignored.contains("crates/sanity-core/src/scan.rs"), "source is not ignored");
    }

    #[test]
    fn a_path_list_larger_than_a_pipe_is_answered() {
        let dir = std::env::temp_dir().join(format!("sanity-ignore-many-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(process::git(&dir).args(["init", "-q"]).output().unwrap().status.success());
        std::fs::write(dir.join(".gitignore"), "*.tmp\n").unwrap();
        let paths: Vec<String> = (0..20_000).map(|i| format!("build/output-{i:05}.tmp")).collect();
        let (tx, rx) = std::sync::mpsc::channel();
        let (root, asked) = (dir.clone(), paths.clone());
        std::thread::spawn(move || tx.send(ignored_paths(&root, &asked).len()).unwrap());
        let answered = rx.recv_timeout(std::time::Duration::from_secs(60)).expect("git answered");
        assert_eq!(answered, paths.len());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_heaviest_jobs_are_started_first() {
        assert_eq!(heaviest_first(5, |i| [3, 9, 1, 9, 5][i]), vec![1, 3, 4, 0, 2]);
    }

    #[test]
    fn a_picture_is_media_although_its_bytes_look_binary() {
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&64u32.to_be_bytes());
        png.extend_from_slice(&32u32.to_be_bytes());
        assert!(looks_binary(&png));
        let (_, scanned) = data_from_bytes("a.png", &png, png.len() as u64, 0);
        assert_eq!(scanned.media, Some(crate::media::Media::Image { w: 64, h: 32 }));
    }

    #[test]
    fn an_empty_list_asks_git_nothing() {
        assert!(ignored_paths(Path::new(env!("CARGO_MANIFEST_DIR")), &[]).is_empty());
    }
    use crate::wire::{span_col, span_kind, span_len};

    #[test]
    fn tabs_expand_to_the_next_stop() {
        assert_eq!(line_metrics("\tx"), (5, 4));
        assert_eq!(line_metrics("  \tx"), (5, 4));
        assert_eq!(line_metrics("ab\tc"), (5, 0));
        assert_eq!(line_metrics("    let x = 1;"), (14, 4));
    }

    #[test]
    fn blank_and_whitespace_lines_have_no_indent() {
        assert_eq!(line_metrics(""), (0, 0));
        assert_eq!(line_metrics("   "), (3, 0));
    }

    #[test]
    fn multibyte_counts_as_characters_not_bytes() {
        assert_eq!(line_metrics("a\u{e4}\u{f6}\u{fc}").0, 4);
    }

    #[test]
    fn plain_data_is_valid_and_indexes_line_up() {
        let f = plain_file_data("fn main() {\n\n    let x = 1;\n}\n");
        f.validate().unwrap();
        assert_eq!(f.line_count(), 4);
        assert_eq!(f.line_cols.as_slice(), &[11, 0, 14, 1]);
        assert_eq!(f.line_indent.as_slice(), &[0, 0, 4, 0]);
        assert_eq!(f.span_start[1], f.span_start[2]);
        let s = f.spans[f.span_start[2] as usize];
        assert_eq!(span_col(s), 4);
        assert_eq!(span_len(s), 10);
        assert_eq!(span_kind(s), Kind::Plain as u8);
    }

    #[test]
    fn a_very_long_line_is_clipped_and_flagged() {
        let text = "x".repeat(MAX_COLS as usize + 500);
        let f = plain_file_data(&text);
        f.validate().unwrap();
        assert_eq!(f.line_cols[0] as u32, MAX_COLS);
        assert!(f.flags & FLAG_TRUNCATED != 0);
        assert!(f.spans.iter().all(|&s| span_len(s) <= MAX_SPAN_LEN));
        let covered: u32 = f.spans.iter().map(|&s| span_len(s)).sum();
        assert_eq!(covered, MAX_COLS);
    }

    #[test]
    fn binary_is_detected_by_nul() {
        assert!(looks_binary(b"\x7fELF\0\0\0"));
        assert!(!looks_binary(b"fn main() {}\n"));
    }

    #[test]
    fn empty_file_is_valid() {
        let f = plain_file_data("");
        f.validate().unwrap();
        assert_eq!(f.line_count(), 0);
    }

    #[test]
    fn crlf_does_not_leak_into_the_metrics() {
        let f = plain_file_data("a\r\nbb\r\n");
        assert_eq!(f.line_cols.as_slice(), &[1, 2]);
    }

    #[test]
    fn listing_under_a_moved_directory() {
        let dir = std::env::temp_dir().join(format!("sanity-under-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("a/sub")).unwrap();
        std::fs::write(dir.join("a/one.rs"), "x\n").unwrap();
        std::fs::write(dir.join("a/sub/two.rs"), "y\n").unwrap();
        std::fs::write(dir.join("keep.rs"), "z\n").unwrap();
        let git = |args: &[&str]| {
            process::git(&dir).args(args).output().unwrap();
        };
        git(&["init", "-q"]);
        git(&["add", "-A"]);
        git(&["-c", "user.email=x@y", "-c", "user.name=x", "commit", "-qm", "init"]);
        std::fs::rename(dir.join("a"), dir.join("b")).unwrap();

        assert!(list_files_under(&dir, "a").is_empty());
        let mut moved = list_files_under(&dir, "b");
        moved.sort();
        assert_eq!(moved, vec!["b/one.rs", "b/sub/two.rs"]);
        let mut all = list_files_under(&dir, "");
        all.sort();
        assert_eq!(all, vec!["b/one.rs", "b/sub/two.rs", "keep.rs"]);
        std::fs::remove_dir_all(&dir).ok();
    }
}
