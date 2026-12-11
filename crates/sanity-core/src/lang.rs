use std::sync::OnceLock;

use tree_sitter::Language;
use tree_sitter_highlight::HighlightConfiguration;

use crate::simple::Syntax;
use crate::wire::Kind;

const HIGHLIGHT_KINDS: &[(&str, Kind)] = &[
    ("attribute", Kind::Attribute),
    ("comment", Kind::Comment),
    ("comment.documentation", Kind::DocComment),
    ("constant", Kind::Constant),
    ("constant.builtin", Kind::Constant),
    ("constructor", Kind::Type),
    ("escape", Kind::String),
    ("function", Kind::Function),
    ("function.builtin", Kind::Function),
    ("function.method", Kind::Function),
    ("keyword", Kind::Keyword),
    ("label", Kind::Constant),
    ("number", Kind::Number),
    ("operator", Kind::Punctuation),
    ("property", Kind::Variable),
    ("punctuation", Kind::Punctuation),
    ("punctuation.bracket", Kind::Punctuation),
    ("punctuation.delimiter", Kind::Punctuation),
    ("punctuation.special", Kind::Punctuation),
    ("string", Kind::String),
    ("string.escape", Kind::String),
    ("string.special", Kind::String),
    ("tag", Kind::Type),
    ("text.emphasis", Kind::Variable),
    ("text.literal", Kind::String),
    ("text.reference", Kind::Constant),
    ("text.strong", Kind::Constant),
    ("text.title", Kind::Keyword),
    ("text.uri", Kind::Constant),
    ("type", Kind::Type),
    ("type.builtin", Kind::Type),
    ("variable", Kind::Variable),
    ("variable.builtin", Kind::Variable),
    ("variable.member", Kind::Variable),
    ("variable.parameter", Kind::Variable),
    ("keyword.function", Kind::Keyword),
    ("boolean", Kind::Constant),
    ("character", Kind::String),
    ("conditional", Kind::Keyword),
    ("exception", Kind::Keyword),
    ("float", Kind::Number),
    ("include", Kind::Keyword),
    ("namespace", Kind::Type),
    ("parameter", Kind::Variable),
    ("repeat", Kind::Keyword),
];

pub fn kind_for_highlight(index: usize) -> Kind {
    HIGHLIGHT_KINDS.get(index).map_or(Kind::Plain, |(_, kind)| *kind)
}

struct Entry {
    id: u32,
    name: &'static str,
    extensions: &'static [&'static str],
    language: fn() -> Language,
    highlights: &'static [&'static str],
    injections: &'static [&'static str],
    locals: &'static [&'static str],
}

const MARKDOWN_INJECTIONS: &str = include_str!("../queries/markdown/injections.scm");

const LATEX_HIGHLIGHTS: &str = include_str!("../queries/latex/highlights.scm");

const PHP_TEXT_INJECTIONS: &str = include_str!("../queries/php/injections-text.scm");

