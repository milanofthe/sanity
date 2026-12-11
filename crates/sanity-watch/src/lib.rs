mod constants;

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use notify::event::ModifyKind;
use notify::{Event, EventKind, RecursiveMode, Watcher as _};
use serde::Serialize;

use constants::{MAX_HOLD, QUIET};

#[derive(Debug, Clone, Default, Serialize)]
pub struct Batch {
    pub changed: Vec<String>,
    pub removed: Vec<String>,
    #[serde(skip)]
    pub dirs: Vec<String>,
}

impl Batch {
    pub fn is_empty(&self) -> bool {
        self.changed.is_empty() && self.removed.is_empty() && self.dirs.is_empty()
    }
}

#[derive(Debug, Default)]
pub struct Debounce {
    paths: HashSet<PathBuf>,
    structural: HashSet<PathBuf>,
    resync: bool,
    first: Option<Instant>,
    last: Option<Instant>,
}

impl Debounce {
    pub fn push_path(&mut self, path: PathBuf, now: Instant) {
        self.paths.insert(path);
        self.mark(now);
    }

    pub fn push_structural(&mut self, path: PathBuf, now: Instant) {
        self.structural.insert(path.clone());
        self.push_path(path, now);
    }

    pub fn push_resync(&mut self, now: Instant) {
        self.resync = true;
        self.mark(now);
    }

    fn mark(&mut self, now: Instant) {
        if self.first.is_none() {
            self.first = Some(now);
        }
        self.last = Some(now);
    }

    pub fn pending(&self) -> bool {
        self.first.is_some()
    }

    pub fn ready(&self, now: Instant) -> bool {
        let (Some(first), Some(last)) = (self.first, self.last) else { return false };
        now.duration_since(last) >= QUIET || now.duration_since(first) >= MAX_HOLD
    }

    pub fn wait(&self, now: Instant) -> Option<Duration> {
        let (first, last) = (self.first?, self.last?);
        let till_quiet = QUIET.saturating_sub(now.duration_since(last));
        let till_hold = MAX_HOLD.saturating_sub(now.duration_since(first));
        Some(till_quiet.min(till_hold))
    }

    pub fn take(&mut self, root: &Path) -> Batch {
        let mut batch = Batch::default();
        for path in self.paths.drain() {
            let Some(rel) = relative(root, &path) else { continue };
            if path.is_file() {
                batch.changed.push(rel);
            } else if path.is_dir() {
                if self.structural.contains(&path) {
                    batch.dirs.push(rel);
                }
            } else {
                batch.removed.push(rel);
            }
        }
        if std::mem::take(&mut self.resync) {
            batch.dirs = vec![String::new()];
        }
        self.structural.clear();
        batch.changed.sort();
        batch.removed.sort();
        batch.dirs.sort();
        self.first = None;
        self.last = None;
        batch
    }
}

pub fn relative(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    if rel.as_os_str().is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    for c in rel.components() {
        match c {
            Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
            _ => return None,
        }
    }
    Some(parts.join("/"))
}

pub fn is_under(dir: &str, path: &str) -> bool {
    dir.is_empty()
        || (path.len() > dir.len() && path.starts_with(dir) && path.as_bytes()[dir.len()] == b'/')
}

pub fn reconcile<'a>(
    listed: Vec<String>,
    held: impl Iterator<Item = &'a str>,
) -> (Vec<String>, Vec<String>) {
    let present: HashSet<&str> = listed.iter().map(String::as_str).collect();
    let gone: Vec<String> = held.filter(|p| !present.contains(p)).map(str::to_owned).collect();
    (listed, gone)
}

#[derive(Debug, Default, Clone)]
pub struct DirIndex {
    counts: HashMap<String, usize>,
}

impl DirIndex {
    pub fn add(&mut self, file: &str) {
        for dir in ancestors(file) {
            *self.counts.entry(dir.to_owned()).or_insert(0) += 1;
        }
    }

    pub fn remove(&mut self, file: &str) {
        for dir in ancestors(file) {
            if let Some(n) = self.counts.get_mut(dir) {
                *n -= 1;
                if *n == 0 {
                    self.counts.remove(dir);
                }
            }
        }
    }

    pub fn holds(&self, dir: &str) -> bool {
        self.counts.contains_key(dir)
    }
}

fn ancestors(file: &str) -> impl Iterator<Item = &str> {
    file.match_indices('/').map(move |(i, _)| &file[..i])
}

