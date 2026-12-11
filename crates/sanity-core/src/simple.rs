// Measured on 18,452 lines of Verilog-A, tree-sitter-verilog 1.0.3 left 29 to 100 percent of each
// file inside an ERROR node, where nothing is captured, and tree-sitter-systemverilog left 100
// percent of four files there, so Verilog-A is lexed here rather than parsed.

use crate::tokenize::Builder;
use crate::wire::{FileData, Kind};

pub struct Syntax {
    pub line_comments: &'static [&'static str],
    pub line_comments_at_start: &'static [&'static str],
    pub block_comment: Option<(&'static str, &'static str)>,
    pub string_quotes: &'static [char],
    pub directive_prefixes: &'static [char],
    pub directive_kind: Kind,
    pub builtin_call_prefixes: &'static [char],
    pub keywords: &'static [&'static str],
    pub types: &'static [&'static str],
    pub builtins: &'static [&'static str],
    pub constants: &'static [&'static str],
    pub first_word_names_the_line: bool,
}

fn is_ident_start(c: char) -> bool {
    c.is_alphabetic() || c == '_'
}

fn is_ident(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

struct Token {
    end: usize,
    kind: Kind,
}

#[derive(Clone, Copy)]
struct LineState {
    at_start: bool,
    no_word_yet: bool,
}

fn next_token(chars: &[char], i: usize, syn: &Syntax, line: LineState) -> Token {
    let c = chars[i];

    let literal_at = |k: usize, lit: &str| -> bool {
        (k..).zip(lit.chars()).all(|(k, ch)| chars.get(k) == Some(&ch))
    };

    let starts_comment = syn.line_comments.iter().any(|m| literal_at(i, m))
        || (line.at_start && syn.line_comments_at_start.iter().any(|m| literal_at(i, m)));
    if starts_comment {
        let mut j = i;
        while j < chars.len() && chars[j] != '\n' {
            j += 1;
        }
        return Token { end: j.max(i + 1), kind: Kind::Comment };
    }

    if let Some((open, close)) = syn.block_comment {
        if literal_at(i, open) {
            let open_len = open.chars().count();
            let mut j = i + open_len;
            while j < chars.len() && !literal_at(j, close) {
                j += 1;
            }
            let end = (j + close.chars().count()).min(chars.len());
            let last_marker_char_doubled = chars.get(i + open_len) == open.chars().last().as_ref();
            let kind = if last_marker_char_doubled { Kind::DocComment } else { Kind::Comment };
            return Token { end: end.max(i + 1), kind };
        }
    }

    if syn.string_quotes.contains(&c) {
        let mut j = i + 1;
        while j < chars.len() && chars[j] != c && chars[j] != '\n' {
            j += if chars[j] == '\\' { 2 } else { 1 };
        }
        return Token { end: (j + 1).min(chars.len()).max(i + 1), kind: Kind::String };
    }

    if c.is_ascii_digit() || (c == '.' && chars.get(i + 1).is_some_and(|d| d.is_ascii_digit())) {
        return Token { end: number_end(chars, i), kind: Kind::Number };
    }

    if syn.directive_prefixes.contains(&c) {
        let mut j = i + 1;
        while j < chars.len() && is_ident(chars[j]) {
            j += 1;
        }
        let kind = if j > i + 1 { syn.directive_kind } else { Kind::Punctuation };
        return Token { end: j.max(i + 1), kind };
    }

    if syn.builtin_call_prefixes.contains(&c) {
        let mut j = i + 1;
        while j < chars.len() && is_ident(chars[j]) {
            j += 1;
        }
        let kind = if j > i + 1 { Kind::Function } else { Kind::Punctuation };
        return Token { end: j.max(i + 1), kind };
    }

    if is_ident_start(c) {
        let mut j = i;
        while j < chars.len() && is_ident(chars[j]) {
            j += 1;
        }
        let word: String = chars[i..j].iter().collect();
        let kind = if syn.first_word_names_the_line && line.no_word_yet {
            Kind::Function
        } else if syn.keywords.iter().any(|k| k.eq_ignore_ascii_case(&word)) {
            Kind::Keyword
        } else if syn.types.iter().any(|k| k.eq_ignore_ascii_case(&word)) {
            Kind::Type
        } else if syn.builtins.iter().any(|k| k.eq_ignore_ascii_case(&word)) {
            Kind::Function
        } else if syn.constants.contains(&word.as_str()) {
            Kind::Constant
        } else {
            let mut k = j;
            while k < chars.len() && (chars[k] == ' ' || chars[k] == '\t') {
                k += 1;
            }
            if chars.get(k) == Some(&'(') {
                Kind::Function
            } else {
                Kind::Variable
            }
        };
        return Token { end: j, kind };
    }

    let kind = if c.is_whitespace() { Kind::Plain } else { Kind::Punctuation };
    Token { end: i + 1, kind }
}

fn number_end(chars: &[char], i: usize) -> usize {
    let mut j = i;
    let mut seen_exp = false;
    while j < chars.len() {
        let d = chars[j];
        if d.is_ascii_digit() || d == '.' || d == '_' {
            j += 1;
        } else if (d == 'e' || d == 'E') && !seen_exp {
            seen_exp = true;
            j += 1;
            if matches!(chars.get(j), Some('+') | Some('-')) {
                j += 1;
            }
        } else if matches!(d, 'T' | 'G' | 'M' | 'K' | 'k' | 'm' | 'u' | 'n' | 'p' | 'f' | 'a')
            && !chars.get(j + 1).copied().is_some_and(is_ident)
        {
            j += 1;
            break;
        } else {
            break;
        }
    }
    j.max(i + 1)
}

pub fn lex(text: &str, lang_id: u32, syn: &Syntax) -> FileData {
    let chars: Vec<char> = text.chars().collect();
    let mut b = Builder::new(text.len());
    let mut line = LineState { at_start: true, no_word_yet: true };
    let mut i = 0usize;

    while i < chars.len() {
        let token = next_token(&chars, i, syn, line);
        debug_assert!(token.end > i, "a token has to consume something");

        for &ch in &chars[i..token.end] {
            b.push_char(ch, token.kind);
            if ch == '\n' {
                line = LineState { at_start: true, no_word_yet: true };
            } else if !ch.is_whitespace() {
                line.at_start = false;
            }
        }
        if token.kind != Kind::Plain && token.kind != Kind::Comment {
            line.no_word_yet = false;
        }
        i = token.end;
    }

    b.finish(lang_id, 0)
}

// Keywords trimmed to device models from https://www.accellera.org/images/downloads/standards/v-ams/VAMS-LRM-2-4.pdf
pub const VERILOG_A: Syntax = Syntax {
    line_comments: &["//"],
    line_comments_at_start: &[],
    block_comment: Some(("/*", "*/")),
    string_quotes: &['"'],
    directive_prefixes: &['`'],
    directive_kind: Kind::Attribute,
    builtin_call_prefixes: &['$'],
    keywords: &[
        "module", "endmodule", "macromodule", "connectmodule", "endconnectmodule",
        "connectrules", "endconnectrules", "paramset", "endparamset",
        "discipline", "enddiscipline", "nature", "endnature",
        "analog", "initial", "final", "always", "begin", "end",
        "function", "endfunction", "task", "endtask",
        "if", "else", "case", "casex", "casez", "endcase", "default",
        "for", "while", "repeat", "forever", "generate", "endgenerate",
        "input", "output", "inout", "parameter", "localparam", "aliasparam",
        "defparam", "branch", "assign", "return", "domain", "potential", "flow",
        "abstol", "units", "access", "idt_nature", "ddt_nature", "from",
        "exclude", "inf", "and", "or", "not", "signed", "unsigned",
        "include", "define", "ifdef", "ifndef", "elsif", "endif", "undef",
    ],
    types: &[
        "real", "integer", "string", "genvar", "reg", "wire", "wreal",
        "electrical", "voltage", "current", "thermal", "ground",
        "magnetic", "rotational", "kinematic", "logic", "time", "realtime",
    ],
    builtins: &[
        "ddt", "idt", "idtmod", "ddx", "absdelay", "transition", "slew",
        "laplace_zd", "laplace_zp", "laplace_np", "laplace_nd",
        "zi_zd", "zi_zp", "zi_np", "zi_nd",
        "white_noise", "flicker_noise", "noise_table", "ac_stim", "analysis",
        "limexp", "last_crossing",
        "abs", "max", "min", "pow", "sqrt", "exp", "ln", "log", "hypot",
        "sin", "cos", "tan", "asin", "acos", "atan", "atan2",
        "sinh", "cosh", "tanh", "asinh", "acosh", "atanh",
        "floor", "ceil",
    ],
    constants: &["M_PI", "M_E", "M_TWO_PI", "M_SQRT2", "P_Q", "P_K", "P_EPS0", "P_CELSIUS0"],
    first_word_names_the_line: false,
};

pub const SPICE: Syntax = Syntax {
    line_comments: &[";", "//", "$ "],
    line_comments_at_start: &["*"],
    block_comment: None,
    string_quotes: &['"', '\''],
    directive_prefixes: &['.'],
    directive_kind: Kind::Keyword,
    builtin_call_prefixes: &[],
    keywords: &[
        "dc", "ac", "tran", "pulse", "sin", "sine", "pwl", "exp", "sffm", "am",
        "noise", "distof1", "distof2", "temp", "poly", "table", "value",
        "all", "on", "off", "true", "false", "yes", "no",
    ],
    types: &[
        "model", "subckt", "ends", "end", "param", "include", "lib", "options",
        "option", "control", "endc", "nodeset", "ic", "global", "func", "save",
        "print", "plot", "probe", "measure", "meas", "step", "op", "four",
    ],
    builtins: &[
        "abs", "sqrt", "exp", "ln", "log", "log10", "pow", "pwr", "min", "max",
        "sin", "cos", "tan", "asin", "acos", "atan", "sinh", "cosh", "tanh",
        "floor", "ceil", "int", "nint", "sgn", "if", "limit", "uramp", "u",
    ],
    constants: &["pi", "e", "boltz", "echarge", "kelvin"],
    first_word_names_the_line: true,
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::{span_kind, span_len};

    #[test]
    fn verilog_a_gets_its_own_vocabulary() {
        let src = concat!(
            "// a note\n",
            "`include \"disciplines.vams\"\n",
            "module res(a, b);\n",
            "    electrical a, b;\n",
            "    parameter real r = 1.0e3 from (0:inf);\n",
            "    analog I(a, b) <+ V(a, b) / r;\n",
            "endmodule\n",
        );
        let f = lex(src, 18, &VERILOG_A);
        f.validate().unwrap();
        assert_eq!(f.line_count(), 7);
        assert_eq!(f.lang_id, 18);

        assert!(f.line_kinds(0).contains(&(Kind::Comment as u8)), "line comment");
        assert!(f.line_kinds(1).contains(&(Kind::Attribute as u8)), "`include is a directive");
        assert!(f.line_kinds(1).contains(&(Kind::String as u8)), "the included name is a string");
        assert!(f.line_kinds(2).contains(&(Kind::Keyword as u8)), "module");
        assert!(f.line_kinds(3).contains(&(Kind::Type as u8)), "electrical is a discipline");
        let params = f.line_kinds(4);
        assert!(params.contains(&(Kind::Keyword as u8)), "parameter");
        assert!(params.contains(&(Kind::Type as u8)), "real");
        assert!(params.contains(&(Kind::Number as u8)), "1.0e3");
        assert!(f.line_kinds(5).contains(&(Kind::Function as u8)), "I(a,b) reads as a call");
        assert!(f.line_kinds(5).contains(&(Kind::Variable as u8)), "a bare r is a variable");
    }

    #[test]
    fn a_comment_holds_whatever_looks_like_code_in_it() {
        let f = lex("x = 1; // \"s\" 1.5 module ddt(x)\n", 18, &VERILOG_A);
        let kinds = f.line_kinds(0);
        let comment_from = kinds.iter().position(|&k| k == Kind::Comment as u8).unwrap();
        assert!(kinds[comment_from..].iter().all(|&k| k == Kind::Comment as u8), "{kinds:?}");
    }

    #[test]
    fn a_doubled_block_marker_opens_a_doc_comment() {
        let f = lex("/** doc */\n/* plain */\n", 18, &VERILOG_A);
        assert_eq!(f.line_kinds(0), vec![Kind::DocComment as u8; 3]);
        assert_eq!(f.line_kinds(1), vec![Kind::Comment as u8; 3]);
    }

    #[test]
    fn a_prefix_with_no_name_after_it_is_punctuation() {
        assert_eq!(lex("` x\n", 18, &VERILOG_A).line_kinds(0)[0], Kind::Punctuation as u8);
        assert_eq!(lex("$ x\n", 18, &VERILOG_A).line_kinds(0)[0], Kind::Punctuation as u8);
        assert_eq!(lex("$vt\n", 18, &VERILOG_A).line_kinds(0), vec![Kind::Function as u8]);
    }

    #[test]
    fn engineering_suffixes_are_part_of_the_number() {
        let f = lex("x = 1.5n;\ny = 2.5nice;\n", 18, &VERILOG_A);
        let first = f.span_start[0] as usize..f.span_start[1] as usize;
        let numbers: Vec<u32> = f.spans[first]
            .iter()
            .filter(|&&s| span_kind(s) == Kind::Number as u8)
            .map(|&s| span_len(s))
            .collect();
        assert_eq!(numbers, vec![4], "1.5n is four characters of number");

        let second = f.span_start[1] as usize..f.span_start[2] as usize;
        let numbers: Vec<u32> = f.spans[second]
            .iter()
            .filter(|&&s| span_kind(s) == Kind::Number as u8)
            .map(|&s| span_len(s))
            .collect();
        assert_eq!(numbers, vec![3], "2.5 stops before nice");
    }

    #[test]
    fn a_string_with_an_escaped_quote_is_one_string() {
        let f = lex("s = \"a\\\"b\";\n", 18, &VERILOG_A);
        let strings = f.line_kinds(0).iter().filter(|&&k| k == Kind::String as u8).count();
        assert_eq!(strings, 1, "the escape must not end the string");
    }

    #[test]
    fn an_unterminated_comment_runs_to_the_end_without_panicking() {
        let f = lex("/* never closed\nmore text\n", 18, &VERILOG_A);
        f.validate().unwrap();
        assert!(f.line_kinds(0).contains(&(Kind::Comment as u8)));
    }

    #[test]
    fn whitespace_never_becomes_a_span() {
        let f = lex("    x = 1;\n\n        y = 2;\n", 18, &VERILOG_A);
        for line in 0..f.line_count() {
            let a = f.span_start[line] as usize;
            let b = f.span_start[line + 1] as usize;
            for &s in &f.spans[a..b] {
                assert!(span_len(s) > 0);
            }
        }
        assert_eq!(f.line_indent.as_slice(), &[4, 0, 8]);
    }

    #[test]
    fn spice_marks_dot_commands_instance_names_and_comments() {
        let src = concat!(
            "* biased clipper\n",
            "V1 3 0 DC 1.3\n",
            "R1 2 1 1k\n",
            "D1 2 3 DMOD  ; the clamp\n",
            ".model DMOD D(Is=1e-14 N=1 Vt=0.02585)\n",
            ".end\n",
        );
        let f = lex(src, 19, &SPICE);
        f.validate().unwrap();
        assert_eq!(f.line_count(), 6);

        assert!(f.line_kinds(0).contains(&(Kind::Comment as u8)), "a star in column one");
        let source = f.line_kinds(1);
        assert_eq!(source[0], Kind::Function as u8, "V1 is the instance name");
        assert!(source.contains(&(Kind::Keyword as u8)), "DC is a value kind");
        assert!(source.contains(&(Kind::Number as u8)), "1.3");
        assert!(f.line_kinds(2).contains(&(Kind::Number as u8)), "1k is a number with a suffix");
        assert!(f.line_kinds(3).contains(&(Kind::Comment as u8)), "a semicolon comments the rest");
        assert!(f.line_kinds(4).contains(&(Kind::Keyword as u8)), ".model is a dot command");
        assert!(f.line_kinds(5).contains(&(Kind::Keyword as u8)), ".end is a dot command");
    }

    #[test]
    fn a_star_away_from_the_line_start_is_multiplication() {
        let f = lex("R1 1 0 {2*rval}\n", 19, &SPICE);
        let k = f.line_kinds(0);
        assert!(
            !k.contains(&(Kind::Comment as u8)),
            "a star inside an expression is not a comment: {k:?}"
        );
    }

    #[test]
    fn a_leading_dot_number_is_a_number_not_a_command() {
        let f = lex("V1 1 0 .5\n", 19, &SPICE);
        assert!(f.line_kinds(0).contains(&(Kind::Number as u8)));
        assert!(
            !f.line_kinds(0).contains(&(Kind::Keyword as u8)),
            "`.5` must not be read as a dot command"
        );
    }

    #[test]
    fn dot_commands_are_case_insensitive() {
        for src in [".TRAN 1n 10n\n", ".tran 1n 10n\n"] {
            let f = lex(src, 19, &SPICE);
            assert!(
                f.line_kinds(0).contains(&(Kind::Keyword as u8)),
                "{src:?} should start with a command"
            );
        }
    }

    #[test]
    fn every_token_consumes_something() {
        for syn in [&VERILOG_A, &SPICE] {
            for src in ["", "\n", "\u{00e9}", "@#~", "`", "$", ".", "*", "/*", "\"", "'", "0x"] {
                let f = lex(src, 0, syn);
                f.validate().unwrap();
            }
        }
    }

    #[test]
    fn an_empty_file_is_valid() {
        let f = lex("", 18, &VERILOG_A);
        f.validate().unwrap();
        assert_eq!(f.line_count(), 0);
    }
}
