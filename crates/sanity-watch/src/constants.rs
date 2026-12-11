/// How long a batch waits for silence before it is emitted. This is long enough that the three
/// events of one save on macOS arrive as one batch, and short enough that a save feels immediate.
pub const QUIET: std::time::Duration = std::time::Duration::from_millis(120);

/// How long after its first event a batch is emitted at the latest. A `git checkout` of a large
/// branch produces events for several seconds, and holding the screen stale for all of it is worse
/// than sending two batches.
pub const MAX_HOLD: std::time::Duration = std::time::Duration::from_millis(600);
