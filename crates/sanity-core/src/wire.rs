//! Binary wire format, the contract with the renderer.
//!
//! The layout is mirrored in `web/src/lib/canvas/data/wire.ts`. Both sides carry a test
//! asserting the same bytes for the same input, because a silent disagreement
//! here shows up as garbled code on screen rather than an error.
//!
//! Sections, little endian, in order:
//!
//! ```text
//! header      6 x u32   magic, version, line_count, span_count, lang_id, flags
//! span_start  (line_count + 1) x u32   prefix offsets into spans
//! line_cols   line_count x u16         visual width of the line in columns
//! line_indent line_count x u8          leading indent in columns
//! line_state  line_count x u8          LineState
//! spans       span_count x u32         packed col, len, kind
//! ```
//!
//! Every section starts at a multiple of its own element width so the
//! TypeScript side can create typed array views over the buffer without
//! copying.

pub const MAGIC: u32 = u32::from_le_bytes(*b"STNY");
pub const VERSION: u32 = 1;

/// Token kinds. Four bits, deliberately coarse and language independent: the
/// overview needs a visual classification, not a parse tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    Plain = 0,
    Comment = 1,
    DocComment = 2,
    String = 3,
    Number = 4,
    Keyword = 5,
    Type = 6,
    Function = 7,
    Variable = 8,
    Punctuation = 9,
    Constant = 10,
    Attribute = 11,
}

pub const KIND_COUNT: usize = 12;

/// Change state of a line, written by the frontend from a diff of the version
/// on screen against the version that just arrived.
///
/// A deletion has no line of its own to mark, so it is marked on the line next
/// to the gap it left, and which side that gap is on has to be part of the
/// state: the renderer draws it as a crack at that edge of the line, and a
/// crack on the wrong edge points at the wrong place in the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum LineState {
    Unchanged = 0,
    Added = 1,
    Modified = 2,
    /// Lines were removed directly above this one.
    GapAbove = 3,
    /// Lines were removed directly below this one, which only happens at the
    /// end of a file, where a removal has nothing under it.
    GapBelow = 4,
}

/// A line may be this many columns wide before it is clipped. Long lines are
/// an outlier in real code and clipping keeps a span in 32 bits.
pub const MAX_COLS: u32 = 4095;
pub const MAX_SPAN_LEN: u32 = 1023;

pub const FLAG_TRUNCATED: u32 = 1 << 0;
pub const FLAG_BINARY: u32 = 1 << 1;
pub const FLAG_NO_GRAMMAR: u32 = 1 << 2;

/// Pack a span: column in bits 0..11, length in 12..21, kind in 22..25.
#[inline]
pub fn pack_span(col: u32, len: u32, kind: Kind) -> u32 {
    (col & 0xfff) | ((len & 0x3ff) << 12) | ((kind as u32 & 0xf) << 22)
}

#[inline]
pub fn span_col(s: u32) -> u32 {
    s & 0xfff
}

#[inline]
pub fn span_len(s: u32) -> u32 {
    (s >> 12) & 0x3ff
}

#[inline]
pub fn span_kind(s: u32) -> u8 {
    ((s >> 22) & 0xf) as u8
}

/// The per-file payload, before encoding.
#[derive(Debug, Default, Clone)]
pub struct FileData {
    pub lang_id: u32,
    pub flags: u32,
    /// Length `line_count + 1`; the last entry equals `spans.len()`.
    pub span_start: Vec<u32>,
    pub line_cols: Vec<u16>,
    pub line_indent: Vec<u8>,
    pub line_state: Vec<u8>,
    pub spans: Vec<u32>,
}

impl FileData {
    pub fn line_count(&self) -> usize {
        self.line_cols.len()
    }

    #[cfg(test)]
    pub(crate) fn line_kinds(&self, line: usize) -> Vec<u8> {
        let spans = &self.spans[self.span_start[line] as usize..self.span_start[line + 1] as usize];
        spans.iter().map(|&s| span_kind(s)).collect()
    }