fn entries() -> &'static [Entry] {
    &[
        Entry {
            id: 1,
            name: "rust",
            extensions: &["rs"],
            language: || tree_sitter_rust::LANGUAGE.into(),
            highlights: &[tree_sitter_rust::HIGHLIGHTS_QUERY],
            injections: &[tree_sitter_rust::INJECTIONS_QUERY],
            locals: &[],
        },
        Entry {
            id: 2,
            name: "python",
            extensions: &["py", "pyi", "pyw"],
            language: || tree_sitter_python::LANGUAGE.into(),
            highlights: &[tree_sitter_python::HIGHLIGHTS_QUERY],
            injections: &[],
            locals: &[],
        },
        Entry {
            id: 3,
            name: "typescript",
            extensions: &["ts", "mts", "cts"],
            language: || tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            highlights: &[
                tree_sitter_javascript::HIGHLIGHT_QUERY,
                tree_sitter_typescript::HIGHLIGHTS_QUERY,
            ],
            injections: &[],
            locals: &[tree_sitter_typescript::LOCALS_QUERY],
        },
        Entry {
            id: 4,
            name: "tsx",
            extensions: &["tsx", "jsx"],
            language: || tree_sitter_typescript::LANGUAGE_TSX.into(),
            highlights: &[
                tree_sitter_javascript::HIGHLIGHT_QUERY,
                tree_sitter_javascript::JSX_HIGHLIGHT_QUERY,
                tree_sitter_typescript::HIGHLIGHTS_QUERY,
            ],
            injections: &[],
            locals: &[tree_sitter_typescript::LOCALS_QUERY],
        },
        Entry {
            id: 5,
            name: "javascript",
            extensions: &["js", "mjs", "cjs"],
            language: || tree_sitter_javascript::LANGUAGE.into(),
            highlights: &[tree_sitter_javascript::HIGHLIGHT_QUERY],
            injections: &[tree_sitter_javascript::INJECTIONS_QUERY],
            locals: &[tree_sitter_javascript::LOCALS_QUERY],
        },
        Entry {
            id: 6,
            name: "c",
            extensions: &["c", "h"],
            language: || tree_sitter_c::LANGUAGE.into(),
            highlights: &[tree_sitter_c::HIGHLIGHT_QUERY],
            injections: &[],
            locals: &[],
        },
        Entry {
            id: 7,
            name: "cpp",
            extensions: &["cpp", "cc", "cxx", "hpp", "hh", "hxx", "cu", "cuh"],
            language: || tree_sitter_cpp::LANGUAGE.into(),
            highlights: &[tree_sitter_cpp::HIGHLIGHT_QUERY],
            injections: &[],
            locals: &[],
        },
        Entry {
            id: 8,
            name: "go",
            extensions: &["go"],
            language: || tree_sitter_go::LANGUAGE.into(),
            highlights: &[tree_sitter_go::HIGHLIGHTS_QUERY],
            injections: &[],
            locals: &[],
        },
        Entry {
            id: 9,
            name: "json",
            extensions: &["json", "jsonc", "ndjson", "jsonl"],
            language: || tree_sitter_json::LANGUAGE.into(),
            highlights: &[tree_sitter_json::HIGHLIGHTS_QUERY],
            injections: &[],
            locals: &[],
        },
        Entry {
            id: 10,
            name: "toml",
            extensions: &["toml"],
            language: || tree_sitter_toml_ng::LANGUAGE.into(),
            highlights: &[tree_sitter_toml_ng::HIGHLIGHTS_QUERY],
            injections: &[],
            locals: &[],
        },
        Entry {
            id: 11,
            name: "yaml",
            extensions: &["yaml", "yml"],
            language: || tree_sitter_yaml::LANGUAGE.into(),
            highlights: &[tree_sitter_yaml::HIGHLIGHTS_QUERY],
            injections: &[],
            locals: &[],
        },
        Entry {
            id: 12,
            name: "markdown",
            extensions: &["md", "markdown"],
            language: || tree_sitter_md::LANGUAGE.into(),
            highlights: &[tree_sitter_md::HIGHLIGHT_QUERY_BLOCK],
            injections: &[MARKDOWN_INJECTIONS],
            locals: &[],
        },
        Entry {
            id: 13,
            name: "css",
            extensions: &["css", "scss"],
            language: || tree_sitter_css::LANGUAGE.into(),
            highlights: &[tree_sitter_css::HIGHLIGHTS_QUERY],
            injections: &[],
            locals: &[],
        },
        Entry {
            id: 14,
            name: "html",
            extensions: &["html", "htm", "svelte", "vue"],
            language: || tree_sitter_html::LANGUAGE.into(),
            highlights: &[tree_sitter_html::HIGHLIGHTS_QUERY],
            injections: &[tree_sitter_html::INJECTIONS_QUERY],
            locals: &[],
        },
        Entry {
            id: 17,
            name: "markdown_inline",
            extensions: &[],
            language: || tree_sitter_md::INLINE_LANGUAGE.into(),
            highlights: &[tree_sitter_md::HIGHLIGHT_QUERY_INLINE],
            injections: &[tree_sitter_md::INJECTION_QUERY_INLINE],
            locals: &[],
        },
        Entry {
            id: 15,
            name: "latex",
            extensions: &["tex", "sty", "cls", "bib"],
            language: || codebook_tree_sitter_latex::LANGUAGE.into(),
            highlights: &[LATEX_HIGHLIGHTS],
            injections: &[],
            locals: &[],
        },
        Entry {
            id: 16,
            name: "bash",
            extensions: &["sh", "bash", "zsh"],
            language: || tree_sitter_bash::LANGUAGE.into(),
            highlights: &[tree_sitter_bash::HIGHLIGHT_QUERY],
            injections: &[],
            locals: &[],
        },
        Entry {
            id: 20,
            name: "php",
            extensions: &["php", "phtml", "php3", "php4", "php5", "php7", "php8", "phps"],
            language: || tree_sitter_php::LANGUAGE_PHP.into(),
            highlights: &[tree_sitter_php::HIGHLIGHTS_QUERY],
            injections: &[tree_sitter_php::INJECTIONS_QUERY, PHP_TEXT_INJECTIONS],
            locals: &[],
        },
        Entry {
            id: 21,
            name: "xml",
            extensions: &[
                "xml", "xsd", "xsl", "xslt", "plist", "xaml", "csproj", "fsproj", "vbproj",
                "props", "targets", "resx", "wsdl", "rss", "atom",
            ],
            language: || tree_sitter_xml::LANGUAGE_XML.into(),
            highlights: &[tree_sitter_xml::XML_HIGHLIGHT_QUERY],
            injections: &[],
            locals: &[],
        },
        Entry {
            id: 22,
            name: "dtd",
            extensions: &["dtd"],
            language: || tree_sitter_xml::LANGUAGE_DTD.into(),
            highlights: &[tree_sitter_xml::DTD_HIGHLIGHT_QUERY],
            injections: &[],
            locals: &[],
        },
        Entry {
            id: 23,
            name: "java",
            extensions: &["java"],
            language: || tree_sitter_java::LANGUAGE.into(),
            highlights: &[tree_sitter_java::HIGHLIGHTS_QUERY],
            injections: &[],
            locals: &[],
        },
        Entry {
            id: 24,
            name: "kotlin",
            extensions: &["kt", "kts"],
            language: || tree_sitter_kotlin_sg::LANGUAGE.into(),
            highlights: &[tree_sitter_kotlin_sg::HIGHLIGHTS_QUERY],
            injections: &[],
            locals: &[],
        },
    ]
}

