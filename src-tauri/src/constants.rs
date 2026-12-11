/// Most files git ignores that a scan lists. They are listed as placeholders and never read: on a
/// home folder that ignores 8,680 files, reading them took 12 seconds and put two million lines of
/// node_modules on the canvas against the 20,000 lines of the project itself. Counting them is one
/// `git ls-files`, 136 milliseconds on the 83,014 files and nearly ten gigabytes of build output
/// that this repository ignores. 20,000 is more files than any project measured so far has in
/// total, so the cap only applies to build output, and the window says when it did.
pub const IGNORED_CAP: usize = 20_000;

/// Size of the thumbnail cache on disk at which the oldest entries are dropped, and the size they
/// are dropped down to. A thumbnail is about nine kilobytes, so the cache holds tens of thousands
/// of pictures, and the trim runs at most once per session.
pub const THUMB_CACHE_MAX: u64 = 128 * 1024 * 1024;
pub const THUMB_CACHE_KEEP: u64 = 64 * 1024 * 1024;

/// FNV-1a 64-bit offset basis and prime, http://www.isthe.com/chongo/tech/comp/fnv/
pub const FNV1A_OFFSET: u64 = 1469598103934665603;
pub const FNV1A_PRIME: u64 = 1099511628211;

/// Bytes of payloads read out of the history that are kept by blob id. The cache is emptied when
/// it is full, because a ticker steps back and forth over the same stretch, so every entry is
/// about equally likely to be asked for again.
pub const HISTORY_CACHE_BYTES: usize = 256 * 1024 * 1024;

/// Most line widths an estimated row carries. This is enough for the share of lines that wrap,
/// and small enough that thirty thousand rows are not megabytes.
pub const SAMPLE_COLS: usize = 64;

/// One thread reads the folder for every this many cores, while the window draws what arrives on
/// workers of its own. Measured on sane, the frames came 78 ms apart at the 95th percentile with
/// all cores reading, 88 ms with half of them and 30 ms with one. A quarter of the cores reads a
/// thousand files in about a second.
pub const CORES_PER_SCAN_READER: usize = 4;

/// Percentile of the non-blank line widths that a panel is sized for. The maximum is set by a
/// single long line, and a panel sized to it is mostly empty.
pub const PANEL_WIDTH_PERCENTILE: f64 = 0.9;

/// Period of the thread that compares the wall clock with the monotonic clock to notice that the
/// machine slept.
pub const WAKE_CHECK_PERIOD: std::time::Duration = std::time::Duration::from_secs(30);