    /// Checks the invariants the renderer relies on. Cheap enough to call on
    /// every encode in debug builds, and a wrong `span_start` prefix is the
    /// kind of bug that would otherwise surface as one file drawing another
    /// file's tokens.
    pub fn validate(&self) -> Result<(), String> {
        let n = self.line_count();
        if self.span_start.len() != n + 1 {
            return Err(format!("span_start has {} entries, expected {}", self.span_start.len(), n + 1));
        }
        if self.line_indent.len() != n || self.line_state.len() != n {
            return Err("per-line arrays disagree on length".into());
        }
        if self.span_start.first().copied() != Some(0) {
            return Err("span_start must start at 0".into());
        }
        if self.span_start[n] as usize != self.spans.len() {
            return Err(format!(
                "span_start ends at {} but there are {} spans",
                self.span_start[n],
                self.spans.len()
            ));
        }
        for i in 0..n {
            if self.span_start[i] > self.span_start[i + 1] {
                return Err(format!("span_start not monotonic at line {i}"));
            }
        }
        Ok(())
    }
}

#[inline]
fn align4(n: usize) -> usize {
    (n + 3) & !3
}

fn pad_to_u32(out: &mut Vec<u8>) {
    out.resize(align4(out.len()), 0);
}

/// Byte length of the encoded payload. Kept separate so a caller can size a
/// buffer up front.
pub fn encoded_len(line_count: usize, span_count: usize) -> usize {
    let mut size = 24 + (line_count + 1) * 4;
    size += align4(line_count * 2) + line_count * 2;
    align4(size) + span_count * 4
}

