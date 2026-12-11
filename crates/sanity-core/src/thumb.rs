use std::io::Cursor;

pub use crate::constants::THUMB_MAX;

pub fn encode_png_fast(rgba: &[u8], w: u32, h: u32) -> Option<Vec<u8>> {
    encode(rgba, w, h, image::codecs::png::CompressionType::Fast)
}

pub fn encode_png_small(rgba: &[u8], w: u32, h: u32) -> Option<Vec<u8>> {
    encode(rgba, w, h, image::codecs::png::CompressionType::Best)
}

fn encode(rgba: &[u8], w: u32, h: u32, how: image::codecs::png::CompressionType) -> Option<Vec<u8>> {
    use image::codecs::png::{FilterType, PngEncoder};
    use image::ImageEncoder;
    let mut out = Vec::new();
    PngEncoder::new_with_quality(&mut out, how, FilterType::Adaptive)
        .write_image(rgba, w, h, image::ExtendedColorType::Rgba8)
        .ok()?;
    Some(out)
}

pub fn thumbnail(bytes: &[u8], max: u32) -> Option<Vec<u8>> {
    let img = image::load_from_memory(bytes).ok()?;
    let small = img.thumbnail(max, max);
    let mut out = Vec::new();
    small.write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png).ok()?;
    Some(out)
}

pub fn thumbnails(paths: &[std::path::PathBuf], max: u32) -> Vec<Option<Vec<u8>>> {
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let mut out: Vec<Option<Vec<u8>>> = (0..paths.len()).map(|_| None).collect();
    std::thread::scope(|scope| {
        let per = paths.len().div_ceil(threads.max(1)).max(1);
        for (chunk, slot) in paths.chunks(per).zip(out.chunks_mut(per)) {
            scope.spawn(move || {
                for (path, into) in chunk.iter().zip(slot.iter_mut()) {
                    let Ok(bytes) = std::fs::read(path) else { continue };
                    *into = thumbnail(&bytes, max);
                }
            });
        }
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png_400_by_200() -> Vec<u8> {
        let mut img = image::RgbaImage::new(400, 200);
        for (x, y, p) in img.enumerate_pixels_mut() {
            *p = image::Rgba([(x % 256) as u8, (y % 256) as u8, 128, 255]);
        }
        let mut out = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn a_thumbnail_keeps_the_picture_s_proportion() {
        let png = png_400_by_200();
        let small = thumbnail(&png, 128).unwrap();
        let img = image::load_from_memory(&small).unwrap();
        assert_eq!((img.width(), img.height()), (128, 64));
        assert!(small.len() < png.len());
    }

    #[test]
    fn a_thumbnail_keeps_the_transparency_of_its_picture() {
        let mut img = image::RgbaImage::from_pixel(256, 256, image::Rgba([200, 30, 30, 255]));
        for (x, _, p) in img.enumerate_pixels_mut() {
            if x < 128 {
                *p = image::Rgba([0, 0, 0, 0]);
            }
        }
        let mut png = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let small = image::load_from_memory(&thumbnail(&png, 64).unwrap()).unwrap().to_rgba8();
        assert_eq!(small.get_pixel(4, 32).0[3], 0);
        assert_eq!(small.get_pixel(60, 32).0[3], 255);
    }

    #[test]
    fn what_is_not_a_picture_has_no_thumbnail() {
        assert!(thumbnail(b"#!/bin/sh\necho hello\n", 128).is_none());
        assert!(thumbnail(&[], 128).is_none());
    }

    #[test]
    fn a_batch_answers_in_the_order_it_was_asked() {
        let dir = std::env::temp_dir().join("sanity-thumb-test");
        std::fs::create_dir_all(&dir).unwrap();
        let good = dir.join("good.png");
        let bad = dir.join("bad.png");
        std::fs::write(&good, png_400_by_200()).unwrap();
        std::fs::write(&bad, b"not a picture").unwrap();
        let out = thumbnails(&[bad.clone(), good.clone(), dir.join("missing.png")], 64);
        assert_eq!(out.len(), 3);
        assert!(out[0].is_none());
        assert!(out[1].is_some());
        assert!(out[2].is_none());
        let img = image::load_from_memory(out[1].as_ref().unwrap()).unwrap();
        assert_eq!(img.width(), 64);
    }
}