pub struct Grammar {
    pub id: u32,
    pub name: &'static str,
    pub config: HighlightConfiguration,
}

static GRAMMARS: OnceLock<Vec<Grammar>> = OnceLock::new();

fn grammars() -> &'static [Grammar] {
    GRAMMARS.get_or_init(|| {
        entries()
            .iter()
            .filter_map(|e| {
                let highlights = e.highlights.join("\n");
                let injections = e.injections.join("\n");
                let locals = e.locals.join("\n");
                let mut config = HighlightConfiguration::new(
                    (e.language)(),
                    e.name,
                    &highlights,
                    &injections,
                    &locals,
                )
                .ok()?;
                config.configure(&HIGHLIGHT_KINDS.iter().map(|(name, _)| *name).collect::<Vec<_>>());
                Some(Grammar { id: e.id, name: e.name, config })
            })
            .collect()
    })
}

pub fn grammar_for_extension(ext: &str) -> Option<&'static Grammar> {
    let lower = ext.to_ascii_lowercase();
    let id = entries()
        .iter()
        .find(|e| e.extensions.contains(&lower.as_str()))
        .map(|e| e.id)?;
    grammars().iter().find(|g| g.id == id)
}

const LEXED: &[(u32, &str, &[&str], &Syntax)] = &[
    (18, "veriloga", &["va", "vams", "include"], &crate::simple::VERILOG_A),
    (19, "spice", &["cir", "spice", "sp", "net", "ckt", "inc"], &crate::simple::SPICE),
];

pub fn syntax_for_extension(ext: &str) -> Option<(u32, &'static str, &'static Syntax)> {
    let lower = ext.to_ascii_lowercase();
    LEXED
        .iter()
        .find(|(_, _, exts, _)| exts.contains(&lower.as_str()))
        .map(|(id, name, _, syn)| (*id, *name, *syn))
}

pub fn lang_id_for_extension(ext: &str) -> u32 {
    let lower = ext.to_ascii_lowercase();
    if let Some(entry) = entries().iter().find(|e| e.extensions.contains(&lower.as_str())) {
        return entry.id;
    }
    LEXED
        .iter()
        .find(|(_, _, exts, _)| exts.contains(&lower.as_str()))
        .map(|(id, _, _, _)| *id)
        .unwrap_or(0)
}

pub fn language_name_for_extension(ext: &str) -> Option<&'static str> {
    grammar_for_extension(ext)
        .map(|g| g.name)
        .or_else(|| syntax_for_extension(ext).map(|(_, name, _)| name))
}

