use tree_sitter_highlight::{HighlightEvent, Highlighter};

use crate::lang::{kind_for_highlight, Grammar};
use crate::scan::TAB_WIDTH;
use crate::wire::{pack_span, FileData, Kind, LineState, FLAG_TRUNCATED, MAX_COLS, MAX_SPAN_LEN};

pub(crate) struct Builder {
    f: FileData,
    col: u32,
    indent: Option<u32>,
    run: Option<(u32, Kind)>,
    truncated: bool,
    line_open: bool,
}

impl Builder {
    pub(crate) fn new(capacity_hint: usize) -> Self {
        let mut f = FileData::default();
        let lines = capacity_hint / 32 + 1;
        f.span_start.reserve(lines);
        f.line_cols.reserve(lines);
        f.line_indent.reserve(lines);
        f.line_state.reserve(lines);
        f.spans.reserve(lines * 4);
        Self { f, col: 0, indent: None, run: None, truncated: false, line_open: false }
    }

    fn begin_line(&mut self) {
        self.f.span_start.push(self.f.spans.len() as u32);
        self.line_open = true;
    }

    fn close_run(&mut self) {
        let Some((start, kind)) = self.run.take() else { return };
        let end = self.col.min(MAX_COLS);
        if end <= start {
            return;
        }
        let mut at = start;
        while at < end {
            let len = (end - at).min(MAX_SPAN_LEN);
            self.f.spans.push(pack_span(at, len, kind));
            at += len;
        }
    }

    fn end_line(&mut self) {
        self.close_run();
        let cols = self.col.min(MAX_COLS);
        if self.col > MAX_COLS {
            self.truncated = true;
        }
        self.f.line_cols.push(cols as u16);
        self.f.line_indent.push(self.indent.unwrap_or(0).min(u8::MAX as u32) as u8);
        self.f.line_state.push(LineState::Unchanged as u8);
        self.col = 0;
        self.indent = None;
        self.line_open = false;
    }

    pub(crate) fn push_char(&mut self, ch: char, kind: Kind) {
        if !self.line_open {
            self.begin_line();
        }
        match ch {
            '\n' => self.end_line(),
            '\r' => {}
            '\t' => {
                self.close_run();
                self.col += TAB_WIDTH - (self.col % TAB_WIDTH);
            }
            ' ' => {
                self.close_run();
                self.col += 1;
            }
            _ => {
                if self.indent.is_none() {
                    self.indent = Some(self.col);
                }
                match self.run {
                    Some((_, k)) if k == kind => {}
                    _ => {
                        self.close_run();
                        self.run = Some((self.col, kind));
                    }
                }
                self.col += 1;
            }
        }
    }

    pub(crate) fn finish(mut self, lang_id: u32, flags: u32) -> FileData {
        if self.line_open {
            self.end_line();
        }
        self.f.span_start.push(self.f.spans.len() as u32);
        self.f.lang_id = lang_id;
        self.f.flags = flags | if self.truncated { FLAG_TRUNCATED } else { 0 };
        self.f
    }
}