pub fn encode(f: &FileData) -> Vec<u8> {
    debug_assert!(f.validate().is_ok(), "{:?}", f.validate());
    let n = f.line_count();
    let mut out = Vec::with_capacity(encoded_len(n, f.spans.len()));

    for v in [MAGIC, VERSION, n as u32, f.spans.len() as u32, f.lang_id, f.flags] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for v in &f.span_start {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for v in &f.line_cols {
        out.extend_from_slice(&v.to_le_bytes());
    }
    pad_to_u32(&mut out);
    out.extend_from_slice(&f.line_indent);
    out.extend_from_slice(&f.line_state);
    pad_to_u32(&mut out);
    for v in &f.spans {
        out.extend_from_slice(&v.to_le_bytes());
    }

    debug_assert_eq!(out.len(), encoded_len(n, f.spans.len()));
    out
}

/// Many payloads in one buffer, as `unpack` in `web/src/lib/sources/payload.ts` reads it.
///
/// ```text
/// u32  header length in bytes
/// u32  number of entries
/// ...  header: JSON array of [path, byteLength]
/// ...  payloads, in header order
/// ```
pub fn pack_payloads(payloads: &[(&str, &[u8])]) -> Result<Vec<u8>, serde_json::Error> {
    let index: Vec<(&str, u32)> = payloads.iter().map(|(p, b)| (*p, b.len() as u32)).collect();
    let header = serde_json::to_vec(&index)?;
    let total: usize = payloads.iter().map(|(_, b)| b.len()).sum();
    let mut out = Vec::with_capacity(8 + header.len() + total);
    out.extend_from_slice(&(header.len() as u32).to_le_bytes());
    out.extend_from_slice(&(payloads.len() as u32).to_le_bytes());
    out.extend_from_slice(&header);
    for (_, b) in payloads {
        out.extend_from_slice(b);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> FileData {
        FileData {
            lang_id: 3,
            flags: FLAG_TRUNCATED,
            span_start: vec![0, 2, 2, 3],
            line_cols: vec![12, 0, 7],
            line_indent: vec![0, 0, 4],
            line_state: vec![
                LineState::Added as u8,
                LineState::Unchanged as u8,
                LineState::Modified as u8,
            ],
            spans: vec![
                pack_span(0, 3, Kind::Keyword),
                pack_span(4, 8, Kind::String),
                pack_span(4, 3, Kind::Comment),
            ],
        }
    }

    #[test]
    fn fixture_is_valid_and_needs_padding_after_the_u16_section() {
        let f = fixture();
        f.validate().unwrap();
        assert_ne!(f.line_count() * 2 % 4, 0);
    }

    #[test]
    fn span_packing_roundtrips() {
        for &(col, len, kind) in &[(0, 1, Kind::Plain), (4095, 1023, Kind::Attribute), (137, 42, Kind::Type)] {
            let s = pack_span(col, len, kind);
            assert_eq!(span_col(s), col);
            assert_eq!(span_len(s), len);
            assert_eq!(span_kind(s), kind as u8);
        }
    }

    #[test]
    fn encoded_length_matches_formula() {
        let f = fixture();
        assert_eq!(encode(&f).len(), encoded_len(f.line_count(), f.spans.len()));
    }

    const GOLDEN_OF_THE_TYPESCRIPT_TEST: &str = concat!(
        "53544e5901000000030000000300000003000000010000000000000002000000",
        "020000000300000",
        "00c000000070000",
        "000000040100020000003040010480c00004304000",
    );

    #[test]
    fn golden_bytes() {
        let bytes = encode(&fixture());
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        println!("golden {} bytes: {hex}", bytes.len());
        assert_eq!(hex, GOLDEN_OF_THE_TYPESCRIPT_TEST);
    }

    fn payload_fixture() -> Vec<(&'static str, &'static [u8])> {
        vec![("src/a.rs", &[1, 2, 3, 4]), ("b.ts", &[9]), ("c/d/e.py", &[7, 7, 7])]
    }

    #[test]
    fn payload_packing_is_self_consistent() {
        let payloads = payload_fixture();
        let packed = pack_payloads(&payloads).unwrap();

        let header_len = u32::from_le_bytes(packed[0..4].try_into().unwrap()) as usize;
        let count = u32::from_le_bytes(packed[4..8].try_into().unwrap()) as usize;
        assert_eq!(count, payloads.len());

        let index: Vec<(String, u32)> =
            serde_json::from_slice(&packed[8..8 + header_len]).unwrap();
        assert_eq!(index.len(), payloads.len());

        let mut offset = 8 + header_len;
        for ((path, bytes), (ipath, ilen)) in payloads.iter().zip(index.iter()) {
            assert_eq!(path, ipath);
            assert_eq!(*ilen as usize, bytes.len());
            assert_eq!(&packed[offset..offset + bytes.len()], *bytes);
            offset += bytes.len();
        }
        assert_eq!(offset, packed.len(), "no trailing bytes");
    }

    #[test]
    fn payload_golden() {
        let packed = pack_payloads(&payload_fixture()).unwrap();
        let hex: String = packed.iter().map(|b| format!("{b:02x}")).collect();
        println!("payload golden {} bytes: {hex}", packed.len());
        assert_eq!(
            hex,
            "2a000000030000005b5b227372632f612e7273222c345d2c5b22622e7473222c315d2c\
             5b22632f642f652e7079222c335d5d0102030409070707",
            "the blob that web/src/lib/sources/payload.test.ts unpacks"
        );
    }

    #[test]
    fn packing_an_empty_repo_is_valid() {
        let packed = pack_payloads(&[]).unwrap();
        let header_len = u32::from_le_bytes(packed[0..4].try_into().unwrap()) as usize;
        assert_eq!(u32::from_le_bytes(packed[4..8].try_into().unwrap()), 0);
        let index: Vec<(String, u32)> =
            serde_json::from_slice(&packed[8..8 + header_len]).unwrap();
        assert!(index.is_empty());
    }

    #[test]
    fn validate_catches_broken_prefix() {
        let mut f = fixture();
        f.span_start = vec![0, 2, 1, 3];
        assert!(f.validate().unwrap_err().contains("monotonic"));

        let mut f = fixture();
        f.span_start = vec![0, 2, 2, 99];
        assert!(f.validate().unwrap_err().contains("span_start ends at"));
    }
}
