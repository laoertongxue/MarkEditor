//! 最小 docx：标题、段落、列表、代码、加粗、斜体、链接、文档旁边已有的图片。
//! STORE 方式打包，不引入压缩库。用户点导出才走这里。

use std::path::{Component, Path, PathBuf};

pub fn export_docx(text: &str, doc_dir: &Path) -> Vec<u8> {
    let mut images: Vec<(String, Vec<u8>)> = Vec::new();
    let mut links: Vec<(String, String)> = Vec::new();
    let body = blocks_xml(text, doc_dir, &mut images, &mut links);
    let mut rels = String::from(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
"#,
    );
    let mut overrides = String::from(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Default Extension="jpg" ContentType="image/jpeg"/>
<Default Extension="jpeg" ContentType="image/jpeg"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
"#,
    );
    let mut doc_rels = String::from(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
"#,
    );
    for (i, (name, _)) in images.iter().enumerate() {
        let id = format!("rIdImg{}", i + 1);
        doc_rels.push_str(&format!(
            r#"<Relationship Id="{id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/{name}"/>"#
        ));
    }
    for (id, url) in &links {
        doc_rels.push_str(&format!(
            r#"<Relationship Id="{id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="{}" TargetMode="External"/>"#,
            escape_attr(url)
        ));
    }
    // hyperlinks are external and don't need a package relationship when using w:hyperlink with a URL
    // via the simpler w:r text. Links are written as hyperlink with r:id only if we add them.
    doc_rels.push_str("</Relationships>");
    rels.push_str("</Relationships>");
    overrides.push_str("</Types>");

    let document = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
<w:body>
{body}
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr>
</w:body>
</w:document>"#
    );

    let mut files: Vec<(String, Vec<u8>)> = vec![
        ("[Content_Types].xml".into(), overrides.into_bytes()),
        ("_rels/.rels".into(), rels.into_bytes()),
        ("word/document.xml".into(), document.into_bytes()),
        ("word/_rels/document.xml.rels".into(), doc_rels.into_bytes()),
    ];
    for (name, bytes) in images {
        files.push((format!("word/media/{name}"), bytes));
    }
    zip_store(&files)
}

