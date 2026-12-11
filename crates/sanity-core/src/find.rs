use std::collections::HashSet;
use std::path::Path;

use crate::scan;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hit {
    pub line: u32,
    pub col: u32,
}

#[derive(Debug, Clone)]
pub struct FileHits {
    pub path: String,
    pub hits: Vec<Hit>,
    pub more: u32,
}

pub fn find_in_text(text: &str, needle_lower: &str, cap: usize) -> (Vec<Hit>, u32) {
    let mut out = Vec::new();
    let mut more = 0u32;
    if needle_lower.is_empty() {
        return (out, 0);
    }
    let n = needle_lower.as_bytes();

    for (line_no, line) in text.lines().enumerate() {
        let bytes = line.as_bytes();
        if bytes.len() < n.len() {
            continue;
        }
        let mut at = 0usize;
        while at + n.len() <= bytes.len() {
            if bytes[at..at + n.len()].eq_ignore_ascii_case(n) {
                if out.len() < cap {
                    let col = line[..at].chars().count() as u32;
                    out.push(Hit { line: line_no as u32, col });
                } else {
                    more += 1;
                }
                at += n.len();
            } else {
                at += 1;
            }
        }
    }
    (out, more)
}

pub fn find_in_files(
    root: &Path,
    paths: &[String],
    query: &str,
    cap_per_file: usize,
) -> Vec<FileHits> {
    let needle = query.to_ascii_lowercase();
    if needle.is_empty() {
        return Vec::new();
    }
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(16);

    let mut out: Vec<Option<FileHits>> = (0..paths.len()).map(|_| None).collect();
    let chunk = paths.len().div_ceil(threads.max(1)).max(1);
    std::thread::scope(|scope| {
        for (slot, work) in out.chunks_mut(chunk).zip(paths.chunks(chunk)) {
            let needle = needle.as_str();
            scope.spawn(move || {
                for (dst, rel) in slot.iter_mut().zip(work) {
                    let Ok(bytes) = std::fs::read(root.join(rel)) else { continue };
                    if scan::looks_binary(&bytes) {
                        continue;
                    }
                    let text = scan::display_text(rel, &bytes);
                    let (hits, more) = find_in_text(&text, needle, cap_per_file);
                    if hits.is_empty() {
                        continue;
                    }
                    *dst = Some(FileHits { path: rel.clone(), hits, more });
                }
            });
        }
    });
    out.into_iter().flatten().collect()
}

pub fn drop_ignored(root: &Path, paths: Vec<String>) -> Vec<String> {
    let ignored: HashSet<String> = scan::ignored_paths(root, &paths);
    paths.into_iter().filter(|p| !ignored.contains(p)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_every_occurrence_with_its_line_and_column() {
        let text = "let x = 1;\nlet y = x + x;\n";
        let (hits, more) = find_in_text(text, "x", 10);
        assert_eq!(more, 0);
        assert_eq!(
            hits,
            vec![
                Hit { line: 0, col: 4 },
                Hit { line: 1, col: 8 },
                Hit { line: 1, col: 12 },
            ]
        );
    }

    #[test]
    fn ignores_case_on_both_sides() {
        let (hits, _) = find_in_text("Foo FOO foo", "foo", 10);
        assert_eq!(hits.len(), 3);
    }

    #[test]
    fn only_ascii_letters_are_folded() {
        let (hits, _) = find_in_text("\u{c4}rger \u{e4}rger", "\u{e4}rger", 10);
        assert_eq!(hits, vec![Hit { line: 0, col: 6 }]);
    }

    #[test]
    fn a_search_skips_what_the_canvas_does_not_draw_as_text() {
        let dir = std::env::temp_dir().join(format!("sanity-find-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.rs"), "let needle = 1;\n").unwrap();
        std::fs::write(dir.join("b.bin"), b"needle\0").unwrap();
        let notebook = r#"{"cells": [{"cell_type": "code", "source": ["x = 1\n", "needle = 2\n"]}]}"#;
        std::fs::write(dir.join("c.ipynb"), notebook).unwrap();
        let paths = ["a.rs", "b.bin", "c.ipynb", "gone.rs"].map(String::from);
        let found = find_in_files(&dir, &paths, "NEEDLE", 10);
        let by_path: Vec<(&str, Vec<Hit>)> = found.iter().map(|f| (f.path.as_str(), f.hits.clone())).collect();
        assert_eq!(
            by_path,
            vec![("a.rs", vec![Hit { line: 0, col: 4 }]), ("c.ipynb", vec![Hit { line: 1, col: 0 }])]
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_empty_query_finds_nothing() {
        let (hits, more) = find_in_text("anything", "", 10);
        assert!(hits.is_empty());
        assert_eq!(more, 0);
    }

    #[test]
    fn a_hit_does_not_overlap_the_one_before_it() {
        let (hits, _) = find_in_text("aaa", "aa", 10);
        assert_eq!(hits, vec![Hit { line: 0, col: 0 }]);
        let (four, _) = find_in_text("aaaa", "aa", 10);
        assert_eq!(four, vec![Hit { line: 0, col: 0 }, Hit { line: 0, col: 2 }]);
    }

    #[test]
    fn columns_are_characters_not_bytes() {
        let (hits, _) = find_in_text("\u{fc}b\u{1f600}b x", "x", 10);
        assert_eq!(hits, vec![Hit { line: 0, col: 5 }]);
    }

    #[test]
    fn the_cap_counts_what_it_leaves_out() {
        let text = "x x x x x";
        let (hits, more) = find_in_text(text, "x", 2);
        assert_eq!(hits.len(), 2);
        assert_eq!(more, 3);
    }

    #[test]
    fn a_line_shorter_than_the_query_is_skipped() {
        let (hits, _) = find_in_text("a\nab\nabc\n", "abc", 10);
        assert_eq!(hits, vec![Hit { line: 2, col: 0 }]);
    }

    #[test]
    fn a_needle_with_no_hit_reports_none() {
        let (hits, more) = find_in_text("the quick brown fox", "zebra", 10);
        assert!(hits.is_empty());
        assert_eq!(more, 0);
    }
}
