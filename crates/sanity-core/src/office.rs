use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::{Arc, Mutex, OnceLock};

use office2pdf::config::{ConvertOptions, Format, XlsxUiScript};

pub fn is_office(rel: &str) -> bool {
    format_of(rel).is_some()
}

fn format_of(rel: &str) -> Option<Format> {
    crate::lang::extension_of(rel).and_then(Format::from_extension)
}

struct Converted {
    content: u64,
    pdf: Arc<Vec<u8>>,
}

fn latest_per_path() -> &'static Mutex<HashMap<String, Converted>> {
    static HELD: OnceLock<Mutex<HashMap<String, Converted>>> = OnceLock::new();
    HELD.get_or_init(Mutex::default)
}

fn content_hash(bytes: &[u8]) -> u64 {
    let mut h = DefaultHasher::new();
    bytes.hash(&mut h);
    h.finish()
}

pub fn to_pdf(rel: &str, bytes: &[u8]) -> Option<Arc<Vec<u8>>> {
    let format = format_of(rel)?;
    let content = content_hash(bytes);
    if let Some(held) = latest_per_path().lock().ok()?.get(rel).filter(|c| c.content == content) {
        return Some(held.pdf.clone());
    }
    let options = ConvertOptions { xlsx_ui_script: XlsxUiScript::Latin, ..Default::default() };
    let converted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        office2pdf::convert_bytes(bytes, format, &options)
    }));
    let pdf = Arc::new(converted.ok()?.ok()?.pdf);
    latest_per_path().lock().ok()?.insert(rel.to_string(), Converted { content, pdf: pdf.clone() });
    Some(pdf)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::Media;
    use std::io::Write;

    const PACKAGE: &str = "http://schemas.openxmlformats.org/package/2006";
    const OFFICE: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

    fn package(main: (&str, &str), parts: &[(String, String)]) -> Vec<u8> {
        let (main_part, main_type) = main;
        let types = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><Types xmlns="{PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/{main_part}" ContentType="{main_type}"/></Types>"#
        );
        let rels = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="{PACKAGE}/relationships"><Relationship Id="rId1" Type="{OFFICE}/officeDocument" Target="{main_part}"/></Relationships>"#
        );
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let fixed = [("[Content_Types].xml".to_string(), types), ("_rels/.rels".to_string(), rels)];
        for (name, text) in fixed.iter().chain(parts) {
            zip.start_file(name.as_str(), zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(text.as_bytes()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    fn word(paragraphs: usize) -> Vec<u8> {
        let body: String =
            (0..paragraphs).map(|i| format!("<w:p><w:r><w:t>Paragraph number {i}</w:t></w:r></w:p>")).collect();
        let document = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>{body}</w:body></w:document>"#
        );
        package(
            ("word/document.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"),
            &[("word/document.xml".to_string(), document)],
        )
    }

    fn workbook(sheets: &[&str]) -> Vec<u8> {
        let main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
        let listed: String = sheets
            .iter()
            .enumerate()
            .map(|(i, name)| format!(r#"<sheet name="{name}" sheetId="{}" r:id="rId{}"/>"#, i + 1, i + 1))
            .collect();
        let links: String = (1..=sheets.len())
            .map(|i| format!(r#"<Relationship Id="rId{i}" Type="{OFFICE}/worksheet" Target="worksheets/sheet{i}.xml"/>"#))
            .collect();
        let mut parts = vec![
            (
                "xl/workbook.xml".to_string(),
                format!(r#"<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="{main}" xmlns:r="{OFFICE}"><sheets>{listed}</sheets></workbook>"#),
            ),
            (
                "xl/_rels/workbook.xml.rels".to_string(),
                format!(r#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="{PACKAGE}/relationships">{links}</Relationships>"#),
            ),
        ];
        for (i, name) in sheets.iter().enumerate() {
            parts.push((
                format!("xl/worksheets/sheet{}.xml", i + 1),
                format!(
                    r#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="{main}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>{name}</t></is></c><c r="B1"><v>1.5</v></c></row></sheetData></worksheet>"#
                ),
            ));
        }
        package(("xl/workbook.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"), &parts)
    }

    fn inked(rgba: &[u8]) -> usize {
        rgba.chunks(4).filter(|px| px[0] < 128 && px[1] < 128 && px[2] < 128).count()
    }

    #[test]
    fn a_word_document_is_a_document_of_pages_with_its_text_on_them() {
        let doc = word(3);
        let Some(Media::Document { pages, w, h }) = crate::media::probe("notes/plan.docx", &doc) else {
            panic!("a docx probes as a document");
        };
        assert_eq!(pages, 1);
        assert!(h > w, "a portrait page: {w} by {h}");
        let (rgba, _, _) = crate::pdf::render_rgba("notes/plan.docx", &doc, 0, 400).unwrap();
        assert!(inked(&rgba) > 0, "the paragraphs are drawn");
    }

    #[test]
    fn every_sheet_of_a_workbook_gets_a_page() {
        let book = workbook(&["First", "Second"]);
        assert_eq!(crate::pdf::page_count("data/book.xlsx", &book), Some(2));
    }

    #[test]
    fn a_file_is_converted_once_per_content() {
        let short = word(1);
        let first = to_pdf("converted/once.docx", &short).unwrap();
        let again = to_pdf("converted/once.docx", &short).unwrap();
        assert!(Arc::ptr_eq(&first, &again));
        let long = word(400);
        let changed = to_pdf("converted/once.docx", &long).unwrap();
        assert!(!Arc::ptr_eq(&first, &changed));
        assert!(crate::pdf::page_count("converted/once.docx", &long).unwrap() > 1);
    }

    #[test]
    fn the_scan_lists_an_office_file_as_a_document_before_and_after_reading_it() {
        let dir = std::env::temp_dir().join(format!("sanity-office-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("long.docx"), word(400)).unwrap();
        let estimate = crate::scan::estimate(&dir, "long.docx").unwrap();
        assert!(!estimate.binary);
        assert!(matches!(estimate.media, Some(Media::Document { .. })));
        let (_, read) = crate::scan::read_file(&dir, "long.docx").unwrap();
        assert!(matches!(read.media, Some(Media::Document { pages, .. }) if pages > 1));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn what_does_not_convert_is_not_a_document() {
        assert_eq!(crate::media::probe("broken.docx", b"not a zip archive"), None);
        assert!(is_office("slides/Talk.PPTX"));
        assert!(!is_office("main.rs"));
    }
}