fn blocks_xml(
    text: &str,
    doc_dir: &Path,
    images: &mut Vec<(String, Vec<u8>)>,
    links: &mut Vec<(String, String)>,
) -> String {
    let mut out = String::new();
    let mut lines = text.split('\n').peekable();
    while let Some(line) = lines.next() {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.starts_with("```") {
            let lang = trimmed.trim_start_matches('`').trim();
            let mut code = String::new();
            while let Some(l) = lines.next() {
                if l.trim_end_matches('\r').starts_with("```") {
                    break;
                }
                if !code.is_empty() {
                    code.push('\n');
                }
                code.push_str(l.trim_end_matches('\r'));
            }
            if lang == "mermaid" {
                out.push_str(&para(&run("Mermaid 图", "b"), "p"));
            }
            out.push_str(&para(&escape(&code), "code"));
            continue;
        }
        if let Some(rest) = trimmed.trim().strip_prefix("[^") {
            if let Some((id, def)) = rest.split_once("]:") {
                let runs = format!(
                    "{}{}",
                    run(&escape(&format!("[{id}] ")), "sup"),
                    inlines(def.trim(), doc_dir, images, links)
                );
                out.push_str(&para(&runs, "p"));
                continue;
            }
        }
        if trimmed.trim().is_empty() {
            continue;
        }
        if let Some(rest) = heading(trimmed) {
            out.push_str(&para(
                &inlines(rest.1, doc_dir, images, links),
                &format!("h{}", rest.0),
            ));
            continue;
        }
        if is_image_line(trimmed) {
            out.push_str(&para(&inlines(trimmed, doc_dir, images, links), "p"));
            continue;
        }
        if trimmed.trim() == "$$" {
            let mut math = String::new();
            while let Some(l) = lines.next() {
                let t = l.trim_end_matches('\r');
                if t.trim() == "$$" {
                    break;
                }
                if !math.is_empty() {
                    math.push('\n');
                }
                math.push_str(t);
            }
            out.push_str(&math_xml(&escape(&math)));
            continue;
        }
        if is_md_table(trimmed, lines.peek().copied()) {
            let mut rows = vec![split_cells(trimmed)];
            lines.next();
            while let Some(n) = lines.peek() {
                let t = n.trim_end_matches('\r');
                if t.trim().is_empty() || !t.contains('|') {
                    break;
                }
                if is_sep_row(t) {
                    lines.next();
                    continue;
                }
                rows.push(split_cells(lines.next().unwrap().trim_end_matches('\r')));
            }
            out.push_str(&table_xml(&rows, doc_dir, images, links));
            continue;
        }
        if list_marker(trimmed).is_some() {
            let mut items = vec![trimmed.to_string()];
            while let Some(n) = lines.peek() {
                if list_marker(n.trim_end_matches('\r')).is_some() {
                    items.push(lines.next().unwrap().trim_end_matches('\r').to_string());
                } else {
                    break;
                }
            }
            for item in items {
                let body = list_marker(&item).unwrap_or(&item);
                out.push_str(&para(&inlines(body, doc_dir, images, links), "li"));
            }
            continue;
        }
        let mut buf = trimmed.to_string();
        while let Some(n) = lines.peek() {
            let t = n.trim_end_matches('\r');
            if t.trim().is_empty()
                || t.starts_with("```")
                || t.trim() == "$$"
                || t.trim_start().starts_with('|')
                || heading(t).is_some()
                || list_marker(t).is_some()
                || is_image_line(t)
            {
                break;
            }
            buf.push(' ');
            buf.push_str(lines.next().unwrap().trim_end_matches('\r').trim());
        }
        out.push_str(&para(&inlines(&buf, doc_dir, images, links), "p"));
    }
    if out.is_empty() {
        out.push_str(&para("", "p"));
    }
    out
}

fn is_sep_row(line: &str) -> bool {
    let bare: String = line
        .chars()
        .filter(|c| !matches!(c, '-' | ':' | '|' | ' ' | '\t'))
        .collect();
    line.contains('|') && line.contains("---") && bare.is_empty()
}

fn is_md_table(line: &str, next: Option<&str>) -> bool {
    line.contains('|') && !is_sep_row(line) && next.map(is_sep_row).unwrap_or(false)
}

fn split_cells(line: &str) -> Vec<String> {
    let trimmed = line.trim();
    if !trimmed.contains('|') {
        return vec![trimmed.to_string()];
    }
    // GFM 的首/尾竖线都可选：`a | b`、`| a | b |`、`| a | b`、`a | b |` 是同一套列。
    let mut parts: Vec<&str> = trimmed.split('|').collect();
    if trimmed.starts_with('|') {
        parts.remove(0);
    }
    if trimmed.ends_with('|') && !parts.is_empty() {
        parts.pop();
    }
    parts
        .into_iter()
        .map(|s| s.trim().to_string())
        .collect()
}