const ALIASES: &[(&str, &str)] = &[
    ("js", "javascript"),
    ("jsx", "tsx"),
    ("ts", "typescript"),
    ("mjs", "javascript"),
    ("cjs", "javascript"),
    ("py", "python"),
    ("rs", "rust"),
    ("sh", "bash"),
    ("shell", "bash"),
    ("zsh", "bash"),
    ("c++", "cpp"),
    ("golang", "go"),
    ("md", "markdown"),
    ("inline", "markdown_inline"),
    ("markdown-inline", "markdown_inline"),
    ("tex", "latex"),
    ("yml", "yaml"),
    ("kt", "kotlin"),
];

pub fn grammar_for_name(name: &str) -> Option<&'static Grammar> {
    let lower = name.to_ascii_lowercase();
    let resolved = ALIASES
        .iter()
        .find(|(from, _)| *from == lower.as_str())
        .map(|(_, to)| *to)
        .unwrap_or(lower.as_str());
    grammars().iter().find(|g| g.name == resolved)
}

pub fn extension_of(path: &str) -> Option<&str> {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => Some(ext),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_extension_reports_the_language_id_it_is_read_under() {
        assert_eq!(lang_id_for_extension("rs"), lang_id_for_extension("rs"));
        assert!(lang_id_for_extension("rs") > 0);
        assert!(lang_id_for_extension("py") > 0);
        assert_ne!(lang_id_for_extension("rs"), lang_id_for_extension("py"));
        assert!(lang_id_for_extension("cir") > 0);
        assert_eq!(lang_id_for_extension("zzz"), 0);
        assert_eq!(lang_id_for_extension("PY"), lang_id_for_extension("py"));
    }

    #[test]
    fn every_grammar_compiles() {
        assert_eq!(
            grammars().len(),
            entries().len(),
            "a grammar failed to compile: {:?} built of {:?}",
            grammars().iter().map(|g| g.name).collect::<Vec<_>>(),
            entries().iter().map(|e| e.name).collect::<Vec<_>>(),
        );
    }

    #[test]
    fn language_ids_are_unique_across_grammars_and_lexers() {
        let mut ids: Vec<u32> = entries().iter().map(|e| e.id).chain(LEXED.iter().map(|l| l.0)).collect();
        ids.sort_unstable();
        let count = ids.len();
        ids.dedup();
        assert_eq!(ids.len(), count, "duplicate language id");
    }

    #[test]
    fn extensions_are_claimed_once_across_grammars_and_lexers() {
        let mut seen: Vec<&str> = Vec::new();
        for ext in entries().iter().flat_map(|e| e.extensions).chain(LEXED.iter().flat_map(|l| l.2)) {
            assert!(!seen.contains(ext), "{ext} claimed twice");
            seen.push(ext);
        }
    }

    #[test]
    fn spice_and_verilog_a_split_the_include_extensions() {
        assert_eq!(language_name_for_extension("inc"), Some("spice"));
        assert_eq!(language_name_for_extension("include"), Some("veriloga"));
    }

    #[test]
    fn an_svg_is_left_to_the_media_probe() {
        assert_eq!(language_name_for_extension("svg"), None);
        assert!(crate::media::is_media("logo.svg"));
    }

    #[test]
    fn every_injection_alias_names_a_built_grammar() {
        for (alias, name) in ALIASES {
            assert!(grammar_for_name(alias).is_some_and(|g| g.name == *name), "{alias} -> {name}");
        }
    }

    #[test]
    fn extension_lookup_handles_paths_and_dotfiles() {
        assert_eq!(extension_of("src/main.rs"), Some("rs"));
        assert_eq!(extension_of("a/b/c.test.ts"), Some("ts"));
        assert_eq!(extension_of("Makefile"), None);
        assert_eq!(extension_of(".gitignore"), None);
        assert_eq!(extension_of("x/.env"), None);
    }

    #[test]
    fn common_extensions_resolve() {
        for (ext, name) in [
            ("rs", "rust"), ("RS", "rust"), ("py", "python"), ("ts", "typescript"),
            ("tsx", "tsx"), ("h", "c"), ("cuh", "cpp"), ("svelte", "html"),
            ("yml", "yaml"), ("md", "markdown"), ("php", "php"), ("phtml", "php"),
            ("xml", "xml"), ("csproj", "xml"), ("dtd", "dtd"), ("java", "java"),
            ("kt", "kotlin"), ("kts", "kotlin"),
        ] {
            let g = grammar_for_extension(ext).unwrap_or_else(|| panic!("{ext} unresolved"));
            assert_eq!(g.name, name, "{ext}");
        }
        assert!(grammar_for_extension("unknownext").is_none());
    }
}