pub fn tokenize(text: &str, grammar: &Grammar) -> FileData {
    let mut builder = Builder::new(text.len());
    let mut highlighter = Highlighter::new();

    let events = match highlighter.highlight(
        &grammar.config,
        text.as_bytes(),
        None,
        None,
        |name| crate::lang::grammar_for_name(name).map(|g| &g.config),
    ) {
        Ok(e) => e,
        Err(_) => return crate::scan::plain_file_data(text),
    };

    let mut open_highlights: Vec<Kind> = Vec::with_capacity(8);
    for event in events {
        match event {
            Ok(HighlightEvent::HighlightStart(h)) => open_highlights.push(kind_for_highlight(h.0)),
            Ok(HighlightEvent::HighlightEnd) => {
                open_highlights.pop();
            }
            Ok(HighlightEvent::Source { start, end }) => {
                let innermost = open_highlights.last().copied().unwrap_or(Kind::Plain);
                let Some(slice) = text.get(start..end) else { continue };
                for ch in slice.chars() {
                    builder.push_char(ch, innermost);
                }
            }
            Err(_) => return crate::scan::plain_file_data(text),
        }
    }

    builder.finish(grammar.id, 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lang::grammar_for_extension;
    use crate::wire::{span_col, span_kind, span_len};

    #[test]
    fn rust_gets_keywords_strings_and_comments() {
        let g = grammar_for_extension("rs").unwrap();
        let src = "// a note\nfn main() {\n    let s = \"hi\";\n}\n";
        let f = tokenize(src, g);
        f.validate().unwrap();
        assert_eq!(f.line_count(), 4);
        assert_eq!(f.lang_id, g.id);

        assert!(f.line_kinds(0).contains(&(Kind::Comment as u8)), "comment on line 0");
        assert!(f.line_kinds(1).contains(&(Kind::Keyword as u8)), "fn is a keyword");
        let line2 = f.line_kinds(2);
        assert!(line2.contains(&(Kind::Keyword as u8)), "let is a keyword");
        assert!(line2.contains(&(Kind::String as u8)), "string literal");
    }

    #[test]
    fn injected_languages_are_highlighted() {
        let g = grammar_for_extension("svelte").unwrap();
        let src = "<script lang=\"ts\">\n  const x = 1;\n</script>\n<p>hi</p>\n";
        let f = tokenize(src, g);
        f.validate().unwrap();
        assert!(
            f.line_kinds(1).contains(&(Kind::Keyword as u8)),
            "const inside a script block has to be a keyword: {:?}",
            f.line_kinds(1)
        );
    }

    #[test]
    fn markdown_reaches_its_own_inline_grammar() {
        let g = grammar_for_extension("md").unwrap();
        let src = "# A heading\n\nSome prose with **bold** and `code`.\n";
        let f = tokenize(src, g);
        f.validate().unwrap();

        assert!(
            f.line_kinds(0).contains(&(Kind::Keyword as u8)),
            "a heading has to stand out: {:?}",
            f.line_kinds(0)
        );
        let prose = f.line_kinds(2);
        assert!(
            prose.iter().any(|&k| k != Kind::Plain as u8),
            "emphasis and code spans have to be marked: {prose:?}"
        );
    }

    #[test]
    fn a_fenced_code_block_is_highlighted_as_its_language() {
        let g = grammar_for_extension("md").unwrap();
        let src = "text\n\n```rust\nfn main() {}\n```\n";
        let f = tokenize(src, g);
        assert!(
            f.line_kinds(3).contains(&(Kind::Keyword as u8)),
            "fn inside a rust fence has to be a keyword: {:?}",
            f.line_kinds(3)
        );
    }

    #[test]
    fn php_colours_its_code_and_the_html_around_it() {
        let g = grammar_for_extension("php").unwrap();
        let src = "<div class=\"a\">\n<?php\nfunction f($x) { return \"s\"; }\n?>\n</div>\n";
        let f = tokenize(src, g);
        f.validate().unwrap();
        assert!(
            f.line_kinds(0).contains(&(Kind::Type as u8)),
            "the div outside the php block is a tag: {:?}",
            f.line_kinds(0)
        );
        let code = f.line_kinds(2);
        assert!(code.contains(&(Kind::Keyword as u8)), "function is a keyword: {code:?}");
        assert!(code.contains(&(Kind::String as u8)), "string literal: {code:?}");
    }

    #[test]
    fn a_php_file_of_only_code_is_coloured() {
        let g = grammar_for_extension("php").unwrap();
        let f = tokenize("<?php\nclass A { function f() { return 1; } }\n", g);
        f.validate().unwrap();
        let code = f.line_kinds(1);
        assert!(code.contains(&(Kind::Keyword as u8)), "class is a keyword: {code:?}");
    }

    #[test]
    fn xml_gets_tags_attributes_and_comments() {
        let g = grammar_for_extension("xml").unwrap();
        let src = "<?xml version=\"1.0\"?>\n<!-- a note -->\n<root id=\"x\">text</root>\n";
        let f = tokenize(src, g);
        f.validate().unwrap();
        assert!(f.line_kinds(1).contains(&(Kind::Comment as u8)), "comment on line 1");
        let el = f.line_kinds(2);
        assert!(el.contains(&(Kind::Type as u8)), "root is a tag: {el:?}");
        assert!(el.contains(&(Kind::String as u8)), "attribute value: {el:?}");
    }

    #[test]
    fn java_gets_keywords_types_and_strings() {
        let g = grammar_for_extension("java").unwrap();
        let src = "// a note\npublic class A {\n  String s = \"hi\";\n}\n";
        let f = tokenize(src, g);
        f.validate().unwrap();
        assert!(f.line_kinds(0).contains(&(Kind::Comment as u8)), "comment on line 0");
        let decl = f.line_kinds(1);
        assert!(decl.contains(&(Kind::Keyword as u8)), "public and class: {decl:?}");
        let field = f.line_kinds(2);
        assert!(field.contains(&(Kind::Type as u8)), "String is a type: {field:?}");
        assert!(field.contains(&(Kind::String as u8)), "string literal: {field:?}");
    }

    #[test]
    fn kotlin_control_flow_is_a_keyword() {
        let g = grammar_for_extension("kt").unwrap();
        let src = "fun f(x: Int) {\n  if (x > 1) return\n  for (i in 0..x) println(\"s\")\n  val t = 1.5\n}\n";
        let f = tokenize(src, g);
        f.validate().unwrap();
        assert!(f.line_kinds(0).contains(&(Kind::Keyword as u8)), "fun is a keyword");
        assert!(f.line_kinds(1).contains(&(Kind::Keyword as u8)), "if is a keyword");
        let each = f.line_kinds(2);
        assert!(each.contains(&(Kind::Keyword as u8)), "for is a keyword: {each:?}");
        assert!(each.contains(&(Kind::String as u8)), "string literal: {each:?}");
        assert!(f.line_kinds(3).contains(&(Kind::Number as u8)), "a float is a number");
    }

    #[test]
    fn latex_gets_commands_comments_and_environments() {
        let g = grammar_for_extension("tex").unwrap();
        let src = "% a note\n\\documentclass{article}\n\\begin{align}\n  x^2\n\\end{align}\n";
        let f = tokenize(src, g);
        f.validate().unwrap();
        assert!(f.line_kinds(0).contains(&(Kind::Comment as u8)), "percent starts a comment");
        assert!(
            f.line_kinds(1).contains(&(Kind::Keyword as u8)),
            "documentclass is structure: {:?}",
            f.line_kinds(1)
        );
        assert!(
            f.line_kinds(2).contains(&(Kind::Type as u8)),
            "the environment name is a type: {:?}",
            f.line_kinds(2)
        );
    }

    #[test]
    fn python_and_typescript_produce_highlights() {
        for (ext, src, want) in [
            ("py", "def f(x):\n    return \"s\"\n", Kind::Keyword),
            ("ts", "const x: number = 1;\n", Kind::Keyword),
            ("json", "{\"a\": 1}\n", Kind::String),
            ("toml", "a = true\n", Kind::Constant),
            ("yaml", "a: false\n", Kind::Constant),
        ] {
            let g = grammar_for_extension(ext).unwrap();
            let f = tokenize(src, g);
            f.validate().unwrap();
            let all: Vec<u8> = f.spans.iter().map(|&x| span_kind(x)).collect();
            assert!(all.contains(&(want as u8)), "{ext}: expected kind {want:?} in {all:?}");
            assert!(all.iter().any(|&k| k != Kind::Plain as u8), "{ext}: nothing highlighted");
        }
    }

    #[test]
    fn line_counting_matches_the_plain_scanner() {
        let g = grammar_for_extension("rs").unwrap();
        for src in [
            "fn a() {}\n",
            "fn a() {}",
            "\n\nfn a() {}\n\n",
            "fn a() {}\r\nfn b() {}\r\n",
            "",
        ] {
            let tok = tokenize(src, g);
            let plain = crate::scan::plain_file_data(src);
            tok.validate().unwrap();
            assert_eq!(
                tok.line_count(),
                plain.line_count(),
                "line count differs for {src:?}"
            );
            assert_eq!(
                tok.line_cols, plain.line_cols,
                "column widths differ for {src:?}"
            );
            assert_eq!(tok.line_indent, plain.line_indent, "indents differ for {src:?}");
        }
    }

    #[test]
    fn whitespace_never_becomes_a_span() {
        let g = grammar_for_extension("rs").unwrap();
        let f = tokenize("    let    x   =  1;\n", g);
        let chars: Vec<char> = "    let    x   =  1;".chars().collect();
        for &s in &f.spans {
            let col = span_col(s) as usize;
            assert_ne!(chars[col], ' ', "span starts on a space at column {col}");
            let len = span_len(s) as usize;
            for (offset, ch) in chars[col..col + len].iter().enumerate() {
                assert_ne!(*ch, ' ', "span covers a space at column {}", col + offset);
            }
        }
    }

    #[test]
    fn indentation_is_preserved_for_the_overview() {
        let g = grammar_for_extension("py").unwrap();
        let f = tokenize("def f():\n    if x:\n        return 1\n", g);
        assert_eq!(f.line_indent.as_slice(), &[0, 4, 8]);
    }

    #[test]
    fn a_long_line_is_split_and_flagged() {
        let g = grammar_for_extension("rs").unwrap();
        let src = format!("const S: &str = \"{}\";\n", "x".repeat(MAX_COLS as usize + 200));
        let f = tokenize(&src, g);
        f.validate().unwrap();
        assert!(f.flags & FLAG_TRUNCATED != 0);
        assert_eq!(f.line_cols[0] as u32, MAX_COLS);
        assert!(f.spans.iter().all(|&s| span_len(s) <= MAX_SPAN_LEN));
        let spaces_before_the_clip = 4;
        let covered: u32 = f.spans.iter().map(|&s| span_len(s)).sum();
        assert_eq!(covered, MAX_COLS - spaces_before_the_clip);
    }

    #[test]
    fn broken_source_still_tokenises() {
        let g = grammar_for_extension("rs").unwrap();
        let f = tokenize("fn ((( unclosed \"string\n", g);
        f.validate().unwrap();
        assert_eq!(f.line_count(), 1);
    }
}