fn table_xml(
    rows: &[Vec<String>],
    doc_dir: &Path,
    images: &mut Vec<(String, Vec<u8>)>,
    links: &mut Vec<(String, String)>,
) -> String {
    let mut t = String::from(r#"<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr>"#);
    for row in rows {
        t.push_str("<w:tr>");
        for cell in row {
            t.push_str("<w:tc><w:p>");
            t.push_str(&inlines(cell, doc_dir, images, links));
            t.push_str("</w:p></w:tc>");
        }
        t.push_str("</w:tr>");
    }
    t.push_str("</w:tbl>");
    t
}

fn math_xml(inner: &str) -> String {
    let chars: Vec<char> = inner.chars().collect();
    let mut body = String::new();
    let mut plain = String::new();
    let mut i = 0;
    while i < chars.len() {
        let op = chars[i];
        if (op == '^' || op == '_') && !plain.is_empty() {
            let base = plain.pop().unwrap_or(' ');
            if !plain.is_empty() {
                body.push_str(&format!(
                    r#"<m:r><m:t xml:space="preserve">{}</m:t></m:r>"#,
                    escape(&plain)
                ));
                plain.clear();
            }
            i += 1;
            let script = if i < chars.len() && chars[i] == '{' {
                i += 1;
                let start = i;
                while i < chars.len() && chars[i] != '}' {
                    i += 1;
                }
                let s: String = chars[start..i].iter().collect();
                if i < chars.len() {
                    i += 1;
                }
                s
            } else if i < chars.len() {
                let c = chars[i];
                i += 1;
                c.to_string()
            } else {
                String::new()
            };
            let (tag, slot) = if op == '^' { ("sSup", "sup") } else { ("sSub", "sub") };
            body.push_str(&format!(
                r#"<m:{tag}><m:e><m:r><m:t>{}</m:t></m:r></m:e><m:{slot}><m:r><m:t>{}</m:t></m:r></m:{slot}></m:{tag}>"#,
                escape(&base.to_string()),
                escape(&script)
            ));
            continue;
        }
        plain.push(op);
        i += 1;
    }
    if !plain.is_empty() {
        body.push_str(&format!(
            r#"<m:r><m:t xml:space="preserve">{}</m:t></m:r>"#,
            escape(&plain)
        ));
    }
    format!(
        r#"<w:p><m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">{body}</m:oMath></w:p>"#
    )
}

fn heading(line: &str) -> Option<(u8, &str)> {
    let bytes = line.as_bytes();
    let mut n = 0;
    while n < bytes.len() && n < 6 && bytes[n] == b'#' {
        n += 1;
    }
    if n == 0 || n >= line.len() || !line[n..].starts_with(' ') && !line[n..].starts_with('\t') {
        return None;
    }
    Some((n as u8, line[n..].trim()))
}

fn list_marker(line: &str) -> Option<&str> {
    let t = line.trim_start();
    if let Some(rest) = t.strip_prefix("- ").or_else(|| t.strip_prefix("* ")) {
        return Some(rest);
    }
    let chars = t.chars();
    let mut num = String::new();
    for c in chars {
        if c.is_ascii_digit() {
            num.push(c);
        } else if c == '.' && !num.is_empty() {
            let prefix = num.len() + 1;
            let rest = t[prefix..].strip_prefix(' ')?;
            return Some(rest);
        } else {
            break;
        }
    }
    None
}

fn is_image_line(line: &str) -> bool {
    let t = line.trim();
    t.starts_with("![") || t.starts_with("<img")
}

fn para(inner: &str, kind: &str) -> String {
    let ppr = match kind {
        "h1" => r#"<w:pPr><w:outlineLvl w:val="0"/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:pPr>"#,
        "h2" => r#"<w:pPr><w:outlineLvl w:val="1"/><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:pPr>"#,
        "h3" => r#"<w:pPr><w:outlineLvl w:val="2"/><w:rPr><w:b/></w:rPr></w:pPr>"#,
        "h4" | "h5" | "h6" => r#"<w:pPr><w:outlineLvl w:val="3"/><w:rPr><w:b/></w:rPr></w:pPr>"#,
        "code" => r#"<w:pPr><w:shd w:val="clear" w:fill="F4F4F4"/></w:pPr>"#,
        "li" => r#"<w:pPr><w:ind w:left="420"/></w:pPr>"#,
        _ => "",
    };
    if kind == "code" {
        return format!("<w:p>{ppr}<w:r><w:rPr><w:rFonts w:ascii=\"Consolas\" w:hAnsi=\"Consolas\"/></w:rPr><w:t xml:space=\"preserve\">{inner}</w:t></w:r></w:p>");
    }
    format!("<w:p>{ppr}{inner}</w:p>")
}

fn inlines(
    src: &str,
    doc_dir: &Path,
    images: &mut Vec<(String, Vec<u8>)>,
    links: &mut Vec<(String, String)>,
) -> String {
    let mut out = String::new();
    let b = src.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i..].starts_with(b"<img") {
            if let Some(end) = src[i..].find('>') {
                let tag = &src[i..i + end + 1];
                out.push_str(&image_or_text(tag, doc_dir, images));
                i += end + 1;
                continue;
            }
        }
        if b[i..].starts_with(b"![") {
            if let Some(rel) = src[i..].find("](") {
                if let Some(close) = src[i + rel..].find(')') {
                    let alt = &src[i + 2..i + rel];
                    let url = &src[i + rel + 2..i + rel + close];
                    out.push_str(&image_or_text_url(url.trim(), alt, doc_dir, images));
                    i = i + rel + close + 1;
                    continue;
                }
            }
        }
        if b[i..].starts_with(b"**") {
            if let Some(end) = src[i + 2..].find("**") {
                out.push_str(&run(&escape(&src[i + 2..i + 2 + end]), "b"));
                i = i + 2 + end + 2;
                continue;
            }
        }
        if b[i] == b'*' {
            if let Some(end) = src[i + 1..].find('*') {
                if end > 0 {
                    out.push_str(&run(&escape(&src[i + 1..i + 1 + end]), "i"));
                    i = i + 1 + end + 1;
                    continue;
                }
            }
        }
        if b[i] == b'`' {
            if let Some(end) = src[i + 1..].find('`') {
                out.push_str(&run(&escape(&src[i + 1..i + 1 + end]), "code"));
                i = i + 1 + end + 1;
                continue;
            }
        }
        if b[i..].starts_with(b"~~") {
            if let Some(end) = src[i + 2..].find("~~") {
                out.push_str(&run(&escape(&src[i + 2..i + 2 + end]), "strike"));
                i = i + 2 + end + 2;
                continue;
            }
        }
        if b[i..].starts_with(b"==") {
            if let Some(end) = src[i + 2..].find("==") {
                out.push_str(&run(&escape(&src[i + 2..i + 2 + end]), "mark"));
                i = i + 2 + end + 2;
                continue;
            }
        }
        if b[i..].starts_with(b"[^") {
            if let Some(end) = src[i + 2..].find(']') {
                let id = &src[i + 2..i + 2 + end];
                if !id.is_empty() && !id.contains('\n') {
                    out.push_str(&run(&escape(&format!("[{id}]")), "sup"));
                    i = i + 2 + end + 1;
                    continue;
                }
            }
        }
        if b[i] == b'[' {
            if let Some(mid) = src[i..].find("](") {
                if let Some(close) = src[i + mid..].find(')') {
                    let label = &src[i + 1..i + mid];
                    let url = &src[i + mid + 2..i + mid + close];
                    let id = format!("rIdH{}", links.len() + 1);
                    links.push((id.clone(), url.trim().to_string()));
                    out.push_str(&format!(
                        r#"<w:hyperlink r:id="{id}">{}</w:hyperlink>"#,
                        run(&escape(label), "link")
                    ));
                    i = i + mid + close + 1;
                    continue;
                }
            }
        }
        let ch = src[i..].chars().next().unwrap();
        out.push_str(&run(&escape(&ch.to_string()), ""));
        i += ch.len_utf8();
        // coalesce following plain chars
        let start = out.len();
        let _ = start;
    }
    // The loop emits one run per character for plain text. Coalesce below by rebuilding
    // is wasteful but documents stay small on the export path. Merge adjacent plain runs.
    coalesce_runs(&out)
}