pub struct Watch {
    _watcher: notify::RecommendedWatcher,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

fn explain(e: notify::Error) -> String {
    #[cfg(target_os = "linux")]
    if matches!(e.kind, notify::ErrorKind::MaxFilesWatch) {
        return "the system ran out of file watches, so changes to this folder \
                will not be noticed; raise fs.inotify.max_user_watches"
            .into();
    }
    e.to_string()
}

fn in_git_dir(rel: &str) -> bool {
    rel == ".git" || rel.starts_with(".git/")
}

pub fn start<E>(root: PathBuf, emit: E) -> Result<Watch, String>
where
    E: Fn(Batch) + Send + 'static,
{
    let (tx, rx) = mpsc::channel::<notify::Result<Event>>();
    let mut watcher = notify::recommended_watcher(move |res| {
        let _ = tx.send(res);
    })
    .map_err(explain)?;

    watcher.watch(&root, RecursiveMode::Recursive).map_err(explain)?;

    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let thread_stop = stop.clone();
    let thread_root = root.clone();

    std::thread::Builder::new()
        .name("sanity-watch".into())
        .spawn(move || {
            let mut pending = Debounce::default();
            loop {
                if thread_stop.load(std::sync::atomic::Ordering::Relaxed) {
                    return;
                }
                let received = match pending.wait(Instant::now()) {
                    Some(timeout) => rx.recv_timeout(timeout),
                    None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
                };
                match received {
                    Ok(Ok(event)) => {
                        let now = Instant::now();
                        if event.need_rescan() {
                            pending.push_resync(now);
                        }
                        let structural = matches!(
                            event.kind,
                            EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(_))
                        );
                        for path in event.paths {
                            let Some(rel) = relative(&thread_root, &path) else { continue };
                            if in_git_dir(&rel) {
                                continue;
                            }
                            if structural {
                                pending.push_structural(path, now);
                            } else {
                                pending.push_path(path, now);
                            }
                        }
                    }
                    Ok(Err(_)) => pending.push_resync(Instant::now()),
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return,
                }
                if pending.pending() && pending.ready(Instant::now()) {
                    let batch = pending.take(&thread_root);
                    if !batch.is_empty() {
                        let already_whole = batch.dirs.iter().any(String::is_empty);
                        let sent = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| emit(batch)));
                        if sent.is_err() && !already_whole {
                            pending.push_resync(Instant::now());
                        }
                    }
                }
            }
        })
        .map_err(|e| e.to_string())?;

    Ok(Watch { _watcher: watcher, stop })
}

#[derive(Default)]
pub struct WatchSlot(pub Mutex<Option<Watch>>);

#[cfg(test)]
mod tests {
    use super::*;

    const FSEVENTS_ARM: Duration = Duration::from_millis(400);

