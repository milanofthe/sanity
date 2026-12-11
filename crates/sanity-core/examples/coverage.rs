use std::collections::BTreeMap;
use std::path::Path;

use sanity_core::constants::{COVERAGE_DEFAULT_FLOOR, COVERAGE_FLOORS, COVERAGE_MIN_LINES};
use sanity_core::lang;
use sanity_core::scan;
use sanity_core::wire::{span_len, Kind, KIND_COUNT};

#[derive(Default)]
struct Tally {
    files: usize,
    lines: usize,
    chars_after_indent: usize,
    in_spans: usize,
    coloured: usize,
    kinds: [usize; KIND_COUNT],
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("usage: coverage <path>...");
        std::process::exit(2);
    }

    let mut by_lang: BTreeMap<&'static str, Tally> = BTreeMap::new();
    let mut skipped = 0usize;

    for arg in &args {
        let root = Path::new(arg);
        let files: Vec<(std::path::PathBuf, String)> = if root.is_dir() {
            match scan::list_files(root) {
                Ok(rels) => rels.into_iter().map(|r| (root.to_path_buf(), r)).collect(),
                Err(e) => {
                    eprintln!("{arg}: {e}");
                    continue;
                }
            }
        } else {
            let parent = root.parent().unwrap_or(Path::new(".")).to_path_buf();
            let name = root.file_name().unwrap().to_string_lossy().into_owned();
            vec![(parent, name)]
        };

        for (base, rel) in files {
            let Some(ext) = lang::extension_of(&rel) else {
                skipped += 1;
                continue;
            };
            let Some(name) = lang::language_name_for_extension(ext) else {
                skipped += 1;
                continue;
            };
            let Ok(bytes) = std::fs::read(base.join(&rel)) else { continue };
            if scan::looks_binary(&bytes) {
                continue;
            }
            let text = String::from_utf8_lossy(&bytes);
            let data = if let Some(g) = lang::grammar_for_extension(ext) {
                sanity_core::tokenize::tokenize(&text, g)
            } else if let Some((id, _, syn)) = lang::syntax_for_extension(ext) {
                sanity_core::simple::lex(&text, id, syn)
            } else {
                continue;
            };

            let t = by_lang.entry(name).or_default();
            t.files += 1;
            for (i, line) in text.lines().enumerate() {
                if i >= data.line_count() {
                    break;
                }
                let trimmed = line.trim_start();
                if trimmed.is_empty() {
                    continue;
                }
                t.lines += 1;
                t.chars_after_indent += trimmed.chars().count();
                let from = data.span_start[i] as usize;
                let to = data.span_start[i + 1] as usize;
                for &s in &data.spans[from..to] {
                    let len = span_len(s) as usize;
                    t.in_spans += len;
                    let k = sanity_core::wire::span_kind(s) as usize;
                    if k < KIND_COUNT {
                        t.kinds[k] += len;
                        if k != Kind::Plain as usize {
                            t.coloured += len;
                        }
                    }
                }
            }
        }
    }

    println!(
        "{:<12} {:>6} {:>9} {:>9} {:>9}  kinds",
        "language", "files", "lines", "in spans", "coloured"
    );
    let mut worst: Vec<(&str, f64, usize)> = Vec::new();
    for (name, t) in &by_lang {
        let covered = t.in_spans as f64 / t.chars_after_indent.max(1) as f64;
        let coloured = t.coloured as f64 / t.chars_after_indent.max(1) as f64;
        let kinds = t.kinds.iter().filter(|&&c| c > 0).count();
        println!(
            "{:<12} {:>6} {:>9} {:>8.1}% {:>8.1}%  {kinds}/{KIND_COUNT}",
            name, t.files, t.lines, 100.0 * covered, 100.0 * coloured
        );
        worst.push((name, coloured, t.lines));
    }
    if skipped > 0 {
        println!("\n{skipped} files had no grammar");
    }

    println!();
    let mut failed = false;
    for (name, share, lines) in &worst {
        if *lines < COVERAGE_MIN_LINES {
            println!("{name}: {lines} lines is too little to judge");
            continue;
        }
        let floor = COVERAGE_FLOORS.iter().find(|(n, _)| n == name).map_or(COVERAGE_DEFAULT_FLOOR, |(_, f)| *f);
        if *share < floor {
            println!(
                "FAIL {name} colours {:.1}% of its characters, under the {:.0}% expected",
                100.0 * share,
                100.0 * floor
            );
            failed = true;
        }
    }
    if failed {
        std::process::exit(1);
    }
    println!("every language colours at least what is expected of it");
}
