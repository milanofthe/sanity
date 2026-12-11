/// Percentile of the non-blank line widths that a panel is sized for. The maximum is set by a
/// single long line, and a panel sized to it is mostly empty.
pub const PANEL_WIDTH_PERCENTILE: f64 = 0.9;

/// Longest edge of a thumbnail, in pixels.
///
/// 128 covers every panel up to about a sixth of the window, and it is four times the area of
/// the 64 pixels an overview panel needs, so a little zooming does not fall through to the
/// source. Thumbnails are made in the backend because WebKit took 2.1 seconds over a folder of
/// 119 screenshots and moved 41 MB across the process boundary, where the backend takes
/// 241 milliseconds and 1 MB for the same folder.
pub const THUMB_MAX: u32 = 128;

/// Widest a PDF page is rendered, in pixels. Measured in release on three documents, a page
/// takes 1 to 9 milliseconds at 256 pixels across and 9 to 44 milliseconds at 1024, PNG
/// encoding included.
pub const PDF_PAGE_MAX_WIDTH: u32 = 2048;

/// Largest file read whole. 16 MB is past every source file in the repositories measured here
/// and short of the build output a folder is full of once ignored files are switched on.
pub const MAX_READ_BYTES: u64 = 16 * 1024 * 1024;

/// How much of a larger file is read for the media probe and the binary sniff. Two megabytes
/// rather than a few kilobytes because a PDF keeps its page tree anywhere in the file.
pub const PROBE_BYTES: usize = 2 * 1024 * 1024;

/// Bytes searched for a NUL to decide that a file is binary. git does the same over its first
/// 8000 bytes, see `buffer_is_binary` in
/// https://github.com/git/git/blob/master/xdiff-interface.c.
pub const BINARY_SNIFF_BYTES: usize = 8192;

/// Head of a file that a line count estimate reads.
///
/// Measured over sane, rapidmesh, pathsim and fastsim, the estimate is within 3 percent for
/// nine files in ten and exact for three in four, in 8 to 24 milliseconds against 43 to 832
/// to read the files. From the head alone nine files in ten were within 5 percent on sane, and
/// the worst, a SPICE netlist whose head held two lines of four thousand characters among many
/// short ones, came out at twice its size, which is why windows from the rest of the file are
/// sampled as well.
pub const ESTIMATE_HEAD_BYTES: usize = 8 * 1024;

/// Windows sampled from the rest of a file larger than `ESTIMATE_HEAD_BYTES`.
pub const ESTIMATE_WINDOWS: usize = 6;

/// Length of each window in `ESTIMATE_WINDOWS`.
pub const ESTIMATE_WINDOW_BYTES: usize = 2 * 1024;

/// How much of a PDF is inflated while looking for a page tree in its object streams.
///
/// Measured against `pdfinfo` over 25 documents, the page count and the page size were exact
/// for all 25; three of them keep the page tree in a compressed object stream. Two megabytes
/// is several times their object streams. On a 103 page paper of 2.9 MB, 856 of 1712 streams
/// are inflatable and 17 are object streams, one of which holds the page tree. Inflating every
/// stream used up the budget before reaching it, so only `/ObjStm` streams are inflated.
pub const PDF_INFLATE_BUDGET: usize = 2 * 1024 * 1024;

/// Share of characters a language is expected to colour, for the languages that are mostly
/// prose. Measured on the 150 thousand lines of sane: html 15.2 percent, latex 19.2 percent
/// and markdown 30.2 percent, where markdown measured 0.7 percent before its inline grammar was
/// reached.
pub const COVERAGE_FLOORS: &[(&str, f64)] = &[("html", 0.10), ("latex", 0.15), ("markdown", 0.20)];

/// Share of characters every other language is expected to colour. Every code language measured
/// between 75 and 88 percent on sane, so this is a floor rather than a target.
pub const COVERAGE_DEFAULT_FLOOR: f64 = 0.5;

/// Lines of a language below which its coverage is reported but not judged. This repository
/// has one markdown file of six lines, and judging the markdown query on it failed for that
/// reason alone.
pub const COVERAGE_MIN_LINES: usize = 200;