fn coalesce_runs(xml: &str) -> String {
    xml.replace("</w:t></w:r><w:r><w:t xml:space=\"preserve\">", "")
}

fn run(text: &str, kind: &str) -> String {
    if text.is_empty() && kind.is_empty() {
        return String::new();
    }
    let rpr = match kind {
        "b" => "<w:rPr><w:b/></w:rPr>",
        "i" => "<w:rPr><w:i/></w:rPr>",
        "code" => "<w:rPr><w:rFonts w:ascii=\"Consolas\" w:hAnsi=\"Consolas\"/></w:rPr>",
        "link" => "<w:rPr><w:color w:val=\"0563C1\"/><w:u w:val=\"single\"/></w:rPr>",
        "strike" => "<w:rPr><w:strike/></w:rPr>",
        "mark" => "<w:rPr><w:highlight w:val=\"yellow\"/></w:rPr>",
        "sup" => "<w:rPr><w:vertAlign w:val=\"superscript\"/></w:rPr>",
        _ => "",
    };
    format!("<w:r>{rpr}<w:t xml:space=\"preserve\">{text}</w:t></w:r>")
}

fn image_or_text(tag: &str, doc_dir: &Path, images: &mut Vec<(String, Vec<u8>)>) -> String {
    let url = attr(tag, "src").unwrap_or("");
    let alt = attr(tag, "alt").unwrap_or("");
    image_or_text_url(url, alt, doc_dir, images)
}

