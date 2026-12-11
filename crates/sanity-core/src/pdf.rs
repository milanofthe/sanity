use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::Pdf;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{render, RenderCache, RenderSettings};

use crate::constants::PDF_PAGE_MAX_WIDTH;

pub fn page_count(rel: &str, bytes: &[u8]) -> Option<usize> {
    open(rel, bytes).ok().map(|pdf| pdf.pages().len())
}

fn open(rel: &str, bytes: &[u8]) -> Result<Pdf, String> {
    let read = if crate::office::is_office(rel) {
        let converted = crate::office::to_pdf(rel, bytes).ok_or("not an office document that converts")?;
        Pdf::new(converted)
    } else {
        Pdf::new(bytes.to_vec())
    };
    read.map_err(|e| format!("not a PDF that can be read: {e:?}"))
}

pub fn render_page(rel: &str, bytes: &[u8], page: usize, width: u32) -> Result<Vec<u8>, String> {
    let (rgba, w, h) = render_rgba(rel, bytes, page, width)?;
    crate::thumb::encode_png_fast(&rgba, w, h).ok_or_else(|| "encoding failed".into())
}

pub fn render_rgba(rel: &str, bytes: &[u8], page: usize, width: u32) -> Result<(Vec<u8>, u32, u32), String> {
    let pdf = open(rel, bytes)?;
    let pages = pdf.pages();
    let Some(p) = pages.get(page) else {
        return Err(format!("page {page} of {}", pages.len()));
    };
    let (pw, ph) = p.render_dimensions();
    if pw <= 0.0 || ph <= 0.0 {
        return Err("an empty page".into());
    }
    let w = width.clamp(16, PDF_PAGE_MAX_WIDTH) as f32;
    let scale = w / pw;
    let settings = RenderSettings { x_scale: scale, y_scale: scale, bg_color: WHITE, ..Default::default() };
    let pix = render(p, &RenderCache::new(), &InterpreterSettings::default(), &settings);
    Ok((pix.data_as_u8_slice().to_vec(), pix.width() as u32, pix.height() as u32))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn two_pages() -> Vec<u8> {
        let objs = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Count 2 /Kids [3 0 R 5 0 R] >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R >>".to_string(),
            stream("1 0 0 RG 4 w 20 20 m 180 80 l S"),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 200] /Contents 6 0 R >>".to_string(),
            stream("0 0 1 rg 10 10 80 80 re f"),
        ];
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::new();
        for (i, o) in objs.iter().enumerate() {
            offsets.push(out.len());
            out.extend(format!("{} 0 obj\n{o}\nendobj\n", i + 1).bytes());
        }
        let xref = out.len();
        out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).bytes());
        for o in offsets {
            out.extend(format!("{o:010} 00000 n \n").bytes());
        }
        out.extend(format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objs.len() + 1).bytes());
        out
    }

    fn stream(body: &str) -> String {
        format!("<< /Length {} >>\nstream\n{body}\nendstream", body.len())
    }

    fn decoded(png: &[u8]) -> image::RgbaImage {
        image::load_from_memory(png).expect("a png").to_rgba8()
    }

    #[test]
    fn every_page_renders_at_the_width_asked_for() {
        let pdf = two_pages();
        assert_eq!(page_count("two.pdf", &pdf), Some(2));
        let first = decoded(&render_page("two.pdf", &pdf, 0, 200).unwrap());
        assert_eq!(first.dimensions(), (200, 100));
        let second = decoded(&render_page("two.pdf", &pdf, 1, 200).unwrap());
        assert_eq!(second.dimensions(), (200, 400));
        assert!(render_page("two.pdf", &pdf, 2, 200).is_err(), "there is no third page");
    }

    #[test]
    fn a_page_scaled_up_is_drawn_to_its_edges_and_on_white() {
        let second = decoded(&render_page("two.pdf", &two_pages(), 1, 200).unwrap());
        let px = |x, y| second.get_pixel(x, y).0;
        assert_eq!(px(2, 2), [255, 255, 255, 255], "white paper in the corner");
        let blue = px(100, 300);
        assert!(blue[2] > 200 && blue[0] < 60, "the square is blue where it should be: {blue:?}");
    }
}