    #[test]
    fn only_the_git_directory_is_left_out() {
        assert!(in_git_dir(".git") && in_git_dir(".git/index"));
        assert!(!in_git_dir(".github/workflows/checks.yml") && !in_git_dir("src/.git-keep"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn running_out_of_watches_names_the_limit_that_ran_out() {
        let e = explain(notify::Error::new(notify::ErrorKind::MaxFilesWatch));
        assert!(e.contains("fs.inotify.max_user_watches"), "{e}");
    }

    #[test]
    fn every_other_failure_is_passed_through_as_it_came() {
        let e = explain(notify::Error::path_not_found());
        assert_eq!(e, notify::Error::path_not_found().to_string());
    }

    #[test]
    fn paths_relativise_with_forward_slashes() {
        let root = Path::new("/tmp/repo");
        assert_eq!(relative(root, Path::new("/tmp/repo/src/a.rs")).as_deref(), Some("src/a.rs"));
        assert_eq!(relative(root, Path::new("/tmp/repo/a.rs")).as_deref(), Some("a.rs"));
        assert_eq!(relative(root, Path::new("/tmp/repo")), None);
        assert_eq!(relative(root, Path::new("/tmp/other/a.rs")), None);
    }

    #[test]
    fn a_quiet_gap_releases_the_batch() {
        let t0 = Instant::now();
        let mut d = Debounce::default();
        d.push_path(PathBuf::from("/tmp/repo/a.rs"), t0);
        assert!(!d.ready(t0 + Duration::from_millis(50)));
        d.push_path(PathBuf::from("/tmp/repo/b.rs"), t0 + Duration::from_millis(50));
        assert!(!d.ready(t0 + Duration::from_millis(100)));
        assert!(d.ready(t0 + Duration::from_millis(50) + QUIET));
    }

    #[test]
    fn a_continuous_stream_is_released_by_the_hold() {
        let t0 = Instant::now();
        let mut d = Debounce::default();
        for i in 0..200 {
            let now = t0 + Duration::from_millis(i * 10);
            d.push_path(PathBuf::from(format!("/tmp/repo/f{i}.rs")), now);
            if d.ready(now) {
                assert!(now.duration_since(t0) >= MAX_HOLD);
                return;
            }
        }
        panic!("the hold never released the batch");
    }

    #[test]
    fn waiting_never_overshoots_either_deadline() {
        let t0 = Instant::now();
        let mut d = Debounce::default();
        assert_eq!(d.wait(t0), None);
        d.push_path(PathBuf::from("/tmp/repo/a.rs"), t0);
        assert_eq!(d.wait(t0), Some(QUIET));
        let late = t0 + MAX_HOLD - Duration::from_millis(20);
        d.push_path(PathBuf::from("/tmp/repo/b.rs"), late);
        assert_eq!(d.wait(late), Some(Duration::from_millis(20)));
    }

    #[test]
    fn taking_a_batch_classifies_and_resets() {
        let dir = std::env::temp_dir().join(format!("sanity-watch-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/there.rs"), b"fn main() {}\n").unwrap();

        let mut d = Debounce::default();
        let now = Instant::now();
        d.push_path(dir.join("src/there.rs"), now);
        d.push_path(dir.join("src/gone.rs"), now);

        let batch = d.take(&dir);
        assert_eq!(batch.changed, vec!["src/there.rs"]);
        assert_eq!(batch.removed, vec!["src/gone.rs"]);

        assert!(!d.pending());
        assert!(d.take(&dir).is_empty());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn writing_a_file_produces_one_batch() {
        let dir = std::env::temp_dir().join(format!("sanity-live-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/a.rs"), b"fn main() {}\n").unwrap();
        let dir = dir.canonicalize().unwrap();

        let (tx, rx) = mpsc::channel::<Batch>();
        let watch = start(dir.clone(), move |b| {
            let _ = tx.send(b);
        })
        .expect("the watch has to start");

        std::thread::sleep(FSEVENTS_ARM);
        std::fs::write(dir.join("src/a.rs"), b"fn main() { println!(); }\n").unwrap();

        let batch = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("a write has to produce a batch");
        assert!(
            batch.changed.contains(&"src/a.rs".to_string()),
            "the written file has to be in the batch: {batch:?}"
        );

        drop(watch);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_panicking_handler_does_not_end_the_watch() {
        let dir = std::env::temp_dir().join(format!("sanity-panic-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.txt"), b"a\n").unwrap();
        let dir = dir.canonicalize().unwrap();

        let (tx, rx) = mpsc::channel::<Batch>();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let watch = start(dir.clone(), move |b| {
            if calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                panic!("the first batch panics, on purpose");
            }
            let _ = tx.send(b);
        })
        .expect("the watch has to start");

        std::thread::sleep(FSEVENTS_ARM);
        std::fs::write(dir.join("a.txt"), b"a again\n").unwrap();
        let resync = rx.recv_timeout(Duration::from_secs(5)).expect("the lost batch is made good");
        assert_eq!(resync.dirs, vec![String::new()], "by comparing the whole folder: {resync:?}");

        std::fs::write(dir.join("b.txt"), b"b\n").unwrap();
        let next = rx.recv_timeout(Duration::from_secs(5)).expect("the watch is still running");
        assert!(next.changed.iter().any(|p| p.ends_with("b.txt")), "{next:?}");

        drop(watch);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_burst_of_writes_arrives_as_few_batches() {
        let dir = std::env::temp_dir().join(format!("sanity-burst-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();

        let (tx, rx) = mpsc::channel::<Batch>();
        let watch = start(dir.clone(), move |b| {
            let _ = tx.send(b);
        })
        .expect("the watch has to start");
        std::thread::sleep(FSEVENTS_ARM);

        for i in 0..20 {
            std::fs::write(dir.join(format!("f{i}.txt")), b"x\n").unwrap();
        }

        let mut batches = 0;
        let mut seen = HashSet::new();
        while let Ok(b) = rx.recv_timeout(Duration::from_secs(2)) {
            batches += 1;
            for p in b.changed {
                seen.insert(p);
            }
        }

        assert_eq!(seen.len(), 20, "every write has to be reported: {seen:?}");
        assert!(batches <= 3, "twenty writes came as {batches} batches, not a handful");

        drop(watch);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_directory_that_appeared_is_reconciled_and_a_touched_one_is_not() {
        let dir = std::env::temp_dir().join(format!("sanity-dirs-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(dir.join("moved/in")).unwrap();
        std::fs::create_dir_all(dir.join("touched")).unwrap();
        let now = Instant::now();
        let mut d = Debounce::default();
        d.push_structural(dir.join("moved"), now);
        d.push_path(dir.join("touched"), now);
        d.push_structural(dir.join("old"), now);
        let batch = d.take(&dir);
        assert_eq!(batch.dirs, vec!["moved"]);
        assert_eq!(batch.removed, vec!["old"]);
        assert!(batch.changed.is_empty());
        d.push_path(dir.join("moved"), now);
        assert!(d.take(&dir).dirs.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_rescan_reconciles_the_whole_folder() {
        let now = Instant::now();
        let mut d = Debounce::default();
        d.push_resync(now);
        assert!(d.pending());
        assert!(!d.ready(now));
        assert!(d.ready(now + QUIET));
        let batch = d.take(Path::new("/tmp/repo-none"));
        assert_eq!(batch.dirs, vec![String::new()]);
        assert!(!batch.is_empty());
        assert!(d.take(Path::new("/tmp/repo-none")).is_empty());
    }

    #[test]
    fn under_means_inside_not_sharing_a_prefix() {
        assert!(is_under("a", "a/b.rs"));
        assert!(is_under("a", "a/b/c.rs"));
        assert!(!is_under("a", "ab/c.rs"));
        assert!(!is_under("a", "a"));
        assert!(is_under("", "anything.rs"));
    }

    #[test]
    fn reconciling_reports_what_is_there_and_what_went() {
        let held = ["d/keep.rs", "d/gone.rs", "d/sub/gone.rs"];
        let (changed, gone) =
            reconcile(vec!["d/keep.rs".into(), "d/new.rs".into()], held.iter().copied());
        assert_eq!(changed, vec!["d/keep.rs", "d/new.rs"]);
        assert_eq!(gone, vec!["d/gone.rs", "d/sub/gone.rs"]);
    }

    #[test]
    fn the_dir_index_counts_files_per_directory() {
        let mut ix = DirIndex::default();
        ix.add("a/b/c.rs");
        ix.add("a/d.rs");
        assert!(ix.holds("a") && ix.holds("a/b"));
        assert!(!ix.holds("a/b/c.rs") && !ix.holds("b"));
        ix.remove("a/b/c.rs");
        assert!(ix.holds("a") && !ix.holds("a/b"));
        ix.remove("a/d.rs");
        assert!(!ix.holds("a"));
    }

    #[test]
    fn moving_a_directory_asks_for_it_to_be_listed() {
        let dir = std::env::temp_dir().join(format!("sanity-move-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(dir.join("a/sub")).unwrap();
        for f in ["a/one.rs", "a/two.rs", "a/sub/three.rs"] {
            std::fs::write(dir.join(f), b"x\n").unwrap();
        }
        let dir = dir.canonicalize().unwrap();

        let (tx, rx) = mpsc::channel::<Batch>();
        let watch = start(dir.clone(), move |b| {
            let _ = tx.send(b);
        })
        .expect("the watch has to start");
        std::thread::sleep(FSEVENTS_ARM);
        std::fs::rename(dir.join("a"), dir.join("b")).unwrap();

        let mut dirs = HashSet::new();
        let mut removed = HashSet::new();
        while let Ok(b) = rx.recv_timeout(Duration::from_secs(2)) {
            dirs.extend(b.dirs);
            removed.extend(b.removed);
        }
        assert!(dirs.contains("b"), "the directory moved in has to be listed: {dirs:?}");
        assert!(removed.contains("a"), "the directory moved away has to be gone: {removed:?}");

        drop(watch);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn duplicate_events_for_one_save_collapse() {
        let mut d = Debounce::default();
        let now = Instant::now();
        for _ in 0..5 {
            d.push_path(PathBuf::from("/tmp/repo-none/src/a.rs"), now);
        }
        assert_eq!(d.paths.len(), 1);
    }
}
