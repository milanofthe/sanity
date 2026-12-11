use std::fs::File;
use std::io::{Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::Mutex;

use crate::Locked;

struct Open {
    path: PathBuf,
    file: File,
    written: u64,
}

#[derive(Default)]
pub struct VideoSlot(Mutex<Option<Open>>);

impl VideoSlot {
    pub fn open(&self, path: PathBuf) -> Result<(), String> {
        let mut slot = self.0.locked();
        if let Some(abandoned) = slot.take() {
            let _ = std::fs::remove_file(&abandoned.path);
        }
        let file = File::create(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        *slot = Some(Open { path, file, written: 0 });
        Ok(())
    }

    pub fn write(&self, piece: &[u8]) -> Result<(), String> {
        let Some((offset, bytes)) = piece.split_first_chunk::<{ size_of::<u64>() }>() else {
            return Err("a piece of video needs its offset".into());
        };
        let mut slot = self.0.locked();
        let open = slot.as_mut().ok_or("no video is being written")?;
        open.file.seek(SeekFrom::Start(u64::from_le_bytes(*offset))).map_err(|e| e.to_string())?;
        open.file.write_all(bytes).map_err(|e| e.to_string())?;
        open.written += bytes.len() as u64;
        Ok(())
    }

    pub fn close(&self, keep: bool) -> Result<Option<String>, String> {
        let mut slot = self.0.locked();
        let Some(mut open) = slot.take() else { return Ok(None) };
        if !keep {
            drop(open.file);
            let _ = std::fs::remove_file(&open.path);
            return Ok(None);
        }
        open.file.flush().map_err(|e| e.to_string())?;
        open.file.sync_all().map_err(|e| e.to_string())?;
        eprintln!("sanity: wrote {} bytes to {}", open.written, open.path.display());
        Ok(Some(open.path.display().to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn piece(offset: u64, bytes: &[u8]) -> Vec<u8> {
        let mut out = offset.to_le_bytes().to_vec();
        out.extend_from_slice(bytes);
        out
    }

    #[test]
    fn pieces_land_at_their_offsets_whatever_the_order() {
        let path = std::env::temp_dir().join(format!("sanity-video-{}.mp4", std::process::id()));
        let slot = VideoSlot::default();
        slot.open(path.clone()).unwrap();
        slot.write(&piece(4, b"body")).unwrap();
        slot.write(&piece(8, b"!")).unwrap();
        slot.write(&piece(0, b"head")).unwrap();
        let at = slot.close(true).unwrap().unwrap();
        assert_eq!(std::fs::read(&at).unwrap(), b"headbody!");
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn a_cancelled_video_leaves_no_file() {
        let path = std::env::temp_dir().join(format!("sanity-video-cancel-{}.mp4", std::process::id()));
        let slot = VideoSlot::default();
        slot.open(path.clone()).unwrap();
        slot.write(&piece(0, b"half")).unwrap();
        assert_eq!(slot.close(false).unwrap(), None);
        assert!(!path.exists());
        assert!(slot.write(&piece(0, b"late")).is_err());
    }
}