fn image_or_text_url(url: &str, alt: &str, doc_dir: &Path, images: &mut Vec<(String, Vec<u8>)>) -> String {
    if images.len() >= 20 {
        return run(&escape(alt), "");
    }
    let Some(path) = resolve_image(doc_dir, url) else {
        return run(&escape(if alt.is_empty() { url } else { alt }), "");
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return run(&escape(if alt.is_empty() { url } else { alt }), "");
    };
    if bytes.len() > 8_000_000 {
        return run(&escape(alt), "");
    }
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("png")
        .to_ascii_lowercase();
    let ext = if ext == "jpg" || ext == "jpeg" || ext == "png" { ext } else { "png".into() };
    let name = format!("image{}.{}", images.len() + 1, ext);
    let id = format!("rIdImg{}", images.len() + 1);
    images.push((name, bytes));
    format!(
        r#"<w:r><w:drawing><wp:inline><wp:extent cx="3200400" cy="2400300"/><wp:docPr id="{n}" name="img"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="img"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="{id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="3200400" cy="2400300"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>"#,
        n = images.len()
    )
}

fn attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let key = format!("{name}=\"");
    let i = tag.find(&key)?;
    let rest = &tag[i + key.len()..];
    let end = rest.find('"')?;
    Some(&rest[..end])
}

/// Word 导出只认写入器能正确声明/命名的图片格式（见 `[Content_Types].xml`）。
const DOCX_IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg"];

