use std::collections::HashMap;
use std::path::Path;
use crate::process;

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct Commit {
    pub sha: String,
    pub time: i64,
    pub author: String,
    pub subject: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Side {
    Commit(String),
    Live,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Source {
    Blob(String),
    Disk,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Step {
    pub changed: Vec<(String, Source)>,
    pub removed: Vec<String>,
}

fn git(root: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let out = process::git(root).args(args).output().ok()?;
    out.status.success().then_some(out.stdout)
}

pub fn commits(root: &Path, skip: usize, limit: usize) -> Vec<Commit> {
    let skip = format!("--skip={skip}");
    let limit = format!("--max-count={limit}");
    let Some(out) = git(
        root,
        &["log", "--first-parent", "-z", "--format=%H%x1f%ct%x1f%an%x1f%s", &skip, &limit],
    ) else {
        return Vec::new();
    };
    out.split(|&b| b == 0)
        .filter(|r| !r.is_empty())
        .filter_map(|r| {
            let r = String::from_utf8_lossy(r);
            let mut f = r.split('\u{1f}');
            Some(Commit {
                sha: f.next()?.trim().to_string(),
                time: f.next()?.parse().ok()?,
                author: f.next()?.to_string(),
                subject: f.next().unwrap_or("").to_string(),
            })
        })
        .collect()
}

fn raw_diff(out: &[u8]) -> Vec<(u8, String, String)> {
    let mut fields = out.split(|&b| b == 0);
    let mut rows = Vec::new();
    while let Some(meta) = fields.next() {
        if meta.is_empty() {
            continue;
        }
        let Some(path) = fields.next() else { break };
        let meta = String::from_utf8_lossy(meta);
        let parts: Vec<&str> = meta.trim_start_matches(':').split(' ').collect();
        let [_old_mode, _new_mode, _old_blob, new_blob, status, ..] = parts.as_slice() else {
            continue;
        };
        let status = status.as_bytes().first().copied().unwrap_or(b'M');
        rows.push((status, new_blob.to_string(), String::from_utf8_lossy(path).into_owned()));
    }
    rows
}

fn untracked(root: &Path) -> Vec<String> {
    git(root, &["ls-files", "-z", "--others", "--exclude-standard"])
        .map(|out| {
            out.split(|&b| b == 0)
                .filter(|s| !s.is_empty())
                .map(|s| String::from_utf8_lossy(s).into_owned())
                .collect()
        })
        .unwrap_or_default()
}

pub fn step(root: &Path, from: &Side, to: &Side) -> Option<Step> {
    let mut s = Step::default();
    let rows = match (from, to) {
        (Side::Live, Side::Live) => return Some(s),
        (Side::Commit(a), Side::Commit(b)) => {
            raw_diff(&git(root, &["diff", "--raw", "-z", "--no-renames", "--no-abbrev", a, b])?)
        }
        (Side::Live, Side::Commit(c)) => {
            raw_diff(&git(root, &["diff", "-R", "--raw", "-z", "--no-renames", "--no-abbrev", c])?)
        }
        (Side::Commit(c), Side::Live) => {
            raw_diff(&git(root, &["diff", "--raw", "-z", "--no-renames", "--no-abbrev", c])?)
        }
    };
    let to_disk = *to == Side::Live;
    for (status, blob, path) in rows {
        if status == b'D' {
            s.removed.push(path);
        } else if to_disk {
            s.changed.push((path, Source::Disk));
        } else {
            s.changed.push((path, Source::Blob(blob)));
        }
    }
    match (from, to) {
        (Side::Live, Side::Commit(_)) => s.removed.extend(untracked(root)),
        (Side::Commit(_), Side::Live) => {
            s.changed.extend(untracked(root).into_iter().map(|p| (p, Source::Disk)));
        }
        _ => {}
    }
    s.changed.sort_by(|a, b| a.0.cmp(&b.0));
    s.removed.sort();
    Some(s)
}

pub fn blobs(root: &Path, ids: &[String]) -> HashMap<String, Vec<u8>> {
    let mut out = HashMap::new();
    let Some(all) = crate::scan::git_stdin(root, &["cat-file", "--batch"], ids, b'\n') else {
        return out;
    };
    let mut at = 0usize;
    while at < all.len() {
        let Some(nl) = all[at..].iter().position(|&b| b == b'\n') else { break };
        let header = String::from_utf8_lossy(&all[at..at + nl]).into_owned();
        at += nl + 1;
        let parts: Vec<&str> = header.split(' ').collect();
        let [sha, _kind, size] = parts.as_slice() else { continue };
        let Ok(size) = size.parse::<usize>() else { continue };
        if at + size > all.len() {
            break;
        }
        out.insert(sha.to_string(), all[at..at + size].to_vec());
        at += size + 1;
    }
    out
}

pub fn file_at(root: &Path, sha: &str, path: &str) -> Option<Vec<u8>> {
    git(root, &["cat-file", "blob", &format!("{sha}:{path}")])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("sanity-history-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let run = |args: &[&str]| {
            let ok = process::git(&dir).args(args).output().unwrap().status.success();
            assert!(ok, "git {args:?}");
        };
        let commit = |msg: &str| {
            run(&["add", "-A"]);
            run(&["-c", "user.email=x@y", "-c", "user.name=Ada", "commit", "-qm", msg]);
        };
        run(&["init", "-q"]);
        std::fs::write(dir.join("a.rs"), "fn a() {}\n").unwrap();
        commit("first");
        std::fs::write(dir.join("a.rs"), "fn a() { 1 }\n").unwrap();
        std::fs::write(dir.join("b.rs"), "fn b() {}\n").unwrap();
        commit("second");
        std::fs::remove_file(dir.join("a.rs")).unwrap();
        commit("third");
        std::fs::write(dir.join("b.rs"), "fn b() { 2 }\n").unwrap();
        std::fs::write(dir.join("new.rs"), "fn n() {}\n").unwrap();
        dir
    }

    #[test]
    fn walking_the_history_forwards_and_back() {
        let dir = repo("walk");
        let log = commits(&dir, 0, 10);
        assert_eq!(log.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), ["third", "second", "first"]);
        assert_eq!(log[0].author, "Ada");
        let [third, second, first] = [&log[0].sha, &log[1].sha, &log[2].sha].map(|s| Side::Commit(s.clone()));

        let s = step(&dir, &first, &third).unwrap();
        assert_eq!(s.removed, ["a.rs"]);
        assert_eq!(s.changed.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>(), ["b.rs"]);

        let s = step(&dir, &third, &second).unwrap();
        assert_eq!(s.removed, Vec::<String>::new());
        assert_eq!(s.changed.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>(), ["a.rs"]);
        let s = step(&dir, &second, &first).unwrap();
        assert_eq!(s.removed, ["b.rs"]);

        let Source::Blob(id) = &step(&dir, &third, &second).unwrap().changed[0].1 else { panic!() };
        let got = blobs(&dir, std::slice::from_ref(id));
        assert_eq!(got[id], b"fn a() { 1 }\n");
        let Side::Commit(sha) = &second else { panic!() };
        assert_eq!(file_at(&dir, sha, "a.rs").unwrap(), b"fn a() { 1 }\n");
        assert_eq!(file_at(&dir, sha, "nope.rs"), None);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn stepping_between_the_working_tree_and_a_commit() {
        let dir = repo("live");
        let log = commits(&dir, 0, 10);
        let third = Side::Commit(log[0].sha.clone());

        let into = step(&dir, &Side::Live, &third).unwrap();
        assert_eq!(into.removed, ["new.rs"]);
        assert!(matches!(&into.changed[..], [(p, Source::Blob(_))] if p == "b.rs"));

        let out = step(&dir, &third, &Side::Live).unwrap();
        assert_eq!(out.removed, Vec::<String>::new());
        assert_eq!(
            out.changed,
            vec![("b.rs".to_string(), Source::Disk), ("new.rs".to_string(), Source::Disk)],
        );
        assert_eq!(step(&dir, &Side::Live, &Side::Live), Some(Step::default()));
        std::fs::remove_dir_all(&dir).ok();
    }

    fn truth(dir: &Path, side: &Side) -> std::collections::BTreeMap<String, Vec<u8>> {
        let mut out = std::collections::BTreeMap::new();
        match side {
            Side::Commit(c) => {
                let list = git(dir, &["ls-tree", "-r", "-z", "--name-only", c]).unwrap();
                for p in list.split(|&b| b == 0).filter(|p| !p.is_empty()) {
                    let p = String::from_utf8_lossy(p).into_owned();
                    let body = file_at(dir, c, &p).unwrap();
                    out.insert(p, body);
                }
            }
            Side::Live => {
                let mut todo = vec![dir.to_path_buf()];
                while let Some(d) = todo.pop() {
                    for e in std::fs::read_dir(&d).unwrap().flatten() {
                        let path = e.path();
                        if path.file_name().is_some_and(|n| n == ".git") {
                            continue;
                        }
                        if path.is_dir() {
                            todo.push(path);
                        } else {
                            let rel = path.strip_prefix(dir).unwrap().to_string_lossy().into_owned();
                            out.insert(rel, std::fs::read(&path).unwrap());
                        }
                    }
                }
            }
        }
        out
    }

    #[test]
    fn jumping_through_the_history_lands_where_walking_does() {
        let dir = std::env::temp_dir().join(format!("sanity-history-jumps-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let run = |args: &[&str]| {
            let ok = process::git(&dir).args(args).output().unwrap().status.success();
            assert!(ok, "git {args:?}");
        };
        run(&["init", "-q"]);
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let mut next = |n: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % n
        };
        let names = ["a.rs", "b.rs", "c.py", "src/d.rs", "src/e.rs", "src/deep/f.md", "g.txt"];
        for i in 0..14 {
            for _ in 0..1 + next(3) {
                let name = names[next(names.len() as u64) as usize];
                let path = dir.join(name);
                if path.exists() && next(3) == 0 {
                    std::fs::remove_file(&path).unwrap();
                } else {
                    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                    std::fs::write(&path, format!("// {name} in commit {i}\n{}\n", "x".repeat(next(40) as usize))).unwrap();
                }
            }
            run(&["add", "-A"]);
            run(&["-c", "user.email=x@y", "-c", "user.name=Ada", "commit", "-q", "--allow-empty", "-m", &format!("c{i}")]);
        }
        let tracked = truth(&dir, &Side::Commit("HEAD".into()));
        let mut paths = tracked.keys();
        std::fs::write(dir.join(paths.next().unwrap()), "edited, not committed\n").unwrap();
        std::fs::remove_file(dir.join(paths.next().unwrap())).unwrap();
        std::fs::write(dir.join("staged.rs"), "staged\n").unwrap();
        run(&["add", "staged.rs"]);
        std::fs::write(dir.join("untracked.rs"), "untracked\n").unwrap();

        let log = commits(&dir, 0, 100);
        assert_eq!(log.len(), 14);
        let side = |i: i64| if i < 0 { Side::Live } else { Side::Commit(log[i as usize].sha.clone()) };

        let mut held = truth(&dir, &Side::Live);
        let mut at: i64 = -1;
        let mut jumps = 0;
        for round in 0..6 {
            let deepest = 2 + next(12) as i64;
            let mut path = Vec::new();
            let mut t = at;
            while t < deepest {
                t = (t + 1 + next(4) as i64).min(13);
                path.push(t);
            }
            let back_to = if round == 5 { -1 } else { next(4) as i64 - 1 };
            while t > back_to {
                t = (t - 1 - next(4) as i64).max(back_to);
                path.push(t);
            }
            for to in path {
                let s = step(&dir, &side(at), &side(to)).unwrap();
                for p in &s.removed {
                    held.remove(p);
                }
                let ids: Vec<String> = s.changed.iter().filter_map(|(_, src)| match src {
                    Source::Blob(id) => Some(id.clone()),
                    Source::Disk => None,
                }).collect();
                let got = blobs(&dir, &ids);
                for (p, src) in &s.changed {
                    let body = match src {
                        Source::Blob(id) => got[id].clone(),
                        Source::Disk => std::fs::read(dir.join(p)).unwrap(),
                    };
                    held.insert(p.clone(), body);
                }
                at = to;
                jumps += 1;
                assert_eq!(held, truth(&dir, &side(to)), "after jumping to {to}, jump {jumps}");
            }
        }
        assert_eq!(at, -1);
        assert!(jumps > 20, "only {jumps} jumps");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_merge_is_one_step_of_the_history() {
        let dir = std::env::temp_dir().join(format!("sanity-history-merge-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let run = |args: &[&str]| {
            let ok = process::git(&dir).args(args).output().unwrap().status.success();
            assert!(ok, "git {args:?}");
        };
        let commit = |file: &str, msg: &str| {
            std::fs::write(dir.join(file), msg).unwrap();
            run(&["add", "-A"]);
            run(&["-c", "user.email=x@y", "-c", "user.name=Ada", "commit", "-qm", msg]);
        };
        run(&["init", "-q", "-b", "main"]);
        commit("a.rs", "base");
        run(&["checkout", "-q", "-b", "side"]);
        commit("b.rs", "side one");
        commit("b.rs", "side two");
        run(&["checkout", "-q", "main"]);
        commit("c.rs", "main");
        run(&["-c", "user.email=x@y", "-c", "user.name=Ada", "merge", "-q", "--no-ff", "-m", "merge", "side"]);
        let subjects: Vec<String> = commits(&dir, 0, 10).into_iter().map(|c| c.subject).collect();
        assert_eq!(subjects, ["merge", "main", "base"]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_folder_without_git_has_no_history() {
        let dir = std::env::temp_dir().join(format!("sanity-nohistory-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(commits(&dir, 0, 10).is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }
}