/// 解析 Markdown 里的图片地址：只允许文档目录内的相对路径图片。
///
/// 先拒绝空串、`..`、绝对路径、盘符/前缀、网络/data 等 scheme，再对文档目录和候选文件
/// 都做 canonicalize，确认真实路径仍在文档目录内（符号链接逃逸会被拦下），
/// 最后要求请求路径与真实文件都在图片扩展名白名单内。
fn resolve_image(doc_dir: &Path, url: &str) -> Option<PathBuf> {
    let url = url.trim();
    if url.is_empty() || url.contains("..") || url.contains('\0') {
        return None;
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
        || lower.starts_with("asset:")
        || lower.starts_with("file:")
        || lower.starts_with("//")
    {
        return None;
    }
    let rel = Path::new(url);
    if rel.is_absolute() {
        return None;
    }
    // 只接受普通相对段：`./a.png`、`a/./b.png`、`C:/x.png`、UNC 前缀等一律拒绝。
    if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
        return None;
    }
    let ext = rel
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !DOCX_IMAGE_EXTS.contains(&ext.as_str()) {
        return None;
    }
    // 文档目录 canonicalize 失败（不存在/无权限）时宁可不嵌图，也不去猜路径。
    let doc_root = doc_dir.canonicalize().ok()?;
    if !doc_root.is_dir() {
        return None;
    }
    let real = doc_root.join(rel).canonicalize().ok()?;
    if !real.starts_with(&doc_root) || !real.is_file() {
        return None;
    }
    // 真实文件也必须在白名单内：防文档目录内 `.png -> .txt` 这类符号链接。
    let real_ext = real
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !DOCX_IMAGE_EXTS.contains(&real_ext.as_str()) {
        return None;
    }
    Some(real)
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn escape_attr(s: &str) -> String {
    escape(s).replace('"', "&quot;")
}

fn zip_store(files: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, data) in files {
        let name_b = name.as_bytes();
        let crc = crc32(data);
        let local_at = out.len() as u32;
        out.extend_from_slice(&0x04034b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // store
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0x21u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name_b.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name_b);
        out.extend_from_slice(data);

        central.extend_from_slice(&0x02014b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0x21u16.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&(data.len() as u32).to_le_bytes());
        central.extend_from_slice(&(data.len() as u32).to_le_bytes());
        central.extend_from_slice(&(name_b.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&local_at.to_le_bytes());
        central.extend_from_slice(name_b);
    }
    let central_at = out.len() as u32;
    out.extend_from_slice(&central);
    let count = files.len() as u16;
    out.extend_from_slice(&0x06054b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&(central.len() as u32).to_le_bytes());
    out.extend_from_slice(&central_at.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xffffffffu32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb88320 & mask);
        }
    }
    !crc
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn docx_是_zip_且含标题() {
        let bytes = export_docx("# 标题\n\n一段 **加粗** 和 *斜体*。\n\n- 一项\n", Path::new("/tmp/no-such-doc"));
        assert_eq!(&bytes[..2], b"PK");
        let xml = String::from_utf8_lossy(&bytes);
        assert!(xml.contains("标题") || bytes.windows(6).any(|w| w == "标题".as_bytes()));
        // stored uncompressed, the heading text is inside the zip bytes
        assert!(bytes.windows(b"outlineLvl".len()).any(|w| w == b"outlineLvl"));
    }

    #[test]
    fn docx_表格和公式是对象() {
        let bytes = export_docx(
            "| 左 | 右 |\n| --- | --- |\n| 甲 | 乙 |\n\n$$\ne=mc^2\n$$\n",
            Path::new("/tmp/no-such-doc"),
        );
        let xml = String::from_utf8_lossy(&bytes);
        assert!(xml.contains("<w:tbl>"), "表格应是 w:tbl");
        assert!(xml.contains("<w:t xml:space=\"preserve\">甲</w:t>"));
        assert!(xml.contains("<m:oMath"), "公式应是 oMath");
        assert!(xml.contains("<m:sSup>"), "上标应是 sSup");
        assert!(xml.contains(">2<"));
    }

    fn table_cells(xml: &str) -> Vec<Vec<String>> {
        let Some(start) = xml.find("<w:tbl>") else {
            return Vec::new();
        };
        let Some(end) = xml[start..].find("</w:tbl>").map(|i| start + i) else {
            return Vec::new();
        };
        xml[start..end]
            .split("<w:tr>")
            .skip(1)
            .map(|row| {
                row.split("<w:tc>")
                    .skip(1)
                    .map(|cell| {
                        let mut text = String::new();
                        let mut rest = cell;
                        while let Some(i) = rest.find("<w:t xml:space=\"preserve\">") {
                            rest = &rest[i + "<w:t xml:space=\"preserve\">".len()..];
                            let Some(j) = rest.find("</w:t>") else { break };
                            text.push_str(&rest[..j]);
                            rest = &rest[j + "</w:t>".len()..];
                        }
                        text
                    })
                    .collect()
            })
            .collect()
    }

    #[test]
    fn 表格行切分兼容可选外框并去空白() {
        assert_eq!(split_cells("a | b | c"), vec!["a", "b", "c"]);
        assert_eq!(split_cells("| a | b |"), vec!["a", "b"]);
        assert_eq!(split_cells("| a | b"), vec!["a", "b"]);
        assert_eq!(split_cells("a | b"), vec!["a", "b"]);
        assert_eq!(split_cells("  | 甲 | 乙 |  "), vec!["甲", "乙"]);
        assert_eq!(split_cells("无竖线"), vec!["无竖线"]);
    }

    #[test]
    fn 表格判定要求表头含竖线且下一行是分隔行() {
        assert!(is_md_table("a | b", Some("--- | ---")));
        assert!(is_md_table("| a | b |", Some("| --- | --- |")));
        assert!(!is_md_table("普通段落", Some("--- | ---")));
        assert!(!is_md_table("a | b", Some("普通段落")));
        assert!(!is_md_table("--- | ---", Some("--- | ---")));
    }

    #[test]
    fn docx_有无外框表格都保留全部单元格与列数() {
        let cases: Vec<(&str, Vec<Vec<&str>>)> = vec![
            (
                "a | b | c\n--- | --- | ---\n1 | 2 | 3\n",
                vec![vec!["a", "b", "c"], vec!["1", "2", "3"]],
            ),
            (
                "| a | b |\n| --- | --- |\n| 1 | 2 |\n",
                vec![vec!["a", "b"], vec!["1", "2"]],
            ),
            (
                "| a | b\n--- | ---\n1 | 2 |\n",
                vec![vec!["a", "b"], vec!["1", "2"]],
            ),
            (
                "a | b\n--- | ---\n1 | 2",
                vec![vec!["a", "b"], vec!["1", "2"]],
            ),
        ];
        for (md, expected) in cases {
            let bytes = export_docx(md, Path::new("/tmp/no-such-doc"));
            let xml = String::from_utf8_lossy(&bytes);
            let expected: Vec<Vec<String>> = expected
                .iter()
                .map(|row| row.iter().map(|s| s.to_string()).collect())
                .collect();
            assert_eq!(table_cells(&xml), expected, "md={md:?}\n{xml}");
            assert!(
                !xml.contains(">---<") && !xml.contains(":---"),
                "分隔行不应写成数据行：{xml}"
            );
            assert_eq!(
                xml.matches("<w:tc>").count(),
                expected.iter().map(Vec::len).sum::<usize>()
            );
        }
    }

    #[test]
    fn docx_无外框表格后的段落不被吞() {
        let bytes = export_docx("a | b\n--- | ---\n1 | 2\n\n后记\n", Path::new("/tmp/no-such-doc"));
        let xml = String::from_utf8_lossy(&bytes);
        assert_eq!(
            table_cells(&xml),
            vec![
                vec!["a".to_string(), "b".to_string()],
                vec!["1".to_string(), "2".to_string()]
            ]
        );
        assert!(xml.contains("<w:t xml:space=\"preserve\">后记</w:t>"), "{xml}");
    }

    #[test]
    fn docx_链接是超链接_单元格保留加粗() {
        let bytes = export_docx(
            "看 [墨](https://example.com) 和 ~~删~~ 和 ==亮==\n\n| 列 |\n| --- |\n| **粗** |\n\n[^1]\n\n[^1]: 注\n",
            Path::new("/tmp/no-such-doc"),
        );
        let xml = String::from_utf8_lossy(&bytes);
        assert!(xml.contains("<w:hyperlink"), "{xml}");
        assert!(xml.contains("https://example.com"));
        assert!(xml.contains("<w:strike"));
        assert!(xml.contains("highlight"));
        assert!(xml.contains("superscript"));
        assert!(xml.contains("<w:b/>"));
    }

    fn zip_contains(haystack: &[u8], needle: &[u8]) -> bool {
        !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
    }

    #[test]
    fn docx_只嵌入文档目录内的白名单图片() {
        let root = std::env::temp_dir().join(format!("md_docx_img_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let doc_dir = root.join("doc");
        std::fs::create_dir_all(doc_dir.join("sub")).unwrap();
        std::fs::write(doc_dir.join("a.png"), b"PNG-INSIDE-A").unwrap();
        std::fs::write(doc_dir.join("inside-abs.png"), b"PNG-INSIDE-ABS").unwrap();
        std::fs::write(doc_dir.join("note.txt"), b"DOC-TXT").unwrap();
        let secret_txt = root.join("secret.txt");
        std::fs::write(&secret_txt, b"SECRET-TXT").unwrap();
        let secret_png = root.join("secret.png");
        std::fs::write(&secret_png, b"SECRET-PNG").unwrap();

        // 相对路径、白名单内的图片正常嵌入。
        let embedded = export_docx("![图](a.png)\n", &doc_dir);
        assert!(zip_contains(&embedded, b"word/media/image1.png"), "相对路径图片应嵌入");
        assert!(zip_contains(&embedded, b"PNG-INSIDE-A"));

        // 绝对路径（外部 .txt/.png）、`..` 穿越、网络/data URL，全部拒绝。
        let mut cases = vec![
            format!("![x]({})\n", secret_txt.display()),
            format!("![x]({})\n", secret_png.display()),
            format!("![x]({})\n", doc_dir.join("inside-abs.png").display()),
            "![x](../secret.png)\n".to_string(),
            "![x](../secret.txt)\n".to_string(),
            "![x](sub/../../secret.png)\n".to_string(),
            "![x](sub/../../secret.txt)\n".to_string(),
            "![x](https://example.com/a.png)\n".to_string(),
            "![x](http://example.com/a.png)\n".to_string(),
            "![x](data:image/png;base64,AAAA)\n".to_string(),
            "![x](note.txt)\n".to_string(),
        ];
        for md in cases.drain(..) {
            let out = export_docx(&md, &doc_dir);
            assert!(!zip_contains(&out, b"word/media/"), "不应嵌入图片：{md}");
            assert!(!zip_contains(&out, b"SECRET-TXT"), "不应读到外部文件：{md}");
            assert!(!zip_contains(&out, b"SECRET-PNG"), "不应读到外部文件：{md}");
            assert!(!zip_contains(&out, b"PNG-INSIDE-ABS"), "绝对路径也不应嵌入：{md}");
            assert!(!zip_contains(&out, b"DOC-TXT"), "非白名单扩展名不应嵌入：{md}");
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            // 符号链接指向文档目录之外：canonicalize 后不在 doc_dir 内，拒绝。
            let escape = doc_dir.join("escape.png");
            symlink(&secret_png, &escape).unwrap();
            let out = export_docx("![x](escape.png)\n", &doc_dir);
            assert!(!zip_contains(&out, b"word/media/"), "符号链接逃逸不应嵌入");
            assert!(!zip_contains(&out, b"SECRET-PNG"), "符号链接指向的外部文件不能被读入");

            // 文档目录内指向 .txt 的 .png 别名：真实扩展名不在白名单，拒绝。
            let alias = doc_dir.join("alias.png");
            symlink(doc_dir.join("note.txt"), &alias).unwrap();
            let out = export_docx("![x](alias.png)\n", &doc_dir);
            assert!(!zip_contains(&out, b"word/media/"), "真实文件不是白名单图片时不应嵌入");
            assert!(!zip_contains(&out, b"DOC-TXT"));
        }

        // 文档目录不存在 / 无法 canonicalize 时不嵌入也不 panic。
        let missing = root.join("no-such-doc-dir");
        let out = export_docx("![x](a.png)\n", &missing);
        assert!(!zip_contains(&out, b"word/media/"));

        let _ = std::fs::remove_dir_all(&root);
    }
}
